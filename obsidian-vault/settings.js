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
    try {
      const channel = new BroadcastChannel('obsidian-vault');
      channel.postMessage({ type: 'settings-changed' });
      channel.close();
    } catch {
      // Other views can reload settings on their next request.
    }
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
