// Daily Note tool.

const path = require('node:path');
const { prepareWrite } = require('../write-receipts.cjs');
const { recordChange } = require('../change-log.cjs');
const { formatMomentPattern, parseStrictCalendarDate, readDailyNoteConfig } = require('../lib/daily.cjs');
const { makeError } = require('../lib/errors.cjs');
const { parseFrontmatter } = require('../lib/frontmatter.cjs');
const { modifyBodyUnderHeading, scanMarkdownStructure } = require('../lib/markdown.cjs');
const { resolveSafeVaultTarget } = require('../lib/paths.cjs');
const { fileRevision, atomicWriteUtf8File, readStrictUtf8File } = require('../lib/vault-files.cjs');
const { invalidateVaultCache } = require('../lib/vault-index.cjs');
const { resolveVault, withObsidianCli, vaultRef } = require('../lib/vaults.cjs');
const { withWriteLock } = require('../lib/write-lock.cjs');
const { assertVaultWritable } = require('../lib/write-policy.cjs');
const notesRead = require('./notes-read.cjs');

const handlers = {
  async daily_note(params = {}) {
    const { vault } = resolveVault(params);
    const settings = params.settings || {};
    const cfg = readDailyNoteConfig(vault.path, settings);
    const nowRef = new Date();
    const targetDate = parseStrictCalendarDate(params.date, nowRef);
    const action = params.action || 'read';
    if (!['read', 'ensure', 'append', 'add-task'].includes(action)) {
      throw makeError('INVALID_DAILY_ACTION', '不支持的 daily_note 操作: ' + action);
    }

    if (action === 'append' || action === 'add-task') {
      if (typeof params.content !== 'string' || !params.content.trim()) {
        throw makeError('MISSING_CONTENT', '向日记追加内容或待办时，content 不能为空。');
      }
    }

    const formattedRelStem = formatMomentPattern(targetDate, cfg.format);
    let relPath = cfg.folder ? cfg.folder + '/' + formattedRelStem + '.md' : formattedRelStem + '.md';
    // For today, ask Obsidian where its daily note lives: it applies the user's locale and every
    // Moment token, which the local formatter only approximates. The CLI only answers for today,
    // and plugin-level folder/format overrides take precedence over Obsidian's own settings.
    const hasPluginOverride = ['daily_folder', 'dailyFolder', 'daily_format', 'dailyFormat']
      .some((key) => typeof settings[key] === 'string' && settings[key].trim());
    const isToday = formatMomentPattern(targetDate, 'YYYY-MM-DD') === formatMomentPattern(nowRef, 'YYYY-MM-DD');
    let pathSource = 'daily-notes-config';
    if (isToday && !hasPluginOverride) {
      const cliPath = await withObsidianCli(vault, (session) => session.dailyPath());
      if (cliPath.ok) {
        try {
          resolveSafeVaultTarget(vault.path, cliPath.value, { requiredExt: '.md' });
          relPath = cliPath.value;
          pathSource = 'obsidian-cli';
        } catch {
          // keep the locally formatted path
        }
      }
    }
    const targetInfo = resolveSafeVaultTarget(vault.path, relPath, { requiredExt: '.md' });
    const noteTitle = path.posix.basename(targetInfo.rel, '.md');
    const isoDate = formatMomentPattern(targetDate, 'YYYY-MM-DD');
    const hhmm = formatMomentPattern(nowRef, 'HH:mm');

    if (action === 'read') {
      if (!targetInfo.exists) {
        return {
          exists: false,
          vault: vaultRef(vault),
          path: targetInfo.rel,
          title: noteTitle,
          date: isoDate,
          pathSource,
          content: '',
          message: '该日期的日记尚未创建。传 action="ensure" 或 "append" 可自动初始化。',
        };
      }
      const note = await notesRead.read_note({ ...params, vault: vault.id, path: targetInfo.rel });
      return { exists: true, date: isoDate, pathSource, ...note };
    }

    assertVaultWritable(vault, targetInfo, params.settings);
    const writeMeta = await withWriteLock(vault, targetInfo.rel, async () => {
      const { previous, commit } = await prepareWrite(vault, 'daily_note', params.idempotencyKey, {
        rel: targetInfo.rel, action, heading: params.heading, content: params.content, timestamp: params.timestamp,
      });
      if (previous) return previous;

      const freshTarget = resolveSafeVaultTarget(vault.path, targetInfo.rel, { requiredExt: '.md' });
      let baseRaw = '';
      let origBom = false;
      let expectedRevision;
      let origMtimeMs = null;
      let templateWarning = null;

      if (freshTarget.exists) {
        const r = await readStrictUtf8File(freshTarget.abs);
        baseRaw = r.text;
        origBom = r.hasBom;
        expectedRevision = fileRevision(r.stat);
        origMtimeMs = r.stat.mtimeMs;
      } else {
        baseRaw = '# ' + noteTitle + '\n\n';
        if (cfg.template) {
          try {
            const tplTarget = resolveSafeVaultTarget(vault.path, cfg.template, { requiredExt: '.md', mustExist: true });
            const tplRead = await readStrictUtf8File(tplTarget.abs);
            baseRaw = tplRead.text
              .replace(/\{\{date\}\}/g, () => isoDate)
              .replace(/\{\{title\}\}/g, () => noteTitle)
              .replace(/\{\{time\}\}/g, () => hhmm);
          } catch (err) {
            templateWarning = '日记模板未能加载（已使用默认标题初始化）: ' + err.message;
          }
        }
      }

      if (action === 'ensure' && freshTarget.exists) {
        return { committed: false, action: 'already_exists', path: freshTarget.rel, templateWarning };
      }

      let finalRaw = baseRaw;
      if (action === 'append' || action === 'add-task') {
        const rawLine = params.content.trim();
        const formattedLine = action === 'add-task'
          ? '- [ ] ' + rawLine.replace(/^[-*+]\s*(\[[ xX]\]\s*)?/, '')
          : (params.timestamp !== false ? '- **' + hhmm + '** ' + rawLine : rawLine);
        const parsed = parseFrontmatter(baseRaw);
        const eol = parsed.eol || '\n';
        let nextBody;
        if (params.heading && String(params.heading).trim()) {
          nextBody = modifyBodyUnderHeading(parsed.body, String(params.heading), formattedLine, 'append-heading');
        } else {
          const struct = scanMarkdownStructure(parsed.body);
          const safeBody = struct.unclosedFence ? parsed.body + eol + (struct.unclosedFenceCloser || '```') : parsed.body;
          const trimmed = safeBody.replace(/(\r?\n)+$/, '');
          nextBody = (trimmed ? trimmed + eol + eol : '') + formattedLine + eol;
        }
        finalRaw = parsed.rawBlock + (parsed.rawBlock ? nextBody.replace(/^\r?\n/, '') : nextBody);
      }

      // Single atomic commit whether initializing template + first entry or appending to existing daily note!
      return commit(async () => {
        await atomicWriteUtf8File(vault.path, freshTarget, finalRaw, {
          createOnly: !freshTarget.exists,
          expectedMtimeMs: freshTarget.exists ? origMtimeMs : null,
          expectedRevision,
          preserveBom: origBom,
        });
        invalidateVaultCache(vault.path);
        await recordChange(vault, params._actor, {
          relPath: freshTarget.rel, absPath: freshTarget.abs, action: 'daily_note', after: finalRaw,
          before: freshTarget.exists ? baseRaw : null, prevMtimeMs: origMtimeMs,
        });
        return { committed: true, action: freshTarget.exists ? action : 'created_and_' + action, path: freshTarget.rel, templateWarning };
      });
    });

    try {
      const updated = await notesRead.read_note({ ...params, vault: vault.id, path: targetInfo.rel });
      return {
        exists: true,
        date: isoDate,
        pathSource,
        updatedAction: writeMeta.action,
        templateWarning: writeMeta.templateWarning || undefined,
        ...updated,
      };
    } catch (readErr) {
      return {
        exists: true,
        date: isoDate,
        pathSource,
        vault: vaultRef(vault),
        path: targetInfo.rel,
        title: noteTitle,
        updatedAction: writeMeta.action,
        previewWarning: '日记已成功保存，但回读预览失败: ' + readErr.message,
      };
    }
  },
};

module.exports = handlers;
