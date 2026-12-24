const $ = (selector) => document.querySelector(selector);
const fields = [
  { key: 'default_vault', legacy: 'defaultVault', fallback: '' },
  { key: 'inbox_folder', legacy: 'inboxFolder', fallback: 'Inbox' },
  { key: 'companion_folder_root', fallback: '伙伴', allowEmpty: true },
  { key: 'daily_folder', legacy: 'dailyFolder', fallback: '' },
  { key: 'font_size', fallback: 'default' },
  { key: 'font_weight', fallback: 'medium' },
  { key: 'line_height', fallback: 'default' },
  { key: 'insert_style', legacy: 'insertStyle', fallback: 'wikilink' },
];
let baseline = null;
let chinese = true;
let hostTheme = '';
const ui = (zh, en) => chinese ? zh : en;
const message = (value, tone = '') => { $('#msg').textContent = value; $('#msg').dataset.tone = tone; };
let channel = null;
try {
  channel = new BroadcastChannel('obsidian-vault');
} catch {
  // Without it the default vault is saved unchecked, and other views reload settings on their next request.
}

// Asks the plugin whether a default vault can be used. Resolves to '' when it can, or when nobody answers.
async function findVaultProblem(value) {
  if (!value || !channel) return '';
  await fetch('/wake').catch(() => {});
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const finish = (problem) => {
      clearTimeout(timer);
      clearInterval(retry);
      channel.removeEventListener('message', onMessage);
      resolve(problem);
    };
    const onMessage = ({ data }) => {
      if (data?.type === 'default-vault-checked' && data.id === id) finish(data.problem);
    };
    const timer = setTimeout(finish, 10000, '');
    channel.addEventListener('message', onMessage);
    // The plugin may still be starting after the wake call, so keep asking.
    const ask = () => channel.postMessage({ type: 'check-default-vault', id, value });
    const retry = setInterval(ask, 1000);
    ask();
  });
}

function showVaultProblem(problem) {
  const text = {
    VAULT_NOT_REGISTERED: ui('插件里没有这个知识库，或它的文件夹已经不在了。请在侧栏打开 Obsidian 知识库，点「+」添加，添加后会自动设为默认。',
      'This vault has not been added to the plugin, or its folder is gone. Open the workbench in the sidebar and choose + to add it. It then becomes the default.'),
    VAULT_AMBIGUOUS: ui('有多个知识库叫这个名字，请填写完整路径。', 'More than one vault has this name. Enter the full path.'),
  }[problem] ?? '';
  $('#vault-problem').textContent = text;
  $('#vault-problem').hidden = !text;
  $('#default_vault').setAttribute('aria-invalid', String(Boolean(text)));
}

async function checkShownVault() {
  const value = values().default_vault;
  const problem = await findVaultProblem(value);
  if (values().default_vault === value) showVaultProblem(problem);
}

function detectTheme(explicit) {
  if (explicit === 'light' || explicit === 'dark') return explicit;
  const rootStyle = getComputedStyle(document.documentElement);
  if (rootStyle.getPropertyValue('--color-text-primary').trim() || rootStyle.getPropertyValue('--text-primary').trim()) {
    const rawColor = getComputedStyle(document.body).color;
    const rgb = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/.exec(rawColor);
    if (rgb) {
      const luminance = (0.2126 * Number(rgb[1]) + 0.7152 * Number(rgb[2]) + 0.0722 * Number(rgb[3])) / 255;
      return luminance < 0.5 ? 'light' : 'dark';
    }
  }
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function syncTheme(explicit) {
  const theme = detectTheme(explicit || hostTheme);
  if (document.documentElement.dataset.theme !== theme) document.documentElement.dataset.theme = theme;
  if (document.documentElement.style.colorScheme !== theme) document.documentElement.style.colorScheme = theme;
}

async function readSettings() {
  const response = await fetch('/kv');
  if (!response.ok) throw new Error('Settings unavailable');
  const settings = await response.json();
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Invalid settings');
  return settings;
}

async function localize() {
  try {
    const response = await fetch('/app-context');
    if (!response.ok) return;
    const { context } = await response.json();
    if (context?.theme === 'light' || context?.theme === 'dark') hostTheme = context.theme;
    syncTheme(hostTheme);
    chinese = /^(zh-CN|zh-Hans)(-|$)/i.test(context?.uiLocale ?? context?.locale ?? '');
    document.documentElement.lang = ui('zh-CN', 'en');
    for (const element of document.querySelectorAll('[data-en]')) {
      element.dataset.zh ??= element.textContent;
      element.textContent = ui(element.dataset.zh, element.dataset.en);
    }
  } catch {
    // The form remains usable if the host context cannot be loaded.
  }
}

function values() {
  return Object.fromEntries(fields.map(({ key, fallback, allowEmpty }) => {
    const control = $('#' + key);
    const trimmed = control.value.trim();
    return [key, allowEmpty ? trimmed : (trimmed || fallback)];
  }));
}

function updateSaveButton() {
  const current = values();
  $('#save').disabled = !baseline || $('#fields').disabled || fields.every(({ key }) => current[key] === baseline[key]);
}

async function load() {
  $('#retry').hidden = true;
  $('#fields').disabled = true;
  baseline = null;
  updateSaveButton();
  try {
    applySettings(await readSettings());
    $('#fields').disabled = false;
    message('');
    void checkShownVault();
  } catch {
    message(ui('读取设置失败，请重试。', 'Could not read preferences. Try again.'), 'danger');
    $('#retry').hidden = false;
  }
  updateSaveButton();
}

function applySettings(settings) {
  for (const { key, legacy, fallback } of fields) {
    const value = legacy ? (settings[key] ?? settings[legacy]) : settings[key];
    const field = $('#' + key);
    field.value = typeof value === 'string' ? value : fallback;
    if (['insert_style', 'font_size', 'font_weight', 'line_height'].includes(key) && !field.value) field.value = fallback;
  }
  baseline = values();
}

let scrollTimer = 0;
window.addEventListener('scroll', () => {
  document.documentElement.classList.add('is-scrolling');
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => document.documentElement.classList.remove('is-scrolling'), 900);
}, { capture: true, passive: true });
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => syncTheme());
new MutationObserver(() => syncTheme()).observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
syncTheme();

if (channel) {
  channel.addEventListener('message', ({ data }) => {
    if (data?.type !== 'settings-changed' || !baseline || $('#fields').disabled) return;
    // A vault was just added or switched in the workbench. Keep edits that are not saved yet.
    if ($('#save').disabled) void load();
    else void checkShownVault();
  });
}

$('#default_vault').addEventListener('input', () => showVaultProblem(''));
$('#preferences').oninput = updateSaveButton;
$('#preferences').onchange = updateSaveButton;
$('#retry').onclick = load;
$('#preferences').onsubmit = async (event) => {
  event.preventDefault();
  if ($('#save').disabled) return;
  const nextValues = values();
  for (const key of ['inbox_folder', 'companion_folder_root', 'daily_folder']) {
    const value = nextValues[key];
    if (value && /^[/\\]|^[A-Za-z]:|(?:^|[/\\])\.\.(?:$|[/\\])/.test(value)) {
      message(ui('收件箱、伙伴上级目录和日记目录须使用库内相对路径。', 'Use vault-relative paths for the inbox, partner root, and daily note folders.'), 'danger');
      $('#' + key).focus();
      return;
    }
  }
  $('#fields').disabled = true;
  updateSaveButton();
  message(ui('正在保存…', 'Saving…'));
  if (nextValues.default_vault !== baseline.default_vault) {
    const problem = await findVaultProblem(nextValues.default_vault);
    showVaultProblem(problem);
    if (problem) {
      message(ui('没有保存，请先修改「默认知识库」。', 'Not saved. Change the default vault first.'), 'danger');
      $('#fields').disabled = false;
      updateSaveButton();
      $('#default_vault').focus();
      return;
    }
  }
  try {
    let latest;
    const update = async () => {
      latest = await readSettings();
      for (const { key, legacy } of fields) {
        if (nextValues[key] === baseline[key]) continue;
        latest[key] = nextValues[key];
        if (legacy) delete latest[legacy];
      }
      const response = await fetch('/kv', { method: 'PUT', body: JSON.stringify(latest) });
      if (!response.ok) throw new Error('Save failed');
    };
    await (globalThis.navigator?.locks?.request('obsidian-vault-settings', update) ?? update());
    channel?.postMessage({ type: 'settings-changed' });
    applySettings(latest);
    message(ui('已保存。', 'Preferences saved.'), 'ok');
  } catch {
    message(ui('保存失败，已保留输入，请重试。', 'Could not save. Your edits are still here. Try again.'), 'danger');
  } finally {
    if (baseline) $('#fields').disabled = false;
    updateSaveButton();
  }
};

void localize().then(load);
