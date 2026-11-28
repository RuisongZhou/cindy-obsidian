// Folder listing and paginated body search over the vault.

const fsp = require('node:fs/promises');
const path = require('node:path');
const { MAX_INDEX_FILES, MAX_LIST_ENTRIES, MAX_SCAN_MS, SKIP_DIRS } = require('./constants.cjs');
const { makeError } = require('./errors.cjs');
const { comparePaths, isPathInsideRoot, safeRealpath } = require('./paths.cjs');

async function listVaultDirectory(vaultPath, folder, depth, extension) {
  let root = vaultPath;
  for (const segment of folder ? folder.split('/') : []) {
    root = path.join(root, segment);
    const stat = await fsp.lstat(root).catch(() => null);
    if (!stat?.isDirectory() || stat.isSymbolicLink() || !isPathInsideRoot(vaultPath, safeRealpath(root) || vaultPath)) {
      throw makeError('FOLDER_NOT_FOUND', '无法列出目录，请检查相对路径以及访问权限。');
    }
  }
  const entries = [];
  const warnings = [];
  const startedAt = Date.now();
  let visits = 0;
  let truncated = false;
  async function walk(directory, prefix, remaining) {
    let children;
    try {
      const real = safeRealpath(directory);
      if (!real || !isPathInsideRoot(vaultPath, real, directory === vaultPath)) throw new Error('Invalid directory');
      children = await fsp.readdir(real, { withFileTypes: true });
    } catch {
      if (directory === root) throw makeError('FOLDER_UNREADABLE', '无法读取所选目录。');
      warnings.push(prefix);
      return;
    }
    children.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || comparePaths(a.name, b.name));
    for (const child of children) {
      if (++visits > MAX_INDEX_FILES || Date.now() - startedAt > MAX_SCAN_MS) {
        truncated = true;
        return;
      }
      if (child.name.startsWith('.') || SKIP_DIRS.has(child.name) || child.isSymbolicLink()) continue;
      const file = path.join(directory, child.name);
      const stat = await fsp.lstat(file).catch(() => null);
      if (!stat || stat.isSymbolicLink() || !isPathInsideRoot(vaultPath, safeRealpath(file) || vaultPath)) continue;
      const isDirectory = stat.isDirectory();
      if (!isDirectory && (!stat.isFile() || (extension && path.extname(child.name).toLowerCase() !== extension))) continue;
      if (entries.length >= MAX_LIST_ENTRIES) {
        truncated = true;
        return;
      }
      const rel = prefix ? prefix + '/' + child.name : child.name;
      entries.push(isDirectory
        ? { path: rel, name: child.name, type: 'directory' }
        : { path: rel, name: child.name, type: 'file', size: stat.size, mtime: new Date(stat.mtimeMs).toISOString() });
      if (isDirectory && remaining > 1) await walk(file, rel, remaining - 1);
      if (truncated) return;
    }
  }
  await walk(root, folder, depth);
  return { entries, truncated: truncated || warnings.length > 0, unreadableFolders: warnings };
}

function searchPageOffset(cursor, fingerprint, limit) {
  if (cursor === undefined) return 0;
  if (typeof cursor !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(cursor)) {
    throw makeError('INVALID_CURSOR', '分页游标无效，请重新搜索。');
  }
  const match = /^(\d+):([0-9a-f]{64})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  const offset = Number(match?.[1]);
  if (!match || !Number.isSafeInteger(offset) || offset < limit || offset % limit !== 0) {
    throw makeError('INVALID_CURSOR', '分页游标无效，请重新搜索。');
  }
  if (match[2] !== fingerprint) {
    throw makeError('STALE_CURSOR', '查询条件或搜索结果已改变，请从第一页重新搜索。');
  }
  return offset;
}

function bodyMatches(note, terms, maxMatches) {
  const body = note.searchBody;
  const folded = note.searchBodyLower;
  if (!folded || !terms.length) return { matches: [], matchesTruncated: false };
  const needles = [...new Set(terms)].map((term) => ({ term, index: folded.indexOf(term) })).filter((hit) => hit.index >= 0);
  if (!needles.length) return { matches: [], matchesTruncated: false };

  // Lowercasing can expand a character (for example İ → i + combining dot).
  let offsets;
  if (body.length !== folded.length) {
    offsets = new Uint32Array(folded.length + 1);
    let original = 0;
    let normalized = 0;
    for (const character of body) {
      const width = character.toLowerCase().length;
      offsets.fill(original, normalized, normalized + width);
      original += character.length;
      normalized += width;
      offsets[normalized] = original;
    }
  }
  const matches = [];
  let line = 1;
  let lineStart = 0;
  let newline = body.indexOf('\n');
  while (needles.length && matches.length < maxMatches) {
    needles.sort((a, b) => a.index - b.index || b.term.length - a.term.length);
    const hit = needles[0];
    const endIndex = hit.index + hit.term.length;
    const start = offsets ? offsets[hit.index] : hit.index;
    let end = offsets ? offsets[endIndex] : endIndex;
    if (offsets && end === offsets[endIndex - 1]) end += body.codePointAt(end) > 0xffff ? 2 : 1;
    while (newline >= 0 && newline < start) {
      line++;
      lineStart = newline + 1;
      newline = body.indexOf('\n', lineStart);
    }
    const contextStart = Math.max(lineStart, start - 50);
    const contextEnd = Math.min(newline < 0 ? body.length : newline, end + 60);
    if (matches.at(-1)?.start !== start || matches.at(-1)?.end !== end) {
      matches.push({ start, end, line, column: start - lineStart + 1, text: body.slice(start, end), context: body.slice(contextStart, contextEnd).replace(/\r$/, ''), contextStart });
    }
    hit.index = folded.indexOf(hit.term, endIndex);
    if (hit.index < 0) needles.shift();
  }
  return { matches, matchesTruncated: needles.length > 0 };
}

module.exports = { listVaultDirectory, searchPageOffset, bodyMatches };
