// The cached, size-limited index of a vault (notes, tags, links, tasks).

const fsp = require('node:fs/promises');
const path = require('node:path');
const { MAX_INDEX_FILES, MAX_NOTE_INDEX_BYTES, MAX_SCAN_MS, MAX_TOTAL_INDEX_BYTES, SKIP_DIRS } = require('./constants.cjs');
const { extractNoteMetadata } = require('./markdown.cjs');
const { isPathInsideRoot, safeRealpath } = require('./paths.cjs');
const { readStrictUtf8File } = require('./vault-files.cjs');

let cachedIndexes = new Map(); // vaultRealPath -> index
let inflightScans = new Map(); // vaultRealPath -> Promise<index>

function getCachedVaultIndex(vaultRealPath) {
  const cached = cachedIndexes.get(vaultRealPath);
  return cached && Date.now() - cached.builtAt < 4000 ? cached : null;
}

async function scanVaultIndex(vaultRealPath, force = false) {
  const cached = !force && getCachedVaultIndex(vaultRealPath);
  if (cached) return cached;
  if (!force && inflightScans.has(vaultRealPath)) {
    return inflightScans.get(vaultRealPath);
  }

  const scanPromise = (async () => {
    const startedAt = Date.now();
    const notes = [];
    const canvases = [];
    const bases = [];
    const otherFiles = [];
    const warnings = [];
    let totalIndexedBytes = 0;
    let totalFilesSeen = 0;
    let truncatedScan = false;

    async function walk(dir) {
      if (truncatedScan) return;
      if (Date.now() - startedAt > MAX_SCAN_MS) {
        truncatedScan = true;
        warnings.push('知识库扫描超过 10 秒安全时限，仅返回已扫描部分。');
        return;
      }
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch (err) {
        warnings.push('无法读取目录: ' + path.relative(vaultRealPath, dir));
        return;
      }
      for (const entry of entries) {
        if (truncatedScan) break;
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        if (entry.isSymbolicLink()) continue;

        const full = path.join(dir, entry.name);
        let lst;
        try {
          lst = await fsp.lstat(full);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink()) continue;
        const real = safeRealpath(full);
        if (!real || !isPathInsideRoot(vaultRealPath, real, false)) continue;

        const rel = path.relative(vaultRealPath, real).split(path.sep).join('/');
        if (lst.isDirectory()) {
          await walk(real);
        } else if (lst.isFile()) {
          totalFilesSeen++;
          if (totalFilesSeen > MAX_INDEX_FILES) {
            truncatedScan = true;
            warnings.push('文件数量超过 ' + MAX_INDEX_FILES + ' 项索引上限，部分文件未纳入内存索引。');
            break;
          }
          const ext = path.extname(entry.name).toLowerCase();
          if (ext === '.md') {
            let raw = '';
            let bodyIndexed = false;
            if (lst.size <= MAX_NOTE_INDEX_BYTES && totalIndexedBytes + lst.size <= MAX_TOTAL_INDEX_BYTES) {
              try {
                const readRes = await readStrictUtf8File(real, MAX_NOTE_INDEX_BYTES);
                raw = readRes.text;
                totalIndexedBytes += lst.size;
                bodyIndexed = true;
              } catch {
                warnings.push('跳过非 UTF-8 或读取失败的笔记: ' + rel);
              }
            }
            const meta = extractNoteMetadata(raw);
            const basename = path.basename(entry.name, '.md');
            const aliasesRaw = meta.frontmatter.aliases || meta.frontmatter.alias;
            const aliases = Array.isArray(aliasesRaw)
              ? aliasesRaw.map(String)
              : typeof aliasesRaw === 'string' && aliasesRaw.trim()
                ? [aliasesRaw.trim()]
                : [];
            notes.push({
              path: rel,
              title: basename,
              folder: path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel),
              size: lst.size,
              mtimeMs: lst.mtimeMs,
              ctimeMs: lst.birthtimeMs || lst.ctimeMs,
              frontmatter: meta.frontmatter,
              tags: meta.tags,
              aliases,
              headings: meta.headings,
              wikilinks: meta.wikilinks,
              embeds: meta.embeds,
              tasks: meta.tasks,
              bodyIndexed,
              excerpt: meta.body.replace(/\s+/g, ' ').trim().slice(0, 240),
              searchBodyLower: bodyIndexed ? meta.body.toLowerCase() : '',
              searchBody: bodyIndexed ? meta.body : '',
            });
          } else if (ext === '.canvas') {
            canvases.push({ path: rel, name: path.basename(entry.name, '.canvas'), size: lst.size, mtimeMs: lst.mtimeMs });
          } else if (ext === '.base') {
            bases.push({ path: rel, name: path.basename(entry.name, '.base'), size: lst.size, mtimeMs: lst.mtimeMs });
          } else {
            otherFiles.push({ path: rel, ext, size: lst.size, mtimeMs: lst.mtimeMs });
          }
        }
      }
    }

    await walk(vaultRealPath);
    notes.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const byRelLower = new Map();
    const byTitleLowerList = new Map(); // lowerTitleOrAlias -> Note[]
    const addCandidate = (key, note) => {
      if (!byTitleLowerList.has(key)) byTitleLowerList.set(key, []);
      const arr = byTitleLowerList.get(key);
      if (!arr.includes(note)) arr.push(note);
    };

    for (const note of notes) {
      byRelLower.set(note.path.toLowerCase(), note);
      byRelLower.set(note.path.replace(/\.md$/i, '').toLowerCase(), note);
      addCandidate(note.title.toLowerCase(), note);
      for (const al of note.aliases) addCandidate(al.toLowerCase(), note);
    }

    function resolveLinkTarget(targetStr, fromFolder = '') {
      if (!targetStr) return { note: null, ambiguous: [] };
      const clean = targetStr.trim().replace(/\\/g, '/').replace(/^\/+/, '');
      const lower = clean.toLowerCase();
      if (clean.includes('/')) {
        const exact = byRelLower.get(lower) || byRelLower.get(lower + '.md');
        return { note: exact || null, ambiguous: [] };
      }
      if (fromFolder) {
        const relSameDir = (fromFolder + '/' + clean).toLowerCase();
        const sibling = byRelLower.get(relSameDir) || byRelLower.get(relSameDir + '.md');
        if (sibling) return { note: sibling, ambiguous: [] };
      }
      const candidates = byTitleLowerList.get(lower) || [];
      if (candidates.length === 1) return { note: candidates[0], ambiguous: [] };
      if (candidates.length > 1) {
        const rootCand = candidates.find((c) => !c.folder);
        return { note: rootCand || candidates[0], ambiguous: candidates.map((c) => c.path) };
      }
      const exactRoot = byRelLower.get(lower) || byRelLower.get(lower + '.md');
      return { note: exactRoot || null, ambiguous: [] };
    }

    const backlinksMap = new Map();
    for (const n of notes) backlinksMap.set(n.path, []);

    for (const src of notes) {
      const seenTargets = new Set();
      for (const wl of [...src.wikilinks, ...src.embeds]) {
        const { note: targetNote } = resolveLinkTarget(wl.target, src.folder);
        if (targetNote && targetNote.path !== src.path && !seenTargets.has(targetNote.path)) {
          seenTargets.add(targetNote.path);
          backlinksMap.get(targetNote.path).push({
            path: src.path,
            title: src.title,
            heading: wl.heading,
          });
        }
      }
    }

    const built = {
      vaultPath: vaultRealPath,
      builtAt: Date.now(),
      notes,
      canvases,
      bases,
      otherFiles,
      warnings,
      truncatedScan,
      byRelLower,
      byTitleLowerList,
      backlinksMap,
      resolveLinkTarget,
    };
    cachedIndexes.set(vaultRealPath, built);
    return built;
  })();

  inflightScans.set(vaultRealPath, scanPromise);
  try {
    return await scanPromise;
  } finally {
    if (inflightScans.get(vaultRealPath) === scanPromise) inflightScans.delete(vaultRealPath);
  }
}

function invalidateVaultCache(vaultRealPath) {
  if (vaultRealPath) cachedIndexes.delete(vaultRealPath);
  else cachedIndexes.clear();
}

module.exports = { scanVaultIndex, getCachedVaultIndex, invalidateVaultCache };
