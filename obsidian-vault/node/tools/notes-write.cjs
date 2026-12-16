// Note writes: create, edit, replace, tag, trash and capture, checked against the write rules.

const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const { prepareWrite, getWriteReceipt } = require('../write-receipts.cjs');
const { recordChange } = require('../change-log.cjs');
const { companionFolderTarget, inboxFolderSetting, normalizeCompanion } = require('../lib/companion.cjs');
const { formatMomentPattern } = require('../lib/daily.cjs');
const { MAX_EDIT_NOTE_BYTES } = require('../lib/constants.cjs');
const { makeError } = require('../lib/errors.cjs');
const {
  editNoteTags,
  normalizeFrontmatterTagValues,
  parseFrontmatter,
  patchFrontmatterPreservingRaw,
} = require('../lib/frontmatter.cjs');
const {
  modifyBodyUnderHeading,
  replaceInBody,
  scanMarkdownStructure,
  selectNoteRange,
  verifyBlockRange,
} = require('../lib/markdown.cjs');
const { noteTitleFromMarkdown, safeFileStem } = require('../lib/note-names.cjs');
const { normalizeRelPath, relativeFolder, resolveSafeVaultTarget } = require('../lib/paths.cjs');
const { assertRevision, fileRevision, atomicWriteUtf8File, ensureSafeParentDirs, readStrictUtf8File } = require('../lib/vault-files.cjs');
const { invalidateVaultCache } = require('../lib/vault-index.cjs');
const { resolveVault, vaultRef } = require('../lib/vaults.cjs');
const { withWriteLock } = require('../lib/write-lock.cjs');
const { assertVaultWritable } = require('../lib/write-policy.cjs');

const handlers = {
  async inspect_write_target(params = {}) {
    const { vault } = resolveVault(params);
    const requiredExt = params.ext === '.canvas' ? '.canvas' : '.md';
    const targetInfo = resolveSafeVaultTarget(vault.path, params.path, { requiredExt });
    assertVaultWritable(vault, targetInfo, params.settings);
    let mtimeMs = null;
    let revision;
    if (targetInfo.exists) {
      const st = await fsp.lstat(targetInfo.abs);
      mtimeMs = st.mtimeMs;
      revision = fileRevision(st);
    }
    return {
      vault: vaultRef(vault),
      path: targetInfo.rel,
      exists: targetInfo.exists,
      mtimeMs,
      revision,
    };
  },

  async write_receipt(params = {}) {
    if (!['write_note', 'daily_note'].includes(params.method) || !params.vault) {
      throw makeError('INVALID_WRITE_RECEIPT', '请指定原写入工具和知识库 ID。');
    }
    const { vault } = resolveVault(params);
    if (vault.id !== params.vault) throw makeError('INVALID_WRITE_RECEIPT', '请使用原知识库 ID 查询回执。');
    return getWriteReceipt(vault, params.method, params.idempotencyKey);
  },

  async write_note(params = {}, captureHash, preserveDraft = false) {
    const { vault } = resolveVault(params);
    const mode = params.mode || 'create';
    if (mode === 'delete') {
      throw makeError('USE_DELETE_NOTE', '移入回收站已独立为 delete_note 工具，请改用 delete_note。');
    }
    if (mode === 'replace-text') {
      throw makeError('INVALID_WRITE_MODE', '局部字面查找替换请改用 replace_in_note 工具。');
    }
    if (mode === 'manage-tags') {
      throw makeError('INVALID_WRITE_MODE', '管理笔记标签请改用 manage_tags 工具。');
    }
    const validModes = new Set([
      'create',
      'overwrite',
      'append',
      'prepend',
      'append-heading',
      'prepend-heading',
      'replace-section',
      'replace-block',
      'append-block',
      'prepend-block',
      'update-frontmatter',
    ]);
    if (!validModes.has(mode)) {
      throw makeError('INVALID_WRITE_MODE', '不支持的写入模式 "' + mode + '"。');
    }
    if (params.tags !== undefined) {
      throw makeError('USE_MANAGE_TAGS', 'write_note 不再接受顶层 tags 参数。新建笔记请在 frontmatter.tags 中设置标签；修改已有笔记标签请使用 manage_tags。');
    }
    const isBlockEdit = mode.endsWith('-block');
    const isHeadingEdit = ['append-heading', 'prepend-heading', 'replace-section'].includes(mode);
    if ((params.blockId !== undefined && !isBlockEdit) ||
        (params.headingPath !== undefined && !isHeadingEdit)) {
      throw makeError('INVALID_NOTE_SCOPE', '当前写入模式不支持指定的块或标题路径。');
    }

    const rawFm = params.frontmatter && typeof params.frontmatter === 'object' && !Array.isArray(params.frontmatter)
      ? params.frontmatter
      : null;
    if (params.frontmatter !== undefined && !rawFm) {
      throw makeError('UNSUPPORTED_FRONTMATTER_VALUE', 'frontmatter 必须是键值对对象。');
    }
    const isWholeNoteWrite = mode === 'create' || mode === 'overwrite';
    let incomingFm = rawFm;
    if (rawFm) {
      const hasTagField = Object.hasOwn(rawFm, 'tags') || Object.hasOwn(rawFm, 'tag');
      if (hasTagField && !isWholeNoteWrite) {
        throw makeError('USE_MANAGE_TAGS', '修改已有笔记的 Frontmatter 标签请改用 manage_tags（支持 list、add、remove，并按完整标签名大小写不敏感匹配）。');
      }
      if (hasTagField) {
        incomingFm = { ...rawFm };
        for (const key of ['tags', 'tag']) {
          if (Object.hasOwn(incomingFm, key) && incomingFm[key] !== null && incomingFm[key] !== undefined) {
            incomingFm[key] = normalizeFrontmatterTagValues(incomingFm[key]);
          }
        }
      }
    }

    let requestedPath = params.path;
    let companionNote = null;
    const companion = mode === 'create' ? normalizeCompanion(params._companion) : null;
    if (companion?.folder) {
      const original = normalizeRelPath(params.path, '.md');
      if (original.split('/').includes('..')) {
        throw makeError('INVALID_PATH', '伙伴笔记路径不能包含上级目录。');
      }
      const redirected = companionFolderTarget(original, companion, params.settings);
      if (redirected) {
        requestedPath = redirected;
        companionNote = { companionFolder: companion.folder, redirectedFrom: original };
      }
    } else if (companion?.folderError) {
      companionNote = { companionFolderWarning: companion.folderError };
    }
    const targetInfo = resolveSafeVaultTarget(vault.path, requestedPath, { requiredExt: '.md' });
    assertVaultWritable(vault, targetInfo, params.settings);

    return withWriteLock(vault, targetInfo.rel, async () => {
      const { previous, commit } = await prepareWrite(vault, 'write_note', params.idempotencyKey, {
        rel: targetInfo.rel, mode, heading: params.heading, headingPath: params.headingPath, blockId: params.blockId,
        content: params.content, frontmatter: incomingFm,
      }, captureHash);
      if (previous) return previous;

      const freshTarget = resolveSafeVaultTarget(vault.path, targetInfo.rel, { requiredExt: '.md' });
      if (mode === 'create' && freshTarget.exists) {
        throw makeError('NOTE_ALREADY_EXISTS', '笔记 "' + freshTarget.rel + '" 已存在。若需追加请使用 mode="append" 或 "append-heading"，若确实需要覆盖请使用 mode="overwrite"。');
      }
      if ((mode === 'update-frontmatter' || isBlockEdit || params.headingPath !== undefined) && !freshTarget.exists) {
        throw makeError('NOTE_NOT_FOUND', '要修改的笔记 "' + freshTarget.rel + '" 不存在。');
      }

      const incomingContent = typeof params.content === 'string' ? params.content : '';
      let origRaw = '';
      if (!freshTarget.exists && params.expectedMtimeMs != null) {
        throw makeError('WRITE_CONFLICT', '目标已被删除或移走。');
      }
      let origBom = false;
      let expectedRevision;
      let origMtimeMs = params.expectedMtimeMs !== undefined && params.expectedMtimeMs !== null ? Number(params.expectedMtimeMs) : null;
      if (freshTarget.exists) {
        const readRes = await readStrictUtf8File(freshTarget.abs);
        origRaw = readRes.text;
        origBom = readRes.hasBom;
        expectedRevision = fileRevision(readRes.stat);
        assertRevision(readRes.stat, params.expectedRevision);
        if (origMtimeMs === null) origMtimeMs = readRes.stat.mtimeMs;
        else if (readRes.stat.mtimeMs !== origMtimeMs) {
          throw makeError('WRITE_CONFLICT', '笔记在确认期间已被外部修改，已中止覆盖。');
        }
      }

      const baseParsed = isWholeNoteWrite ? parseFrontmatter(incomingContent) : parseFrontmatter(origRaw);
      const eol = baseParsed.eol || '\n';
      const patchedFm = patchFrontmatterPreservingRaw(baseParsed, incomingFm);

      let nextBody = baseParsed.body;
      let editDetails;
      if (isBlockEdit) {
        const block = selectNoteRange(nextBody, params);
        if (block.type !== 'block' || !incomingContent.trim()) {
          throw makeError('INVALID_BLOCK_EDIT', '块写入需要 blockId 和非空正文。');
        }
        const payload = incomingContent.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, '').replace(/\r?\n/g, eol);
        const separator = block.standalone ? eol : ' ';
        const updated = mode === 'replace-block' ? payload :
          mode === 'prepend-block' ? payload + separator + block.content : block.content + separator + payload;
        const modified = nextBody.slice(0, block.start) + updated + nextBody.slice(block.end);
        verifyBlockRange(modified, block, updated.length - block.content.length);
        nextBody = modified;
        editDetails = { scope: 'block', blockId: block.id };
      } else if (mode === 'append') {
        const struct = scanMarkdownStructure(nextBody);
        const safeBase = struct.unclosedFence ? nextBody + eol + (struct.unclosedFenceCloser || '```') : nextBody;
        const trimmedBase = safeBase.replace(/(\r?\n)+$/, '');
        const payload = incomingContent.replace(/^(\r?\n)+|(\r?\n)+$/g, '');
        nextBody = (trimmedBase ? trimmedBase + eol + eol : '') + payload + eol;
      } else if (mode === 'prepend') {
        const payload = incomingContent.replace(/^(\r?\n)+|(\r?\n)+$/g, '');
        const rest = nextBody.replace(/^(\r?\n)+/, '');
        nextBody = payload + (rest ? eol + eol + rest : eol);
      } else if (isHeadingEdit) {
        if (params.headingPath !== undefined && params.heading !== undefined) {
          throw makeError('AMBIGUOUS_NOTE_SCOPE', '请在 heading 和 headingPath 中只指定一项。');
        }
        if (params.headingPath === undefined && (!params.heading || !String(params.heading).trim())) {
          throw makeError('MISSING_HEADING', '模式 "' + mode + '" 需要指定目标章节标题参数 heading 或 headingPath。');
        }
        nextBody = modifyBodyUnderHeading(nextBody, params.heading, incomingContent, mode, params.headingPath);
      } else if (mode === 'update-frontmatter') {
        // Preserve exact body byte-for-byte!
      } else {
        if (nextBody && !nextBody.endsWith('\n')) nextBody += eol;
      }

      const exactBody = isBlockEdit || params.headingPath !== undefined;
      const finalRaw = preserveDraft && mode === 'create' ? incomingContent : patchedFm.rawBlock + (patchedFm.rawBlock && !exactBody ? nextBody.replace(/^\r?\n/, '') : nextBody);
      return commit(async () => {
        const bytesWritten = await atomicWriteUtf8File(vault.path, freshTarget, finalRaw, {
          createOnly: mode === 'create',
          expectedMtimeMs: freshTarget.exists ? origMtimeMs : null,
          expectedRevision,
          preserveBom: origBom,
        });
        invalidateVaultCache(vault.path);
        const afterStat = await fsp.lstat(freshTarget.abs);
        await recordChange(vault, params._actor, {
          relPath: freshTarget.rel, absPath: freshTarget.abs, action: mode, after: finalRaw,
          before: freshTarget.exists ? origRaw : null, prevMtimeMs: origMtimeMs,
        });
        return {
          action: freshTarget.exists ? mode : 'created',
          vault: vaultRef(vault),
          path: freshTarget.rel,
          bytesWritten,
          mtimeMs: afterStat.mtimeMs,
          frontmatter: patchedFm.frontmatter,
          ...editDetails,
          ...companionNote,
        };
      });
    });
  },

  // Saves text typed in the workbench editor over an existing note, byte for byte. The caller must pass
  // the modification time it read, so an edit made elsewhere in the meantime is never overwritten.
  async save_note_source(params = {}) {
    const { vault } = resolveVault(params);
    if (typeof params.content !== 'string') {
      throw makeError('INVALID_CONTENT', '请提供要保存的笔记全文。');
    }
    if (Buffer.byteLength(params.content, 'utf8') > MAX_EDIT_NOTE_BYTES) {
      throw makeError('NOTE_TOO_LARGE_TO_EDIT', '笔记超过 1 MB，请在 Obsidian 中编辑。');
    }
    const expectedMtimeMs = Number(params.expectedMtimeMs);
    if (params.expectedMtimeMs === undefined || params.expectedMtimeMs === null || !Number.isFinite(expectedMtimeMs)) {
      throw makeError('MISSING_EXPECTED_MTIME', '保存前需要先读取笔记，请重新打开后再编辑。');
    }
    const targetInfo = resolveSafeVaultTarget(vault.path, params.path, { requiredExt: '.md' });
    assertVaultWritable(vault, targetInfo, params.settings);

    return withWriteLock(vault, targetInfo.rel, async () => {
      const { previous, commit } = await prepareWrite(vault, 'save_note_source', params.idempotencyKey, {
        rel: targetInfo.rel, content: params.content,
      });
      if (previous) return previous;

      const freshTarget = resolveSafeVaultTarget(vault.path, targetInfo.rel, { requiredExt: '.md' });
      if (!freshTarget.exists) {
        throw makeError('NOTE_NOT_FOUND', '要保存的笔记 "' + freshTarget.rel + '" 已不存在。');
      }
      const current = await readStrictUtf8File(freshTarget.abs);
      // Checked before the receipt is claimed, so a conflict leaves the request number reusable.
      assertRevision(current.stat, params.expectedRevision);
      if (current.stat.mtimeMs !== expectedMtimeMs) {
        throw makeError('WRITE_CONFLICT', '这篇笔记在你编辑期间被其他程序修改过，没有保存。');
      }
      return commit(async () => {
        const bytesWritten = await atomicWriteUtf8File(vault.path, freshTarget, params.content, {
          createOnly: false,
          expectedMtimeMs,
          expectedRevision: fileRevision(current.stat),
          preserveBom: current.hasBom,
        });
        invalidateVaultCache(vault.path);
        const afterStat = await fsp.lstat(freshTarget.abs);
        return {
          action: 'edited',
          revision: fileRevision(afterStat),
          vault: vaultRef(vault),
          path: freshTarget.rel,
          bytesWritten,
          mtimeMs: afterStat.mtimeMs,
        };
      });
    });
  },

  async delete_note(params = {}) {
    const { vault } = resolveVault(params);
    const targetInfo = resolveSafeVaultTarget(vault.path, params.path, { requiredExt: '.md' });
    assertVaultWritable(vault, targetInfo, params.settings);

    return withWriteLock(vault, targetInfo.rel, async () => {
      const { previous, commit } = await prepareWrite(vault, 'delete_note', params.idempotencyKey, {
        rel: targetInfo.rel,
      });
      if (previous) return previous;

      const freshTarget = resolveSafeVaultTarget(vault.path, targetInfo.rel, { requiredExt: '.md' });
      if (!freshTarget.exists) {
        throw makeError('NOTE_NOT_FOUND', '要移入回收站的笔记 "' + freshTarget.rel + '" 不存在。');
      }
      const curStat = await fsp.lstat(freshTarget.abs);
      assertRevision(curStat, params.expectedRevision);
      if (params.expectedMtimeMs !== undefined && params.expectedMtimeMs !== null && curStat.mtimeMs !== Number(params.expectedMtimeMs)) {
        throw makeError('WRITE_CONFLICT', '笔记在确认前已被外部修改，已取消移入回收站。');
      }
      const trashRel = '.trash/' + freshTarget.rel.replace(/\//g, '__').replace(/\.md$/i, '') + '.' + Date.now() + '-' + crypto.randomBytes(3).toString('hex') + '.md';
      const trashTarget = resolveSafeVaultTarget(vault.path, trashRel, { requiredExt: '.md', allowProtectedRoot: '.trash' });
      await ensureSafeParentDirs(vault.path, trashTarget.segments);
      return commit(async () => {
        assertRevision(await fsp.lstat(freshTarget.abs), fileRevision(curStat));
        const fh = await fsp.open(trashTarget.abs, 'wx', 0o600);
        await fh.close();
        await fsp.rename(freshTarget.abs, trashTarget.abs);
        invalidateVaultCache(vault.path);
        return {
          action: 'moved_to_obsidian_trash',
          vault: vaultRef(vault),
          path: freshTarget.rel,
          trashFile: trashTarget.rel,
        };
      });
    });
  },

  async replace_in_note(params = {}) {
    const { vault } = resolveVault(params);
    const targetInfo = resolveSafeVaultTarget(vault.path, params.path, { requiredExt: '.md' });
    if (!params.dryRun) assertVaultWritable(vault, targetInfo, params.settings);

    return withWriteLock(vault, targetInfo.rel, async () => {
      const { previous, commit } = await prepareWrite(vault, 'replace_in_note', params.dryRun ? null : params.idempotencyKey, {
        rel: targetInfo.rel, heading: params.heading, headingPath: params.headingPath, blockId: params.blockId,
        find: params.find, replace: params.replace, replaceAll: params.replaceAll, expectedCount: params.expectedCount,
      });
      if (previous) return previous;

      const freshTarget = resolveSafeVaultTarget(vault.path, targetInfo.rel, { requiredExt: '.md' });
      if (!freshTarget.exists) {
        throw makeError('NOTE_NOT_FOUND', '要修改的笔记 "' + freshTarget.rel + '" 不存在。');
      }

      const readRes = await readStrictUtf8File(freshTarget.abs);
      let origMtimeMs = params.expectedMtimeMs !== undefined && params.expectedMtimeMs !== null ? Number(params.expectedMtimeMs) : null;
      if (origMtimeMs === null) origMtimeMs = readRes.stat.mtimeMs;
      else if (readRes.stat.mtimeMs !== origMtimeMs) {
        throw makeError('WRITE_CONFLICT', '笔记在预览或读取后已被外部修改，已中止替换。');
      }

      const parsed = parseFrontmatter(readRes.text);
      const eol = parsed.eol || '\n';
      const edit = replaceInBody(parsed.body, params, eol);
      const editDetails = { matchCount: edit.count, scope: edit.range.type, headingPath: edit.range.path, blockId: edit.range.id };
      if (params.dryRun) {
        return { action: 'preview', path: freshTarget.rel, mtimeMs: origMtimeMs, ...editDetails };
      }
      if (edit.range.type === 'block') verifyBlockRange(edit.body, edit.range, edit.body.length - parsed.body.length);

      const finalRaw = parsed.rawBlock + edit.body;
      return commit(async () => {
        const bytesWritten = await atomicWriteUtf8File(vault.path, freshTarget, finalRaw, {
          createOnly: false,
          expectedMtimeMs: origMtimeMs,
          expectedRevision: fileRevision(readRes.stat),
          preserveBom: readRes.hasBom,
        });
        invalidateVaultCache(vault.path);
        const afterStat = await fsp.lstat(freshTarget.abs);
        await recordChange(vault, params._actor, {
          relPath: freshTarget.rel, absPath: freshTarget.abs, action: 'replace_in_note', after: finalRaw,
          before: readRes.text, prevMtimeMs: origMtimeMs,
        });
        return {
          action: 'replace_in_note',
          vault: vaultRef(vault),
          path: freshTarget.rel,
          bytesWritten,
          mtimeMs: afterStat.mtimeMs,
          frontmatter: parsed.frontmatter,
          ...editDetails,
        };
      });
    });
  },

  async manage_tags(params = {}) {
    const { vault } = resolveVault(params);
    if (!['list', 'add', 'remove'].includes(params.operation)) {
      throw makeError('INVALID_TAG_OPERATION', '标签操作必须是 list、add 或 remove。');
    }
    const targetInfo = resolveSafeVaultTarget(vault.path, params.path, { requiredExt: '.md' });
    const tagRead = params.operation === 'list';
    if (!tagRead) assertVaultWritable(vault, targetInfo, params.settings);

    return withWriteLock(vault, targetInfo.rel, async () => {
      const freshTarget = resolveSafeVaultTarget(vault.path, targetInfo.rel, { requiredExt: '.md' });
      if (!freshTarget.exists) {
        throw makeError('NOTE_NOT_FOUND', '要修改的笔记 "' + freshTarget.rel + '" 不存在。');
      }

      const readRes = await readStrictUtf8File(freshTarget.abs);
      const parsed = parseFrontmatter(readRes.text);
      const tagEdit = editNoteTags(parsed, params.operation, params.tags);
      const tagResult = { tags: tagEdit.tags, applied: tagEdit.applied, skipped: tagEdit.skipped, location: 'frontmatter' };
      if (!tagEdit.applied.length) {
        return {
          action: params.operation,
          vault: vaultRef(vault),
          path: freshTarget.rel,
          ...tagResult,
        };
      }

      const patchedFm = patchFrontmatterPreservingRaw(parsed, tagEdit.patch);
      const finalRaw = patchedFm.rawBlock + parsed.body;
      const bytesWritten = await atomicWriteUtf8File(vault.path, freshTarget, finalRaw, {
        createOnly: false,
        expectedMtimeMs: readRes.stat.mtimeMs,
        expectedRevision: fileRevision(readRes.stat),
        preserveBom: readRes.hasBom,
      });
      invalidateVaultCache(vault.path);
      const afterStat = await fsp.lstat(freshTarget.abs);
      await recordChange(vault, params._actor, {
        relPath: freshTarget.rel, absPath: freshTarget.abs, action: 'manage_tags', after: finalRaw,
        before: readRes.text, prevMtimeMs: readRes.stat.mtimeMs,
      });
      return {
        action: params.operation,
        vault: vaultRef(vault),
        path: freshTarget.rel,
        bytesWritten,
        mtimeMs: afterStat.mtimeMs,
        frontmatter: patchedFm.frontmatter,
        ...tagResult,
      };
    });
  },

  // Saves a whole Markdown text as a new note in folder, choosing a free file name.
  async capture_note(params = {}) {
    const { vault } = resolveVault(params);
    const content = typeof params.content === 'string' ? params.content : '';
    if (!content.trim()) throw makeError('EMPTY_CONTENT', '没有可保存的正文。');
    // No folder at all means the inbox; an empty string means the vault root.
    const requested = params.folder === undefined ? inboxFolderSetting(params.settings) : params.folder;
    const folder = relativeFolder(typeof requested === 'string' ? requested.trim() : '');
    const key = typeof params.idempotencyKey === 'string' ? params.idempotencyKey.trim() : '';
    const vaultInfo = vaultRef(vault);
    // The generated timestamp and next available filename can change between attempts.
    const captureHash = key && crypto.createHash('sha256')
      .update(JSON.stringify([folder, params.companionId, params.title, content])).digest('hex');
    if (key) {
      // A repeated request returns the note it already created instead of a second copy.
      const receipt = await getWriteReceipt(vault, 'write_note', key, captureHash);
      if (receipt.state === 'saved') return { action: 'already-saved', vault: vaultInfo, path: receipt.path, replayed: true };
      if (receipt.state === 'unconfirmed') {
        throw makeError('WRITE_OUTCOME_UNKNOWN', '无法确认上次保存是否完成。请先在知识库中核对' + (receipt.path ? '「' + receipt.path + '」' : '目标笔记') + '，避免重复保存。');
      }
    }
    const fallback = safeFileStem(params.fallbackTitle, 'Cindy ' + formatMomentPattern(new Date(), 'YYYY-MM-DD HHmm'));
    const stem = safeFileStem(params.title || noteTitleFromMarkdown(content), fallback);
    for (let attempt = 1; attempt <= 50; attempt++) {
      const rel = (folder ? folder + '/' : '') + stem + (attempt > 1 ? ' ' + attempt : '') + '.md';
      if (resolveSafeVaultTarget(vault.path, rel, { requiredExt: '.md' }).exists) continue;
      try {
        return await handlers.write_note({
          vault: vault.id,
          settings: params.settings,
          path: rel,
          mode: 'create',
          content,
          ...(params.frontmatter ? { frontmatter: params.frontmatter } : {}),
          ...(key ? { idempotencyKey: key } : {}),
        }, captureHash);
      } catch (err) {
        if (err?.code !== 'NOTE_ALREADY_EXISTS') throw err;
      }
    }
    throw makeError('NO_FREE_NOTE_NAME', '目录「' + (folder || '/') + '」中已有太多同名笔记，请换个标题。');
  },
};

module.exports = handlers;
