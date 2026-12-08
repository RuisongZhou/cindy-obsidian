const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { makeError } = require('./errors.cjs');
const { isPathInsideRoot, resolveSafeVaultTarget } = require('./paths.cjs');

const POWERPOINT_EXTENSIONS = new Set(['.ppt', '.pptx', '.pps', '.ppsx']);
const LAUNCHER_EXTENSIONS = new Set([
  '.app', '.appref-ms', '.appx', '.appxbundle', '.bat', '.cmd', '.com', '.command', '.cpl', '.desktop',
  '.exe', '.hta', '.inetloc', '.jar', '.js', '.jse', '.lnk', '.msi', '.msix', '.msixbundle', '.msp',
  '.pif', '.pkg', '.ps1', '.py', '.reg', '.scf', '.scr', '.sh', '.url', '.vb', '.vbe', '.vbs',
  '.webloc', '.workflow', '.wsf', '.wsh',
]);

function relativeAttachmentTarget(vaultPath, relative) {
  const target = resolveSafeVaultTarget(vaultPath, relative, { requiredExt: null, mustExist: true });
  if (LAUNCHER_EXTENSIONS.has(path.extname(target.rel).toLowerCase()) ||
      (process.platform !== 'win32' && (fs.lstatSync(target.abs).mode & 0o111))) {
    throw makeError('ATTACHMENT_LAUNCHER', '工作台无法打开可执行文件或系统快捷方式。');
  }
  return target;
}

function resolveAttachmentLink(index, target, folder) {
  const { posix } = path;
  const reference = target.trim();
  if (!reference) return null;
  const ext = posix.extname(reference).toLowerCase();
  if (ext === '.md') return null;
  const missing = { attachment: true, path: null, ambiguous: false };
  if (/^[a-z][a-z\d+.-]*:|^\/\/|[\\\0]/i.test(reference)) return missing;

  const fold = (value) => value.normalize('NFC').toLowerCase();
  const noteRelative = posix.join(folder, reference);
  const vaultRelative = reference.replace(/^\//, '');
  const candidates = reference.startsWith('/') ? [vaultRelative]
    : /^\.{1,2}\//.test(reference) ? [noteRelative]
      : reference.includes('/') ? [vaultRelative, noteRelative] : [noteRelative, vaultRelative];
  const files = [...index.otherFiles, ...index.canvases, ...index.bases];
  for (const candidate of new Set(candidates.map((value) => posix.normalize(value)))) {
    const key = fold(candidate);
    const matches = files.filter((file) => fold(file.path) === key);
    if (matches.length) {
      const exact = matches.find((file) => file.path === candidate);
      return { ...missing, path: exact?.path ?? (matches.length === 1 ? matches[0].path : null), ambiguous: !exact && matches.length > 1 };
    }
  }

  if (reference.startsWith('/') || /^\.{1,2}\//.test(reference)) return ext ? missing : null;
  const suffix = '/' + fold(posix.normalize(reference));
  const matches = files.filter((file) => ('/' + fold(file.path)).endsWith(suffix));
  if (matches.length > 1) return { ...missing, ambiguous: true };
  if (matches.length === 1 && !index.truncatedScan) return { ...missing, path: matches[0].path };
  return ext ? missing : null;
}

function resolveMarkdownFileLink(vaultPath, href, folder) {
  const { posix } = path;
  let candidates;
  if (/^file:\/\//i.test(href)) {
    const url = new URL(href);
    if (url.hostname) throw makeError('PATH_OUTSIDE_VAULT', '文件链接必须指向当前知识库。');
    const absolute = fileURLToPath(url);
    if (!isPathInsideRoot(vaultPath, absolute)) throw makeError('PATH_OUTSIDE_VAULT', '文件链接必须指向当前知识库。');
    candidates = [path.relative(vaultPath, absolute)];
  } else {
    const reference = decodeURIComponent(href.split(/[?#]/, 1)[0]);
    if (!reference || /^[a-z][a-z\d+.-]*:|^\/\/|[\\\0]/i.test(reference)) {
      throw makeError('INVALID_PATH', '文件链接必须指向当前知识库。');
    }
    const noteRelative = posix.join(folder, reference);
    const vaultRelative = reference.replace(/^\//, '');
    candidates = reference.startsWith('/') ? [vaultRelative]
      : /^\.{1,2}\//.test(reference) ? [noteRelative] : [vaultRelative, noteRelative];
  }
  let failure;
  for (const candidate of new Set(candidates)) {
    try {
      const { rel } = resolveSafeVaultTarget(vaultPath, candidate, { requiredExt: null, mustExist: true });
      return { path: rel, attachment: path.extname(rel).toLowerCase() !== '.md' };
    } catch (error) {
      if (error.code !== 'NOTE_NOT_FOUND') throw error;
      failure = error;
    }
  }
  throw failure;
}

module.exports = { POWERPOINT_EXTENSIONS, relativeAttachmentTarget, resolveAttachmentLink, resolveMarkdownFileLink };
