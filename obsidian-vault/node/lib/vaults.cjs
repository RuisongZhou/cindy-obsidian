// Finds the registered vaults and resolves which one a request means.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const obsidianCli = require('../obsidian-cli.cjs');
const { makeError } = require('./errors.cjs');
const { safeRealpath } = require('./paths.cjs');
const { sharedVaults } = require('./sharing.cjs');

// How a vault is identified in tool results.
const vaultRef = (vault) => ({ id: vault.id, name: vault.name, path: vault.path });

function getObsidianConfigCandidates() {
  const home = os.homedir();
  const list = [];
  if (process.platform === 'darwin') {
    list.push(path.join(home, 'Library', 'Application Support', 'obsidian', 'obsidian.json'));
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    list.push(path.join(appData, 'obsidian', 'obsidian.json'));
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    list.push(path.join(xdg, 'obsidian', 'obsidian.json'));
    list.push(path.join(home, '.var', 'app', 'md.obsidian.Obsidian', 'config', 'obsidian', 'obsidian.json'));
  }
  return list;
}

function registeredVaults(settings) {
  const extraVaults = settings.custom_vaults ?? settings.customVaults;
  const byReal = new Map();

  for (const cfgPath of getObsidianConfigCandidates()) {
    try {
      if (!fs.existsSync(cfgPath)) continue;
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const vaultsObj = raw && typeof raw.vaults === 'object' ? raw.vaults : {};
      for (const [id, info] of Object.entries(vaultsObj)) {
        if (!info || typeof info.path !== 'string' || !info.path.trim()) continue;
        const resolved = path.resolve(info.path);
        const real = safeRealpath(resolved);
        let exists = false;
        if (real) {
          try { exists = fs.statSync(real).isDirectory(); } catch { exists = false; }
        }
        const key = real || resolved;
        byReal.set(key, {
          id: String(id),
          name: path.basename(resolved),
          path: real || resolved,
          configuredPath: resolved,
          open: Boolean(info.open),
          ts: Number(info.ts || 0),
          source: 'obsidian',
          exists,
        });
      }
    } catch {
      // ignore malformed obsidian.json
    }
  }

  if (Array.isArray(extraVaults)) {
    for (const item of extraVaults) {
      const p = typeof item === 'string' ? item : item && item.path;
      if (!p || typeof p !== 'string' || !p.trim()) continue;
      const resolved = path.resolve(p);
      const real = safeRealpath(resolved);
      const key = real || resolved;
      if (byReal.has(key)) continue;
      let exists = false;
      if (real) {
        try { exists = fs.statSync(real).isDirectory(); } catch { exists = false; }
      }
      const stableHash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
      byReal.set(key, {
        id: 'custom-' + stableHash,
        name: (item && typeof item.name === 'string' && item.name.trim()) ? item.name.trim() : path.basename(resolved),
        path: real || resolved,
        configuredPath: resolved,
        open: false,
        ts: 0,
        source: 'custom',
        exists,
      });
    }
  }

  return Array.from(byReal.values()).sort((a, b) => {
    if (a.open !== b.open) return a.open ? -1 : 1;
    return (b.ts || 0) - (a.ts || 0);
  });
}

// main.js marks the settings it passes along for a call from another computer. Every tool finds its vault
// here, so none of them can list, read or change a vault that is kept to this computer.
const visibleVaults = (settings, registered) =>
  (settings._fromOtherComputer === true ? sharedVaults(settings, registered) : registered);

const discoverVaults = (settings = {}) => visibleVaults(settings, registeredVaults(settings));

function findVaults(vaults, query) {
  const byId = vaults.find((v) => v.id === query);
  if (byId) return [byId];
  const qReal = path.isAbsolute(query) ? (safeRealpath(query) || path.resolve(query)) : null;
  if (qReal) {
    const byPath = vaults.find((v) => v.path === qReal || v.configuredPath === path.resolve(query));
    if (byPath) return [byPath];
  }
  return vaults.filter((v) => v.name.toLowerCase() === query.toLowerCase());
}

function resolveVault(params = {}) {
  const settings = params.settings && typeof params.settings === 'object' ? params.settings : {};
  const registered = registeredVaults(settings);
  const vaults = visibleVaults(settings, registered);
  const existing = vaults.filter((v) => v.exists);
  // Vaults that are only missing because this call comes from another computer.
  const keptHere = registered.filter((v) => v.exists && !existing.includes(v));
  const available = () => existing.map((v) => v.name + ' [id=' + v.id + ']').join(', ') || '无';

  const explicitReq = typeof params.vault === 'string' ? params.vault.trim() : '';
  const defaultSetting = typeof (settings.default_vault ?? settings.defaultVault) === 'string'
    ? String(settings.default_vault ?? settings.defaultVault).trim()
    : '';

  const defaultKeptHere = () => '那台电脑的默认知识库设为「仅本机可用」，不能从其他电脑访问。' +
    (existing.length ? '请用 vault 指定其他知识库: ' + available() : '那台电脑没有向其他电脑共享的知识库。');

  const matchRegistered = (query, sourceLabel) => {
    const found = findVaults(existing, query);
    if (found.length === 1) return found[0];
    if (found.length > 1) {
      throw makeError(
        'VAULT_AMBIGUOUS',
        '存在多个同名知识库 "' + query + '"，请改传具体的知识库 ID: ' + found.map((v) => v.id + ' (' + v.path + ')').join(', ')
      );
    }
    if (findVaults(keptHere, query).length) {
      throw makeError('VAULT_LOCAL_ONLY', sourceLabel === 'default' ? defaultKeptHere()
        : '这个知识库设为「仅本机可用」，或与这样的知识库重叠，不能从其他电脑访问。请在知识库所在电脑上操作，或在那台电脑的侧栏设置「跨设备共享」中取消勾选。');
    }
    throw makeError(
      'VAULT_NOT_REGISTERED',
      (sourceLabel === 'default'
        ? '插件设置中的默认知识库 "' + query + '" 不存在或未注册。'
        : '未找到已注册的知识库 "' + query + '"（出于安全限制，不允许直接传入未在 Obsidian 或插件设置中登记的任意目录）。') +
      ' 当前可用知识库: ' + available()
    );
  };

  if (params._sharedPath !== undefined) {
    const vault = existing.find(v => v.id === explicitReq && v.path === params._sharedPath);
    if (!vault) throw makeError('SHARE_DENIED', '共享已失效。');
    return { vault, vaults };
  }
  if (explicitReq) {
    return { vault: matchRegistered(explicitReq, 'explicit'), vaults };
  }
  if (defaultSetting) {
    return { vault: matchRegistered(defaultSetting, 'default'), vaults };
  }
  // Never fall through to a different vault than the one this request means on this computer.
  if (keptHere.includes(registered.find((v) => v.exists))) {
    throw makeError('VAULT_LOCAL_ONLY', defaultKeptHere());
  }
  if (existing.length > 0) {
    return { vault: existing[0], vaults };
  }
  throw makeError(
    'NO_VAULT_AVAILABLE',
    '本机尚未检测到可用的 Obsidian 知识库。请在工作台点击「添加知识库」选择文件夹，或先在 Obsidian 中创建知识库。'
  );
}

// Read-only queries prefer Obsidian's own index through its official CLI. Any failure
// (app closed, CLI turned off, vault not open, odd output) means "use the filesystem index".
async function withObsidianCli(vault, fn) {
  try {
    const session = await obsidianCli.sessionForVault(vault);
    return { ok: true, value: await fn(session) };
  } catch (err) {
    return { ok: false, reason: (err && err.code) || 'CLI_ERROR' };
  }
}

module.exports = { vaultRef, discoverVaults, resolveVault, withObsidianCli };
