// Adding a local Markdown file to a vault and opening files with the default app.

const fsp = require('node:fs/promises');
const path = require('node:path');
const { settingsInboxFolder } = require('../lib/companion.cjs');
const { MARKDOWN_FILE_EXTS, MAX_READ_FILE_BYTES } = require('../lib/constants.cjs');
const { makeError } = require('../lib/errors.cjs');
const { safeFileStem } = require('../lib/note-names.cjs');
const { foldPath, isPathInsideRoot, safeRealpath } = require('../lib/paths.cjs');
const { openWithDefaultApp } = require('../lib/system.cjs');
const { readStrictUtf8File } = require('../lib/vault-files.cjs');
const { discoverVaults, resolveVault } = require('../lib/vaults.cjs');
const notesWrite = require('./notes-write.cjs');

async function inspectExternalMarkdown(params) {
  const file = params.file;
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')) {
    throw makeError('INVALID_PATH', '请提供本机 Markdown 文件的绝对路径。');
  }
  if (!MARKDOWN_FILE_EXTS.has(path.extname(file).toLowerCase())) {
    throw makeError('UNSUPPORTED_FILE_EXTENSION', '只支持添加 .md 或 .markdown 文件。');
  }
  const stat = await fsp.lstat(file).catch(() => null);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) throw makeError('NOT_REGULAR_FILE', '找不到这个 Markdown 文件。');
  if (stat.size > MAX_READ_FILE_BYTES) throw makeError('FILE_TOO_LARGE', '文件超过 8 MB，无法添加到知识库。');
  const real = safeRealpath(file) || file;
  const settings = params.settings || {};
  const vaults = discoverVaults(settings).filter((vault) => vault.exists);
  const container = vaults.find((vault) => isPathInsideRoot(foldPath(vault.path), foldPath(real)));
  let defaultVault = null;
  try {
    defaultVault = resolveVault({ settings }).vault.id;
  } catch {
    // The dialog asks the user to choose a vault.
  }
  return {
    name: path.basename(file),
    stem: safeFileStem(path.basename(file), 'Note'),
    size: stat.size,
    insideVault: container ? { id: container.id, name: container.name } : null,
    vaults: vaults.map((vault) => ({ id: vault.id, name: vault.name })),
    defaultVault,
    inboxFolder: settingsInboxFolder(settings),
  };
}

const handlers = {
  async inspect_markdown_file(params = {}) {
    return inspectExternalMarkdown(params);
  },

  async import_markdown_file(params = {}) {
    const info = await inspectExternalMarkdown(params);
    if (info.insideVault) throw makeError('ALREADY_IN_VAULT', '这个文件已在知识库「' + info.insideVault.name + '」中。');
    const { text } = await readStrictUtf8File(params.file);
    return notesWrite.capture_note({
      vault: params.vault,
      settings: params.settings,
      folder: params.folder ?? '',
      title: typeof params.name === 'string' && params.name.trim() ? params.name : info.stem,
      fallbackTitle: info.stem,
      content: text,
      idempotencyKey: params.idempotencyKey,
    });
  },

  async open_with_default_app(params = {}) {
    await inspectExternalMarkdown(params);
    await openWithDefaultApp(params.file);
    return { opened: true };
  },
};

module.exports = handlers;
