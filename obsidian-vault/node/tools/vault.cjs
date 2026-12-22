// Tools about a vault itself: status, folders, completion and opening it in Obsidian.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { detectObsidianCli } = require('../obsidian-cli.cjs');
const { relativeAttachmentTarget } = require('../lib/attachments.cjs');
const {
  companionFolder,
  companionRoot,
  inboxFolderSetting,
  normalizeCompanion,
} = require('../lib/companion.cjs');
const { formatMomentPattern, readDailyNoteConfig } = require('../lib/daily.cjs');
const { makeError } = require('../lib/errors.cjs');
const { isPathInsideRoot, relativeFolder, resolveSafeVaultTarget, safeRealpath } = require('../lib/paths.cjs');
const { listVaultDirectory } = require('../lib/search.cjs');
const { execFileAsync, executionHostName } = require('../lib/system.cjs');
const { scanVaultIndex } = require('../lib/vault-index.cjs');
const { discoverVaults, resolveVault, withObsidianCli, vaultRef } = require('../lib/vaults.cjs');
const { normalizeWritePolicy, vaultWritePolicy } = require('../lib/write-policy.cjs');

const handlers = {
  // A folder typed in the workbench, for users who cannot reach this computer's folder picker.
  async inspect_vault_dir(params = {}) {
    let input = typeof params.path === 'string' ? params.path.trim() : '';
    if (input === '~' || input.startsWith('~/')) input = path.join(os.homedir(), input.slice(1));
    if (!input || input.length > 1024 || /[\u0000-\u001f\u007f]/.test(input) || !path.isAbsolute(input)) {
      throw makeError('INVALID_VAULT_PATH', '请输入知识库文件夹的完整路径，例如 /Users/你/Documents/笔记。');
    }
    const real = safeRealpath(path.resolve(input));
    let isDirectory = false;
    try { isDirectory = Boolean(real) && fs.statSync(real).isDirectory(); } catch { isDirectory = false; }
    if (!isDirectory) throw makeError('VAULT_PATH_NOT_FOUND', '知识库所在电脑上没有这个文件夹。');
    if (path.parse(real).root === real || real === safeRealpath(os.homedir())) {
      throw makeError('INVALID_VAULT_PATH', '不能把磁盘根目录或用户主目录添加为知识库。');
    }
    let isVault = false;
    try { isVault = fs.lstatSync(path.join(real, '.obsidian')).isDirectory(); } catch { isVault = false; }
    if (!isVault) {
      throw makeError('NOT_AN_OBSIDIAN_VAULT', '这个文件夹里没有 .obsidian，不是 Obsidian 知识库。其他文件夹请在知识库所在电脑上用「添加知识库」选择。');
    }
    return { path: real, name: path.basename(real) };
  },

  // Which registered vault a file on this computer belongs to. Nested vaults: the innermost wins.
  async locate_note(params = {}) {
    const file = typeof params.file === 'string' && path.isAbsolute(params.file) ? safeRealpath(params.file) : null;
    const vault = file && discoverVaults(params.settings)
      .filter((item) => item.exists && isPathInsideRoot(item.path, file))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!vault) return { note: null };
    const notePath = path.relative(vault.path, file).split(path.sep).join('/');
    resolveSafeVaultTarget(vault.path, notePath, { mustExist: true });
    return { note: { vault: vault.id, path: notePath } };
  },

  async inspect_vault_write_policy(params = {}) {
    const { vault } = resolveVault(params);
    const policy = params.policy === undefined ? vaultWritePolicy(vault, params.settings) : normalizeWritePolicy(params.policy);
    return { vault: vaultRef(vault), policy };
  },
  async list_files(params = {}) {
    const { vault } = resolveVault(params);
    const folder = relativeFolder(params.folder);
    const depth = params.depth ?? 1;
    const rawExtension = params.extension ?? '';
    if (!Number.isInteger(depth) || depth < 1 || depth > 10) {
      throw makeError('INVALID_DEPTH', '目录深度必须为 1 到 10。');
    }
    if (typeof rawExtension !== 'string' || !/^(?:\.?[a-z0-9]{1,16})?$/i.test(rawExtension)) {
      throw makeError('INVALID_EXTENSION', '请输入文件扩展名，例如 md 或 .canvas。');
    }
    const extension = rawExtension ? '.' + rawExtension.replace(/^\./, '').toLowerCase() : '';
    const listing = await listVaultDirectory(vault.path, folder, depth, extension);
    return { vault: vaultRef(vault), folder, depth, extension, ...listing };
  },
  async vault_status(params = {}) {
    const settings = params.settings || {};
    const vaults = discoverVaults(settings);
    const workbench = params._workbench === true;
    const cli = workbench ? null : await detectObsidianCli();
    let activeVault = null;
    let activeVaultError = null;
    try {
      activeVault = resolveVault(params).vault;
    } catch (err) {
      activeVault = null;
      activeVaultError = err.message;
    }

    let summary = null;
    if (activeVault && activeVault.exists) {
      const idx = await scanVaultIndex(activeVault.path, Boolean(params.refresh));
      const tagCounts = new Map();
      let totalLinks = 0;
      let openTasks = 0;
      for (const n of idx.notes) {
        totalLinks += n.wikilinks.length + n.embeds.length;
        openTasks += n.tasks.open;
        for (const t of n.tags) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
      }
      const topTags = Array.from(tagCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([tag, count]) => ({ tag, count }));

      const dailyCfg = readDailyNoteConfig(activeVault.path, settings);
      const inboxFolder = inboxFolderSetting(settings);
      const companion = normalizeCompanion(params._companion);
      const nowLocal = formatMomentPattern(new Date(), 'YYYY-MM-DD');
      summary = {
        noteCount: idx.notes.length,
        canvasCount: idx.canvases.length,
        baseCount: idx.bases.length,
        attachmentCount: idx.otherFiles.length,
        totalWikilinks: totalLinks,
        openTaskCount: openTasks,
        topTags,
        dailyNotes: dailyCfg,
        inboxFolder,
        defaultFolder: companion?.folder || inboxFolder,
        companion,
        localDate: nowLocal,
        truncatedScan: idx.truncatedScan,
        warnings: idx.warnings,
        recentNotes: idx.notes.slice(0, 50).map((n) => ({
          path: n.path,
          title: n.title,
          folder: n.folder,
          mtime: new Date(n.mtimeMs).toISOString(),
          tags: n.tags,
          backlinkCount: (idx.backlinksMap.get(n.path) || []).length,
        })),
      };
    }

    return {
      activeVault: activeVault ? { id: activeVault.id, name: activeVault.name, path: activeVault.path, open: activeVault.open, source: activeVault.source, exists: activeVault.exists } : null,
      executionHost: executionHostName(),
      writePolicy: activeVault ? vaultWritePolicy(activeVault, settings) : null,
      activeVaultError,
      vaults: vaults.map((v) => ({ id: v.id, name: v.name, path: v.path, open: v.open, source: v.source, exists: v.exists })),
      ...(workbench ? {} : { obsidianCli: {
        ...cli,
        // Whether link, tag and daily-note queries for the active vault go through Obsidian itself.
        activeVaultQueries: activeVault
          ? await withObsidianCli(activeVault, async () => true).then((r) => (r.ok ? { usable: true } : { usable: false, reason: r.reason }))
          : { usable: false, reason: 'NO_ACTIVE_VAULT' },
      } }),
      ...(workbench && activeVault ? { rootListing: await listVaultDirectory(activeVault.path, '', 1, '.md') } : {}),
      summary,
    };
  },

  async open_note_attachment(params = {}) {
    const { vault } = resolveVault(params);
    const { abs, rel } = relativeAttachmentTarget(vault.path, params.path);
    try {
      if (process.platform === 'darwin') {
        await execFileAsync('/usr/bin/open', [abs], { timeout: 5000 });
      } else if (process.platform === 'win32') {
        await execFileAsync('rundll32.exe', ['url.dll,FileProtocolHandler', pathToFileURL(abs).href], { timeout: 5000 });
      } else {
        await execFileAsync('xdg-open', [abs], { timeout: 5000 });
      }
    } catch {
      throw makeError('ATTACHMENT_OPEN_FAILED', '无法在知识库所在电脑用系统默认应用打开附件。');
    }
    return { launchRequested: true, path: rel };
  },

  async open_in_obsidian(params = {}) {
    const { vault } = resolveVault(params);
    let relPath = '';
    let absTarget = vault.path;

    if (typeof params.path === 'string' && params.path.trim()) {
      const rawExt = path.posix.extname(params.path.trim()).toLowerCase();
      const allowedExts = new Set(['.md', '.canvas', '.base', '.pdf', '.png', '.jpg', '.jpeg', '.webp']);
      const reqExt = rawExt ? (allowedExts.has(rawExt) ? rawExt : null) : '.md';
      if (!reqExt) {
        throw makeError('UNSUPPORTED_FILE_EXTENSION', '不支持在 Obsidian 中唤起该后缀类型的文件。');
      }
      const checked = resolveSafeVaultTarget(vault.path, params.path, { requiredExt: reqExt, mustExist: true });
      relPath = checked.rel;
      absTarget = checked.abs;
    }

    if (relPath) {
      // The session targets the vault by ID and confirms its folder, so same-named vaults are safe.
      const opened = await withObsidianCli(vault, (session) => session.open(relPath));
      if (opened.ok) {
        return { launchRequested: true, method: 'obsidian-cli', vault: { id: vault.id, name: vault.name }, path: relPath };
      }
      // otherwise fall back to the obsidian:// path URI
    }

    // Use full path URI (obsidian://open?path=...) when registered by path to avoid duplicate vault name ambiguity!
    const uri = 'obsidian://open?path=' + encodeURIComponent(absTarget);

    if (process.platform === 'darwin') {
      await execFileAsync('/usr/bin/open', [uri], { timeout: 3000 });
    } else if (process.platform === 'win32') {
      // Avoid cmd.exe shell parsing; use rundll32 url.dll,FileProtocolHandler
      await execFileAsync('rundll32.exe', ['url.dll,FileProtocolHandler', uri], { timeout: 3000 });
    } else {
      await execFileAsync('xdg-open', [uri], { timeout: 3000 });
    }

    return {
      launchRequested: true,
      method: 'obsidian-uri',
      uri,
      vault: { id: vault.id, name: vault.name },
      path: relPath || null,
    };
  },

  async check_folder(params = {}) {
    const folder = relativeFolder(typeof params.folder === 'string' ? params.folder.trim() : null);
    if (!folder) throw makeError('INVALID_FOLDER', '请输入知识库内的子目录，例如 伙伴/小助手。');
    if (folder.length > 240) throw makeError('INVALID_FOLDER', '目录路径过长。');
    return { folder };
  },

  // Used by the host script only (not a plugin tool): the inbox and each listed partner's folder.
  async resolve_companion_folders(params = {}) {
    const settings = params.settings || {};
    const listed = Array.isArray(params.companions) ? params.companions : [];
    return {
      root: companionRoot(settings),
      inboxFolder: inboxFolderSetting(settings),
      companions: listed.filter((item) => typeof item?.id === 'string').map(({ id, name }) => {
        const companion = { id, name: typeof name === 'string' ? name : '' };
        return { ...companion, ...companionFolder(companion, settings) };
      }),
    };
  },

  async complete_notes(params = {}) {
    let resolved;
    try {
      resolved = resolveVault(params);
    } catch {
      return { items: [], reason: 'no_vault' };
    }
    const { vault } = resolved;
    const idx = await scanVaultIndex(vault.path);
    const q = typeof params.query === 'string' ? params.query.trim().toLowerCase() : '';
    const tagQuery = q.replace(/^#(?=.)/, '');
    const refStyle = params.settings && (params.settings.insert_style || params.settings.insertStyle) === 'path' ? 'path' : 'wikilink';

    const matches = [];
    for (const note of idx.notes) {
      if (!q) {
        matches.push({ score: 1, note });
      } else {
        let s = 0;
        const tl = note.title.toLowerCase();
        const pl = note.path.toLowerCase();
        if (tl === q) s = 100;
        else if (tl.startsWith(q)) s = 80;
        else if (tl.includes(q)) s = 60;
        else if (pl.includes(q)) s = 40;
        else if (note.tags.some((t) => t.toLowerCase().includes(tagQuery))) s = 30;
        if (s > 0) matches.push({ score: s, note });
      }
    }

    matches.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.note.mtimeMs - a.note.mtimeMs));
    const items = matches.slice(0, 8).map(({ note }, i) => {
      const sameTitleCount = (idx.byTitleLowerList.get(note.title.normalize('NFC').toLowerCase()) || []).length;
      const linkTarget = sameTitleCount > 1 ? note.path.replace(/\.md$/i, '') + '|' + note.title : note.title;
      const insertText = refStyle === 'path'
        ? '[Obsidian: ' + note.path + ']'
        : '[[' + linkTarget + ']] (Obsidian: ' + note.path + ')';
      const tagPreview = note.tags.length ? ' · #' + note.tags.slice(0, 3).join(' #') : '';
      return {
        id: 'obs-note-' + i + '-' + Buffer.from(note.path).toString('base64url').slice(0, 24),
        label: note.title + (note.folder ? ' — ' + note.folder : ''),
        insertText,
        description: (vault.name + ': ' + note.path + tagPreview).slice(0, 200),
      };
    });

    return { items };
  },
};

module.exports = handlers;
