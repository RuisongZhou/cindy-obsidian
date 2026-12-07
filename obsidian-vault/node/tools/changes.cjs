// Who changed a note and what it looked like before: the workbench's view of the change log.

const fsp = require('node:fs/promises');
const { listUnseenChanges, markSeen, readNoteChanges } = require('../change-log.cjs');
const { resolveSafeVaultTarget } = require('../lib/paths.cjs');
const { resolveVault, vaultRef } = require('../lib/vaults.cjs');

const handlers = {
  // The edits to one note that the reader has not seen, and (unless withBaseline is false) the note's text
  // from before them, so the workbench can mark exactly what they changed.
  async read_note_changes(params = {}) {
    const { vault } = resolveVault(params);
    const target = resolveSafeVaultTarget(vault.path, params.path, { requiredExt: '.md', mustExist: true });
    const stat = await fsp.lstat(target.abs);
    return {
      vault: vaultRef(vault),
      path: target.rel,
      ...(await readNoteChanges(vault, target.rel, stat, { withBaseline: params.withBaseline !== false })),
    };
  },

  // Notes with edits nobody has looked at, for the dots in the folder tree and the recent list.
  async list_unseen_changes(params = {}) {
    const { vault } = resolveVault(params);
    return { vault: vaultRef(vault), notes: await listUnseenChanges(vault) };
  },

  // The reader has looked at the note's changes, up to the newest edit (`upTo`) the page had been told about.
  async mark_changes_seen(params = {}) {
    const { vault } = resolveVault(params);
    const target = resolveSafeVaultTarget(vault.path, params.path, { requiredExt: '.md' });
    await markSeen(vault, target.rel, params.upTo);
    return { vault: vaultRef(vault), path: target.rel, marked: true };
  },
};

module.exports = handlers;
