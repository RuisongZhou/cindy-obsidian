// Which registered vaults other computers on the account may use. This is the only implementation of
// "this computer only": the sidebar's device channel and calls from conversations elsewhere both use it.

const { isAbsolute } = require('node:path');
const { makeError } = require('./errors.cjs');
const { foldPath, isPathInsideRoot } = require('./paths.cjs');

function sharingRules(settings) {
  const rules = settings.vault_sharing === undefined ? [] : settings.vault_sharing;
  if (!Array.isArray(rules) || rules.some(r => !r || typeof r.path !== 'string' ||
      !isAbsolute(r.path) || typeof r.id !== 'string' ||
      typeof r.localOnly !== 'boolean' || typeof r.revision !== 'string')) {
    throw makeError('SHARE_DENIED', '无法读取共享设置。');
  }
  return rules;
}

function sharingState(settings, vaults) {
  const rules = sharingRules(settings);
  const registered = vaults.filter(v => v.exists);
  const privateRules = rules.filter(r => r.localOnly);
  const roots = new Set(privateRules.map(r => foldPath(r.path)));
  // Obsidian may keep the same registration ID when moving a vault.
  for (const vault of registered) {
    if (privateRules.some(r => r.id === vault.id)) roots.add(foldPath(vault.path));
  }
  return registered.map(vault => {
    const path = foldPath(vault.path);
    const localOnly = roots.has(path);
    // A private nested vault would otherwise be visible through its parent index.
    const blocked = [...roots].some(root => isPathInsideRoot(root, path) || isPathInsideRoot(path, root));
    return { vault, localOnly, blocked };
  });
}

const sharedVaults = (settings, vaults) =>
  sharingState(settings, vaults).filter(item => !item.localOnly && !item.blocked).map(item => item.vault);

module.exports = { sharingRules, sharingState, sharedVaults };
