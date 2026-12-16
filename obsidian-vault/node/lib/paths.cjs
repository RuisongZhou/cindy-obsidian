// Vault-relative path rules: normalisation, case folding and the symlink-safe target resolver.

const fs = require('node:fs');
const path = require('node:path');
const { PROTECTED_ROOT_DIRS, SKIP_DIRS } = require('./constants.cjs');
const { makeError } = require('./errors.cjs');

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(targetPath) : fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function isPathInsideRoot(rootReal, candidateReal, allowEqual = false) {
  const rel = path.relative(rootReal, candidateReal);
  if (rel === '') return allowEqual;
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return false;
  return true;
}

function foldPath(value) {
  const normalized = String(value).normalize('NFC');
  return process.platform === 'darwin' || process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function comparePaths(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeRelPath(rel, requiredExt = '.md') {
  if (typeof rel !== 'string' || !rel.trim()) {
    throw makeError('INVALID_PATH', '文件路径不能为空。');
  }
  if (rel.includes('\0')) {
    throw makeError('INVALID_PATH', '文件路径包含非法空字节。');
  }
  let clean = rel.trim().replace(/\\/g, '/');
  if (clean.startsWith('[[') && clean.endsWith(']]')) {
    clean = clean.slice(2, -2).split('|')[0].split('#')[0].trim();
  }
  if (/^(?:\/?[a-z]:|\/\/)/i.test(clean)) {
    throw makeError('INVALID_PATH', '请使用库内相对路径。');
  }
  clean = clean.replace(/^\//, '');
  if (!clean || clean === '.' || clean === '..') {
    throw makeError('INVALID_PATH', '无效的笔记相对路径。');
  }
  const ext = path.posix.extname(clean).toLowerCase();
  if (!ext && requiredExt) {
    clean += requiredExt;
  } else if (requiredExt && ext !== requiredExt.toLowerCase()) {
    throw makeError(
      'UNSUPPORTED_FILE_EXTENSION',
      '文件后缀不匹配：该操作仅允许 "' + requiredExt + '" 文件，收到 "' + (ext || '无后缀') + '"（' + clean + '）。'
    );
  }
  return clean;
}

function resolveSafeVaultTarget(vaultRealPath, relInput, options = {}) {
  const {
    requiredExt = '.md',
    allowProtectedRoot = null,
    mustExist = false,
  } = options;

  const normalized = normalizeRelPath(relInput, requiredExt);
  const absCandidate = path.resolve(vaultRealPath, normalized);
  const relLexical = path.relative(vaultRealPath, absCandidate);
  if (!relLexical || relLexical === '..' || relLexical.startsWith('..' + path.sep) || path.isAbsolute(relLexical)) {
    throw makeError('PATH_OUTSIDE_VAULT', '路径越界：只允许访问当前 Obsidian 知识库内部的文件。');
  }

  const segments = relLexical.split(path.sep);
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw makeError('INVALID_PATH', '路径包含非法目录段。');
  }
  const topSeg = segments[0];
  if (PROTECTED_ROOT_DIRS.has(foldPath(topSeg)) && topSeg !== allowProtectedRoot) {
    throw makeError('PROTECTED_PATH', '安全限制：不允许直接访问受保护目录 "' + topSeg + '"。');
  }

  let cur = vaultRealPath;
  let exists = true;
  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]);
    let lst;
    try {
      lst = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        exists = false;
        break;
      }
      throw makeError('FS_STAT_ERROR', '无法检查路径状态: ' + normalized);
    }
    if (lst.isSymbolicLink()) {
      throw makeError('SYMLINK_FORBIDDEN', '安全限制：拒绝跟随知识库内的符号链接 "' + segments.slice(0, i + 1).join('/') + '"。');
    }
    const curReal = safeRealpath(cur);
    if (!curReal || !isPathInsideRoot(vaultRealPath, curReal, false)) {
      throw makeError('PATH_OUTSIDE_VAULT', '安全限制：真实路径越出当前 Obsidian 知识库边界。');
    }
    if (i < segments.length - 1 && !lst.isDirectory()) {
      throw makeError('INVALID_PATH', '路径中间段不是文件夹: ' + segments.slice(0, i + 1).join('/'));
    }
    if (i === segments.length - 1) {
      if (!lst.isFile()) {
        throw makeError('NOT_REGULAR_FILE', '目标路径不是普通文件: ' + normalized);
      }
    }
  }

  if (mustExist && !exists) {
    throw makeError('NOTE_NOT_FOUND', '未找到文件 "' + segments.join('/') + '"。');
  }

  return {
    abs: absCandidate,
    rel: segments.join('/'),
    exists,
    segments,
  };
}

function relativeFolder(input = '') {
  const normalized = typeof input === 'string' ? input.replace(/\\/g, '/') : null;
  if (normalized === '' || normalized === '.') return '';
  if (normalized === null || /^(?:\/|[A-Za-z]:)|\0/.test(normalized)) {
    throw makeError('INVALID_FOLDER', '请输入知识库内的相对目录。');
  }
  const parts = normalized.replace(/\/+$/, '').split('/');
  if (parts.some((part) => !part || part.startsWith('.') || SKIP_DIRS.has(part))) {
    throw makeError('INVALID_FOLDER', '目录路径包含隐藏目录、受保护目录或非法路径段。');
  }
  return parts.join('/');
}

module.exports = {
  safeRealpath,
  isPathInsideRoot,
  foldPath,
  comparePaths,
  normalizeRelPath,
  resolveSafeVaultTarget,
  relativeFolder,
};
