// Strict UTF-8 reads and atomic, conflict-checked writes inside a vault.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { TextDecoder } = require('node:util');
const { MAX_READ_FILE_BYTES } = require('./constants.cjs');
const { makeError } = require('./errors.cjs');
const { isPathInsideRoot, resolveSafeVaultTarget, safeRealpath } = require('./paths.cjs');

const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

async function ensureSafeParentDirs(vaultRealPath, segments) {
  let cur = vaultRealPath;
  for (let i = 0; i < segments.length - 1; i++) {
    cur = path.join(cur, segments[i]);
    try {
      const lst = await fsp.lstat(cur);
      if (lst.isSymbolicLink()) {
        throw makeError('SYMLINK_FORBIDDEN', '安全限制：父目录包含符号链接。');
      }
      if (!lst.isDirectory()) {
        throw makeError('INVALID_PATH', '目标父路径已存在且不是目录。');
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        await fsp.mkdir(cur);
      } else {
        throw err;
      }
    }
    const real = safeRealpath(cur);
    if (!real || !isPathInsideRoot(vaultRealPath, real, false)) {
      throw makeError('PATH_OUTSIDE_VAULT', '安全限制：父目录真实路径越出知识库边界。');
    }
  }
}

async function readStrictUtf8File(absPath, maxBytes = MAX_READ_FILE_BYTES) {
  const lst = await fsp.lstat(absPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw makeError('NOT_REGULAR_FILE', '拒绝读取非常规文件或符号链接。');
  }
  if (lst.size > maxBytes) {
    throw makeError('FILE_TOO_LARGE', '文件体积超过安全读取上限 (' + lst.size + ' bytes)。');
  }
  const buf = await fsp.readFile(absPath);
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  let text;
  try {
    text = strictUtf8Decoder.decode(hasBom ? buf.subarray(3) : buf);
  } catch {
    throw makeError('INVALID_UTF8', '文件不是有效的 UTF-8 文本，为防止损坏已拒绝读写。');
  }
  return { text, hasBom, stat: lst };
}

async function atomicWriteUtf8File(vaultRealPath, targetInfo, contentStr, options = {}) {
  const { createOnly = false, expectedMtimeMs = null, preserveBom = false } = options;
  await ensureSafeParentDirs(vaultRealPath, targetInfo.segments);

  const rechecked = resolveSafeVaultTarget(vaultRealPath, targetInfo.rel, {
    requiredExt: path.posix.extname(targetInfo.rel),
    allowProtectedRoot: targetInfo.segments[0] === '.trash' ? '.trash' : null,
  });

  let origMode = 0o644;
  if (createOnly && rechecked.exists) {
    throw makeError('NOTE_ALREADY_EXISTS', '文件 "' + targetInfo.rel + '" 已存在，拒绝覆盖。');
  }
  if (rechecked.exists) {
    const curStat = await fsp.lstat(rechecked.abs);
    if (curStat.isSymbolicLink() || !curStat.isFile()) {
      throw makeError('NOT_REGULAR_FILE', '目标不是普通文件，拒绝写入。');
    }
    origMode = curStat.mode & 0o777;
    if (expectedMtimeMs !== null && Math.abs(curStat.mtimeMs - expectedMtimeMs) > 1) {
      throw makeError('WRITE_CONFLICT', '文件在读取后已被外部修改，请重新读取后再写入以免丢失修改。');
    }
  }

  const outBytes = Buffer.from((preserveBom ? '\uFEFF' : '') + contentStr, 'utf8');
  if (createOnly) {
    const fh = await fsp.open(rechecked.abs, 'wx', origMode);
    try {
      await fh.writeFile(outBytes);
      await fh.sync();
    } finally {
      await fh.close();
    }
    return outBytes.length;
  }

  const dir = path.dirname(rechecked.abs);
  const tmpName = '.cindy-tmp-' + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, tmpName);
  let fh = null;
  try {
    fh = await fsp.open(tmpPath, 'wx', origMode);
    await fh.writeFile(outBytes);
    await fh.sync();
    await fh.close();
    fh = null;

    if (expectedMtimeMs !== null && fs.existsSync(rechecked.abs)) {
      const latestStat = await fsp.lstat(rechecked.abs);
      if (latestStat.isSymbolicLink()) throw makeError('SYMLINK_FORBIDDEN', '目标被替换为符号链接，终止写入。');
      if (Math.abs(latestStat.mtimeMs - expectedMtimeMs) > 1) {
        throw makeError('WRITE_CONFLICT', '写入提交前检测到外部并发修改，已中止覆盖。');
      }
    }
    await fsp.rename(tmpPath, rechecked.abs);
    return outBytes.length;
  } catch (err) {
    if (fh) { try { await fh.close(); } catch {} }
    try { await fsp.unlink(tmpPath); } catch {}
    throw err;
  }
}

module.exports = { ensureSafeParentDirs, readStrictUtf8File, atomicWriteUtf8File };
