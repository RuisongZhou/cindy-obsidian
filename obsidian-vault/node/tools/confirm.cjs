// Confirmation requests for destructive operations that only run after a card click.

const {
  createConfirmation,
  confirmationStatus,
  pendingConfirmation,
  takeConfirmation,
  settleConfirmation,
} = require('../confirmations.cjs');
const { makeError } = require('../lib/errors.cjs');
const { resolveSafeVaultTarget } = require('../lib/paths.cjs');
const { executionHostName } = require('../lib/system.cjs');
const { resolveVault } = require('../lib/vaults.cjs');
const canvasTools = require('./canvas.cjs');
const notesWrite = require('./notes-write.cjs');

// Operations that only run after the user clicks a confirmation card.
const CONFIRMABLE = {
  delete_note: { ext: '.md', applies: () => true, preview: () => ({}) },
  write_note: {
    ext: '.md',
    applies: (args) => args.mode === 'overwrite',
    preview: (args) => {
      const content = typeof args.content === 'string' ? args.content : '';
      return { chars: content.length, excerpt: content.slice(0, 240) };
    },
  },
  canvas_ops: {
    ext: '.canvas',
    applies: (args) => args.action === 'overwrite',
    preview: (args) => ({
      nodes: Array.isArray(args.nodes) ? args.nodes.length : 0,
      edges: Array.isArray(args.edges) ? args.edges.length : 0,
    }),
  },
};

// What a confirmed card runs, keyed like CONFIRMABLE.
const CONFIRMED_RUNNERS = {
  delete_note: notesWrite.delete_note,
  write_note: notesWrite.write_note,
  canvas_ops: canvasTools.canvas_ops,
};

function confirmationOutcome(result = {}) {
  const kept = {};
  for (const key of ['action', 'path', 'trashFile', 'bytesWritten', 'nodeCount', 'edgeCount']) {
    if (result[key] !== undefined) kept[key] = result[key];
  }
  return kept;
}

// What a card says about a request that is waiting for a click.
const cardDetails = (record) => ({
  confirmationId: record.id,
  expiresAt: record.expiresAt,
  tool: record.tool,
  path: record.path,
  executionHost: executionHostName(),
  preview: CONFIRMABLE[record.tool].preview(record.params),
});

const handlers = {
  async request_confirmation(params = {}) {
    const spec = Object.hasOwn(CONFIRMABLE, params.tool) ? CONFIRMABLE[params.tool] : null;
    const args = params.args && typeof params.args === 'object' && !Array.isArray(params.args) ? params.args : null;
    if (!spec || !args || !spec.applies(args) || typeof params.cardCallId !== 'string' || !params.cardCallId) {
      throw makeError('INVALID_CONFIRMATION_REQUEST', '无法为该操作创建确认请求。');
    }
    // Rejects read-only vaults and folders outside the write rules before the user is asked.
    const target = await notesWrite.inspect_write_target({ vault: args.vault, path: args.path, ext: spec.ext, settings: params.settings });
    if (!target.exists) {
      if (params.tool === 'delete_note') {
        throw makeError('NOTE_NOT_FOUND', '要移入回收站的笔记「' + target.path + '」在知识库「' + target.vault.name + '」中不存在。');
      }
      return { required: false, vault: target.vault, path: target.path };
    }
    const { settings: _settings, _companion, ...rest } = args;
    const record = await createConfirmation({
      tool: params.tool,
      cardCallId: params.cardCallId,
      vaultName: target.vault.name,
      vaultPath: target.vault.path,
      path: target.path,
      // Bound to the file the user is shown: any later change to it cancels the operation.
      params: { ...rest, vault: target.vault.id, path: target.path, expectedMtimeMs: target.mtimeMs, expectedRevision: target.revision },
    });
    return { required: true, ...cardDetails(record), vault: target.vault };
  },

  // The same details again, for a card shown on the computer the request came from.
  async pending_confirmation(params = {}) {
    const { record, status } = await pendingConfirmation(params.confirmationId, params.cardCallId);
    if (!record) {
      const { cardCallId: _cardCallId, ...rest } = status;
      return rest;
    }
    // The vault may have been kept to this computer since.
    const { vault } = resolveVault({ vault: record.params.vault, settings: params.settings });
    return { state: 'pending', ...cardDetails(record), vault: { id: vault.id, name: vault.name } };
  },

  // Only a click on the card reaches this: it is not exposed as a plugin tool.
  async resolve_confirmation(params = {}) {
    if (params.decision !== 'confirm' && params.decision !== 'cancel') {
      throw makeError('INVALID_CONFIRMATION_REQUEST', '无效的确认选择。');
    }
    const claim = await takeConfirmation(params.confirmationId, params.cardCallId);
    if (!claim.taken) return { handled: false, ...claim.status };
    const { record } = claim;
    const base = { handled: true, id: record.id, tool: record.tool, vaultName: record.vaultName, path: record.path };
    const finish = async (state, extra) => {
      // A failure to note the outcome must not hide what already happened to the vault.
      await settleConfirmation(record, 'claimed', state, extra).catch(() => {});
      return { ...base, ...extra, state };
    };
    if (params.decision === 'cancel') return finish('cancelled', {});
    try {
      const { vault } = resolveVault({ vault: record.params.vault, settings: params.settings });
      if (vault.path !== record.vaultPath) {
        throw makeError('WRITE_CONFLICT', '知识库位置在确认前发生了变化，未执行。');
      }
      const current = resolveSafeVaultTarget(vault.path, record.path, { requiredExt: CONFIRMABLE[record.tool].ext });
      if (!current.exists) {
        throw makeError('WRITE_CONFLICT', '目标在确认前已被移动或删除，未执行。');
      }
      const result = await CONFIRMED_RUNNERS[record.tool]({
        idempotencyKey: 'confirm-' + record.id,
        ...record.params,
        settings: params.settings,
      });
      return finish('done', { result: confirmationOutcome(result) });
    } catch (err) {
      const errorCode = (err && err.code) || 'WORKER_ERROR';
      return finish(errorCode === 'WRITE_OUTCOME_UNKNOWN' ? 'unconfirmed' : 'failed', {
        errorCode,
        message: err && err.message ? err.message : '操作执行失败',
      });
    }
  },

  async confirmation_status(params = {}) {
    const { cardCallId: _cardCallId, ...status } = await confirmationStatus(params.confirmationId);
    return status;
  },
};

module.exports = handlers;
