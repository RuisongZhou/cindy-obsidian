// YAML frontmatter parsing and editing that keeps the original text, plus tag normalisation.

const { makeError } = require('./errors.cjs');

function stripQuotes(str) {
  if ((str.startsWith('"') && str.endsWith('"')) || (str.startsWith("'") && str.endsWith("'"))) {
    return str.slice(1, -1);
  }
  return str;
}

function splitQuotedList(inner) {
  const result = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === '\\' && i + 1 < inner.length) {
        cur += ch + inner[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ',') {
      const trimmed = cur.trim();
      if (trimmed) result.push(trimmed);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) result.push(cur.trim());
  return result;
}

function parseFrontmatter(raw) {
  const match = raw.match(/^---(\r?\n)([\s\S]*?)(?:\r?\n)?---(\r?\n|$)/);
  if (!match) {
    const emptyMatch = raw.match(/^---(\r?\n)---(\r?\n|$)/);
    if (emptyMatch) {
      return {
        frontmatter: {},
        rawBlock: emptyMatch[0],
        yamlInner: '',
        eol: emptyMatch[1],
        body: raw.slice(emptyMatch[0].length),
        hasFrontmatter: true,
        isComplexYaml: false,
      };
    }
    return {
      frontmatter: {},
      rawBlock: '',
      yamlInner: '',
      eol: raw.includes('\r\n') ? '\r\n' : '\n',
      body: raw,
      hasFrontmatter: false,
      isComplexYaml: false,
    };
  }

  const rawBlock = match[0];
  const eol = match[1] || '\n';
  const yamlInner = match[2];
  const body = raw.slice(rawBlock.length);
  const data = {};
  const lines = yamlInner.split(/\r?\n/);
  let currentKey = null;
  let isComplexYaml = false;

  for (const line of lines) {
    if (!line.trim()) continue;
    if (line.trim().startsWith('#')) {
      isComplexYaml = true;
      continue;
    }
    const listMatch = line.match(/^(\s*)-\s+(.*)$/);
    if (listMatch && currentKey) {
      if (listMatch[1].length > 4 || /[{}]|:\s/.test(listMatch[2])) isComplexYaml = true;
      if (!Array.isArray(data[currentKey])) data[currentKey] = data[currentKey] ? [data[currentKey]] : [];
      data[currentKey].push(stripQuotes(listMatch[2].trim()));
      continue;
    }
    if (/^\s+\S/.test(line)) {
      isComplexYaml = true;
      continue;
    }
    const kvMatch = line.match(/^([^:#\r\n]+?)\s*:\s*(.*)$/);
    if (kvMatch) {
      const key = stripQuotes(kvMatch[1].trim());
      const valRaw = kvMatch[2].trim();
      currentKey = key;
      if (valRaw === '|' || valRaw === '>' || valRaw === '|-' || valRaw === '>-' || valRaw.startsWith('&') || valRaw.startsWith('*')) {
        isComplexYaml = true;
        data[key] = valRaw;
      } else if (!valRaw) {
        data[key] = [];
      } else if (valRaw.startsWith('[') && valRaw.endsWith(']')) {
        const inner = valRaw.slice(1, -1).trim();
        data[key] = inner ? splitQuotedList(inner).map(stripQuotes) : [];
      } else if (valRaw.startsWith('{')) {
        isComplexYaml = true;
        data[key] = valRaw;
      } else if (valRaw === 'true' || valRaw === 'false') {
        data[key] = valRaw === 'true';
      } else if (/^-?\d+(\.\d+)?$/.test(valRaw)) {
        data[key] = Number(valRaw);
      } else {
        data[key] = stripQuotes(valRaw);
      }
    } else {
      isComplexYaml = true;
    }
  }

  return { frontmatter: data, rawBlock, yamlInner, eol, body, hasFrontmatter: true, isComplexYaml };
}

function serializeYamlKey(key) {
  const k = String(key);
  if (/^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/.test(k)) return k;
  return JSON.stringify(k);
}

function serializeYamlScalar(val) {
  if (val === null) return 'null';
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  if (typeof val === 'object') {
    throw makeError('UNSUPPORTED_FRONTMATTER_VALUE', 'Frontmatter 仅支持字符串、数字、布尔值或字符串数组，拒绝写入嵌套对象以免损坏 YAML。');
  }
  const str = String(val);
  if (
    str === '' ||
    /^(true|false|null|~|yes|no|on|off|-?\d+(\.\d+)?)$/i.test(str) ||
    /[:#\[\]{}&*!|>'"%@`\r\n]|^\s|\s$|^[-?]/.test(str)
  ) {
    return JSON.stringify(str);
  }
  return str;
}

function serializeYamlEntry(key, val, eol = '\n') {
  const safeKey = serializeYamlKey(key);
  if (Array.isArray(val)) {
    if (val.length === 0) return [safeKey + ': []'];
    const out = [safeKey + ':'];
    for (const item of val) {
      if (item && typeof item === 'object') {
        throw makeError('UNSUPPORTED_FRONTMATTER_VALUE', 'Frontmatter 数组元素仅支持标量值。');
      }
      out.push('  - ' + serializeYamlScalar(item));
    }
    return out;
  }
  return [safeKey + ': ' + serializeYamlScalar(val)];
}

function normalizeFrontmatterTagValues(rawVal) {
  let items = [];
  if (Array.isArray(rawVal)) {
    items = rawVal.map((item) => cleanTag(String(item)));
  } else if (typeof rawVal === 'string') {
    const trimmed = rawVal.trim();
    items = trimmed ? trimmed.split(/[,\s]+/).filter(Boolean).map(cleanTag) : [];
  } else {
    throw makeError('INVALID_TAG', 'Frontmatter 的 tags 必须是字符串或字符串数组，且每项为完整标签名。');
  }
  const deduped = new Map();
  for (const tag of items) {
    const key = tagKey(tag);
    if (!deduped.has(key)) deduped.set(key, tag);
  }
  return Array.from(deduped.values());
}

function patchFrontmatterPreservingRaw(parsed, fmPatch) {
  const hasPatch = fmPatch && Object.keys(fmPatch).length > 0;
  if (!hasPatch) {
    return { rawBlock: parsed.rawBlock, frontmatter: parsed.frontmatter };
  }

  const eol = parsed.eol || '\n';
  const updates = new Map();
  for (const [k, v] of Object.entries(fmPatch)) updates.set(k, v);

  if (!parsed.hasFrontmatter) {
    const lines = ['---'];
    for (const [k, v] of updates.entries()) {
      if (v === null || v === undefined) continue;
      lines.push(...serializeYamlEntry(k, v, eol));
    }
    if (lines.length === 1) return { rawBlock: '', frontmatter: {} };
    lines.push('---', '');
    const block = lines.join(eol);
    return { rawBlock: block, frontmatter: parseFrontmatter(block).frontmatter };
  }

  // Line-range surgical patching inside existing YAML block so untouched comments, nested maps & multi-line scalars stay intact!
  const origLines = parsed.yamlInner ? parsed.yamlInner.split(/\r?\n/) : [];
  const outLines = [];
  const seenKeys = new Set();

  let i = 0;
  while (i < origLines.length) {
    const line = origLines[i];
    const topKv = line.match(/^([^\s:#][^:#\r\n]*?)\s*:\s*(.*)$/);
    if (!topKv) {
      outLines.push(line);
      i++;
      continue;
    }
    const key = stripQuotes(topKv[1].trim());
    let endKeyIdx = i + 1;
    while (endKeyIdx < origLines.length) {
      const nl = origLines[endKeyIdx];
      if (!nl.trim() || /^\s+/.test(nl) || /^\s*-\s/.test(nl)) {
        // keep trailing blank lines attached only if next non-blank is still indented
        if (!nl.trim()) {
          let probe = endKeyIdx + 1;
          while (probe < origLines.length && !origLines[probe].trim()) probe++;
          if (probe < origLines.length && (/^\s+/.test(origLines[probe]) || /^\s*-\s/.test(origLines[probe]))) {
            endKeyIdx++;
            continue;
          }
          break;
        }
        endKeyIdx++;
      } else {
        break;
      }
    }

    if (updates.has(key)) {
      seenKeys.add(key);
      const nextVal = updates.get(key);
      if (nextVal !== null && nextVal !== undefined) {
        outLines.push(...serializeYamlEntry(key, nextVal, eol));
      }
    } else {
      for (let k = i; k < endKeyIdx; k++) outLines.push(origLines[k]);
    }
    i = endKeyIdx;
  }

  for (const [k, v] of updates.entries()) {
    if (seenKeys.has(k) || v === null || v === undefined) continue;
    outLines.push(...serializeYamlEntry(k, v, eol));
  }

  const rebuiltBlock = '---' + eol + (outLines.length ? outLines.join(eol) + eol : '') + '---' + eol;
  return { rawBlock: rebuiltBlock, frontmatter: parseFrontmatter(rebuiltBlock).frontmatter };
}

function cleanTag(value) {
  const tag = typeof value === 'string' ? value.trim().replace(/^#/, '') : '';
  if (!/^[\p{L}\p{M}\p{N}_-]+(?:\/[\p{L}\p{M}\p{N}_-]+)*$/u.test(tag) || /^\p{N}+$/u.test(tag)) {
    throw makeError('INVALID_TAG', '标签必须是完整标签名，例如 #项目/发布。');
  }
  return tag;
}

function tagKey(tag) {
  return tag.normalize('NFC').toLowerCase();
}

function readTagScalar(value) {
  const raw = value.trim();
  const text = stripQuotes(raw);
  if (raw === text && (/#/.test(raw) || /^(?:true|false|null|yes|no|on|off|~)$/i.test(raw))) {
    throw makeError('UNSUPPORTED_TAGS_PROPERTY', '请先把含注释或特殊语法的标签属性转换为字符串列表。');
  }
  return text;
}

function frontmatterTagFields(parsed) {
  const fields = new Map();
  const lines = parsed.yamlInner.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const item = /^(tags?|"(?:tags?)"|'(?:tags?)')\s*:\s*(.*?)\s*$/.exec(lines[i]);
    if (!item) continue;
    const field = stripQuotes(item[1]);
    if (fields.has(field)) throw makeError('UNSUPPORTED_TAGS_PROPERTY', '标签属性重复，无法安全更新。');
    let value = item[2];
    let indent = [];
    for (let offset = i + 1; offset < lines.length; offset++) {
      const line = lines[offset];
      if (!line.trim()) continue;
      if (!/^\s+|^-\s/.test(line)) break;
      const entry = /^\s*-\s+(.+)$/.exec(line);
      if (!entry || value) throw makeError('UNSUPPORTED_TAGS_PROPERTY', '标签属性须为简单字符串或字符串列表。');
      indent.push(entry[1]);
    }
    if (value.startsWith('[') && value.endsWith(']')) {
      value = value.slice(1, -1).trim();
      indent = value ? value.replace(/,\s*$/, '').split(',') : [];
    } else if (value) {
      fields.set(field, readTagScalar(value).split(/[,\s]+/).filter(Boolean).map(cleanTag));
      continue;
    }
    fields.set(field, indent.map((tag) => cleanTag(readTagScalar(tag))));
  }
  return fields;
}

function editNoteTags(parsed, operation, tags) {
  if (!['list', 'add', 'remove'].includes(operation)) throw makeError('INVALID_TAG_OPERATION', '标签操作必须是 list、add 或 remove。');
  const fields = frontmatterTagFields(parsed);
  const existing = new Map([...fields.values()].flat().map((tag) => [tagKey(tag), tag]));
  const patch = {};
  const applied = [];
  const skipped = [];
  if (operation === 'list') return { tags: [...existing.values()], applied, skipped, patch };
  if (!Array.isArray(tags) || !tags.length || tags.length > 100) throw makeError('INVALID_TAG', '请传入 1–100 个完整标签。');
  const requested = new Map(tags.map(cleanTag).map((tag) => [tagKey(tag), tag]));
  for (const [key, tag] of requested) {
    if (existing.has(key) === (operation === 'add')) skipped.push(tag);
    else applied.push(tag);
  }
  if (applied.length && operation === 'add') {
    const field = fields.has('tags') || !fields.has('tag') ? 'tags' : 'tag';
    patch[field] = [...(fields.get(field) ?? []), ...applied];
    for (const tag of applied) existing.set(tagKey(tag), tag);
  } else if (applied.length) {
    const removed = new Set(applied.map(tagKey));
    for (const [field, values] of fields) {
      const remaining = values.filter((tag) => !removed.has(tagKey(tag)));
      if (remaining.length !== values.length) patch[field] = remaining;
    }
    for (const key of removed) existing.delete(key);
  }
  return { tags: [...existing.values()], applied, skipped, patch };
}

module.exports = {
  parseFrontmatter,
  normalizeFrontmatterTagValues,
  patchFrontmatterPreservingRaw,
  editNoteTags,
};
