// Read-only note tools: search, read, tag statistics and the link graph.

const fsp = require('node:fs/promises');
const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = require('node:fs').constants;
const path = require('node:path');
const crypto = require('node:crypto');
const { relativeAttachmentTarget, resolveAttachmentLink, resolveMarkdownFileLink } = require('../lib/attachments.cjs');
const { MAX_EDIT_NOTE_BYTES } = require('../lib/constants.cjs');
const { makeError } = require('../lib/errors.cjs');
const { parseFrontmatter } = require('../lib/frontmatter.cjs');
const { extractNoteMetadata, selectNoteRange } = require('../lib/markdown.cjs');
const { comparePaths, isPathInsideRoot, normalizeRelPath, resolveSafeVaultTarget, safeRealpath } = require('../lib/paths.cjs');
const { bodyMatches, searchPageOffset } = require('../lib/search.cjs');
const { fileRevision, readStrictUtf8File } = require('../lib/vault-files.cjs');
const { scanVaultIndex, getCachedVaultIndex } = require('../lib/vault-index.cjs');
const { resolveVault, withObsidianCli, vaultRef } = require('../lib/vaults.cjs');

const IMAGE_MIME = new Map(Object.entries({
  '.png': 'image/png', '.apng': 'image/apng', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp',
  '.avif': 'image/avif', '.ico': 'image/x-icon',
}));
// Each response stays well under the host's 4 MiB JSON-RPC line limit.
const IMAGE_CHUNK_BYTES = 768 * 1024;
const MAX_IMAGE_BYTES = 24 * 1024 * 1024;

function imageTarget(vault, relative) {
  const requiredExt = path.posix.extname(relative);
  if (!IMAGE_MIME.has(requiredExt.toLowerCase())) return null;
  const target = resolveSafeVaultTarget(vault.path, relative, { requiredExt });
  return target.exists ? target : null;
}

async function resolveImage(vault, note, reference, wiki, refreshIndex) {
  if (typeof reference !== 'string' || !reference || reference.length > 4096 ||
      /^[a-z][a-z\d+.-]*:|^\/\/|[\\\0]/i.test(reference)) {
    throw makeError('INVALID_IMAGE_PATH', '图片必须是知识库内的相对路径。');
  }
  const fromFolder = path.posix.dirname(note.rel);
  const noteRelative = path.posix.join(fromFolder, reference);
  const vaultRelative = reference.replace(/^\//, '');
  const candidates = reference.startsWith('/') ? [vaultRelative]
    : reference.startsWith('./') || reference.startsWith('../') ? [noteRelative]
      : wiki && reference.includes('/') ? [vaultRelative, noteRelative] : [noteRelative, vaultRelative];
  for (const relative of new Set(candidates)) {
    const found = imageTarget(vault, relative);
    if (found) return found;
  }
  if (wiki && !reference.includes('/')) {
    const index = await scanVaultIndex(vault.path, refreshIndex);
    const name = reference.normalize('NFC').toLowerCase();
    const matches = index.otherFiles.filter((file) => path.posix.basename(file.path).normalize('NFC').toLowerCase() === name);
    if (matches.length > 1) throw makeError('AMBIGUOUS_IMAGE_PATH', '存在同名图片，请填写完整的库内路径。');
    if (matches.length === 1 && !index.truncatedScan) {
      const found = imageTarget(vault, matches[0].path);
      if (found) return found;
    }
  }
  throw makeError('IMAGE_NOT_FOUND', '未找到知识库图片。');
}

async function loadNote(params, deferMetadata = false) {
  const { vault } = resolveVault(params);
  const hasExplicitPath = typeof params.path === 'string' && params.path.trim() !== '';
  const hasTitle = typeof params.title === 'string' && params.title.trim() !== '';
  if (!hasExplicitPath && !hasTitle) {
    throw makeError('MISSING_NOTE_TARGET', '请提供要读取的笔记 path（精确相对路径）或 title（笔记标题 / 别名 / 双链名）。');
  }
  const idx = hasExplicitPath && deferMetadata ? getCachedVaultIndex(vault.path) : await scanVaultIndex(vault.path);

  const blockLink = !hasExplicitPath
    ? /^\[\[([^#|\]]+)#\^([A-Za-z0-9-]+)(?:\|[^\]]*)?\]\]$/.exec(params.title.trim())
    : null;
  let targetInfo;
  let ambiguousCandidates = [];
  if (hasExplicitPath) {
    // Explicit path is strictly resolved without fuzzy title/alias guessing!
    targetInfo = resolveSafeVaultTarget(vault.path, params.path, { requiredExt: '.md', mustExist: true });
  } else {
    const { note, ambiguous } = idx.resolveLinkTarget(blockLink?.[1] ?? params.title);
    if (ambiguous.length > 1) {
      throw makeError(
        'AMBIGUOUS_NOTE_TITLE',
        '存在多篇同名或同别名笔记 "' + params.title + '"，请改传精确 path 参数: ' + ambiguous.join(', ')
      );
    }
    if (!note) {
      throw makeError('NOTE_NOT_FOUND', '未在知识库 "' + vault.name + '" 中找到标题为 "' + params.title + '" 的笔记。');
    }
    ambiguousCandidates = ambiguous;
    targetInfo = resolveSafeVaultTarget(vault.path, note.path, { requiredExt: '.md', mustExist: true });
  }

  const file = await readStrictUtf8File(targetInfo.abs);
  const noteIdentity = { path: targetInfo.rel, title: path.posix.basename(targetInfo.rel).slice(0, -3) };
  if (!idx) return { vault, targetInfo, file, note: noteIdentity, metadataPending: true };
  const meta = extractNoteMetadata(file.text);

  const noteFolder = path.posix.dirname(targetInfo.rel) === '.' ? '' : path.posix.dirname(targetInfo.rel);
  const backlinks = idx.backlinksMap.get(targetInfo.rel) || [];
  const outlinks = [...meta.wikilinks.map((w) => ({ ...w, embed: false })), ...meta.embeds.map((e) => ({ ...e, embed: true }))].map((wl) => {
    const { note: tNote, ambiguous } = idx.resolveLinkTarget(wl.target, noteFolder);
    const attachment = !wl.embed && (!tNote || path.posix.extname(wl.target)) && resolveAttachmentLink(idx, wl.target, noteFolder);
    const resolvedPath = attachment?.path ?? tNote?.path ?? null;
    return {
      target: wl.target,
      embed: wl.embed,
      resolvedPath,
      exists: Boolean(resolvedPath),
      ...(attachment && (attachment.path || !tNote) ? { attachment: true, ambiguous: attachment.ambiguous } : {}),
      ambiguousPaths: ambiguous.length > 1 ? ambiguous : undefined,
      heading: wl.heading,
      alias: wl.alias,
    };
  });

  const note = {
    ...noteIdentity,
    tags: meta.tags,
    outlinks,
    backlinks,
  };
  return { vault, targetInfo, file, meta, blockLink, ambiguousCandidates, note };
}

function limitNoteContent(text, maxChars) {
  const truncated = text.length > maxChars;
  const content = truncated ? text.slice(0, maxChars) + '\n\n…[内容已按 maxChars 截断]' : text;
  return { content, truncated };
}

function formatNoteSource(vault, target, { text, hasBom, stat }) {
  const crlfLines = (text.match(/\r\n/g) || []).length;
  const lfLines = (text.match(/(?<!\r)\n/g) || []).length;
  return {
    vault: vaultRef(vault),
    path: target.rel,
    source: text,
    revision: fileRevision(stat),
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    lineEnding: crlfLines && lfLines ? 'mixed' : crlfLines ? 'crlf' : 'lf',
    crlfLines,
    lfLines,
    hasBom,
  };
}

const rankings = new WeakMap();

function rankNotes(idx, vault, { key, query, folderPrefix, tagFilter, propKey, propVal, limit, maxMatches, terms }) {
  const scored = [];
  for (const note of idx.notes) {
    if (folderPrefix && !note.path.normalize('NFC').toLowerCase().startsWith(folderPrefix + '/')) continue;
    if (tagFilter) {
      const hasTag = note.tags.some((t) => t.toLowerCase() === tagFilter || t.toLowerCase().startsWith(tagFilter + '/'));
      if (!hasTag) continue;
    }
    if (propKey) {
      const val = note.frontmatter[propKey];
      if (val === undefined) continue;
      if (propVal) {
        const serialized = Array.isArray(val) ? val.join(' ').toLowerCase() : String(val).toLowerCase();
        if (!serialized.includes(propVal)) continue;
      }
    }

    let score = 0;
    if (terms.length === 0) {
      score = 1;
    } else {
      const titleLower = note.title.toLowerCase();
      const pathLower = note.path.toLowerCase();
      const aliasLower = note.aliases.join(' ').toLowerCase();
      const tagsLower = note.tags.join(' ').toLowerCase();
      const headingsLower = note.headings.map((h) => h.text).join(' ').toLowerCase();
      const bodyLower = note.searchBodyLower;

      let matchedAll = true;
      for (const term of terms) {
        let termScore = 0;
        if (titleLower === term) termScore += 120;
        else if (titleLower.startsWith(term)) termScore += 80;
        else if (titleLower.includes(term)) termScore += 55;
        if (aliasLower.includes(term)) termScore += 45;
        if (pathLower.includes(term)) termScore += 25;
        const tagTerm = term.replace(/^#(?=.)/, '');
        if (tagsLower.includes(tagTerm)) termScore += 30;
        if (headingsLower.includes(term)) termScore += 25;
        if (bodyLower && bodyLower.includes(term)) termScore += 15;
        if (termScore === 0) { matchedAll = false; break; }
        score += termScore;
      }
      if (!matchedAll) continue;
    }
    scored.push({ score, note });
  }

  scored.sort((a, b) => b.score - a.score || b.note.mtimeMs - a.note.mtimeMs || comparePaths(a.note.path, b.note.path));
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify([
    vault.path, query, folderPrefix, tagFilter, propKey, propVal, limit, maxMatches,
    idx.truncatedScan, scored.map(({ score, note }) => [note.path, note.mtimeMs, idx.byPath.get(note.path).ctimeMs, note.size, note.bodyIndexed, score]),
  ])).digest('hex');
  return { key, scored, fingerprint };
}

// 42 KiB stays under the encrypted transport limit after Base64 encoding.
// A multiple of three keeps all but the last chunk free of Base64 padding.
const TRANSFER_BYTES = 42 * 1024;
async function readChunk(vault, target, params, attachment) {
  const chunkSize = params._smallChunks ? TRANSFER_BYTES : IMAGE_CHUNK_BYTES;
  const limit = attachment ? 64 * 1024 * 1024 : MAX_IMAGE_BYTES;
  const offset = params.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % chunkSize !== 0) {
    throw makeError('INVALID_OFFSET', '无效的文件分块位置。');
  }
  const canonical = safeRealpath(target.abs);
  if (!canonical || !isPathInsideRoot(vault.path, canonical)) {
    throw makeError('INVALID_IMAGE_PATH', '图片路径已变更，请重试。');
  }
  const file = await fsp.open(canonical, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const before = await file.stat();
    const revision = crypto.createHash('sha256')
      .update([target.rel, before.dev, before.ino, before.size, before.mtimeMs, before.ctimeMs].join('\0'))
      .digest('hex');
    if (!before.isFile() || !before.size || before.size > limit) {
      throw makeError(attachment ? 'INVALID_ATTACHMENT_FILE' : 'INVALID_IMAGE_FILE', attachment ? '文档为空或超过 64 MiB。' : '图片为空或超过 24 MiB。');
    }
    if (offset >= before.size || (offset && params.revision !== revision) || safeRealpath(target.abs) !== canonical) {
      throw makeError(attachment ? 'ATTACHMENT_CHANGED' : 'IMAGE_CHANGED', '图片在读取期间有变更，请重试。');
    }
    if (!offset && params.knownRevision === revision) return { unchanged: true };
    const bytes = Buffer.alloc(Math.min(chunkSize, before.size - offset));
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await file.read(bytes, read, bytes.length - read, offset + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    const after = await file.stat();
    if (read !== bytes.length || before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs || before.size !== after.size) {
      throw makeError(attachment ? 'ATTACHMENT_CHANGED' : 'IMAGE_CHANGED', '图片在读取期间有变更，请重试。');
    }
    return {
      mime: IMAGE_MIME.get(path.posix.extname(target.rel).toLowerCase()),
      size: before.size, offset,
      data: bytes.toString('base64'),
      revision,
      nextOffset: offset + read < before.size ? offset + read : null,
    };
  } finally {
    await file.close();
  }
}

const handlers = {
  async read_attachment_chunk(params) {
    const { vault } = resolveVault(params);
    const target = relativeAttachmentTarget(vault.path, params.path);
    return readChunk(vault, target, params, true);
  },
  async search_notes(params = {}) {
    const { vault } = resolveVault(params);
    const idx = await scanVaultIndex(vault.path, Boolean(params.refresh));
    const query = typeof params.query === 'string' ? params.query.trim() : '';
    const folderPrefix = typeof params.folder === 'string'
      ? params.folder.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').normalize('NFC').toLowerCase() : '';
    const tagFilter = typeof params.tag === 'string' ? params.tag.trim().replace(/^#+/, '').toLowerCase() : '';
    const propKey = typeof params.propertyKey === 'string' ? params.propertyKey.trim() : '';
    const propVal = params.propertyValue !== undefined ? String(params.propertyValue).trim().toLowerCase() : '';
    const limit = Math.trunc(Math.min(Math.max(Number(params.limit) || 15, 1), 50));
    const maxMatches = Math.trunc(Math.min(Math.max(Number(params.maxMatchesPerNote) || 8, 1), 20));
    const terms = query ? query.toLowerCase().split(/\s+/).filter(Boolean) : [];

    // A cursor still has to match the exact search and snapshot. Keep only one ranking per index.
    const key = JSON.stringify([query, folderPrefix, tagFilter, propKey, propVal, limit, maxMatches]);
    let ranking = rankings.get(idx);
    if (ranking?.key !== key) {
      ranking = rankNotes(idx, vault, { key, query, folderPrefix, tagFilter, propKey, propVal, limit, maxMatches, terms });
      rankings.set(idx, ranking);
    }
    const { scored, fingerprint } = ranking;
    const offset = searchPageOffset(params.cursor, fingerprint, limit);
    if (offset && offset >= scored.length) throw makeError('INVALID_CURSOR', '分页游标已超出搜索结果。');
    const results = scored.slice(offset, offset + limit).map(({ score, note }) => {
      const locations = bodyMatches(note, terms, maxMatches);
      return {
        path: note.path,
        title: note.title,
        folder: note.folder,
        tags: note.tags,
        aliases: note.aliases,
        frontmatter: note.frontmatter,
        headings: note.headings.slice(0, 8).map((h) => '#'.repeat(h.level) + ' ' + h.text),
        backlinkCount: (idx.backlinksMap.get(note.path) || []).length,
        outlinkCount: note.wikilinks.length + note.embeds.length,
        mtime: new Date(note.mtimeMs).toISOString(),
        score,
        snippet: locations.matches[0]?.context.trim() || note.excerpt,
        ...locations,
      };
    });
    const nextOffset = offset + results.length;

    return {
      vault: vaultRef(vault),
      totalMatches: scored.length,
      truncatedScan: idx.truncatedScan,
      partialBodyIndex: idx.notes.some((note) => !note.bodyIndexed),
      offset,
      nextCursor: nextOffset < scored.length ? Buffer.from(nextOffset + ':' + fingerprint).toString('base64url') : null,
      results,
    };
  },

  async read_note(params = {}) {
    const { vault, file: { stat }, meta, blockLink, ambiguousCandidates, note } = await loadNote(params);
    const scope = selectNoteRange(meta.body, { ...params, blockId: params.blockId ?? blockLink?.[2] });
    const selectedHeading = scope.type === 'heading' ? params.heading?.trim() || scope.path.at(-1) : null;
    const maxChars = Math.min(Math.max(Number(params.maxChars) || 40000, 500), 120000);
    const { content, truncated } = limitNoteContent(scope.content, maxChars);

    return {
      vault: vaultRef(vault),
      ...note,
      mtime: stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      bodyOffset: meta.rawBlock.length,
      selectedHeading,
      selectedHeadingPath: scope.type === 'heading' ? scope.path : undefined,
      selectedBlock: scope.type === 'block' ? scope.id : undefined,
      truncated,
      frontmatter: meta.frontmatter,
      headings: meta.headings,
      tasks: meta.tasks,
      ambiguousCandidates: ambiguousCandidates.length ? ambiguousCandidates : undefined,
      content,
    };
  },

  // Explicit paths can open before the vault index is ready. A warm index still
  // supplies link metadata in the same reply.
  async open_note_editor(params = {}) {
    const { vault, targetInfo, file, meta, blockLink, note, metadataPending } = await loadNote(params, params.deferMetadata === true);
    const reply = metadataPending ? { note, metadataPending } : { note };
    if (blockLink) selectNoteRange(meta.body, { blockId: blockLink[2] });
    if (file.stat.size > MAX_EDIT_NOTE_BYTES) {
      const body = meta?.body ?? parseFrontmatter(file.text).body;
      return { ...reply, source: null, preview: limitNoteContent(body, 25000).content };
    }
    return { ...reply, source: formatNoteSource(vault, targetInfo, file) };
  },

  // The full file text for the workbench editor, with the modification time that a later save must match.
  async read_note_source(params = {}) {
    const { vault } = resolveVault(params);
    const target = resolveSafeVaultTarget(vault.path, params.path, { requiredExt: '.md', mustExist: true });
    // The workbench checks open notes every few seconds: when the file still has the time and size it
    // already has, say so instead of sending the whole text again.
    if (Number.isFinite(params.knownMtimeMs)) {
      const current = await fsp.lstat(target.abs);
      if (current.isFile() && !current.isSymbolicLink() && current.mtimeMs === params.knownMtimeMs &&
          (params.knownRevision === undefined || fileRevision(current) === params.knownRevision) &&
          (params.knownSize === undefined || params.knownSize === current.size)) {
        return { vault: vaultRef(vault), path: target.rel, unchanged: true, mtimeMs: current.mtimeMs, size: current.size };
      }
    }
    const file = await readStrictUtf8File(target.abs, MAX_EDIT_NOTE_BYTES);
    return formatNoteSource(vault, target, file);
  },

  async read_note_image(params = {}) {
    const { vault } = resolveVault(params);
    const note = resolveSafeVaultTarget(vault.path, params.path, { requiredExt: '.md', mustExist: true });
    const offset = params.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset % (params._smallChunks ? TRANSFER_BYTES : IMAGE_CHUNK_BYTES) !== 0) {
      throw makeError('INVALID_IMAGE_OFFSET', '无效的图片读取位置。');
    }
    const target = await resolveImage(vault, note, params.reference, params.wiki === true, !offset && params.refresh === true);
    return readChunk(vault, target, params, false);
  },

  // Which vault files [[wiki links]] point to, for the workbench editor.
  async resolve_links(params = {}) {
    const { vault } = resolveVault(params);
    const from = typeof params.from === 'string' && params.from ? normalizeRelPath(params.from, '.md') : '';
    const folder = from.includes('/') ? from.slice(0, from.lastIndexOf('/')) : '';
    const targets = (Array.isArray(params.targets) ? params.targets : []).filter((target) => typeof target === 'string').slice(0, 40);
    const idx = params.markdown ? null : await scanVaultIndex(vault.path);
    return {
      vault: vaultRef(vault),
      links: targets.map((target) => {
        const reference = target.slice(0, 4096);
        if (params.markdown) return { target, ...resolveMarkdownFileLink(vault.path, reference, folder) };
        const { note, ambiguous } = idx.resolveLinkTarget(reference, folder);
        const attachment = (!note || path.posix.extname(reference)) && resolveAttachmentLink(idx, reference, folder);
        if (attachment && (attachment.path || !note)) return { target, ...attachment };
        return { target, path: note ? note.path : null, ambiguous: ambiguous.length > 1 };
      }),
    };
  },

  async list_tags(params = {}) {
    const { vault } = resolveVault(params);
    const idx = await scanVaultIndex(vault.path, Boolean(params.refresh));
    const prefix = typeof params.prefix === 'string' ? params.prefix.trim().replace(/^#+/, '') : '';
    const prefixLower = prefix.toLowerCase();
    const limit = Math.trunc(Math.min(Math.max(Number(params.limit) || 50, 1), 200));

    const map = new Map();
    for (const note of idx.notes) {
      for (const tag of note.tags) {
        if (prefixLower) {
          const lower = tag.toLowerCase();
          if (lower !== prefixLower && !lower.startsWith(prefixLower + '/')) continue;
        }
        if (!map.has(tag)) map.set(tag, []);
        map.get(tag).push(note.path);
      }
    }
    // Counts come from Obsidian's metadata cache when available (covers files past the scan limit
    // and matches how Obsidian groups tags); sample notes still come from the local index.
    const cliTags = await withObsidianCli(vault, (session) => session.tags());
    let rows;
    if (cliTags.ok) {
      const samplesByLower = new Map();
      for (const [tag, paths] of map) {
        const lower = tag.toLowerCase();
        samplesByLower.set(lower, (samplesByLower.get(lower) || []).concat(paths));
      }
      rows = cliTags.value
        .filter(({ tag }) => {
          if (!prefixLower) return true;
          const lower = tag.toLowerCase();
          return lower === prefixLower || lower.startsWith(prefixLower + '/');
        })
        .map(({ tag, count }) => [tag, count, samplesByLower.get(tag.toLowerCase()) || []]);
    } else {
      rows = Array.from(map.entries()).map(([tag, paths]) => [tag, paths.length, paths]);
    }
    const sorted = rows.sort((a, b) => b[1] - a[1] || comparePaths(a[0], b[0]));
    const tags = sorted.slice(0, limit).map(([tag, count, paths]) => ({
      tag,
      count,
      sampleNotes: paths.slice(0, 5),
    }));
    return {
      vault: vaultRef(vault),
      prefix,
      totalTags: sorted.length,
      truncated: sorted.length > limit,
      truncatedScan: cliTags.ok ? false : idx.truncatedScan,
      tagSource: cliTags.ok ? 'obsidian-cli' : 'filesystem',
      cliFallbackReason: cliTags.ok ? undefined : cliTags.reason,
      tags,
    };
  },

  async graph_links(params = {}) {
    const { vault } = resolveVault(params);
    const idx = await scanVaultIndex(vault.path, Boolean(params.refresh));
    const mode = params.mode || 'note';
    const limit = Math.min(Math.max(Number(params.limit) || 25, 1), 100);

    if (mode === 'tags') {
      throw makeError('USE_LIST_TAGS', '全库标签统计已独立为 list_tags 工具，请改用 list_tags。');
    }
    if (!['note', 'hubs', 'orphans'].includes(mode)) {
      throw makeError('INVALID_GRAPH_MODE', '不支持的图谱模式 "' + mode + '"（可选 note / hubs / orphans）。');
    }

    if (mode === 'orphans') {
      const orphans = idx.notes
        .filter((n) => n.wikilinks.length === 0 && n.embeds.length === 0 && (idx.backlinksMap.get(n.path) || []).length === 0)
        .slice(0, limit)
        .map((n) => ({ path: n.path, title: n.title, folder: n.folder, mtime: new Date(n.mtimeMs).toISOString() }));
      return { vault: vaultRef(vault), mode, count: orphans.length, orphans };
    }

    if (mode === 'hubs') {
      const hubs = idx.notes
        .map((n) => {
          const backlinks = (idx.backlinksMap.get(n.path) || []).length;
          const outlinks = n.wikilinks.length + n.embeds.length;
          return { path: n.path, title: n.title, backlinks, outlinks, degree: backlinks + outlinks, tags: n.tags };
        })
        .sort((a, b) => b.degree - a.degree)
        .slice(0, limit);
      return { vault: vaultRef(vault), mode, hubs };
    }

    let note = null;
    if (typeof params.path === 'string' && params.path.trim()) {
      const clean = normalizeRelPath(params.path, '.md').normalize('NFC').toLowerCase();
      note = idx.byRelLower.get(clean) || null;
    } else if (typeof params.title === 'string' && params.title.trim()) {
      const resolved = idx.resolveLinkTarget(params.title);
      if (resolved.ambiguous.length > 1) {
        throw makeError('AMBIGUOUS_NOTE_TITLE', '存在多篇同名笔记 "' + params.title + '"，请传入精确 path: ' + resolved.ambiguous.join(', '));
      }
      note = resolved.note;
    } else {
      throw makeError('MISSING_NOTE_TARGET', '查询单篇笔记图谱关系时请提供 path 或 title；或将 mode 设为 "hubs" / "orphans"。');
    }
    if (!note) {
      throw makeError('NOTE_NOT_FOUND', '未找到目标笔记。');
    }

    let backlinks = idx.backlinksMap.get(note.path) || [];
    let outlinks = [...note.wikilinks.map((w) => ({ ...w, embed: false })), ...note.embeds.map((e) => ({ ...e, embed: true }))].map((wl) => {
      const { note: rNote, ambiguous } = idx.resolveLinkTarget(wl.target, note.folder);
      return {
        target: wl.target,
        embed: wl.embed,
        resolvedPath: rNote ? rNote.path : null,
        exists: Boolean(rNote),
        ambiguousPaths: ambiguous.length > 1 ? ambiguous : undefined,
        heading: wl.heading,
        alias: wl.alias,
      };
    });

    // Obsidian's own link resolution is authoritative when the app can answer.
    const cliLinks = await withObsidianCli(vault, async (session) => ({
      backlinks: await session.backlinks(note.path),
      links: await session.links(note.path),
    }));
    let linkSource = 'filesystem';
    if (cliLinks.ok) {
      linkSource = 'obsidian-cli';
      const indexed = new Map(backlinks.map((b) => [b.path, b]));
      backlinks = cliLinks.value.backlinks.map((p) => indexed.get(p) || {
        path: p,
        title: path.posix.basename(p).replace(/\.md$/i, ''),
      });
      const unresolved = new Set(cliLinks.value.links.unresolved.map((name) => name.toLowerCase()));
      const resolved = cliLinks.value.links.resolved;
      outlinks = outlinks.map((o) => {
        const key = String(o.target || '').trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
        if (unresolved.has(key)) return { ...o, resolvedPath: null, exists: false, ambiguousPaths: undefined };
        const matches = resolved.filter((p) => {
          const lower = p.toLowerCase();
          const stem = lower.replace(/\.md$/, '');
          return lower === key || stem === key || stem.endsWith('/' + key) || lower.endsWith('/' + key);
        });
        if (matches.length === 1) return { ...o, resolvedPath: matches[0], exists: true, ambiguousPaths: undefined };
        return o;
      });
    }

    const linkedSet = new Set([note.path, ...backlinks.map((b) => b.path), ...outlinks.map((o) => o.resolvedPath).filter(Boolean)]);
    const titleLower = note.title.toLowerCase();
    const unlinkedMentions = [];
    if (titleLower.length >= 2) {
      for (const candidate of idx.notes) {
        if (linkedSet.has(candidate.path) || !candidate.searchBodyLower) continue;
        const pos = candidate.searchBodyLower.indexOf(titleLower);
        if (pos !== -1 && candidate.searchBody) {
          const start = Math.max(0, pos - 40);
          const end = Math.min(candidate.searchBody.length, pos + 100);
          unlinkedMentions.push({
            path: candidate.path,
            title: candidate.title,
            context: candidate.searchBody.slice(start, end).replace(/\s+/g, ' ').trim(),
          });
          if (unlinkedMentions.length >= 15) break;
        }
      }
    }

    const twoHopMap = new Map();
    for (const o of outlinks) {
      if (!o.resolvedPath) continue;
      const mid = idx.byRelLower.get(o.resolvedPath.normalize('NFC').toLowerCase());
      if (!mid) continue;
      for (const wl2 of [...mid.wikilinks, ...mid.embeds]) {
        const { note: hop2 } = idx.resolveLinkTarget(wl2.target, mid.folder);
        if (hop2 && !linkedSet.has(hop2.path)) {
          twoHopMap.set(hop2.path, { path: hop2.path, title: hop2.title, via: mid.title });
        }
      }
    }

    return {
      vault: vaultRef(vault),
      note: { path: note.path, title: note.title, tags: note.tags },
      linkSource,
      cliFallbackReason: cliLinks.ok ? undefined : cliLinks.reason,
      outlinks,
      backlinks,
      unlinkedMentions,
      relatedTwoHop: Array.from(twoHopMap.values()).slice(0, 15),
    };
  },
};

module.exports = handlers;
