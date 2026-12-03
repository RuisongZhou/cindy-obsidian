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
  if (mustRead) throw new Error('无法读取最新写入规则，本次修改已取消。');
  return cachedSettings || {};
}

async function patchSettings(patchObj) {
  const resGet = await fetch('/kv');
  if (!resGet.ok) {
    throw new Error('读取插件设置存储失败 (HTTP ' + resGet.status + ')');
  }
  const current = (await resGet.json()) || {};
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
    }
  };
}

function serializeWrite(operation) {
  const result = writeQueue.then(operation);
  writeQueue = result.catch(() => {});
  return result;
}

const companionCache = new Map();
let companionLookupDenied = false;
let openFilePending = false;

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
async function companionForSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200 || companionLookupDenied ||
      typeof cindy.targets?.resolve !== 'function') return null;
  const cached = companionCache.get(sessionId);
  if (cached && Date.now() - cached.at < 60000) return cached.value;
  let value = null;
  try {
    const target = await cindy.targets.resolve({ session: sessionId });
    if (target?.kind === 'bot' && typeof target.id === 'string') {
      value = { id: target.id, name: typeof target.label === 'string' ? target.label : '' };
    }
  } catch (err) {
    // Do not ask again after a refusal; saves fall back to the inbox.
    if (err?.code === 'PERMISSION_DENIED') companionLookupDenied = true;
  }
  companionCache.set(sessionId, { at: Date.now(), value });
  if (companionCache.size > 200) companionCache.delete(companionCache.keys().next().value);
  return value;
}

async function companionContext(sessionId, settings) {
  const companion = await companionForSession(sessionId);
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

// What the partner is told: the question as the visible text, the note and passage as attached material.
function buildPartnerMessage({ question, quote, notePath, noteTitle, vaultId, vaultName }) {
  const text = question || (quote
    ? '请解读我选中的这段内容：要点是什么，有哪些值得注意或存疑的地方？'
    : '请阅读这篇笔记并概括要点。');
  const lines = ['用户正在 Obsidian 知识库里阅读一篇笔记，并向你提问。'];
  if (vaultName || vaultId) lines.push('知识库：' + clipText(vaultName, 120) + (vaultId ? '（ID：' + clipText(vaultId, 80) + '）' : ''));
  if (notePath) lines.push('笔记：' + clipText(notePath, 300) + (noteTitle && noteTitle !== notePath ? '（标题：' + clipText(noteTitle, 120) + '）' : ''));
  if (quote) {
    lines.push('选中的内容：', ...quote.split(/\r?\n/).map((line) => '> ' + line));
    lines.push('需要全文时，可以用 Obsidian 知识库插件的 read_note 读取上面这篇笔记。');
  } else if (notePath) {
    lines.push('没有选中具体段落，问题针对整篇笔记，可以用 Obsidian 知识库插件的 read_note 读取它。');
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

async function callWorker(method, params, callId, timeoutMs = 45000) {
  const action = params?.action;
  const mutates = method === 'write_note' || method === 'save_note_source' || method === 'delete_note' || method === 'resolve_confirmation' ||
    method === 'capture_note' || method === 'import_markdown_file' ||
    (method === 'replace_in_note' && !params?.dryRun) ||
    (method === 'manage_tags' && params?.operation !== 'list') ||
    (method === 'daily_note' && Boolean(action) && action !== 'read') ||
    (method === 'canvas_ops' && Boolean(action) && action !== 'read' && action !== 'list');
  const run = async () => {
    const strict = mutates || method === 'inspect_write_target' || method === 'inspect_vault_write_policy' ||
      method === 'request_confirmation';
    const settings = await getSettings(strict, strict);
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
  danger: { accent: '#d64545', tint: 'rgba(214,69,69,0.13)' },
  warning: { accent: '#d9822b', tint: 'rgba(217,130,43,0.14)' },
  success: { accent: '#2f9e6b', tint: 'rgba(47,158,107,0.14)' },
  neutral: { accent: '#8a8a85', tint: 'rgba(138,138,133,0.16)' },
};
const CARD_BORDER = '1px solid var(--border-default,#e4e4e0)';
const CARD_INSET = 'background:rgba(127,127,127,0.08);border:' + CARD_BORDER + ';border-radius:10px;';
const CARD_MUTED = 'color:var(--text-secondary,#77776f);font-size:12px;line-height:1.5;';
const CARD_MONO = 'font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;';
const CARD_BUTTON = 'flex:1 1 120px;min-height:36px;padding:8px 16px;border-radius:9px;font-size:13px;font-weight:600;cursor:pointer;';

const cardDot = (accent, size = 8) => '<span style="display:inline-block;flex:none;width:' + size + 'px;height:' + size +
  'px;border-radius:50%;background:' + accent + ';"></span>';

// Cindy ticks the card's header as soon as the tool call returns, before anything has run, so a card
// that is still waiting says so ahead of everything else.
const CARD_PENDING_BADGE = '<div style="display:inline-flex;align-items:center;gap:7px;margin-bottom:10px;padding:3px 11px 3px 9px;' +
  'border-radius:999px;background:' + CARD_TONES.warning.tint + ';color:' + CARD_TONES.warning.accent + ';font-size:12px;font-weight:700;">' +
  cardDot(CARD_TONES.warning.accent, 7) + '<span>待确认 · 尚未执行</span></div>';

function cardShell(title, rows, { tone = 'neutral', lead = '', dot = false } = {}) {
  const { accent } = CARD_TONES[tone];
  return '<div style="overflow:hidden;border:' + CARD_BORDER + ';border-radius:14px;font-size:13px;line-height:1.55;' +
    'color:var(--text-primary,#1a1a1a);overflow-wrap:anywhere;">' +
    '<div style="height:4px;background:' + accent + ';"></div>' +
    '<div style="padding:14px 16px 16px;">' + lead +
    '<div style="display:flex;align-items:center;gap:8px;font-size:16px;font-weight:700;line-height:1.35;">' +
    (dot ? cardDot(accent, 10) : '') + '<span>' + escapeHtml(title) + '</span></div>' + rows + '</div></div>';
}

function cardRow(label, valueHtml) {
  return '<div style="display:flex;align-items:baseline;gap:10px;margin-top:4px;">' +
    '<span style="flex:none;width:44px;' + CARD_MUTED + '">' + label + '</span>' + valueHtml + '</div>';
}

function cardTarget(vaultName, filePath) {
  return '<div style="margin-top:12px;padding:9px 12px;' + CARD_INSET + '">' +
    cardRow('知识库', '<span style="min-width:0;font-weight:600;">' + escapeHtml(vaultName) + '</span>').replace('margin-top:4px;', 'margin-top:0;') +
    cardRow('文件', '<code style="flex:1;min-width:0;max-height:54px;overflow:auto;word-break:break-all;' + CARD_MONO + '">' +
      escapeHtml(filePath) + '</code>') + '</div>';
}

const cardChip = (text) => '<span style="padding:3px 10px;border-radius:999px;' + CARD_INSET + 'font-size:12px;font-weight:600;">' +
  escapeHtml(text) + '</span>';

function confirmationCard(request) {
  const kind = CONFIRM_CARDS[request.tool];
  const preview = request.preview || {};
  let detail = '';
  if (request.tool === 'write_note') {
    // A fixed-height box that scrolls, so a long excerpt never stretches the card.
    detail = '<div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-top:12px;">' +
      '<span style="font-weight:600;">新内容 · ' + escapeHtml(preview.chars) + ' 字</span>' +
      '<span style="' + CARD_MUTED + '">' + (preview.excerpt ? '开头预览' : '空白') + '</span></div>' +
      (preview.excerpt ? '<pre style="margin:6px 0 0;padding:8px 10px;max-height:108px;overflow:auto;white-space:pre-wrap;word-break:break-word;' +
        CARD_INSET + CARD_MONO + 'line-height:1.55;">' +
        escapeHtml(preview.excerpt) + (preview.chars > preview.excerpt.length ? '…' : '') + '</pre>' : '');
  } else if (request.tool === 'canvas_ops') {
    detail = '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:12px;">' +
      '<span style="' + CARD_MUTED + '">新白板</span>' +
      cardChip(preview.nodes + ' 个节点') + cardChip(preview.edges + ' 条连线') + '</div>';
  }
  const button = (verb, label, style) => '<button data-ghost-action="obs:' + verb + ':' + escapeHtml(request.confirmationId) +
    '" aria-label="' + escapeHtml(label) + '"' + (verb === 'ok' ? ' data-ghost-primary=""' : '') +
    ' style="' + CARD_BUTTON + style + '">' + escapeHtml(label) + '</button>';
  const { accent } = CARD_TONES.danger;
  return cardShell(kind.title,
    '<div style="margin-top:2px;' + CARD_MUTED + '">' + escapeHtml(kind.effect) + '</div>' +
    cardTarget(request.vault.name, request.path) + detail +
    '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:14px;">' +
    button('ok', kind.button, 'border:1px solid ' + accent + ';background:' + accent + ';color:#fff;') +
    button('no', '取消', 'border:' + CARD_BORDER + ';background:transparent;color:var(--text-primary,#1a1a1a);') + '</div>' +
    '<div style="margin-top:10px;' + CARD_MUTED + '">10 分钟内有效 · 在「' + escapeHtml(request.executionHost) + '」上执行</div>',
    { tone: 'warning', lead: CARD_PENDING_BADGE });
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
    (detail ? '<div style="margin-top:10px;max-height:72px;overflow:auto;' + CARD_MUTED + '">' + escapeHtml(detail) + '</div>' : ''),
  { tone, dot: true });
}

// Returns { asked: true } once the tool result is sent, or the checked target when nothing needs asking.
async function askForConfirmation(callId, tool, args) {
  const res = await callWorker('request_confirmation', { tool, args, cardCallId: callId }, callId);
  if (!res.ok) {
    const { code, msg: errText } = extractWorkerError(res, '无法核验目标路径。');
    await sendToolError(callId, errText, code);
    return { asked: true };
  }
  const request = res.result;
  if (!request.required) return { asked: false, vault: request.vault.id, path: request.path };
  await cindy.send({
    type: 'card-update',
    callId,
    v: 2,
    html: confirmationCard(request),
    height: { write_note: 430, canvas_ops: 330 }[tool] || 290,
  });
  const kind = CONFIRM_CARDS[tool];
  await sendSuccess(callId,
    '尚未执行。对话里已放出确认卡片（' + kind.title + ' 知识库「' + request.vault.name + '」中的 ' + request.path + '）。' +
    '请让用户在正在使用的设备上点卡片里的按钮，10 分钟内有效。不要重复调用本工具，也不要替用户操作卡片。' +
    '用户说点过之后，用 confirmation_status 核对结果：confirmationId=' + request.confirmationId,
    {
      status: 'awaiting_confirmation',
      committed: false,
      confirmationId: request.confirmationId,
      expiresAt: new Date(request.expiresAt).toISOString(),
      vault: { id: request.vault.id, name: request.vault.name },
      path: request.path,
    });
  return { asked: true };
}

async function handleCardAction(msg) {
  const match = CONFIRM_ACTION_RE.exec(typeof msg.actionId === 'string' ? msg.actionId : '');
  if (!match || typeof msg.callId !== 'string' || !msg.callId) return;
  const [, verb, confirmationId] = match;
  // A second click while the first is running changes nothing.
  if (settlingConfirmations.has(confirmationId)) return;
  settlingConfirmations.add(confirmationId);
  try {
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
    await cindy.send({
      type: 'card-update',
      callId: msg.callId,
      v: 2,
      state: 'done',
      html: outcomeCard(outcome),
      height: 170,
    });
  } finally {
    settlingConfirmations.delete(confirmationId);
  }
}

const CONFIRM_BUTTON_MAX = 12;
const CONFIRM_RETRY_CODES = new Set(['BUSY', 'RATE_LIMITED', 'UNAVAILABLE']);

// Host limits: body ≤300 and buttons ≤12 characters, one dialog at a time, 3 s between requests.
// A dialog that could not be shown is asked once more after the interval.
async function confirmWithRetry(spec) {
  const request = {
    ...spec,
    body: clip(spec.body, 300),
    ...(spec.confirmText ? { confirmText: clip(spec.confirmText, CONFIRM_BUTTON_MAX) } : {}),
    ...(spec.cancelText ? { cancelText: clip(spec.cancelText, CONFIRM_BUTTON_MAX) } : {}),
  };
  let answer = await cindy.confirm(request).catch(() => null);
  if (!answer?.ok && (!answer || CONFIRM_RETRY_CODES.has(answer.errorCode))) {
    await new Promise((resolve) => setTimeout(resolve, 3200));
    answer = await cindy.confirm(request).catch(() => null);
  }
  return answer;
}

async function registerVault(callId, picked, reply = sendSuccess) {
  const latest = await getSettings(true);
  const prevList = Array.isArray(latest.custom_vaults)
    ? [...latest.custom_vaults]
    : (Array.isArray(latest.customVaults) ? [...latest.customVaults] : []);
  if (picked.path && !prevList.some((v) => (typeof v === 'string' ? v : v && v.path) === picked.path)) {
    prevList.push({ name: picked.name || 'Vault', path: picked.path });
  }
  await serializeWrite(() => patchSettings({
    default_vault: picked.path || latest.default_vault || '',
    custom_vaults: prevList,
    defaultVault: undefined,
    customVaults: undefined,
  }));
  const statusRes = await callWorker('vault_status', { vault: picked.path, refresh: true }, callId);
  const data = statusRes.ok ? statusRes.result : { picked, scanWarning: statusRes.message };
  await reply(callId, '已添加并切换默认知识库为：' + (picked.name || picked.path), data);
}

async function openWithDefaultApp(file) {
  try {
    const res = await cindy.node.request({ method: 'open_with_default_app', params: { file }, timeoutMs: 10000 });
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

async function askToImportMarkdown(file, info, settings) {
  const listed = (await listCompanions()).companions;
  // Without partner folders the dialog still offers the inbox.
  const companions = listed.length
    ? await resolveCompanionFolders(listed, settings).then((data) => data.companions, () => [])
    : [];
  const folderOptions = [{ value: info.inboxFolder, label: '收件箱 · ' + info.inboxFolder }];
  for (const companion of companions) {
    if (companion.folder && !folderOptions.some((option) => option.value === companion.folder)) {
      folderOptions.push({ value: companion.folder, label: clip((companion.name || '伙伴') + ' · ' + companion.folder, 120) });
    }
    if (folderOptions.length >= 50) break;
  }
  const fields = [];
  if (info.vaults.length > 1) {
    fields.push({ type: 'select', key: 'vault', label: '知识库', required: true,
      options: info.vaults.slice(0, 50).map((vault) => ({ value: vault.id, label: clip(vault.name, 120) })) });
  }
  fields.push(
    { type: 'select', key: 'folder', label: '保存到', required: true, options: folderOptions },
    { type: 'text', key: 'customFolder', label: '其他目录', placeholder: '可选，例如 项目/调研', maxLength: 240 },
    { type: 'text', key: 'name', label: '笔记名称', required: true, maxLength: 120 },
  );
  const answer = await cindy.form({
    title: '添加到 Obsidian',
    description: clip('把「' + info.name + '」复制一份到 Obsidian 知识库，原文件保持不变。', 300),
    fields,
    values: { vault: info.defaultVault || info.vaults[0].id, folder: info.inboxFolder, customFolder: '', name: info.stem },
    submitText: '添加到 Obsidian',
    cancelText: '取消',
    action: { id: 'open', text: '用默认应用打开' },
  }).catch(() => null);

  // The open was already claimed, so any failure to ask falls back to the usual default-app open.
  if (!answer?.ok || (answer.outcome === 'action' && answer.action === 'open')) {
    await openWithDefaultApp(file);
    return;
  }
  if (answer.outcome !== 'submit') return;

  const values = answer.values || {};
  const vaultId = typeof values.vault === 'string' && values.vault ? values.vault : (info.defaultVault || info.vaults[0].id);
  const folder = (typeof values.customFolder === 'string' && values.customFolder.trim()) ||
    (typeof values.folder === 'string' && values.folder) || info.inboxFolder;
  const res = await callWorker('import_markdown_file', {
    file, vault: vaultId, folder, name: typeof values.name === 'string' ? values.name : info.stem, idempotencyKey: newRequestKey(),
  }).catch((err) => ({ ok: false, message: err?.message }));

  if (res.ok) {
    const saved = res.result;
    const shown = await confirmWithRetry({
      body: '已添加到知识库「' + saved.vault.name + '」：' + saved.path,
      confirmText: '打开笔记',
      cancelText: '完成',
    });
    if (shown?.ok && shown.confirmed) await callWorker('open_in_obsidian', { vault: saved.vault.id, path: saved.path }).catch(() => {});
    return;
  }
  const failure = await confirmWithRetry({
    body: '没有添加到 Obsidian：' + extractWorkerError(res, '保存失败。').msg,
    confirmText: '用默认应用打开',
    cancelText: '关闭',
  });
  if (failure?.ok && failure.confirmed) await openWithDefaultApp(file);
}

// Cindy hands over a local .md file the user is opening with the default app.
async function handleOpenFile(msg) {
  const requestId = msg.requestId;
  const file = msg.data?.path;
  const reply = (ok) => cindy.send({ type: 'file-open-result', requestId, ok });
  let settings;
  let info;
  try {
    settings = await getSettings(true);
    if (settings.md_open_prompt === false || typeof cindy.form !== 'function' || openFilePending || typeof file !== 'string') {
      await reply(false);
      return;
    }
    const res = await cindy.node.request({ method: 'inspect_markdown_file', params: { file, settings }, timeoutMs: 8000 });
    // Notes already in a vault and setups without a vault keep the usual open.
    if (!res?.ok || res.result.insideVault || !res.result.vaults.length) {
      await reply(false);
      return;
    }
    info = res.result;
  } catch {
    await reply(false);
    return;
  }
  openFilePending = true;
  try {
    await reply(true);
    await askToImportMarkdown(file, info, settings);
  } finally {
    openFilePending = false;
  }
}

async function handleHostMessage(msg, send) {
  const replySuccess = (id, summary, data) => sendSuccess(id, summary, data, send);
  const replyError = (id, message, code, writeNotCommitted) => sendToolError(id, message, code, writeNotCommitted, send);
  if (msg?.type === 'event' && msg.name === 'card-action') {
    await handleCardAction(msg).catch(() => {});
    return;
  }
  if (msg?.type === 'event' && msg.name === 'open-file') {
    // The dialog can stay open for minutes; do not hold up other host messages.
    void handleOpenFile(msg).catch(() => {});
    return;
  }
  if (!msg || msg.type !== 'tool-call') return;
  const { tool, callId } = msg;
  // session_context is minted by the host for Agent calls; _companion is only set below.
  const { session_context: sessionContext, _companion: _ignored, ...args } = isPlainObject(msg.args) ? msg.args : {};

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
      const companion = await companionContext(args.sessionId, settings);
      const res = await callWorker('capture_note', {
        vault: args.vault,
        // Without a partner folder the worker saves to the inbox.
        ...(companion ? { folder: companion.folder } : {}),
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
      const message = buildPartnerMessage({
        question, quote,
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

      if (mode === 'overwrite') {
        const confirmation = await askForConfirmation(callId, 'write_note', { ...args, mode });
        if (confirmation.asked) return;
        boundVaultId = confirmation.vault;
        boundPath = confirmation.path;
      }

      const companion = mode === 'create' ? await companionContext(sessionContext?.session_id) : null;
      const res = await callWorker(
        'write_note',
        {
          ...args,
          vault: boundVaultId,
          path: boundPath,
          ...(companion ? { _companion: companion } : {}),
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
        (r.companionFolderWarning ? r.companionFolderWarning : '');
      await replySuccess(callId, summary, r);
      return;
    }

    if (tool === 'delete_note') {
      await askForConfirmation(callId, 'delete_note', args);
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
        { ...args, ...(boundVaultId ? { vault: boundVaultId } : {}), ...(boundPath ? { path: boundPath } : {}) },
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
      'resolve_links',
      'save_note_source',
      'replace_in_note',
      'manage_tags',
      'daily_note',
      'write_receipt',
      'confirmation_status',
      'graph_links',
      'open_in_obsidian',
    ]);

    if (directMethods.has(tool)) {
      const params = tool === 'vault_status'
        ? { ...args, _workbench: msg.localWorkbench === true, _companion: await companionContext(sessionContext?.session_id) }
        : args;
      const res = await callWorker(tool, params, callId);
      if (!res.ok) {
        const { code, msg: errText } = extractWorkerError(res, '执行 Obsidian 工具失败。');
        const rejectedWrite = (tool === 'save_note_source' || (tool === 'daily_note' && args.action !== 'read')) &&
          res.data?.errorCode && code !== 'WRITE_OUTCOME_UNKNOWN';
        await replyError(callId, errText, code, Boolean(rejectedWrite));
        return;
      }
      await replySuccess(callId, summarizeResult(tool, res.result), res.result);
      return;
    }

    await replyError(callId, '未知工具调用: ' + tool, 'UNKNOWN_TOOL');
  } catch (err) {
    await replyError(callId, err && err.message ? err.message : '插件内部执行异常。', 'INTERNAL_PLUGIN_ERROR',
      Boolean(err?.writeNotCommitted));
  }
}
cindy.onHostMessage((message) => handleHostMessage(message));

// The local workbench shares this installed plugin's origin and partition. Expose
// only the operations the global workbench uses. Agent-only operations and
// options that require task authorization are never accepted on this channel.
const localWorkbenchTools = new Set([
  'vault_status', 'list_files', 'search_notes', 'read_note', 'open_note_editor',
  'read_note_source', 'resolve_links', 'save_note_source', 'write_note', 'write_receipt',
  'daily_note', 'open_in_obsidian', 'pick_vault_dir', 'add_vault_path', 'set_vault_write_policy',
  'companion_folders', 'set_companion_folder', 'list_chat_companions', 'ask_companion',
  'companion_reply', 'open_companion',
]);
try {
  const channel = new BroadcastChannel('obsidian-local-workbench-v1');
  channel.onmessage = ({ data }) => {
    if (!data || data.kind !== 'request' || typeof data.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(data.id)) return;
    const respond = (result) => channel.postMessage({ kind: 'result', id: data.id, result });
    if (data.tool === 'ping') {
      respond({ structuredContent: { ready: true } });
      return;
    }
    const { tool } = data;
    const reject = () => sendToolError(undefined, '本机工作台不支持这项操作。', 'LOCAL_TOOL_NOT_AVAILABLE', true,
      (payload) => respond(payload.result));
    if (typeof tool !== 'string' || !localWorkbenchTools.has(tool) || !isPlainObject(data.args)) {
      reject();
      return;
    }
    const { session_context, sessionId, _companion, _workbench, ...args } = data.args;
    if ((tool === 'write_note' && (args.mode !== 'create' || args.content !== '')) ||
        (tool === 'daily_note' && !['read', 'append', 'add-task'].includes(args.action))) {
      reject();
      return;
    }
    // A native page does not have a host tool call ID. Do not mint or forward one.
    const send = (payload) => respond(payload.result);
    void handleHostMessage({ type: 'tool-call', tool, args, localWorkbench: true }, send);
  };
} catch {
  // Hosts without same-origin channels can continue to use the MCP workbench.
}
