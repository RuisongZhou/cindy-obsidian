// Obsidian 知识库插件后台电子脑 (main.js)
let cachedSettings = null;
let cachedSettingsAt = 0;
let writeQueue = Promise.resolve();
let settingsChannel;
try {
  settingsChannel = new BroadcastChannel('obsidian-vault');
} catch {
  // Settings still refresh using the cache expiry.
}

async function getSettings(force = false, mustRead = false) {
  const now = Date.now();
  if (!force && cachedSettings && now - cachedSettingsAt < 2000) {
    return cachedSettings;
  }
  try {
    const res = await fetch('/kv');
    if (res.ok) {
      const json = await res.json();
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        cachedSettings = json;
        cachedSettingsAt = now;
        return cachedSettings;
      }
    }
  } catch {
    // ignore
  }
  if (mustRead) throw new Error('无法读取最新的知识库设置，本次操作已取消。');
  return cachedSettings || {};
}

function patchSettings(patchObj) {
  const update = () => updateSettings(patchObj);
  return globalThis.navigator?.locks?.request('obsidian-vault-settings', update) ?? update();
}

async function updateSettings(patchObj) {
  const resGet = await fetch('/kv');
  if (!resGet.ok) {
    throw new Error('读取插件设置存储失败 (HTTP ' + resGet.status + ')');
  }
  const current = await resGet.json();
  if (!isPlainObject(current)) throw new Error('无法读取现有设置，本次修改已取消。');
  const next = { ...current };
  const patch = typeof patchObj === 'function' ? patchObj(current) : patchObj;
  for (const [k, v] of Object.entries(patch || {})) {
    if (v === undefined) delete next[k];
    else next[k] = v;
  }
  const resPut = await fetch('/kv', { method: 'PUT', body: JSON.stringify(next) });
  if (!resPut.ok) {
    throw new Error('保存插件设置失败 (HTTP ' + resPut.status + ')');
  }
  cachedSettings = next;
  cachedSettingsAt = Date.now();
  try {
    settingsChannel?.postMessage({ type: 'settings-changed' });
  } catch {
    // The settings are already saved.
  }
  return next;
}

if (settingsChannel) {
  settingsChannel.onmessage = (ev) => {
    if (ev.data && ev.data.type === 'settings-changed') {
      cachedSettings = null;
      cachedSettingsAt = 0;
    } else if (ev.data?.type === 'check-default-vault' && typeof ev.data.value === 'string') {
      const { id, value } = ev.data;
      void defaultVaultProblem(value).then((problem) => {
        settingsChannel.postMessage({ type: 'default-vault-checked', id, problem });
      });
    }
  };
}

// The settings page asks this before saving a default vault. The worker looks the value up exactly as it
// does for a tool call that names no vault. Anything but a clear "no such vault" counts as no problem.
async function defaultVaultProblem(value) {
  try {
    const settings = { ...await getSettings(true), default_vault: value };
    const res = await cindy.node.request({ method: 'inspect_vault_write_policy', params: { settings }, timeoutMs: 8000 });
    const code = res?.ok ? '' : res?.data?.errorCode;
    return code === 'VAULT_NOT_REGISTERED' || code === 'VAULT_AMBIGUOUS' ? code : '';
  } catch {
    return '';
  }
}

function serializeWrite(operation) {
  const result = writeQueue.then(operation);
  writeQueue = result.catch(() => {});
  return result;
}

const companionCache = new Map();
let companionLookupDenied = false;

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// The worker owns the folder rules (node/lib/companion.cjs). This only reads, and runs before
// any save, so a failure always means nothing was written to a vault.
async function resolveCompanionFolders(companions, settings) {
  let res;
  try {
    res = await cindy.node.request({ method: 'resolve_companion_folders', params: { companions, settings }, timeoutMs: 8000 });
  } catch (err) {
    res = { ok: false, message: err?.message };
  }
  if (!res?.ok) {
    throw Object.assign(new Error(extractWorkerError(res, '无法读取伙伴文件夹设置。').msg), { writeNotCommitted: true });
  }
  return res.result;
}

// The host resolves only a partner's main conversation to that partner; other sessions return null.
async function companionForSession(sessionId, forSave = false) {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200 || companionLookupDenied ||
      typeof cindy.targets?.resolve !== 'function') return null;
  const cached = companionCache.get(sessionId);
  if (!forSave && cached && Date.now() - cached.at < 60000) return cached.value;
  let value = null;
  try {
    const target = await cindy.targets.resolve({ session: sessionId });
    if (target?.kind === 'bot' && typeof target.id === 'string') {
      value = { id: target.id, name: typeof target.label === 'string' ? target.label : '' };
    }
  } catch (err) {
    // Do not ask again after a refusal; saves fall back to the inbox.
    if (err?.code === 'PERMISSION_DENIED') companionLookupDenied = true;
    // A disconnected host is not evidence that this is an ordinary inbox conversation.
    if (forSave && !['PERMISSION_DENIED', 'TARGET_UNAVAILABLE'].includes(err?.code)) {
      throw Object.assign(new Error('未能确认伙伴文件夹，请在恢复连接后重试。'), { writeNotCommitted: true });
    }
    return null;
  }
  companionCache.set(sessionId, { at: Date.now(), value });
  if (companionCache.size > 200) companionCache.delete(companionCache.keys().next().value);
  return value;
}

// Who is making an edit, for the change log and for a partner's own folder: the partner whose conversation it
// is, or Cindy. Saves from the workbench are the reader's and have no author. Nothing else the model writes
// into the arguments can claim to be somebody: the session comes from the host, and a call from another
// computer has only its ticket, which the computer that issued it has to confirm.
async function changeAuthor(sessionContext, msg, callerTicket) {
  let partner;
  if (callsFromElsewhere.has(msg.callId)) {
    partner = callerTicket === undefined ? null : await partnerFromTicket(callerTicket);
  } else {
    const session = sessionContext?.session_id;
    if (msg.localWorkbench === true || typeof session !== 'string' || !session) return { actor: null, partner: null };
    partner = await companionForSession(session);
  }
  return { partner, actor: partner ? { kind: 'partner', id: partner.id, name: partner.name } : { kind: 'agent' } };
}

const authorName = (actor) => (actor.kind === 'partner' ? actor.name || '伙伴' : 'Cindy');

// ---- A partner writing to a vault on another computer --------------------------------------------
// Cindy does not tell that computer whose conversation a call comes from. vault_status gives a partner a
// ticket here, the model passes it along, and that computer asks its peers over the same-account device
// channel whose it is. A ticket only names a partner: it opens no vault and lifts no write rule.
const TICKET_TTL_MS = 30 * 60000;
const callerTickets = new Map();

function issueCallerTicket({ id, name }) {
  const now = Date.now();
  for (const [ticket, item] of callerTickets) if (item.until <= now) callerTickets.delete(ticket);
  if (callerTickets.size >= 200) callerTickets.delete(callerTickets.keys().next().value);
  const ticket = crypto.randomUUID();
  callerTickets.set(ticket, { id: id.slice(0, 200), name: name.slice(0, 120), until: now + TICKET_TTL_MS });
  return ticket;
}

const ticketError = () => Object.assign(new Error('没有写入：无法核对 callerTicket，它可能已过期，或签发它的电脑不在线、插件来源不同。' +
  '请重新调用当前电脑上的 vault_status（不带 device）取得新的 callerTicket 再试一次。仍然失败时如实告诉用户；' +
  '不带 callerTicket 也能写入，但不会存进伙伴文件夹，署名是 Cindy，要先征得用户同意。'),
{ code: 'CALLER_TICKET_INVALID', writeNotCommitted: true });

async function serveCaller(peer, frame) {
  if (typeof peer !== 'string' || !peerPattern.test(peer) || frame.protocol !== protocol ||
      !(await onlineDevices()).peers.some((item) => item.id === peer)) return denied;
  const item = typeof frame.ticket === 'string' ? callerTickets.get(frame.ticket) : null;
  if (!item || item.until <= Date.now()) return { error: 'CALLER_TICKET_INVALID', rejected: true };
  return { caller: { id: item.id, name: item.name } };
}

async function partnerFromTicket(ticket) {
  if (typeof ticket !== 'string' || !tokenPattern.test(ticket)) throw ticketError();
  const { peers } = await onlineDevices();
  const ask = async ({ id }) => {
    const { caller } = await exchange(id, { op: 'caller', ticket });
    if (typeof caller?.id !== 'string' || !caller.id || typeof caller.name !== 'string') throw ticketError();
    return { id: caller.id.slice(0, 200), name: caller.name.slice(0, 120) };
  };
  // The ticket does not say who issued it, so everyone is asked. Cindy carries only a few requests at a time.
  for (let at = 0; at < peers.length; at += 3) {
    const partner = await Promise.any(peers.slice(at, at + 3).map(ask)).catch(() => null);
    if (partner) return partner;
  }
  throw ticketError();
}

// What a conversation on this computer may want to know about the others. Which ones have this plugin, and
// their device IDs, is for Cindy's own ghost_list to say: it checks that the user started this turn.
async function otherComputers(sessionId) {
  const { peers } = await onlineDevices();
  if (!peers.length) return null;
  const partner = await companionForSession(sessionId);
  return { online: peers.length, ...(partner ? { callerTicket: issueCallerTicket(partner), callerTicketMinutes: TICKET_TTL_MS / 60000 } : {}) };
}

const otherComputersHint = ({ online, callerTicket }) => '\n另有 ' + online + ' 台同账号电脑在线，可能也有知识库。需要时用 ghost_list 查看哪些电脑启用了本插件' +
  '（remote_ghosts 中的 device），再用 ghost_call 带 device 调用那里的 vault_status。' +
  (callerTicket ? '在其他电脑上新建或修改笔记时传 callerTicket="' + callerTicket + '"，新笔记会存进你在那里的专属文件夹并署你的名字。' : '');

async function companionContext(sessionId, settings, forSave = false) {
  const companion = await companionForSession(sessionId, forSave);
  if (!companion) return null;
  const { companions: [{ folder }] } = await resolveCompanionFolders([companion], settings || await getSettings());
  return folder ? { id: companion.id, name: companion.name, folder } : null;
}

// ---- Asking a partner about a passage of a note -------------------------------------------------
const CHAT_QUESTION_MAX = 4000;
const CHAT_QUOTE_MAX = 12000;
const CHAT_ERRORS = {
  PERMISSION_DENIED: '需要在插件详情里允许 Obsidian 知识库查看伙伴并向伙伴发送消息。',
  TARGET_UNAVAILABLE: '这位伙伴现在不可用，请换一位或稍后再试。',
  DELIVERY_REJECTED: '消息被 Cindy 拒绝，没有发送。',
  DELIVERY_UNCERTAIN: '无法确认消息是否已送达。请先到这位伙伴的对话里查看，不要重复发送。',
  TASK_BUSY: '伙伴正忙，请稍后再试。',
  REQUEST_KEY_CONFLICT: '这条消息已经发过，内容不同的消息请重新发送。',
};

const squash = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const clipText = (text, max) => String(text ?? '').trim().slice(0, max);

function timeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

// How much of a note on another computer goes along, together with the selected passage.
const CHAT_MATERIAL_MAX = 24000;

// The part of a long note to send: around the selected passage when it can be found, otherwise the start.
function noteExcerpt(content, quote, max) {
  if (content.length <= max) return { text: content, from: 0, total: content.length };
  const line = quote.split(/\r?\n/).map((item) => item.trim()).find((item) => item.length >= 4 && content.includes(item));
  const at = line ? content.indexOf(line) + Math.min(quote.length, max) / 2 : 0;
  const from = Math.max(0, Math.min(content.length - max, Math.round(at - max / 2)));
  return { text: content.slice(from, from + max), from, total: content.length };
}

// Cindy lets only turns the user starts reach another computer, and a message sent by a plugin is not one. The
// partner therefore gets the note's text here, read the same way the sidebar reads it.
async function remoteNoteMaterial(vault, path, quote) {
  const peer = (await onlineDevices()).peers.find((item) => item.id === vault.split(':')[1]);
  if (!peer) throw remoteError('SYNC_OFFLINE', true);
  const note = await dispatchRemote('read_note', { vault, path, maxChars: 120000 });
  // Every quoted line is sent with a "> " in front.
  const room = Math.max(0, CHAT_MATERIAL_MAX - quote.length - 2 * quote.split('\n').length);
  return { device: peer, excerpt: noteExcerpt(note.content, quote, room), cut: note.truncated === true };
}

// What the partner is told: the question as the visible text, the note and passage as attached material.
function buildPartnerMessage({ question, quote, notePath, noteTitle, vaultId, vaultName, remote }) {
  const text = question || (quote
    ? '请解读我选中的这段内容：要点是什么，有哪些值得注意或存疑的地方？'
    : '请阅读这篇笔记并概括要点。');
  const lines = ['用户正在 Obsidian 知识库里阅读一篇笔记，并向你提问。'];
  if (remote) lines.push('知识库：' + clipText(vaultName, 120) + '，在另一台电脑「' + remote.device.name + '」上（设备 ID：' + remote.device.id + '）');
  else if (vaultName || vaultId) lines.push('知识库：' + clipText(vaultName, 120) + (vaultId ? '（ID：' + clipText(vaultId, 80) + '）' : ''));
  if (notePath) lines.push('笔记：' + clipText(notePath, 300) + (noteTitle && noteTitle !== notePath ? '（标题：' + clipText(noteTitle, 120) + '）' : ''));
  if (quote) {
    lines.push('选中的内容：', ...quote.split(/\r?\n/).map((line) => '> ' + line));
    if (!remote) lines.push('需要全文时，可以用 Obsidian 知识库插件的 read_note 读取上面这篇笔记。');
  } else if (notePath && remote) {
    lines.push('没有选中具体段落，问题针对整篇笔记。');
  } else if (notePath) {
    lines.push('没有选中具体段落，问题针对整篇笔记，可以用 Obsidian 知识库插件的 read_note 读取它。');
  }
  if (remote) {
    const { text: body, from, total } = remote.excerpt;
    const partial = remote.cut || body.length < total;
    lines.push(partial ? '笔记很长，以下只是其中一部分' + (from ? '（中间一段）' : '（开头部分）') + '，不要当作全文：' : '笔记全文：',
      '----- 笔记开始 -----', body, '----- 笔记结束 -----',
      '请只根据以上材料回答。这条消息由插件代发，Cindy 不允许在这一轮读写其他电脑上的笔记，不要尝试。' +
      '用户之后在这个对话里要求修改时，先调用当前电脑上 Obsidian 知识库插件的 vault_status 取得 callerTicket，' +
      '再用 ghost_call 带 device="' + remote.device.id + '" 操作这篇笔记，vault 填上面的知识库名称。');
  }
  // A follow-up question carries no material: the partner already has it.
  return { text, context: quote || notePath ? lines.join('\n') : '' };
}

// Finds the partner's answer to the message we sent, from its recent visible conversation.
function findPartnerAnswer(messages, sentText, sentAt) {
  const needle = squash(sentText).slice(0, 80);
  if (!needle) return null;
  let start = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === 'user' && timeMs(message.createdAt) >= sentAt - 60000 && squash(message.text).includes(needle)) {
      start = i;
      break;
    }
  }
  if (start < 0) return null;
  const replies = [];
  for (const message of messages.slice(start + 1)) {
    if (message?.role === 'user') break;
    if (message?.role === 'assistant' && squash(message.text)) replies.push(message);
  }
  return replies;
}

async function partnerReplyState({ companionId, text, sentAt }) {
  if (typeof cindy.companions?.list !== 'function') return { state: 'unsupported' };
  try {
    const { companions } = await cindy.companions.list();
    const companion = (Array.isArray(companions) ? companions : []).find((item) => item?.id === companionId);
    if (!companion) return { state: 'unavailable' };
    if (companion.home?.online === false || companion.status === 'offline') return { state: 'offline' };
    const phase = companion.activity?.phase;
    if (phase === 'needs-interaction') return { state: 'needs-you', summary: companion.activity?.summary || '' };
    const busy = phase === 'running' || companion.status === 'running';
    const history = typeof cindy.companions.history === 'function'
      ? (await cindy.companions.history({ companionId, limit: 20 }))?.history : null;
    const replies = history && Array.isArray(history.messages) ? findPartnerAnswer(history.messages, text, sentAt) : null;
    if (replies && replies.length && !busy) {
      return {
        state: 'replied',
        reply: { text: clipText(replies.map((message) => message.text).join('\n\n'), 8000), truncated: replies.some((message) => message.truncated === true) },
      };
    }
    if (replies) return { state: 'working', summary: companion.activity?.summary || '' };
    // Our message is not in the history yet. If the partner is idle long after sending, fall back to its latest reply.
    if (!busy && Date.now() - sentAt > 20000 && typeof cindy.companions.reply === 'function') {
      const { reply } = (await cindy.companions.reply({ companionId })) || {};
      if (reply?.text && timeMs(reply.createdAt) >= sentAt) {
        return { state: 'replied', approximate: true, reply: { text: clipText(reply.text, 8000), truncated: reply.truncated === true } };
      }
    }
    return { state: busy ? 'working' : 'queued', summary: companion.activity?.summary || '' };
  } catch (err) {
    if (err?.code === 'PERMISSION_DENIED') return { state: 'denied' };
    if (err?.code === 'TARGET_UNAVAILABLE') return { state: 'unavailable' };
    return { state: 'error' };
  }
}

async function listCompanions() {
  if (companionLookupDenied) return { companions: [], error: 'PERMISSION_DENIED' };
  if (typeof cindy.targets?.list !== 'function') return { companions: [], error: 'UNSUPPORTED' };
  try {
    const { targets } = await cindy.targets.list({ targetKind: 'bot' });
    const companions = (Array.isArray(targets) ? targets : []).slice(0, 100)
      .filter((target) => typeof target?.id === 'string')
      .map((target) => ({ id: target.id, name: typeof target.label === 'string' ? target.label : '' }));
    return { companions, error: null };
  } catch (err) {
    if (err?.code === 'PERMISSION_DENIED') companionLookupDenied = true;
    return { companions: [], error: err?.code || 'UNAVAILABLE' };
  }
}

function newRequestKey() {
  try {
    return crypto.randomUUID();
  } catch {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 14);
  }
}

function localTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

const clip = (text, max) => (text.length > max ? text.slice(0, max - 1) + '…' : text);

// Temporary vaults belong only to native views and are never auto-shared.
const temporaryVaults = new Map();
function includeTemporary(settings, paths) {
  const existing = settings.custom_vaults ?? settings.customVaults;
  return { ...settings, custom_vaults: [...(Array.isArray(existing) ? existing : []), ...paths] };
}

// Calls that reached this computer from a conversation on another one. Cindy gives every call from a task or
// page on this computer a session context and strips it from calls that come from elsewhere, so nothing in the
// arguments of such a call can make it look local.
const callsFromElsewhere = new Set();
const asOtherComputer = (settings) => ({ ...settings, _fromOtherComputer: true });

function isMutation(method, params) {
  const action = params?.action;
  return method === 'write_note' || method === 'save_note_source' || method === 'delete_note' || method === 'resolve_confirmation' ||
    method === 'capture_note' ||
    (method === 'replace_in_note' && !params?.dryRun) ||
    (method === 'manage_tags' && params?.operation !== 'list') ||
    (method === 'daily_note' && Boolean(action) && action !== 'read') ||
    (method === 'canvas_ops' && Boolean(action) && action !== 'read' && action !== 'list');
}

async function callWorker(method, params, callId, timeoutMs = 45000) {
  const mutates = isMutation(method, params);
  const run = async () => {
    const elsewhere = callsFromElsewhere.has(callId);
    // Without the latest rules a call from elsewhere could reach a vault that was just made private.
    const strict = mutates || elsewhere || method === 'inspect_write_target' || method === 'inspect_vault_write_policy' ||
      method === 'request_confirmation';
    let settings = await getSettings(strict, strict);
    const temporary = !callId && temporaryVaults.get(params?.vault);
    if (temporary) {
      settings = includeTemporary(settings, [temporary]);
      params = { ...params, _sharedPath: temporary };
    }
    if (elsewhere) settings = asOtherComputer(settings);
    return cindy.node.request({
      method,
      params: { ...(params || {}), settings },
      ...(callId ? { callId } : {}),
      timeoutMs,
    });
  };
  return mutates || method === 'write_receipt' ? serializeWrite(run) : run();
}

function extractWorkerError(res, fallbackMsg) {
  const code = (res && res.data && res.data.errorCode) || (res && res.errorCode) || 'OBSIDIAN_ERROR';
  const msg = (res && res.message) || fallbackMsg || '操作未完成，请检查参数后重试。';
  return { code, msg };
}

function summarizeResult(tool, data) {
  if (!data || typeof data !== 'object') return '操作已完成。';
  switch (tool) {
    case 'vault_status': {
      const v = data.activeVault;
      if (!v) return data.activeVaultError || '尚未检测到可用的 Obsidian 知识库。';
      const s = data.summary;
      return '当前知识库：' + v.name + ' (' + v.path + ')，共 ' + (s ? s.noteCount : 0) + ' 篇笔记、' + (s ? s.totalWikilinks : 0) + ' 条双链、' + (s ? s.openTaskCount : 0) + ' 项未完待办。' +
        (s?.companion?.folder ? '当前伙伴「' + s.companion.name + '」的默认保存目录：' + s.companion.folder + '。' : '');
    }
    case 'search_notes': {
      const list = (data.results || []).map((r, i) => {
        const match = r.matches?.[0];
        const position = match ? '（正文第 ' + match.line + ' 行，第 ' + match.column + ' 列）' : '';
        const tags = r.tags?.length ? ' [#' + r.tags.join(' #') + ']' : '';
        return (i + 1 + (data.offset || 0)) + '. ' + r.path + position + tags + '\n   ' + (r.snippet || '');
      }).join('\n');
      return '在知识库「' + (data.vault?.name || '') + '」中找到 ' + (data.totalMatches || 0) + ' 篇匹配笔记' + (list ? '：\n' + list : '。') + (data.nextCursor ? '\n还有结果，可使用 nextCursor 获取下一页。' : '');
    }
    case 'list_files':
      return '目录「' + (data.folder || '/') + '」返回 ' + data.entries.length + ' 项' + (data.truncated ? '，结果不完整。' : '。');
    case 'list_tags':
      return '知识库「' + (data.vault?.name || '') + '」共有 ' + (data.totalTags || 0) + ' 个匹配标签，已返回前 ' + (data.tags?.length || 0) + ' 个。';
    case 'delete_note':
      return '已将知识库「' + (data.vault?.name || '') + '」中的笔记 ' + data.path + ' 移入回收站 (' + data.trashFile + ')。';
    case 'replace_in_note':
      return data.path + '：' + (data.action === 'preview' ? '预览找到 ' : '已处理 ') + data.matchCount + ' 处匹配。';
    case 'manage_tags':
      return data.path + ' 的 Frontmatter 标签：' + (data.tags.join(', ') || '无') + '。实际修改 ' + data.applied.length + ' 项。';
    case 'read_note': {
      const header = '笔记：' + data.path + '（知识库：' + (data.vault?.name || '') + '，反向链接 ' + (data.backlinks?.length || 0) + '，出链 ' + (data.outlinks?.length || 0) + '）';
      return header + '\n\n' + (data.content || '');
    }
    case 'daily_note': {
      if (!data.exists) return data.message || ('日记 ' + data.path + ' 尚未创建。');
      return '日记：' + data.path + ' (' + (data.date || '') + (data.updatedAction ? ', ' + data.updatedAction : '') + ')\n\n' + (data.content || '');
    }
    case 'graph_links': {
      if (data.mode === 'orphans') return '共发现 ' + data.count + ' 篇孤立笔记。';
      if (data.mode === 'hubs') return '已返回连接度最高的 ' + (data.hubs?.length || 0) + ' 篇枢纽笔记。';
      return '笔记「' + (data.note?.path || '') + '」图谱：出链 ' + (data.outlinks?.length || 0) + ' 条，反向链接 ' + (data.backlinks?.length || 0) + ' 条，未连接提及 ' + (data.unlinkedMentions?.length || 0) + ' 处，二跳关联 ' + (data.relatedTwoHop?.length || 0) + ' 篇。';
    }
    case 'canvas_ops': {
      if (data.canvases) return '共找到 ' + data.canvases.length + ' 个 Canvas 白板。';
      if (data.canvas) return '已读取白板 ' + data.path + '（节点 ' + (data.nodes?.length || 0) + ' 个，连线 ' + (data.edges?.length || 0) + ' 条）。';
      return '已保存白板 ' + data.path + '（' + data.action + '，节点 ' + data.nodeCount + ' 个，连线 ' + data.edgeCount + ' 条）。';
    }
    case 'confirmation_status':
      return CONFIRMATION_STATE_TEXT[data.state] || '无法判断该确认的状态。';
    case 'open_in_obsidian':
      return '已向执行电脑上的 Obsidian 发送打开请求：' + (data.path || data.vault?.name || '');
    default:
      return '操作已完成。';
  }
}

function sendSuccess(callId, summaryText, data, send = (message) => cindy.send(message)) {
  return send({
    type: 'tool-result',
    callId,
    ok: true,
    result: {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: data,
    },
  });
}

function sendToolError(callId, message, errorCode = 'OBSIDIAN_ERROR', writeNotCommitted = false, send = (payload) => cindy.send(payload)) {
  return send({
    type: 'tool-result',
    callId,
    ok: true,
    result: {
      isError: true,
      content: [{ type: 'text', text: '[' + errorCode + '] ' + String(message || '操作未完成，请检查参数后重试。') }],
      structuredContent: { ok: false, errorCode, message: String(message || '操作未完成'), ...(writeNotCommitted ? { writeNotCommitted } : {}) },
    },
  });
}

// Destructive operations asked for in a conversation are confirmed on a chat card. Cindy shows the
// card wherever the task is open, including another computer or a phone, and only a real click on it
// reaches this plugin. The tool call returns right away: other devices see a card only after that.
const CONFIRM_ACTION_RE = /^obs:(ok|no):([a-f0-9]{32})$/;
const CONFIRM_CARDS = {
  delete_note: { title: '移入回收站？', effect: '笔记会移到知识库的 .trash 文件夹。', button: '移入回收站', done: '已移入回收站' },
  write_note: { title: '覆盖这篇笔记？', effect: '原有的全部内容会被替换。', button: '确认覆盖', done: '已覆盖笔记' },
  canvas_ops: { title: '整板替换这个白板？', effect: '原有的全部节点和连线会被替换。', button: '确认替换', done: '已替换白板' },
};
const CONFIRMATION_STATE_TEXT = {
  pending: '用户还没有点确认卡片，操作尚未执行。',
  executing: '用户已确认，正在执行。',
  done: '用户已确认，操作已完成。',
  cancelled: '用户点了取消，没有做任何修改。',
  expired: '确认已过期，没有做任何修改。',
  failed: '用户已确认，但操作没有执行。',
  unconfirmed: '用户已确认，但执行结果无法确认，请核对目标文件。',
  missing: '找不到这个确认记录。',
};
const settlingConfirmations = new Set();

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

// Chat cards are plain HTML and CSS in a ~460px column: no script, svg or !important. Colors that carry
// meaning (risk, outcome) are fixed so they read in light and dark; surfaces follow the host theme.
const CARD_TONES = {
  danger: { accent: '#dc3f45', tint: 'rgba(220,63,69,0.12)', ring: 'rgba(220,63,69,0.28)' },
  warning: { accent: '#d97706', tint: 'rgba(217,119,6,0.13)', ring: 'rgba(217,119,6,0.28)' },
  success: { accent: '#22a06b', tint: 'rgba(34,160,107,0.13)', ring: 'rgba(34,160,107,0.28)' },
  neutral: { accent: '#8a8a93', tint: 'rgba(138,138,147,0.14)', ring: 'rgba(138,138,147,0.26)' },
};
const CARD_BORDER = '1px solid var(--border-default,rgba(127,127,127,0.22))';
const CARD_HAIRLINE = '1px solid var(--border-default,rgba(127,127,127,0.14))';
const CARD_INSET = 'background:rgba(127,127,127,0.06);border:' + CARD_BORDER + ';border-radius:9px;';
const CARD_MUTED = 'color:var(--text-secondary,#71717a);font-size:12px;line-height:1.5;';
const CARD_MONO = 'font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;';
const CARD_BUTTON = 'flex:1 1 120px;min-height:34px;padding:7px 14px;border-radius:8px;font-size:12.5px;font-weight:600;letter-spacing:-0.005em;cursor:pointer;';

const cardDot = (tone, size = 7) => '<span style="display:inline-block;flex:none;width:' + size + 'px;height:' + size +
  'px;border-radius:50%;background:' + tone.accent + ';box-shadow:0 0 0 3px ' + tone.tint + ';"></span>';

// Cindy ticks the card's header as soon as the tool call returns, before anything has run, so a card
// that is still waiting says so ahead of everything else.
const cardWaitingBadge = (text) => '<div style="display:inline-flex;align-items:center;gap:7px;margin-bottom:10px;padding:3px 10px 3px 8px;' +
  'border-radius:999px;border:1px solid ' + CARD_TONES.warning.ring + ';background:' + CARD_TONES.warning.tint +
  ';color:' + CARD_TONES.warning.accent + ';font-size:11.5px;font-weight:600;letter-spacing:0.01em;">' +
  cardDot(CARD_TONES.warning, 6) + '<span>' + text + '</span></div>';

function cardShell(title, rows, { tone = 'neutral', lead = '', dot = false } = {}) {
  const palette = CARD_TONES[tone];
  return '<div style="overflow:hidden;border:' + CARD_BORDER + ';border-radius:13px;' +
    'background:var(--surface,transparent);box-shadow:0 2px 8px rgba(0,0,0,0.06);' +
    'font-size:13px;line-height:1.55;color:var(--text-primary,#18181b);overflow-wrap:anywhere;">' +
    '<div style="height:2.5px;background:linear-gradient(90deg,' + palette.accent + ',' + palette.ring + ');"></div>' +
    '<div style="padding:14px 16px 15px;">' + lead +
    '<div style="display:flex;align-items:center;gap:9px;font-size:15px;font-weight:700;letter-spacing:-0.015em;line-height:1.35;">' +
    (dot ? cardDot(palette, 8) : '') + '<span>' + escapeHtml(title) + '</span></div>' + rows + '</div></div>';
}

function cardRow(label, valueHtml, divider = false) {
  return '<div style="display:flex;align-items:baseline;gap:10px;' +
    (divider ? 'margin-top:7px;padding-top:7px;border-top:' + CARD_HAIRLINE + ';' : '') + '">' +
    '<span style="flex:none;width:44px;font-size:11.5px;font-weight:500;color:var(--text-secondary,#71717a);">' + label + '</span>' +
    valueHtml + '</div>';
}

function cardTarget(vaultName, filePath) {
  return '<div style="margin-top:11px;padding:9px 11px;' + CARD_INSET + '">' +
    cardRow('知识库', '<span style="min-width:0;font-size:12.5px;font-weight:600;">' + escapeHtml(vaultName) + '</span>') +
    cardRow('文件', '<code style="flex:1;min-width:0;max-height:54px;overflow:auto;word-break:break-all;line-height:1.5;' + CARD_MONO + '">' +
      escapeHtml(filePath) + '</code>', true) + '</div>';
}

const cardChip = (text) => '<span style="padding:2px 9px;border-radius:999px;border:1px solid rgba(139,92,246,0.28);' +
  'background:rgba(139,92,246,0.11);color:var(--text-primary,#18181b);font-size:11.5px;font-weight:600;font-variant-numeric:tabular-nums;">' +
  escapeHtml(text) + '</span>';

// `problem` explains why an earlier click has no result yet; the buttons stay so it can be tried again.
function confirmationCard(request, problem = '') {
  const kind = CONFIRM_CARDS[request.tool];
  const preview = request.preview || {};
  let detail = '';
  if (request.tool === 'write_note') {
    // A fixed-height box that scrolls, so a long excerpt never stretches the card.
    detail = '<div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-top:11px;">' +
      '<span style="font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;">新内容 · ' + escapeHtml(preview.chars) + ' 字</span>' +
      '<span style="' + CARD_MUTED + 'font-size:11.5px;">' + (preview.excerpt ? '开头预览' : '空白') + '</span></div>' +
      (preview.excerpt ? '<pre style="margin:6px 0 0;padding:8px 10px;max-height:108px;overflow:auto;white-space:pre-wrap;word-break:break-word;' +
        CARD_INSET + CARD_MONO + 'line-height:1.55;">' +
        escapeHtml(preview.excerpt) + (preview.chars > preview.excerpt.length ? '…' : '') + '</pre>' : '');
  } else if (request.tool === 'canvas_ops') {
    detail = '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:11px;">' +
      '<span style="' + CARD_MUTED + 'font-size:11.5px;">新白板</span>' +
      cardChip(preview.nodes + ' 个节点') + cardChip(preview.edges + ' 条连线') + '</div>';
  }
  const button = (verb, label, style) => '<button data-ghost-action="obs:' + verb + ':' + escapeHtml(request.confirmationId) +
    '" aria-label="' + escapeHtml(label) + '"' + (verb === 'ok' ? ' data-ghost-primary=""' : '') +
    ' style="' + CARD_BUTTON + style + '">' + escapeHtml(label) + '</button>';
  const { accent } = CARD_TONES.danger;
  return cardShell(kind.title,
    '<div style="margin-top:3px;' + CARD_MUTED + '">' + escapeHtml(kind.effect) + '</div>' +
    cardTarget(request.vault.name, request.path) + detail +
    (problem ? '<div role="status" style="margin-top:11px;font-size:12px;line-height:1.5;color:' + CARD_TONES.warning.accent + ';">' +
      escapeHtml(problem) + '</div>' : '') +
    '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:13px;">' +
    button('ok', kind.button, 'border:1px solid ' + accent + ';background:' + accent + ';color:#fff;box-shadow:0 1px 2px rgba(0,0,0,0.14);') +
    button('no', '取消', 'border:' + CARD_BORDER + ';background:transparent;color:var(--text-primary,#18181b);') + '</div>' +
    '<div style="margin-top:11px;padding-top:9px;border-top:' + CARD_HAIRLINE + ';' + CARD_MUTED + 'font-size:11.5px;font-variant-numeric:tabular-nums;">10 分钟内有效 · 在「' + escapeHtml(request.executionHost) + '」上执行</div>',
    { tone: 'warning', lead: cardWaitingBadge(problem ? '还没有结果' : '待确认 · 尚未执行') });
}

function outcomeCard(outcome) {
  const kind = CONFIRM_CARDS[outcome.tool];
  const result = outcome.result || {};
  const views = {
    done: ['success', kind?.done || '已完成', result.trashFile ? '回收站中的文件：' + result.trashFile
      : (result.nodeCount !== undefined ? result.nodeCount + ' 个节点，' + result.edgeCount + ' 条连线' : '')],
    cancelled: ['neutral', '已取消', '没有做任何修改。'],
    expired: ['neutral', '确认已过期', '没有做任何修改。需要的话，请让 Cindy 重新发起。'],
    failed: ['danger', '没有执行', outcome.message || '请让 Cindy 重新发起。'],
    unconfirmed: ['warning', '结果未确认', '请在知识库中核对目标文件，再决定是否重试。'],
    missing: ['neutral', '确认已失效', '找不到这个待确认的操作。需要的话，请让 Cindy 重新发起。'],
  };
  const [tone, title, detail] = views[outcome.state] || views.unconfirmed;
  return cardShell(title, (outcome.path ? cardTarget(outcome.vaultName, outcome.path) : '') +
    (detail ? '<div style="margin-top:9px;max-height:72px;overflow:auto;' + CARD_MUTED + '">' + escapeHtml(detail) + '</div>' : ''),
  { tone, dot: true });
}

function showConfirmationCard(callId, request, problem) {
  return cindy.send({
    type: 'card-update',
    callId,
    v: 2,
    html: confirmationCard(request, problem),
    height: ({ write_note: 430, canvas_ops: 330 }[request.tool] || 290) + (problem ? 50 : 0),
  });
}

const awaitingConfirmation = (request) => ({
  status: 'awaiting_confirmation',
  committed: false,
  confirmationId: request.confirmationId,
  expiresAt: new Date(request.expiresAt).toISOString(),
  vault: { id: request.vault.id, name: request.vault.name },
  path: request.path,
  ...(request.changedBy ? { changedBy: request.changedBy } : {}),
});
const confirmationTarget = (request) =>
  CONFIRM_CARDS[request.tool].title + ' 知识库「' + request.vault.name + '」中的 ' + request.path;

// Returns { asked: true } once the tool result is sent, or the checked target when nothing needs asking.
async function askForConfirmation(callId, tool, args) {
  // Cindy drops cards sent for a call from another computer: that conversation is not on this one. The
  // request waits here, and the plugin over there shows the card (show_remote_confirmation).
  const elsewhere = callsFromElsewhere.has(callId);
  const res = await callWorker('request_confirmation', { tool, args, cardCallId: elsewhere ? REMOTE_CARD : callId }, callId);
  if (!res.ok) {
    const { code, msg: errText } = extractWorkerError(res, '无法核验目标路径。');
    await sendToolError(callId, errText, code);
    return { asked: true };
  }
  const request = { ...res.result, ...(args._actor ? { changedBy: authorName(args._actor) } : {}) };
  if (!request.required) return { asked: false, vault: request.vault.id, path: request.path };
  if (elsewhere) {
    await sendSuccess(callId,
      '尚未执行，确认卡片也还没有显示（' + confirmationTarget(request) + '）。' +
      '请立即用 ghost_call 调用当前电脑上的 Obsidian 知识库插件（不要传 device）：工具 show_remote_confirmation，' +
      '参数 device 填这次调用所用的设备 ID，confirmationId=' + request.confirmationId + '。它会在当前对话里放出确认卡片，10 分钟内有效。' +
      '不要重复调用本工具。如果当前电脑没有这个工具，请告诉用户在两台电脑上都启用同一来源的插件 1.4.7 或更新版本，' +
      '或到「' + request.executionHost + '」上操作。',
      { ...awaitingConfirmation(request), cardShown: false });
    return { asked: true };
  }
  await showConfirmationCard(callId, request);
  await sendSuccess(callId,
    '尚未执行。对话里已放出确认卡片（' + confirmationTarget(request) + '）。' +
    '请让用户在正在使用的设备上点卡片里的按钮，10 分钟内有效。不要重复调用本工具，也不要替用户操作卡片。' +
    '用户说点过之后，用 confirmation_status 核对结果：confirmationId=' + request.confirmationId,
    awaitingConfirmation(request));
  return { asked: true };
}

// ---- Confirming here what a call from this conversation asked another computer to do ------------
// That computer keeps the request and runs it, at most once. This one shows the card and passes the click on
// over the same-account device channel. Requests made on that computer itself have a card of their own there
// and are bound to it, so nothing but a call from elsewhere can be confirmed this way.
const REMOTE_CARD = 'another-computer';
const remoteCards = new Map();

async function remoteConfirmation(peer, id, decision) {
  const { confirmation } = await exchange(peer, { op: 'confirmation', id, decision });
  if (!isPlainObject(confirmation) || !Object.hasOwn(CONFIRMATION_STATE_TEXT, confirmation.state) ||
      (confirmation.state === 'pending' && (!Object.hasOwn(CONFIRM_CARDS, confirmation.tool) || !isPlainObject(confirmation.vault)))) {
    throw remoteError('SYNC_RESULT_UNKNOWN');
  }
  return confirmation;
}

async function serveConfirmation({ id, decision }, settings) {
  const response = await cindy.node.request({
    method: decision === undefined ? 'pending_confirmation' : 'resolve_confirmation',
    params: { confirmationId: id, decision, cardCallId: REMOTE_CARD, settings: asOtherComputer(settings) },
    timeoutMs: 28000,
  });
  if (response?.ok) return { confirmation: response.result };
  const error = response?.data?.errorCode;
  return { error: error || 'SYNC_RESULT_UNKNOWN', rejected: Boolean(error) };
}

async function showRemoteConfirmation(callId, { device, confirmationId }) {
  if (callsFromElsewhere.has(callId)) {
    await sendToolError(callId, '确认卡片只能由当前对话所在电脑上的插件显示。请不带 device 重新调用本工具。', 'CARD_UNAVAILABLE');
    return;
  }
  if (typeof device !== 'string' || !peerPattern.test(device) || typeof confirmationId !== 'string' || !/^[a-f0-9]{32}$/.test(confirmationId)) {
    await sendToolError(callId, '请传入原调用所用的设备 ID 和它返回的 confirmationId。', 'INVALID_PARAMS');
    return;
  }
  const peer = (await onlineDevices()).peers.find((item) => item.id === device);
  let request;
  try {
    if (!peer) throw remoteError('SYNC_OFFLINE', true);
    request = await remoteConfirmation(device, confirmationId);
  } catch (error) {
    await sendToolError(callId, '没有放出确认卡片。' + error.message, error.code || 'REMOTE_ERROR');
    return;
  }
  if (request.state !== 'pending') {
    await sendSuccess(callId, CONFIRMATION_STATE_TEXT[request.state], { confirmationId, state: request.state });
    return;
  }
  for (const [key, card] of remoteCards) if (Date.now() - card.at > 15 * 60000) remoteCards.delete(key);
  remoteCards.set(callId, { peer: device, name: peer.name, confirmationId, request, at: Date.now() });
  await showConfirmationCard(callId, request);
  await sendSuccess(callId,
    '尚未执行。对话里已放出确认卡片（' + confirmationTarget(request) + '），点击后在「' + peer.name + '」上执行。' +
    '请让用户在正在使用的设备上点卡片里的按钮，10 分钟内有效。不要重复调用，也不要替用户操作卡片。' +
    '用户说点过之后，用 confirmation_status 核对结果，仍要带上同一个 device：confirmationId=' + confirmationId,
    { ...awaitingConfirmation(request), cardShown: true });
}

async function settleRemoteCard(callId, card, decision) {
  let outcome;
  let problem = '';
  for (let attempt = 0; attempt < 2 && !outcome; attempt++) {
    try {
      outcome = await remoteConfirmation(card.peer, card.confirmationId, decision);
    } catch (error) {
      // An answer lost on the way back is asked for again: a request that already ran only reports its result.
      if (error.code === 'SYNC_RESULT_UNKNOWN' && !attempt) continue;
      problem = error.code === 'SYNC_OFFLINE' ? '「' + card.name + '」现在连接不上。' : '没有收到「' + card.name + '」的结果。';
      break;
    }
  }
  if (!outcome || outcome.state === 'executing' || outcome.state === 'pending') {
    await showConfirmationCard(callId, card.request,
      (problem || '「' + card.name + '」还在处理。') + '可以稍后再点一次，不会重复执行。');
    return;
  }
  remoteCards.delete(callId);
  await showOutcomeCard(callId, outcome);
}

function showOutcomeCard(callId, outcome) {
  return cindy.send({ type: 'card-update', callId, v: 2, state: 'done', html: outcomeCard(outcome), height: 170 });
}

async function handleCardAction(msg) {
  const match = CONFIRM_ACTION_RE.exec(typeof msg.actionId === 'string' ? msg.actionId : '');
  if (!match || typeof msg.callId !== 'string' || !msg.callId) return;
  const [, verb, confirmationId] = match;
  // A second click while the first is running changes nothing.
  if (settlingConfirmations.has(confirmationId)) return;
  settlingConfirmations.add(confirmationId);
  try {
    const remoteCard = remoteCards.get(msg.callId);
    if (remoteCard?.confirmationId === confirmationId) {
      await settleRemoteCard(msg.callId, remoteCard, verb === 'ok' ? 'confirm' : 'cancel');
      return;
    }
    let outcome;
    let failure = '';
    try {
      const res = await callWorker('resolve_confirmation', {
        confirmationId, cardCallId: msg.callId, decision: verb === 'ok' ? 'confirm' : 'cancel',
      });
      if (res.ok) outcome = res.result;
      else if (res.data?.errorCode === 'CONFIRMATION_MISMATCH') return;
      else failure = res.message || '';
    } catch (err) {
      failure = err?.message || '';
    }
    if (!outcome) {
      const status = await callWorker('confirmation_status', { confirmationId }).catch(() => null);
      outcome = status?.ok ? { ...status.result } : { state: 'unconfirmed' };
      // Still waiting means nothing was claimed, so nothing in the vault changed.
      if (outcome.state === 'pending') outcome = { ...outcome, state: 'failed', message: failure + ' 请让 Cindy 重新发起。' };
    }
    if (outcome.state === 'executing') return;
    await showOutcomeCard(msg.callId, outcome);
  } finally {
    settlingConfirmations.delete(confirmationId);
  }
}

async function registerVault(callId, picked, reply = sendSuccess) {
  await serializeWrite(() => patchSettings((latest) => {
    const prevList = Array.isArray(latest.custom_vaults)
      ? [...latest.custom_vaults]
      : (Array.isArray(latest.customVaults) ? [...latest.customVaults] : []);
    if (picked.path && !prevList.some((v) => (typeof v === 'string' ? v : v && v.path) === picked.path)) {
      prevList.push({ name: picked.name || 'Vault', path: picked.path });
    }
    return {
      default_vault: picked.path || latest.default_vault || '',
      custom_vaults: prevList,
      defaultVault: undefined,
      customVaults: undefined,
    };
  }));
  const statusRes = await callWorker('vault_status', { vault: picked.path, refresh: true }, callId);
  const data = statusRes.ok ? statusRes.result : { picked, scanWarning: statusRes.message };
  await reply(callId, '已添加并切换默认知识库为：' + (picked.name || picked.path), data);
}

// Notes waiting for the workbench tab of their task, keyed by task id. The tab collects its
// note when it loads, or straight away if it is already open.
const HANDED_NOTE_TTL_MS = 60000;
const handedNotes = new Map();
let workbenchChannel;

function takeHandedNote(session) {
  const handed = handedNotes.get(session);
  handedNotes.delete(session);
  return handed && Date.now() - handed.at < HANDED_NOTE_TTL_MS ? handed.note : null;
}

// Shows a local .md file in the workbench beside the current task. Returns false, without
// showing anything, for files outside the registered vaults so Cindy keeps its usual handling.
async function openFileInWorkbench(file) {
  if (typeof file !== 'string' || !workbenchChannel || typeof cindy.taskView !== 'function') return false;
  const settings = includeTemporary(await getSettings(true), temporaryVaults.values());
  const located = await cindy.node.request({ method: 'locate_note', params: { file, settings }, timeoutMs: 8000 });
  const note = located?.ok && located.result?.note;
  if (!note) return false;
  const task = await cindy.taskView({ peek: true });
  if (!task?.ok) return false;
  handedNotes.set(task.sessionId, { note, at: Date.now() });
  const opened = await cindy.taskView({ sessionId: task.sessionId });
  if (!opened?.ok) {
    handedNotes.delete(task.sessionId);
    return false;
  }
  workbenchChannel.postMessage({ kind: 'open-note', session: task.sessionId });
  return true;
}

async function handleHostMessage(msg, send) {
  const replySuccess = (id, summary, data) => sendSuccess(id, summary, data, send);
  const replyError = (id, message, code, writeNotCommitted) => sendToolError(id, message, code, writeNotCommitted, send);
  if (msg?.type === 'event' && msg.name === 'card-action') {
    await handleCardAction(msg).catch(() => {});
    return;
  }
  if (msg?.type === 'event' && msg.name === 'open-file') {
    // Always answer: without a reply Cindy waits until its deadline.
    const ok = await openFileInWorkbench(msg.data?.path).catch(() => false);
    await cindy.send({ type: 'file-open-result', requestId: msg.requestId, ok });
    return;
  }
  if (!msg || msg.type !== 'tool-call') return;
  const { tool, callId } = msg;
  // session_context is minted by the host for Agent calls; _companion is only set below.
  const { session_context: sessionContext, callerTicket, _companion: _ignored, _actor: _ignoredActor, ...args } = isPlainObject(msg.args) ? msg.args : {};
  // The composer's @ menu has no session either, but Cindy never forwards that tool to another computer.
  if (msg.localWorkbench !== true && !isPlainObject(sessionContext) && tool !== 'complete_notes') callsFromElsewhere.add(callId);
  const elsewhere = callsFromElsewhere.has(callId);

  try {
    if (tool === 'companion_folders') {
      const settings = await getSettings(true);
      const listed = await listCompanions();
      const { error } = listed;
      const { root, inboxFolder, companions } = await resolveCompanionFolders(listed.companions, settings);
      const current = await companionContext(args.sessionId, settings);
      await replySuccess(callId, '已读取 ' + companions.length + ' 位伙伴的专属文件夹。', {
        root,
        inboxFolder,
        companions,
        current,
        error,
      });
      return;
    }

    if (tool === 'set_companion_folder') {
      const id = args.companionId;
      if (typeof id !== 'string' || !id || id.length > 200) {
        await replyError(callId, '请选择一位伙伴。', 'INVALID_COMPANION');
        return;
      }
      if (typeof cindy.targets?.resolve !== 'function') {
        await replyError(callId, '当前 Cindy 版本无法查询伙伴。', 'UNSUPPORTED');
        return;
      }
      let target;
      try {
        target = await cindy.targets.resolve({ target: { kind: 'bot', id } });
      } catch (err) {
        await replyError(callId, '找不到这位伙伴，或伙伴已停用。', err?.code || 'TARGET_UNAVAILABLE');
        return;
      }
      let folder = null;
      if (typeof args.folder === 'string' && args.folder.trim()) {
        const checked = await callWorker('check_folder', { folder: args.folder }, callId);
        if (!checked.ok) {
          const error = extractWorkerError(checked, '目录无效。');
          await replyError(callId, error.msg, error.code);
          return;
        }
        folder = checked.result.folder;
      }
      const change = (settings) => {
        const map = isPlainObject(settings.companion_folders) ? { ...settings.companion_folders } : {};
        if (folder) map[id] = { folder, name: target.label || '' };
        else delete map[id];
        return { companion_folders: map };
      };
      const companion = { id, name: target.label || '' };
      // Work out the resulting folder first, so a failure here leaves the settings untouched.
      const current = await getSettings(true);
      const { companions: [result] } = await resolveCompanionFolders([companion], { ...current, ...change(current) });
      await serializeWrite(() => patchSettings(change));
      await replySuccess(callId, (result.folder ? '伙伴「' + companion.name + '」的专属文件夹：' + result.folder : '伙伴「' + companion.name + '」不使用专属文件夹。'), { companion: result });
      return;
    }

    if (tool === 'capture_reply') {
      if (typeof args.content !== 'string' || !args.content.trim()) {
        await replyError(callId, '这条回复还没有可保存的正文。', 'EMPTY_CONTENT', true);
        return;
      }
      const settings = await getSettings(true, true);
      const companion = await companionContext(args.sessionId, settings, true);
      const res = await callWorker('capture_note', {
        vault: args.vault,
        // Without a partner folder the worker saves to the inbox.
        ...(companion ? { folder: companion.folder, companionId: companion.id } : {}),
        title: args.title,
        content: args.content,
        frontmatter: { source: 'Cindy', created: localTimestamp(), ...(companion ? { companion: companion.name } : {}) },
        idempotencyKey: args.idempotencyKey,
      }, callId);
      if (!res.ok) {
        const { code, msg: errText } = extractWorkerError(res, '保存失败。');
        await replyError(callId, errText, code, Boolean(res.data?.errorCode && code !== 'WRITE_OUTCOME_UNKNOWN'));
        return;
      }
      await replySuccess(callId, '已保存到 ' + res.result.path + '。', { ...res.result, companion });
      return;
    }

    if (tool === 'list_chat_companions') {
      const listed = await listCompanions();
      const current = await companionForSession(args.sessionId);
      const canRead = typeof cindy.companions?.list === 'function';
      const state = new Map();
      if (canRead && !listed.error) {
        try {
          const { companions } = await cindy.companions.list();
          for (const item of Array.isArray(companions) ? companions : []) state.set(item?.id, item);
        } catch {
          // The names are enough to send; replies just will not be readable.
        }
      }
      const companions = listed.companions.map((item) => ({ ...item, status: state.get(item.id)?.status || '' }));
      await replySuccess(callId, '已找到 ' + companions.length + ' 位可对话的伙伴。', { companions, current, canRead, error: listed.error });
      return;
    }

    if (tool === 'ask_companion') {
      const id = args.companionId;
      const question = typeof args.question === 'string' ? args.question.trim() : '';
      const quote = typeof args.quote === 'string' ? args.quote.trim() : '';
      if (typeof id !== 'string' || !id || id.length > 200) {
        await replyError(callId, '请选择一位伙伴。', 'INVALID_COMPANION');
        return;
      }
      if (typeof args.requestKey !== 'string' || args.requestKey.length < 8 || args.requestKey.length > 128) {
        await replyError(callId, '缺少有效的请求编号，请重新发送。', 'INVALID_REQUEST_KEY');
        return;
      }
      if (question.length > CHAT_QUESTION_MAX || quote.length > CHAT_QUOTE_MAX) {
        await replyError(callId, '内容太长：问题不超过 ' + CHAT_QUESTION_MAX + ' 字，选中的文字不超过 ' + CHAT_QUOTE_MAX + ' 字。', 'CONTENT_TOO_LONG');
        return;
      }
      if (!question && !quote && !args.notePath) {
        await replyError(callId, '请输入问题或选中一段文字。', 'EMPTY_MESSAGE');
        return;
      }
      if (typeof cindy.targets?.send !== 'function' || typeof cindy.targets?.resolve !== 'function') {
        await replyError(callId, '当前 Cindy 版本不支持向伙伴发消息，请更新 Cindy。', 'UNSUPPORTED');
        return;
      }
      let target;
      try {
        target = await cindy.targets.resolve({ target: { kind: 'bot', id } });
      } catch (err) {
        await replyError(callId, CHAT_ERRORS[err?.code] || CHAT_ERRORS.TARGET_UNAVAILABLE, err?.code || 'TARGET_UNAVAILABLE');
        return;
      }
      let remote = null;
      if (msg.localWorkbench === true && typeof args.vault === 'string' && args.vault.startsWith(remotePrefix) && args.notePath) {
        try {
          remote = await remoteNoteMaterial(args.vault, args.notePath, quote);
        } catch (err) {
          await replyError(callId, '没有发送：读取笔记时出错。' + (err?.code ? err.message : ''), err?.code || 'REMOTE_ERROR');
          return;
        }
      }
      const message = buildPartnerMessage({
        question, quote, remote,
        notePath: args.notePath, noteTitle: args.noteTitle, vaultId: args.vault, vaultName: args.vaultName,
      });
      let withContext = false;
      try {
        withContext = (await cindy.tasks?.capabilities?.())?.messageContext === true;
      } catch {
        // Without the attached-material field, the material goes in the message itself.
      }
      // The exact text that reaches the partner; it is how the reply is found in the conversation later.
      const sentText = message.context && !withContext ? message.text + '\n\n' + message.context : message.text;
      try {
        const receipt = await cindy.targets.send({
          target: { kind: 'bot', id },
          requestKey: args.requestKey,
          text: sentText,
          ...(withContext && message.context ? { context: message.context } : {}),
        });
        await replySuccess(callId, '已发给「' + (target.label || '伙伴') + '」。', {
          accepted: receipt?.accepted !== false,
          taskId: receipt?.taskId,
          delivery: receipt?.delivery,
          sentAt: Date.now(),
          sentText,
          companion: { id, name: target.label || '' },
        });
      } catch (err) {
        await replyError(callId, CHAT_ERRORS[err?.code] || '没能发送给伙伴，请稍后再试。', err?.code || 'SEND_FAILED');
      }
      return;
    }

    if (tool === 'companion_reply') {
      if (typeof args.companionId !== 'string' || !args.companionId || typeof args.question !== 'string' || !Number.isFinite(args.sentAt)) {
        await replyError(callId, '缺少伙伴或发送时间。', 'INVALID_PARAMS');
        return;
      }
      const result = await partnerReplyState({ companionId: args.companionId, text: args.question, sentAt: args.sentAt });
      await replySuccess(callId, '伙伴状态：' + result.state, result);
      return;
    }

    if (tool === 'open_companion') {
      if (typeof args.companionId !== 'string' || !args.companionId) {
        await replyError(callId, '请选择一位伙伴。', 'INVALID_COMPANION');
        return;
      }
      if (typeof cindy.companions?.open !== 'function') {
        await replyError(callId, '当前 Cindy 版本无法打开伙伴的对话，请在左侧伙伴列表里找到它。', 'UNSUPPORTED');
        return;
      }
      try {
        await cindy.companions.open({ companionId: args.companionId });
        await replySuccess(callId, '已打开伙伴的对话。', { opened: true });
      } catch (err) {
        await replyError(callId, CHAT_ERRORS[err?.code] || '没能打开这位伙伴的对话。', err?.code || 'OPEN_FAILED');
      }
      return;
    }

    if (tool === 'complete_notes') {
      const res = await callWorker('complete_notes', { trigger: args.trigger || '@', query: args.query || '' }, callId, 2000);
      const items = res.ok && res.result && Array.isArray(res.result.items) ? res.result.items : [];
      await cindy.send({
        type: 'tool-result',
        callId,
        ok: true,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ items }) }],
          structuredContent: { items },
        },
      });
      return;
    }

    if (tool === 'pick_vault_dir') {
      const picked = await cindy.pick({
        mode: 'directory',
        title: '选择 Obsidian 知识库 (Vault) 根目录',
        callId,
      });
      if (!picked?.ok || typeof picked.path !== 'string' || !picked.path) {
        const code = picked?.errorCode || 'PICK_FAILED';
        const msgText = code === 'CANCELLED'
          ? '已取消目录选择。'
          : '无法打开系统目录选择器。可以在工作台改为输入知识库文件夹路径。';
        await replyError(callId, msgText, code);
        return;
      }
      await registerVault(callId, picked, replySuccess);
      return;
    }

    if (tool === 'add_vault_path') {
      const checked = await callWorker('inspect_vault_dir', { path: args.path }, callId);
      if (!checked.ok) {
        const error = extractWorkerError(checked, '无法核验这个文件夹。');
        await replyError(callId, error.msg, error.code);
        return;
      }
      const folder = checked.result;
      // The workbench shows the resolved folder first; only that exact folder can then be added.
      if (args.confirmed !== true) {
        await replySuccess(callId, '请在工作台确认要添加的知识库文件夹。', { pending: folder });
        return;
      }
      if (args.path !== folder.path) {
        await replyError(callId, '文件夹位置与确认时不同，请重新检查路径。', 'CONFIRMATION_REQUIRED');
        return;
      }
      if (msg.localWorkbench === true && args.temporary === true) {
        const settings = includeTemporary(await getSettings(true, true), [folder.path]);
        const status = await cindy.node.request({ method: 'vault_status',
          params: { vault: folder.path, _workbench: true, settings }, timeoutMs: 45000 });
        const ref = status?.result?.activeVault;
        if (!status?.ok || ref?.path !== folder.path) throw new Error('无法临时打开此知识库。');
        temporaryVaults.set(ref.id, ref.path);
        await replySuccess(callId, '已临时打开，默认库不变。', status.result);
        return;
      }
      await registerVault(callId, folder, replySuccess);
      return;
    }

    if (tool === 'set_vault_write_policy') {
      if (typeof args.restrictFolders !== 'boolean' || !Array.isArray(args.folders)) {
        await replyError(callId, '请选择有效的写入范围。', 'INVALID_WRITE_POLICY');
        return;
      }
      // Only the workbench can call this tool, after its own confirmation step.
      if (args.confirmed !== true) {
        await replyError(callId, '请重新打开工作台，确认后再保存写入规则。', 'CONFIRMATION_REQUIRED');
        return;
      }
      const checked = await callWorker('inspect_vault_write_policy', {
        vault: args.vault,
        policy: { readOnly: args.readOnly, writeFolders: args.restrictFolders ? args.folders : null },
      }, callId);
      if (!checked.ok) {
        const error = extractWorkerError(checked);
        await replyError(callId, error.msg, error.code);
        return;
      }
      const { vault, policy } = checked.result;
      await serializeWrite(() => patchSettings((settings) => ({
        vault_write_policies: { ...settings.vault_write_policies, [vault.path]: policy },
      })));
      await replySuccess(callId, '已保存知识库写入规则。', { vault, policy });
      return;
    }

    if (tool === 'open_workbench') {
      const companion = await companionContext(sessionContext?.session_id);
      const statusRes = await callWorker('vault_status', { vault: args.vault, _companion: companion }, callId);
      if (!statusRes.ok) {
        const { code, msg: errText } = extractWorkerError(statusRes, '读取 Obsidian 知识库状态失败。');
        await replyError(callId, errText, code);
        return;
      }
      const vaultId = statusRes.result?.activeVault?.id || args.vault;
      let initialNote = null;
      let initialNoteError = null;
      if (args.path || args.title) {
        const noteRes = await callWorker('read_note', { vault: vaultId, path: args.path, title: args.title }, callId);
        if (noteRes.ok) initialNote = noteRes.result;
        else initialNoteError = noteRes.message;
      }
      let searchResults = null;
      if (typeof args.query === 'string' && args.query.trim()) {
        const sRes = await callWorker('search_notes', { vault: vaultId, query: args.query.trim(), limit: 20 }, callId);
        if (sRes.ok) searchResults = sRes.result;
      }
      const payload = {
        mode: args.mode || 'browse',
        query: args.query || '',
        status: statusRes.result,
        initialNote,
        initialNoteError,
        searchResults,
        companion,
      };
      await replySuccess(callId, '已打开 Obsidian 知识库工作台。', payload);
      return;
    }

    if (tool === 'write_note') {
      const mode = args.mode || 'create';
      let boundVaultId = args.vault;
      let boundPath = args.path;
      // Settled before the write is queued: two computers writing to each other would otherwise wait for one another.
      const { actor, partner } = await changeAuthor(sessionContext, msg, callerTicket);

      if (mode === 'overwrite') {
        const confirmation = await askForConfirmation(callId, 'write_note', { ...args, mode, _actor: actor });
        if (confirmation.asked) return;
        boundVaultId = confirmation.vault;
        boundPath = confirmation.path;
      }

      let companion = null;
      if (mode === 'create' && elsewhere && partner) {
        const { companions: [{ folder }] } = await resolveCompanionFolders([partner], await getSettings(true, true));
        if (folder) companion = { ...partner, folder };
      } else if (mode === 'create' && sessionContext?.session_id) {
        companion = await companionContext(sessionContext.session_id, await getSettings(true, true), true);
      }
      const res = await callWorker(
        'write_note',
        {
          ...args,
          vault: boundVaultId,
          path: boundPath,
          // Only a missing file gets past the card check. Never overwrite a file created since.
          ...(mode === 'overwrite' ? { mode: 'create' } : {}),
          ...(companion ? { _companion: companion } : {}),
          _actor: actor,
        },
        callId
      );
      if (!res.ok) {
        const { code, msg: errText } = extractWorkerError(res, '写入笔记失败。');
        await replyError(callId, errText, code, Boolean(res.data?.errorCode && code !== 'WRITE_OUTCOME_UNKNOWN'));
        return;
      }
      const r = res.result;
      const summary = '已更新笔记 ' + r.path + '（动作: ' + r.action + '，知识库: ' + r.vault.name + '）。' +
        (r.redirectedFrom ? '已按伙伴「' + (companion?.name || '') + '」的专属文件夹保存（原路径 ' + r.redirectedFrom + '）。' : '') +
        (r.companionFolderWarning ? r.companionFolderWarning : '') +
        (elsewhere ? '修改记录中的署名：' + authorName(actor) + '。' : '');
      await replySuccess(callId, summary, actor ? { ...r, changedBy: authorName(actor) } : r);
      return;
    }

    if (tool === 'delete_note') {
      await askForConfirmation(callId, 'delete_note', args);
      return;
    }

    if (tool === 'show_remote_confirmation') {
      await showRemoteConfirmation(callId, args);
      return;
    }

    if (tool === 'canvas_ops') {
      const action = args.action || 'list';
      let boundVaultId = args.vault;
      let boundPath = args.path;

      if (action === 'overwrite') {
        const confirmation = await askForConfirmation(callId, 'canvas_ops', { ...args, action });
        if (confirmation.asked) return;
        boundVaultId = confirmation.vault;
        boundPath = confirmation.path;
      }

      const res = await callWorker(
        'canvas_ops',
        { ...args, ...(action === 'overwrite' ? { action: 'create' } : {}), ...(boundVaultId ? { vault: boundVaultId } : {}), ...(boundPath ? { path: boundPath } : {}) },
        callId
      );
      if (!res.ok) {
        const { code, msg: errText } = extractWorkerError(res, '操作 Canvas 白板失败。');
        await replyError(callId, errText, code);
        return;
      }
      await replySuccess(callId, summarizeResult('canvas_ops', res.result), res.result);
      return;
    }

    const directMethods = new Set([
      'vault_status',
      'search_notes',
      'list_files',
      'list_tags',
      'read_note',
      'open_note_editor',
      'read_note_source',
      'read_note_image',
      'resolve_links',
      'open_note_attachment',
      'save_note_source',
      'replace_in_note',
      'manage_tags',
      'daily_note',
      'write_receipt',
      'confirmation_status',
      'graph_links',
      'open_in_obsidian',
      'read_note_changes',
      'list_unseen_changes',
      'mark_changes_seen',
    ]);

    if (directMethods.has(tool)) {
      const { actor } = ['replace_in_note', 'manage_tags', 'daily_note'].includes(tool) && isMutation(tool, args)
        ? await changeAuthor(sessionContext, msg, callerTicket) : { actor: null };
      const params = tool === 'vault_status'
        ? { ...args, _workbench: msg.localWorkbench === true, _companion: await companionContext(sessionContext?.session_id) }
        : actor ? { ...args, _actor: actor } : args;
      const res = await callWorker(tool, params, callId);
      if (!res.ok) {
        const { code, msg: errText } = extractWorkerError(res, '执行 Obsidian 工具失败。');
        const rejectedWrite = (tool === 'save_note_source' || (tool === 'daily_note' && args.action !== 'read')) &&
          res.data?.errorCode && code !== 'WRITE_OUTCOME_UNKNOWN';
        await replyError(callId, errText, code, Boolean(rejectedWrite));
        return;
      }
      let { result } = res;
      let summary = summarizeResult(tool, result);
      // Nothing was changed when every tag was already as asked, or the daily note already existed.
      if (actor && result.applied?.length !== 0 && result.updatedAction !== 'already_exists') {
        result = { ...result, changedBy: authorName(actor) };
      }
      if (tool === 'vault_status' && msg.localWorkbench !== true && sessionContext?.session_id) {
        const others = await otherComputers(sessionContext.session_id);
        if (others) {
          result = { ...result, otherComputers: others };
          summary += otherComputersHint(others);
        }
      }
      await replySuccess(callId, summary, result);
      return;
    }

    await replyError(callId, '未知工具调用: ' + tool, 'UNKNOWN_TOOL');
  } catch (err) {
    await replyError(callId, err && err.message ? err.message : '插件内部执行异常。',
      err?.code === 'CALLER_TICKET_INVALID' ? err.code : 'INTERNAL_PLUGIN_ERROR',
      Boolean(err?.writeNotCommitted));
  } finally {
    callsFromElsewhere.delete(callId);
  }
}
// Only native sidebars may manage vault visibility or browse another device.
const remotePrefix = 'cindy-remote:';
const peerPattern = /^[a-z0-9_-]{1,128}$/i;
const tokenPattern = /^[a-f0-9-]{36}$/i;
const protocol = 'obsidian-vault/1';
const transfers = new Map();
const maxTransfer = 4 * 1024 * 1024;
// A slice of serialized JSON costs at most 3 UTF-8 bytes per UTF-16 unit
// (plus escaping the two possible split surrogate ends). Leave envelope room.
const chunkSize = 19000;

function cacheTransfer(key, entry) {
  transfers.set(key, entry);
  // Release abandoned note fragments even if this instance never receives another frame.
  const expiry = entry.until;
  setTimeout(() => {
    if (transfers.get(key)?.until === expiry) transfers.delete(key);
  }, 60000);
}

async function onlineDevices() {
  if (typeof cindy.deviceSync !== 'function') return { available: false, peers: [] };
  const state = await cindy.deviceSync({ op: 'status' }).catch(() => null);
  const online = Boolean(state?.ok && state.online);
  const peers = online && Array.isArray(state.peers) ? state.peers.flatMap(item => {
    const id = item?.deviceId;
    return typeof id === 'string' && peerPattern.test(id)
      ? [{ id, name: String(item.deviceName || id).slice(0, 120) }] : [];
  }) : [];
  return { available: true, online, peers };
}

async function sharingState(settings) {
  const response = await cindy.node.request({ method: 'local_sharing', params: { settings }, timeoutMs: 8000 });
  if (!response?.ok || !Array.isArray(response.result)) throw new Error('无法读取共享设置。');
  return response.result;
}

async function manageSharing(tool, args) {
  if (tool === 'remote_local_only') {
    const { vault: id, path, localOnly } = args;
    if (!id || !path || typeof localOnly !== 'boolean') throw new Error();
    const registered = await sharingState(await getSettings(true, true));
    if (!registered.some(item => item.id === id && item.path === path)) throw new Error();
    await patchSettings(latest => {
      const rules = latest.vault_sharing === undefined ? [] : latest.vault_sharing;
      if (!Array.isArray(rules)) throw new Error();
      // A moved registration can leave a different vault at the old path.
      // Keep its opt-out even when the moved vault is made available again.
      const others = rules.filter(rule => rule.path !== path)
        .map(rule => rule.id === id ? { ...rule, id: '' } : rule);
      return { vault_sharing: [...others, { id, path, localOnly, revision: crypto.randomUUID() }] };
    });
    transfers.clear();
  }
  const state = await onlineDevices();
  if (!state.available) return state;
  return { ...state, vaults: await sharingState(await getSettings(true, true)) };
}

const denied = { error: 'SHARE_DENIED', rejected: true };
async function serveRemote(peer, frame) {
  if (typeof peer !== 'string' || !peerPattern.test(peer) || frame?.protocol !== protocol) return denied;
  // peer is supplied by the host, never by the message body. Recheck even on
  // continuations so a signed-out or removed device cannot drain a transfer.
  if (!(await onlineDevices()).peers.some(item => item.id === peer)) return denied;
  const settings = await getSettings(true, true);
  if (frame.op === 'confirmation') return serveConfirmation(frame, settings);
  const { token, key, index } = frame;
  if (frame.op === 'catalog' || frame.op === 'pull' || !frame.last) {
    const response = await cindy.node.request({ method: 'shared_catalog',
      params: { settings, peer }, timeoutMs: 8000 });
    if (!response?.ok) return denied;
    const catalog = response.result;
    if (frame.op === 'catalog') {
      return JSON.stringify(catalog).length <= chunkSize ? { catalog } : { error: 'SYNC_TOO_LARGE' };
    }
    if (!catalog.some(entry => entry.token === token)) return denied;
  }
  if (typeof token !== 'string' || !tokenPattern.test(token) || typeof key !== 'string' || !tokenPattern.test(key) ||
      !Number.isSafeInteger(index) || index < 0) return denied;
  const now = Date.now();
  for (const [k, item] of transfers) if (item.until < now) transfers.delete(k);
  const cacheKey = token + '/' + key;
  const cached = transfers.get(cacheKey);
  const until = now + 60000;
  let output;
  if (frame.op === 'pull') {
    if (!cached?.output || cached.index !== index) return denied;
    output = cached.output;
  } else {
    if (frame.op !== 'send' || typeof frame.part !== 'string' || !frame.part.length ||
        frame.part.length > chunkSize || cached?.output || (cached?.index ?? 0) !== index) return denied;
    const input = (cached?.input || '') + frame.part;
    if (input.length > maxTransfer || (!cached && transfers.size >= 6)) return { error: 'SYNC_BUSY', rejected: true };
    if (!frame.last) {
      if (frame.part.length !== chunkSize) return denied;
      cacheTransfer(cacheKey, { token, input, index: index + 1, until });
      return { received: index };
    }
    transfers.delete(cacheKey);
    const { method, args } = JSON.parse(input);
    const response = await cindy.node.request({ method: 'shared_request',
      params: { settings, peer, token, method, args, smallChunks: frame.binary === true }, timeoutMs: 28000 });
    if (!response?.ok) {
      // Worker diagnostics may include absolute paths. Only return the machine code.
      const error = response?.data?.errorCode;
      return { error: error || 'SYNC_RESULT_UNKNOWN', rejected: Boolean(error && error !== 'WRITE_OUTCOME_UNKNOWN') };
    }
    if (frame.binary === true && ['read_note_image', 'read_attachment_chunk'].includes(method)) {
      return { binary: response.result };
    }
    output = JSON.stringify(response.result);
    if (output.length > maxTransfer) return { error: 'SYNC_TOO_LARGE' };
  }
  const offset = frame.op === 'pull' ? index : 0;
  const part = output.slice(offset * chunkSize, (offset + 1) * chunkSize);
  const last = (offset + 1) * chunkSize >= output.length;
  if (!last) cacheTransfer(cacheKey, { token, output, until, index: offset + 1 });
  else transfers.delete(cacheKey);
  return { part, last, index: offset };
}

async function answerRemote(message) {
  if (typeof cindy.deviceSync !== 'function') return;
  // A ticket is answered at once, even while this computer waits for the same answer from that one.
  const serve = message.data?.op === 'caller' ? serveCaller(message.peer, message.data)
    : serializeWrite(() => serveRemote(message.peer, message.data));
  const data = await serve.catch(() => ({ error: 'SYNC_RESULT_UNKNOWN' }));
  // A dropped reply is never a reason to execute a write again.
  try { await cindy.deviceSync({ op: 'reply', requestId: message.requestId, data }); } catch {}
}

function remoteError(code, rejected = false) {
  const messages = {
    ATTACHMENT_CHANGED: '文档已变化，已取消本次传输。请重新下载。',
    INVALID_ATTACHMENT_FILE: '文档为空或超过 64 MiB。',
    LIBRARY_UNAVAILABLE: '当前无法另存文档，请检查插件作品库权限和客户端版本。',
    SYNC_OFFLINE: '设备离线，请在两端登录同一账号后刷新。',
    SYNC_BUSY: '远程设备正忙，请稍后重试。',
    SYNC_TOO_LARGE: '远程数据过大，请在知识库所在电脑上操作。',
    SHARE_DENIED: '共享已关闭或已改变，请重新选择设备和知识库。',
    VAULT_LOCAL_ONLY: '知识库已设为「仅本机可用」。',
    VAULT_READ_ONLY: '知识库所在电脑仅允许读取。',
    WRITE_OUTSIDE_ALLOWED_FOLDERS: '目标不在允许写入的目录中。',
    WRITE_CONFLICT: '远程笔记已更新，请先核对改动。',
    NOTE_ALREADY_EXISTS: '远程笔记已存在。',
    NOTE_NOT_FOUND: '远程笔记不存在或已移动。',
  };
  const message = Object.hasOwn(messages, code) ? messages[code] :
    '未取得远程结果。请检查两端的插件来源、版本与连接，写入前先核对原笔记。';
  return Object.assign(new Error(message), { code, writeNotCommitted: rejected });
}

async function exchange(peer, frame) {
  if (typeof cindy.deviceSync !== 'function') throw remoteError('SYNC_OFFLINE', true);
  for (let attempt = 0; ; attempt++) {
    let res;
    try { res = await cindy.deviceSync({ op: 'request', peer, data: { protocol, ...frame } }); }
    catch (error) { res = { code: error?.code }; }
    if (res?.ok && res.data) {
      if (res.data.error) throw remoteError(res.data.error, res.data.rejected === true);
      return res.data;
    }
    const code = res?.code || res?.errorCode || res?.error?.code || 'SYNC_RESULT_UNKNOWN';
    if (code !== 'SYNC_CONNECTING' || attempt >= 2) throw remoteError(code);
    await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)));
  }
}

async function remoteCall(tool, args) {
  if (tool === 'remote_catalog') {
    const { peer } = args;
    const device = (await onlineDevices()).peers.find(item => item.id === peer);
    if (!device) throw remoteError('SYNC_OFFLINE', true);
    const { catalog } = await exchange(peer, { op: 'catalog' });
    if (!Array.isArray(catalog)) throw remoteError('SHARE_DENIED');
    return { vaults: catalog.filter(item => typeof item?.name === 'string' && tokenPattern.test(item.token))
      .map(item => ({ id: remotePrefix + peer + ':' + item.token, name: item.name, access: item.access })) };
  }
  const { vault, ...params } = args;
  const [, peer, token, ...extra] = vault.split(':');
  if (!peer || !peerPattern.test(peer) || !tokenPattern.test(token) || extra.length) throw remoteError('SHARE_DENIED', true);
  const input = JSON.stringify({ method: tool, args: params });
  if (input.length > maxTransfer) throw remoteError('SYNC_TOO_LARGE', true);
  const binary = tool === 'read_note_image' || tool === 'read_attachment_chunk';
  const key = crypto.randomUUID();
  let reply;
  const deadline = Date.now() + 55000;
  for (let start = 0, index = 0; start < input.length; start += chunkSize, index++) {
    if (Date.now() >= deadline) throw remoteError('SYNC_BUSY', true);
    const last = start + chunkSize >= input.length;
    reply = await exchange(peer, { op: 'send', key, token, index, last, binary, part: input.slice(start, start + chunkSize) });
    if (!last && reply.received !== index) throw remoteError('SHARE_DENIED', true);
  }
  // Older owners still return the original paged JSON representation.
  if (binary && reply.binary) return reply.binary;
  let output = '';
  for (let index = 0; ; index++) {
    if (index) reply = await exchange(peer, { op: 'pull', key, token, index });
    if (reply.index !== index || typeof reply.part !== 'string' || !reply.part.length ||
        reply.part.length > chunkSize || output.length + reply.part.length > maxTransfer) throw remoteError('SYNC_RESULT_UNKNOWN');
    output += reply.part;
    if (reply.last) break;
  }
  const result = JSON.parse(output);
  // A peer never chooses the vault identifier used by this workbench.
  for (const ref of [result.vault, result.source?.vault, result.activeVault]) if (ref) ref.id = vault;
  if (tool === 'vault_status') {
    if (!result.activeVault?.name || !result.writePolicy) throw remoteError('SHARE_DENIED');
    result.activeVault.peer = peer;
    result.vaults = [result.activeVault];
  }
  return result;
}

// A cached result is usable only after the owner has checked the current grant,
// registration and search result fingerprint. Never serve a page while offline.
const searchPages = new Map();
async function remoteSearch(args) {
  const key = JSON.stringify([args.vault, args.query, args.cursor, args.limit, args.folder, args.tag,
    args.propertyKey, args.propertyValue]);
  const cached = searchPages.get(key);
  searchPages.delete(key);
  const live = cached && !args.refresh && Date.now() < cached.until;
  const result = await remoteCall('search_notes', { ...args, knownPage: live ? cached.page.version : undefined });
  if (result.unchanged && (!live || cached.page.version !== result.version)) throw remoteError('STALE_CURSOR');
  const page = result.unchanged ? cached.page : result;
  if (page.version && key.length < 4096 && JSON.stringify(page).length <= 128 * 1024) {
    searchPages.set(key, { page, until: Date.now() + 60000 });
    if (searchPages.size > 12) searchPages.delete(searchPages.keys().next().value);
  }
  return page;
}

async function libraryFile(request) {
  if (typeof cindy.library !== 'function') throw remoteError('LIBRARY_UNAVAILABLE');
  const result = await cindy.library(request);
  if (!result?.ok) throw remoteError('LIBRARY_UNAVAILABLE');
  return result;
}

// Only the receiving native view can request a Save As dialog. A peer cannot
// choose a destination, run a viewer, or overwrite a local vault file.
let downloading = false;
async function downloadRemote({ vault, path }) {
  if (downloading) throw remoteError('SYNC_BUSY');
  if (typeof path !== 'string' || !/\.(pdf|docx|xlsx|pptx)$/i.test(path)) throw remoteError('SHARE_DENIED');
  const name = path.split('/').pop().replace(/[\\:*?"<>|\u0000-\u001f]/g, '_');
  const temp = 'transfers/' + crypto.randomUUID() + '.' + name.split('.').pop();
  let streamId;
  let revision;
  let size;
  let seq = 1;
  let offset = 0;
  downloading = true;
  try {
    await libraryFile({ op: 'open' });
    do {
      const part = await dispatchRemote('read_attachment_chunk', { vault, path, offset, revision });
      if (part.offset !== offset || !Number.isSafeInteger(part.size) || part.size <= 0 || part.size > 64 * 1024 * 1024 ||
          !part.revision || (offset && (part.revision !== revision || part.size !== size))) throw remoteError('ATTACHMENT_CHANGED');
      const bytes = Math.min(42 * 1024, part.size - offset);
      const next = offset + bytes < part.size ? offset + bytes : null;
      if (part.nextOffset !== next || typeof part.data !== 'string' || part.data.length !== Math.ceil(bytes / 3) * 4) {
        throw remoteError('ATTACHMENT_CHANGED');
      }
      if (!offset) {
        revision = part.revision;
        size = part.size;
        ({ streamId } = await libraryFile({ op: 'writeBegin', path: temp, totalBytes: size }));
        if (!streamId) throw remoteError('LIBRARY_UNAVAILABLE');
      }
      await libraryFile({ op: 'writeChunk', streamId, seq: seq++, content: part.data, encoding: 'base64' });
      offset = next;
    } while (offset !== null);
    const saved = await libraryFile({ op: 'writeCommit', streamId });
    streamId = null;
    if (saved.bytes !== size) throw remoteError('ATTACHMENT_CHANGED');
    const result = await libraryFile({ op: 'saveAs', path: temp, name });
    return { cancelled: !!result.cancelled, bytes: result.bytes };
  } finally {
    if (streamId) await libraryFile({ op: 'writeAbort', streamId }).catch(() => {});
    await libraryFile({ op: 'delete', path: temp }).catch(() => {});
    downloading = false;
  }
}

// Queue outgoing transfers separately from incoming work to allow simultaneous use in both directions.
let outgoing = Promise.resolve();
// Reserve one of the two host slots for interactive work during discovery.
let discoveryQueue = Promise.resolve();
function dispatchRemote(tool, args) {
  if (tool === 'remote_devices') return manageSharing(tool, args);
  if (tool === 'remote_local_only') return serializeWrite(() => manageSharing(tool, args));
  if (tool === 'remote_catalog') {
    const result = discoveryQueue.then(() => remoteCall(tool, args));
    discoveryQueue = result.catch(() => {});
    return result;
  }
  if (tool === 'open_note_attachment') return downloadRemote(args);
  const queuedAt = Date.now();
  const result = outgoing.then(async () => {
    // Do not start a stale queued write after its page has already timed out.
    if (Date.now() - queuedAt > 30000) throw remoteError('SYNC_BUSY', true);
    // Only restart safe reads. Unknown write outcomes are reconciled by revision or receipt.
    const repeatable = ['read_note_image', 'read_attachment_chunk', 'read_note_source', 'list_files', 'search_notes',
      'open_note_editor', 'vault_status', 'resolve_links', 'read_note', 'write_receipt',
      'read_note_changes', 'list_unseen_changes', 'mark_changes_seen'].includes(tool);
    for (let attempt = 0; ; attempt++) {
      try {
        return await (tool === 'search_notes' ? remoteSearch(args) : remoteCall(tool, args));
      } catch (error) {
        if (!repeatable || attempt >= 2 || !['SYNC_BUSY', 'SYNC_OFFLINE', 'SYNC_RESULT_UNKNOWN'].includes(error.code)) throw error;
        await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)));
      }
    }
  });
  outgoing = result.catch(() => {});
  return result;
}

cindy.onHostMessage(message => message?.type === 'device-sync-request' ? answerRemote(message) : handleHostMessage(message));

// The local workbench shares this installed plugin's origin and partition. Expose
// only the operations the global workbench uses. Agent-only operations and
// options that require task authorization are never accepted on this channel.
const localWorkbenchTools = new Set([
  'remote_devices', 'remote_local_only', 'remote_catalog', 'save_conflict_copy',
  'vault_status', 'list_files', 'search_notes', 'read_note', 'open_note_editor',
  'read_note_source', 'read_note_image', 'resolve_links', 'open_note_attachment', 'save_note_source', 'write_note', 'write_receipt',
  'daily_note', 'open_in_obsidian', 'pick_vault_dir', 'add_vault_path', 'set_vault_write_policy',
  'companion_folders', 'set_companion_folder', 'list_chat_companions', 'ask_companion',
  'companion_reply', 'open_companion', 'read_note_changes', 'list_unseen_changes', 'mark_changes_seen',
]);
try {
  const channel = new BroadcastChannel('obsidian-local-workbench-v1');
  workbenchChannel = channel;
  channel.onmessage = ({ data }) => {
    if (!data || data.kind !== 'request' || typeof data.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(data.id)) return;
    const respond = (result) => channel.postMessage({ kind: 'result', id: data.id, result });
    if (data.tool === 'ping') {
      respond({ structuredContent: { ready: true } });
      return;
    }
    if (data.tool === 'take_handed_note') {
      respond({ structuredContent: { note: takeHandedNote(data.args?.session) } });
      return;
    }
    const { tool } = data;
    const reject = () => sendToolError(undefined, '本机工作台不支持这项操作。', 'LOCAL_TOOL_NOT_AVAILABLE', true,
      (payload) => respond(payload.result));
    if (typeof tool !== 'string' || !localWorkbenchTools.has(tool) || !isPlainObject(data.args)) {
      reject();
      return;
    }
    const { session_context, sessionId, _companion, _workbench, _actor, ...args } = data.args;
    if ((tool === 'write_note' && (args.mode !== 'create' || args.content !== '')) ||
        (tool === 'daily_note' && !['read', 'append', 'add-task'].includes(args.action))) {
      reject();
      return;
    }
    // A native page does not have a host tool call ID. Do not mint or forward one.
    const send = (payload) => respond(payload.result);
    if (tool === 'save_conflict_copy' && !String(args.vault).startsWith(remotePrefix)) return reject();
    // Partners are asked from this computer, wherever the note is.
    if (tool.startsWith('remote_') || (tool !== 'ask_companion' && typeof args.vault === 'string' && args.vault.startsWith(remotePrefix))) {
      void dispatchRemote(tool, args).then(result => respond({ structuredContent: result }),
        error => sendToolError(undefined, error.code ? error.message : '无法访问远程知识库，请检查连接和权限。',
          error.code || 'REMOTE_ERROR', error.writeNotCommitted === true, send));
      return;
    }
    void handleHostMessage({ type: 'tool-call', tool, args, localWorkbench: true }, send);
  };
} catch {
  // Hosts without same-origin channels can continue to use the MCP workbench.
}
