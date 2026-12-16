// Canvas whiteboard tool.

const path = require('node:path');
const { makeError } = require('../lib/errors.cjs');
const { resolveSafeVaultTarget } = require('../lib/paths.cjs');
const { assertRevision, fileRevision, atomicWriteUtf8File, readStrictUtf8File } = require('../lib/vault-files.cjs');
const { invalidateVaultCache, scanVaultIndex } = require('../lib/vault-index.cjs');
const { resolveVault, vaultRef } = require('../lib/vaults.cjs');
const { withWriteLock } = require('../lib/write-lock.cjs');
const { assertVaultWritable } = require('../lib/write-policy.cjs');

const handlers = {
  async canvas_ops(params = {}) {
    const { vault } = resolveVault(params);
    const action = params.action || 'list';

    if (action === 'list') {
      const idx = await scanVaultIndex(vault.path);
      return {
        vault: vaultRef(vault),
        canvases: idx.canvases.map((c) => ({
          path: c.path,
          name: c.name,
          size: c.size,
          mtime: new Date(c.mtimeMs).toISOString(),
        })),
      };
    }

    if (!params.path) {
      throw makeError('MISSING_CANVAS_PATH', '请指定 .canvas 文件路径 path（如 "知识白板.canvas"）。');
    }
    const targetInfo = resolveSafeVaultTarget(vault.path, params.path, { requiredExt: '.canvas' });

    if (action === 'read') {
      if (!targetInfo.exists) {
        throw makeError('CANVAS_NOT_FOUND', '未找到白板文件 "' + targetInfo.rel + '"。');
      }
      const { text, stat } = await readStrictUtf8File(targetInfo.abs);
      let doc;
      try {
        doc = JSON.parse(text);
      } catch {
        throw makeError('INVALID_CANVAS_JSON', '白板文件不是合法的 JSON 格式。');
      }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        throw makeError('INVALID_CANVAS_JSON', '白板根节点必须是 JSON 对象。');
      }
      return {
        vault: vaultRef(vault),
        path: targetInfo.rel,
        mtimeMs: stat.mtimeMs,
        canvas: doc,
        nodes: Array.isArray(doc.nodes) ? doc.nodes : [],
        edges: Array.isArray(doc.edges) ? doc.edges : [],
      };
    }

    // Explicit non-destructive modes: create (no overwrite), upsert (create if missing, or merge by id preserving unknown fields), overwrite (requires confirmation upstream)
    const normalizedAction = action;
    if (!['create', 'upsert', 'overwrite'].includes(normalizedAction)) {
      throw makeError('INVALID_CANVAS_ACTION', '不支持的 canvas action "' + action + '"（可选 list / read / create / upsert / overwrite）。');
    }
    assertVaultWritable(vault, targetInfo, params.settings);

    const validateNode = (n, idx, existingNode = null) => {
      if (!n || typeof n !== 'object' || Array.isArray(n)) {
        throw makeError('INVALID_CANVAS_NODE', '第 ' + (idx + 1) + ' 个节点必须是对象。');
      }
      const merged = { ...(existingNode || {}), ...n };
      const id = String(merged.id || ('node-' + (idx + 1))).trim();
      if (!id) throw makeError('INVALID_CANVAS_NODE', '节点 id 不能为空。');
      const type = merged.type || (merged.file ? 'file' : (merged.url ? 'link' : 'text'));
      if (!['text', 'file', 'link', 'group'].includes(type)) {
        throw makeError('INVALID_CANVAS_NODE', '节点 "' + id + '" 的 type 不合法（允许 text / file / link / group）。');
      }
      if (type === 'file') {
        if (typeof merged.file !== 'string' || !merged.file.trim()) {
          throw makeError('INVALID_CANVAS_NODE', 'file 类型节点 "' + id + '" 必须包含库内相对路径字段 file。');
        }
        const cleanFile = merged.file.trim().replace(/\\/g, '/').replace(/^\/+/, '');
        resolveSafeVaultTarget(vault.path, cleanFile, { requiredExt: path.posix.extname(cleanFile) || '.md' });
        merged.file = cleanFile;
      }
      if (type === 'link') {
        if (typeof merged.url !== 'string' || !/^https?:\/\//i.test(merged.url.trim())) {
          throw makeError('INVALID_CANVAS_NODE', 'link 类型节点 "' + id + '" 的 url 仅允许 http:// 或 https:// 地址。');
        }
      }
      const x = merged.x !== undefined ? Number(merged.x) : (idx % 3) * 380;
      const y = merged.y !== undefined ? Number(merged.y) : Math.floor(idx / 3) * 240;
      const width = merged.width !== undefined ? Number(merged.width) : 320;
      const height = merged.height !== undefined ? Number(merged.height) : 180;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw makeError('INVALID_CANVAS_NODE', '节点 "' + id + '" 的坐标或宽高数值无效（宽高必须为正数）。');
      }
      return { ...merged, id, type, x, y, width, height };
    };

    const validateEdge = (e, idx, nodeIds, existingEdge = null) => {
      if (!e || typeof e !== 'object' || Array.isArray(e)) {
        throw makeError('INVALID_CANVAS_EDGE', '第 ' + (idx + 1) + ' 条连线必须是对象。');
      }
      const merged = { ...(existingEdge || {}), ...e };
      const id = String(merged.id || ('edge-' + (idx + 1))).trim();
      const fromNode = String(merged.fromNode || '').trim();
      const toNode = String(merged.toNode || '').trim();
      if (!fromNode || !toNode || !nodeIds.has(fromNode) || !nodeIds.has(toNode)) {
        throw makeError('INVALID_CANVAS_EDGE', '连线 "' + id + '" 引用了不存在的节点端点（fromNode=' + fromNode + ', toNode=' + toNode + '）。');
      }
      return {
        ...merged,
        id,
        fromNode,
        toNode,
        fromSide: merged.fromSide || 'right',
        toSide: merged.toSide || 'left',
      };
    };

    return withWriteLock(vault, targetInfo.rel, async () => {
      const freshTarget = resolveSafeVaultTarget(vault.path, targetInfo.rel, { requiredExt: '.canvas' });
      if (normalizedAction === 'create' && freshTarget.exists) {
        throw makeError('CANVAS_ALREADY_EXISTS', '白板 "' + freshTarget.rel + '" 已存在。请使用 action="upsert" 增量合并节点，或使用 action="overwrite" 整板替换。');
      }
      if (!Array.isArray(params.nodes) && !Array.isArray(params.edges) && !Array.isArray(params.removeNodeIds) && !Array.isArray(params.removeEdgeIds)) {
        throw makeError('INVALID_CANVAS_PAYLOAD', '保存白板时必须提供 nodes、edges、removeNodeIds 或 removeEdgeIds 中的至少一项。');
      }

      let baseDoc = { nodes: [], edges: [] };
      if (!freshTarget.exists && params.expectedMtimeMs != null) {
        throw makeError('WRITE_CONFLICT', '目标已被删除或移走。');
      }
      let origBom = false;
      let expectedRevision;
      let origMtimeMs = params.expectedMtimeMs !== undefined && params.expectedMtimeMs !== null ? Number(params.expectedMtimeMs) : null;
      if (freshTarget.exists) {
        const r = await readStrictUtf8File(freshTarget.abs);
        origBom = r.hasBom;
        expectedRevision = fileRevision(r.stat);
        assertRevision(r.stat, params.expectedRevision);
        if (origMtimeMs === null) origMtimeMs = r.stat.mtimeMs;
        else if (r.stat.mtimeMs !== origMtimeMs) {
          throw makeError('WRITE_CONFLICT', '白板在确认期间已被外部修改，已中止保存。');
        }
        if (normalizedAction === 'upsert') {
          const parsed = JSON.parse(r.text);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) baseDoc = parsed;
        }
      }

      let finalNodes = [];
      let finalEdges = [];

      if (normalizedAction === 'upsert' && freshTarget.exists) {
        const removeNodes = new Set(Array.isArray(params.removeNodeIds) ? params.removeNodeIds.map(String) : []);
        const removeEdges = new Set(Array.isArray(params.removeEdgeIds) ? params.removeEdgeIds.map(String) : []);
        const nodeMap = new Map();
        for (const oldN of Array.isArray(baseDoc.nodes) ? baseDoc.nodes : []) {
          if (oldN && oldN.id && !removeNodes.has(String(oldN.id))) nodeMap.set(String(oldN.id), oldN);
        }
        if (Array.isArray(params.nodes)) {
          params.nodes.forEach((n, idx) => {
            const key = String(n.id || ('node-' + (nodeMap.size + idx + 1)));
            const validated = validateNode({ ...n, id: key }, idx, nodeMap.get(key) || null);
            nodeMap.set(validated.id, validated);
          });
        }
        finalNodes = Array.from(nodeMap.values());
        const validNodeIds = new Set(finalNodes.map((n) => n.id));

        const edgeMap = new Map();
        for (const oldE of Array.isArray(baseDoc.edges) ? baseDoc.edges : []) {
          if (
            oldE &&
            oldE.id &&
            !removeEdges.has(String(oldE.id)) &&
            validNodeIds.has(String(oldE.fromNode)) &&
            validNodeIds.has(String(oldE.toNode))
          ) {
            edgeMap.set(String(oldE.id), oldE);
          }
        }
        if (Array.isArray(params.edges)) {
          params.edges.forEach((e, idx) => {
            const key = String(e.id || ('edge-' + (edgeMap.size + idx + 1)));
            const validated = validateEdge({ ...e, id: key }, idx, validNodeIds, edgeMap.get(key) || null);
            edgeMap.set(validated.id, validated);
          });
        }
        finalEdges = Array.from(edgeMap.values());
      } else {
        const seenNodeIds = new Set();
        finalNodes = (Array.isArray(params.nodes) ? params.nodes : []).map((n, idx) => {
          const v = validateNode(n, idx, null);
          if (seenNodeIds.has(v.id)) throw makeError('DUPLICATE_CANVAS_ID', '存在重复的节点 id: ' + v.id);
          seenNodeIds.add(v.id);
          return v;
        });
        const seenEdgeIds = new Set();
        finalEdges = (Array.isArray(params.edges) ? params.edges : []).map((e, idx) => {
          const v = validateEdge(e, idx, seenNodeIds, null);
          if (seenEdgeIds.has(v.id)) throw makeError('DUPLICATE_CANVAS_ID', '存在重复的连线 id: ' + v.id);
          seenEdgeIds.add(v.id);
          return v;
        });
      }

      const finalDoc = { ...baseDoc, nodes: finalNodes, edges: finalEdges };
      const payload = JSON.stringify(finalDoc, null, 2) + '\n';
      await atomicWriteUtf8File(vault.path, freshTarget, payload, {
        createOnly: normalizedAction === 'create',
        expectedMtimeMs: freshTarget.exists ? origMtimeMs : null,
        expectedRevision,
        preserveBom: origBom,
      });
      invalidateVaultCache(vault.path);
      return {
        action: freshTarget.exists ? normalizedAction : 'created',
        vault: vaultRef(vault),
        path: freshTarget.rel,
        nodeCount: finalNodes.length,
        edgeCount: finalEdges.length,
      };
    });
  },
};

module.exports = handlers;
