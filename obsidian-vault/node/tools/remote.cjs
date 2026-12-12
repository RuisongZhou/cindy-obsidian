// Private worker entry point. Only main.js can supply the peer and owner settings.
// Never pass a peer's worker options (vault, settings, actor, etc.) through.
const { makeError } = require('../lib/errors.cjs');
const { discoverVaults } = require('../lib/vaults.cjs');
const handlers = {
  ...require('./vault.cjs'), ...require('./notes-read.cjs'), ...require('./notes-write.cjs'),
  ...require('./daily.cjs'),
};

const fields = new Map([
  ['vault_status', ['refresh']],
  ['list_files', ['folder', 'depth', 'extension']],
  ['search_notes', ['query', 'folder', 'tag', 'propertyKey', 'propertyValue', 'cursor', 'limit', 'maxMatchesPerNote', 'refresh']],
  ['read_note', ['path', 'title', 'maxChars', 'heading', 'headingPath', 'blockId']],
  ['open_note_editor', ['path', 'title', 'deferMetadata']],
  ['read_note_source', ['path', 'knownMtimeMs', 'knownSize', 'knownRevision']],
  ['read_attachment_chunk', ['path', 'offset', 'revision']],
  ['read_note_image', ['path', 'reference', 'wiki', 'offset', 'revision', 'knownRevision', 'refresh']],
  ['resolve_links', ['targets', 'from', 'markdown']],
  ['write_receipt', ['method', 'idempotencyKey']],
  ['write_note', ['mode', 'path', 'content', 'idempotencyKey']],
  ['save_conflict_copy', ['path', 'content', 'idempotencyKey']],
  ['save_note_source', ['path', 'content', 'expectedMtimeMs', 'expectedRevision']],
  ['daily_note', ['date', 'action', 'content', 'idempotencyKey']],
]);

// Cindy authenticates the account and peer. The identifier below is only a
// stable route, never an authorization. Rediscover registered paths every time.
const { createHash } = require('node:crypto');
const { isAbsolute } = require('node:path');
const { foldPath, isPathInsideRoot } = require('../lib/paths.cjs');
const { vaultWritePolicy } = require('../lib/write-policy.cjs');

function sharingRules(settings) {
  const rules = settings.vault_sharing === undefined ? [] : settings.vault_sharing;
  if (!Array.isArray(rules) || rules.some(r => !r || typeof r.path !== 'string' ||
      !isAbsolute(r.path) || typeof r.id !== 'string' ||
      typeof r.localOnly !== 'boolean' || typeof r.revision !== 'string')) {
    throw makeError('SHARE_DENIED', '无法读取共享设置。');
  }
  return rules;
}

function sharingState(settings) {
  const rules = sharingRules(settings);
  const registered = discoverVaults(settings).filter(v => v.exists);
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

async function local_sharing({settings}) {
  return sharingState(settings).map(({vault, localOnly, blocked}) =>
    ({ id: vault.id, path: vault.path, localOnly, blocked }));
}

function routes(settings, peer) {
  const rules = sharingRules(settings);
  return sharingState(settings).filter(item => !item.localOnly && !item.blocked).map(({vault}) => {
    const rule = rules.find(r => r.path === vault.path || r.id === vault.id);
    const digest = createHash('sha256').update(JSON.stringify([peer, vault.id, vault.path, rule?.revision])).digest('hex');
    const token = [digest.slice(0,8), digest.slice(8,12), digest.slice(12,16), digest.slice(16,20), digest.slice(20,32)].join('-');
    const policy = vaultWritePolicy(vault, settings);
    const access = policy.readOnly || policy.writeFolders?.length === 0 ? 'read' : 'edit';
    return { token, vault, access };
  });
}

async function shared_catalog({ settings, peer }) {
  return routes(settings, peer).map(({token, vault, access}) => ({token, name: vault.name, access}));
}

async function shared_request({ settings, peer, token, method, args, smallChunks }) {
  const grant = routes(settings, peer).find(item => item.token === token);
  const vault = grant?.vault;
  const keys = fields.get(method);
  if (!vault || !keys || !args || typeof args !== 'object' || Array.isArray(args)) {
    throw makeError('SHARE_DENIED', '共享不可用。');
  }
  const write = method === 'save_conflict_copy' || method === 'write_note' || method === 'save_note_source' ||
    (method === 'daily_note' && args.action !== 'read');
  if (write && grant.access !== 'edit') throw makeError('VAULT_READ_ONLY', '远程知识库为只读。');
  if ((method === 'write_note' && (args.mode !== 'create' || args.content !== '')) ||
      (method === 'daily_note' && !['read', 'append', 'add-task'].includes(args.action)) ||
      (method === 'save_note_source' && (!Number.isFinite(args.expectedMtimeMs) ||
        typeof args.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(args.expectedRevision)))) {
    throw makeError('SHARE_DENIED', '不支持此远程操作。');
  }
  const params = { settings, vault: vault.id, _sharedPath: vault.path, _workbench: true };
  for (const key of keys) if (Object.hasOwn(args, key)) params[key] = args[key];
  if (method === 'write_receipt' || (write && method !== 'save_note_source')) {
    if (typeof args.idempotencyKey !== 'string' || !/^[a-f0-9-]{36}$/i.test(args.idempotencyKey)) {
      throw makeError('INVALID_WRITE_KEY', '需要写入请求编号。');
    }
    params.idempotencyKey = grant.token + '/' + args.idempotencyKey;
  }
  params._smallChunks = smallChunks === true;
  if (method === 'search_notes') params.maxMatchesPerNote = 1;
  const copy = method === 'save_conflict_copy';
  if (copy) {
    if (typeof params.content !== 'string' || Buffer.byteLength(params.content) > 1024 * 1024 ||
        typeof params.path !== 'string' || !/\.md$/i.test(params.path)) throw makeError('SHARE_DENIED', '无法保存副本。');
    params.path = params.path.slice(0, -3) + ' (conflict ' + args.idempotencyKey.slice(0, 12) + ').md';
    params.mode = 'create';
    method = 'write_note';
  }
  const result = copy ? await handlers.write_note(params, undefined, true) : await handlers[method](params);
  if (method === 'search_notes') {
    // The workbench renders just the first match. Do not transmit unrelated frontmatter or headings.
    result.results = result.results.map(({ path, title, folder, tags, mtime, matches }) =>
      ({ path, title, folder, tags: tags.slice(0, 4), mtime, matches: matches.map(({line, context}) => ({line, context})) }));
    delete result.vault;
    const version = createHash('sha256').update(JSON.stringify(result)).digest('hex');
    if (args.knownPage === version) return { unchanged: true, version };
    return { ...result, version };
  }
  const ref = { name: vault.name, exists: true, source: 'remote' };
  if (method === 'vault_status') {
    if (result.activeVault?.path !== vault.path) throw makeError('SHARE_DENIED', '共享已失效。');
    const { summary, rootListing, writePolicy } = result;
    if (grant.access !== 'edit') writePolicy.readOnly = true;
    // Keep local paths, other vaults, scan diagnostics and plugin configuration private.
    return { activeVault: ref, writePolicy, rootListing, summary: {
      noteCount: summary.noteCount, openTaskCount: summary.openTaskCount, recentNotes: summary.recentNotes,
      localDate: summary.localDate, truncatedScan: summary.truncatedScan,
    } };
  }
  if (result.templateWarning) result.templateWarning = true;
  delete result.previewWarning;
  if (result.vault) result.vault = ref;
  if (result.source?.vault) result.source.vault = ref;
  return result;
}

module.exports = { local_sharing, shared_catalog, shared_request };
