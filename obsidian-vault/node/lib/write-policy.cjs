// Per-vault write rules (read-only or limited folders) and the check every write goes through.

const path = require('node:path');
const { makeError } = require('./errors.cjs');
const { isPathInsideRoot, relativeFolder, safeRealpath } = require('./paths.cjs');

function normalizeWritePolicy(policy) {
  if (!policy || typeof policy !== 'object' || typeof policy.readOnly !== 'boolean' ||
      (policy.writeFolders !== null && (!Array.isArray(policy.writeFolders) || policy.writeFolders.length > 32 ||
        policy.writeFolders.some((folder) => typeof folder !== 'string' || folder.length > 240 || !folder.trim())))) {
    throw makeError('INVALID_WRITE_POLICY', '写入规则无效。');
  }
  const writeFolders = policy.writeFolders === null ? null : [...new Set(policy.writeFolders.map(relativeFolder))];
  if (writeFolders?.some((folder) => !folder)) {
    throw makeError('INVALID_WRITE_POLICY', '写入范围必须是库内子目录。要允许写入全库，请明确选择全库。');
  }
  return { readOnly: policy.readOnly, writeFolders };
}

function vaultWritePolicy(vault, settings) {
  const policies = settings?.vault_write_policies;
  if (policies === undefined) return { readOnly: false, writeFolders: null };
  if (!policies || typeof policies !== 'object' || Array.isArray(policies)) {
    throw makeError('INVALID_WRITE_POLICY', '无法读取知识库写入规则。');
  }
  return Object.hasOwn(policies, vault.path)
    ? normalizeWritePolicy(policies[vault.path])
    : { readOnly: false, writeFolders: null };
}

function assertVaultWritable(vault, target, settings) {
  // Apply overlapping vault rules too, so selecting a parent or child vault cannot bypass a saved restriction.
  vaultWritePolicy(vault, settings);
  const insensitive = process.platform === 'darwin' || process.platform === 'win32';
  const folded = (value) => insensitive ? value.normalize('NFC').toLowerCase() : value;
  const actual = safeRealpath(target.abs) || target.abs;
  for (const [root, rawPolicy] of Object.entries(settings?.vault_write_policies ?? {})) {
    if (!isPathInsideRoot(folded(root), folded(actual))) continue;
    const policy = normalizeWritePolicy(rawPolicy);
    if (policy.readOnly) throw makeError('VAULT_READ_ONLY', '该知识库已设为只读。');
    const relative = actual.split(path.sep).slice(root.split(path.sep).length - (root.endsWith(path.sep) ? 1 : 0)).join('/');
    if (policy.writeFolders && !policy.writeFolders.some((folder) => relative.startsWith(folder + '/'))) {
      throw makeError('WRITE_OUTSIDE_ALLOWED_FOLDERS', '「' + target.rel + '」不在允许写入的目录中。');
    }
  }
}

module.exports = { normalizeWritePolicy, vaultWritePolicy, assertVaultWritable };
