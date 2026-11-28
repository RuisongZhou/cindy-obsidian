// Markdown structure scanning, headings, block IDs and literal replacement.

const { makeError } = require('./errors.cjs');
const { parseFrontmatter } = require('./frontmatter.cjs');

// Fence-aware Markdown line scanner: returns line offsets, skips ``` and ~~~ fenced code blocks!
function scanMarkdownStructure(body) {
  const lines = [];
  let pos = 0;
  while (pos <= body.length) {
    const nextLf = body.indexOf('\n', pos);
    if (nextLf === -1) {
      lines.push({ text: body.slice(pos), start: pos, end: body.length, fullEnd: body.length });
      break;
    }
    const hasCr = nextLf > pos && body[nextLf - 1] === '\r';
    const lineEnd = hasCr ? nextLf - 1 : nextLf;
    lines.push({ text: body.slice(pos, lineEnd), start: pos, end: lineEnd, fullEnd: nextLf + 1 });
    pos = nextLf + 1;
    if (pos === body.length) break;
  }

  const headings = [];
  const tasks = { total: 0, open: 0, done: 0, openItems: [] };
  const nonCodeChunks = [];
  let inFence = null; // { char: '`' | '~', len: number }

  for (let idx = 0; idx < lines.length; idx++) {
    const ln = lines[idx];
    const fenceMatch = ln.text.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (!inFence) {
      if (fenceMatch) {
        const marker = fenceMatch[1];
        const info = fenceMatch[2];
        if (marker[0] !== '`' || !info.includes('`')) {
          inFence = { char: marker[0], len: marker.length };
          ln.inFence = true;
          continue;
        }
      }
      // ATX Heading (supports optional closing # sequence per CommonMark)
      const hm = ln.text.match(/^\s{0,3}(#{1,6})(?:[ \t]+(.*?))??(?:[ \t]+#+[ \t]*)?$/);
      if (hm && (hm[2] !== undefined || ln.text.trim() === hm[1])) {
        const cleanHeading = (hm[2] || '').trim();
        if (cleanHeading) {
          headings.push({
            level: hm[1].length,
            text: cleanHeading,
            lineIndex: idx,
            startOffset: ln.start,
            afterHeadingOffset: ln.fullEnd,
          });
        }
      }
      const tm = ln.text.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/);
      if (tm) {
        tasks.total++;
        if (tm[1] === ' ') {
          tasks.open++;
          if (tasks.openItems.length < 20) tasks.openItems.push(tm[2].trim());
        } else {
          tasks.done++;
        }
      }
      nonCodeChunks.push(ln.text.replace(/`[^`]*`/g, ' '));
    } else {
      ln.inFence = true;
      if (!fenceMatch) continue;
      const marker = fenceMatch[1];
      const trailing = fenceMatch[2].trim();
      if (marker[0] === inFence.char && marker.length >= inFence.len && trailing === '') {
        inFence = null;
      }
    }
  }

  const parents = [];
  for (const heading of headings) {
    while (parents.length && parents.at(-1).level >= heading.level) parents.pop();
    parents.push(heading);
    heading.path = parents.map((item) => item.text);
  }
  return { lines, headings, tasks, nonCodeText: nonCodeChunks.join('\n'), unclosedFence: Boolean(inFence) };
}

function extractNoteMetadata(raw) {
  const parsedFm = parseFrontmatter(raw);
  const struct = scanMarkdownStructure(parsedFm.body);

  const wikilinks = [];
  const embeds = [];
  const linkRe = /(!?)\[\[([^\[\]\r\n]+)\]\]/g;
  let m;
  while ((m = linkRe.exec(struct.nonCodeText)) !== null) {
    const isEmbed = m[1] === '!';
    const inner = m[2].trim();
    const [targetPart, aliasPart] = inner.split('|');
    const [noteTarget, headingPart] = targetPart.split('#');
    const target = noteTarget.trim();
    if (!target) continue;
    const entry = {
      target,
      heading: headingPart ? headingPart.trim() : null,
      alias: aliasPart ? aliasPart.trim() : null,
    };
    if (isEmbed) embeds.push(entry);
    else wikilinks.push(entry);
  }

  const tagSet = new Set();
  const fmTags = parsedFm.frontmatter.tags || parsedFm.frontmatter.tag;
  if (Array.isArray(fmTags)) {
    for (const t of fmTags) {
      const clean = String(t).trim().replace(/^#+/, '');
      if (clean) tagSet.add(clean);
    }
  } else if (typeof fmTags === 'string' && fmTags.trim()) {
    for (const t of fmTags.split(/[,\s]+/)) {
      const clean = t.trim().replace(/^#+/, '');
      if (clean) tagSet.add(clean);
    }
  }

  const inlineTagRe = /(?:^|[\s(\[])#([A-Za-z0-9_\-\/\u4e00-\u9fa5]+)/g;
  while ((m = inlineTagRe.exec(struct.nonCodeText)) !== null) {
    const tag = m[1];
    if (!/^\d+$/.test(tag)) tagSet.add(tag);
  }

  return {
    ...parsedFm,
    tags: Array.from(tagSet),
    wikilinks,
    embeds,
    headings: struct.headings.map((h) => ({ level: h.level, text: h.text, path: h.path })),
    headingRanges: struct.headings,
    tasks: struct.tasks,
    unclosedFence: struct.unclosedFence,
  };
}

function findSectionRange(body, headingQuery = '', headingPath) {
  const struct = scanMarkdownStructure(body);
  if (headingPath !== undefined && (!Array.isArray(headingPath) || !headingPath.length ||
      headingPath.some((part) => typeof part !== 'string' || !part.trim()))) {
    throw makeError('INVALID_HEADING_PATH', '标题路径必须由至少一个非空标题组成。');
  }
  const wantedPath = headingPath?.map((part) => part.trim().toLowerCase());
  const rawQ = headingQuery.trim();
  const explicitLevelMatch = rawQ.match(/^(#{1,6})\s+(.+?)$/);
  const wantedLevel = explicitLevelMatch ? explicitLevelMatch[1].length : null;
  const targetText = (explicitLevelMatch ? explicitLevelMatch[2] : rawQ.replace(/^#+\s*/, '')).trim().toLowerCase();

  const matches = struct.headings.filter((heading) => wantedPath
    ? heading.path.length === wantedPath.length && heading.path.every((part, index) => part.toLowerCase() === wantedPath[index])
    : heading.text.toLowerCase() === targetText && (wantedLevel === null || heading.level === wantedLevel));
  if (matches.length === 0) return { found: false, struct };
  if (matches.length > 1) {
    throw makeError(
      'AMBIGUOUS_HEADING',
      '匹配到多个章节，请使用唯一路径。匹配项：' + matches.slice(0, 12).map((heading) => heading.path.join(' → ')).join('；')
    );
  }

  const target = matches[0];
  const targetIdxInHeadings = struct.headings.indexOf(target);
  let sectionEndOffset = body.length;
  for (let i = targetIdxInHeadings + 1; i < struct.headings.length; i++) {
    if (struct.headings[i].level <= target.level) {
      sectionEndOffset = struct.headings[i].startOffset;
      break;
    }
  }

  return {
    found: true,
    struct,
    heading: target,
    startOffset: target.startOffset,
    afterHeadingOffset: target.afterHeadingOffset,
    endOffset: sectionEndOffset,
    content: body.slice(target.startOffset, sectionEndOffset),
  };
}

function modifyBodyUnderHeading(body, headingQuery, insertionRaw, mode, headingPath) {
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const payload = String(insertionRaw).replace(/^(\r?\n)+|(\r?\n)+$/g, '');
  const sec = findSectionRange(body, headingQuery, headingPath);

  if (!sec.found) {
    if (headingPath !== undefined) throw makeError('HEADING_NOT_FOUND', '未找到完整标题路径：' + headingPath.join(' → '));
    const fenceClosure = sec.struct.unclosedFence ? eol + '```' + eol : '';
    const headingLine = /^#{1,6}\s/.test(headingQuery.trim())
      ? headingQuery.trim()
      : '## ' + headingQuery.trim();
    const baseTrimmed = (body + fenceClosure).replace(/(\r?\n)+$/, '');
    return (baseTrimmed ? baseTrimmed + eol + eol : '') + headingLine + eol + eol + payload + eol;
  }

  const prefix = body.slice(0, sec.afterHeadingOffset) + (sec.afterHeadingOffset === body.length && !body.endsWith('\n') ? eol : '');
  const middle = body.slice(sec.afterHeadingOffset, sec.endOffset);
  const suffix = body.slice(sec.endOffset);

  if (mode === 'replace-section') {
    return prefix + eol + payload + eol + (suffix ? eol + suffix : '');
  }
  if (mode === 'prepend-heading') {
    const cleanMid = middle.replace(/^(\r?\n)+/, '');
    return prefix + eol + payload + eol + (cleanMid ? eol + cleanMid : (suffix ? eol : '')) + suffix;
  }
  // append-heading: preserve exact middle bytes except trailing blank lines right before next heading
  const midStruct = scanMarkdownStructure(middle);
  const safeMid = midStruct.unclosedFence ? middle + eol + '```' : middle;
  const trimmedMid = safeMid.replace(/(\r?\n)+$/, '');
  return (
    prefix +
    (trimmedMid ? trimmedMid + eol + eol : eol) +
    payload +
    eol +
    (suffix ? eol + suffix : '')
  );
}

function findBlockRange(body, reference) {
  const id = typeof reference === 'string' ? reference.trim().replace(/^\^/, '') : '';
  if (!/^[A-Za-z0-9-]{1,128}$/.test(id)) throw makeError('INVALID_BLOCK_ID', '请输入有效的块 ID，例如 ^meeting-summary。');
  const { lines, headings } = scanMarkdownStructure(body);
  const headingLines = new Set(headings.map((heading) => heading.lineIndex));
  const markers = [];
  const quotedCodeLines = new Set();
  let quotedFence = null;
  for (const [index, line] of lines.entries()) {
    const quote = /^(?: {0,3}>[ \t]?)+/.exec(line.text);
    if (!quote) quotedFence = null;
    else if (!line.inFence) {
      const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.text.slice(quote[0].length));
      if (quotedFence) {
        quotedCodeLines.add(index);
        if (fence?.[1].startsWith(quotedFence) && !fence[2].trim()) quotedFence = null;
        continue;
      }
      if (fence && (fence[1][0] === '~' || !fence[2].includes('`'))) {
        quotedFence = fence[1];
        quotedCodeLines.add(index);
        continue;
      }
    }
    if (line.inFence || headingLines.has(index) || /^(?: {4}|\t)/.test(line.text)) continue;
    const marker = /(?:^|[ \t]+)\^([A-Za-z0-9-]+)[ \t]*$/.exec(line.text);
    if (marker?.[1] === id) markers.push({ index, marker });
  }
  if (markers.length > 1) throw makeError('AMBIGUOUS_BLOCK', '笔记中有多个 ^' + id + '，请先消除重复 ID。');
  if (!markers.length) throw makeError('BLOCK_NOT_FOUND', '未找到块 ^' + id + '。');

  const { index, marker } = markers[0];
  const markerLine = lines[index];
  const prefix = markerLine.text.slice(0, marker.index);
  const standalone = !prefix.trim();
  let last = index;
  if (standalone) {
    while (last > 0 && !lines[--last].text.trim()) {
      // A standalone marker may follow a blank separator.
    }
  }
  const separator = /^(?: {0,3})(?:[-*_][ \t]*){3,}$/;
  const isContent = (n) => n >= 0 && !lines[n].inFence && !quotedCodeLines.has(n) && !headingLines.has(n) &&
    Boolean(lines[n].text.trim()) && !separator.test(lines[n].text) &&
    !/^\s*\^[A-Za-z0-9-]+\s*$/.test(lines[n].text);
  if (!isContent(last)) throw makeError('UNSUPPORTED_BLOCK', '该块 ID 没有可安全定位的正文。');
  const listPrefix = /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/;
  const quotePrefix = /^[ \t]*>[ \t]?/;
  let first = last;
  if (standalone || (!listPrefix.test(prefix) && !quotePrefix.test(prefix))) {
    while (isContent(first - 1) &&
      (standalone || (!listPrefix.test(lines[first - 1].text) && !quotePrefix.test(lines[first - 1].text))) &&
      !/\s\^[A-Za-z0-9-]+\s*$/.test(lines[first - 1].text)) first--;
  }

  const singleLinePrefix = !standalone && first === last ? (listPrefix.exec(prefix) || quotePrefix.exec(prefix))?.[0] || '' : '';
  const start = lines[first].start + singleLinePrefix.length;
  const end = standalone ? lines[last].end : markerLine.start + marker.index;
  if (end <= start || !body.slice(start, end).trim()) {
    throw makeError('UNSUPPORTED_BLOCK', '该块 ID 没有可安全定位的正文。');
  }
  return { id, start, end, standalone, content: body.slice(start, end) };
}

function selectNoteRange(body, params) {
  const { heading, headingPath, blockId } = params;
  if ([heading, headingPath, blockId].filter((value) => value !== undefined).length > 1) {
    throw makeError('AMBIGUOUS_NOTE_SCOPE', '请只指定 heading、headingPath 或 blockId 中的一项。');
  }
  if (blockId !== undefined) {
    return { type: 'block', ...findBlockRange(body, blockId) };
  }
  if (headingPath !== undefined || (typeof heading === 'string' && heading.trim())) {
    const section = findSectionRange(body, heading, headingPath);
    if (!section.found) throw makeError('HEADING_NOT_FOUND', '未找到指定标题，可先读取笔记的 headings。');
    return { type: 'heading', path: section.heading.path, start: section.afterHeadingOffset, end: section.endOffset, content: section.content };
  }
  return { type: 'body', start: 0, end: body.length, content: body };
}

function replaceInBody(body, params, eol) {
  if (typeof params.find !== 'string' || !params.find.length || typeof params.replace !== 'string') {
    throw makeError('INVALID_REPLACEMENT', '请填写非空查找文本和替换文本。替换文本可为空字符串。');
  }
  if (params.expectedCount !== undefined && (!Number.isSafeInteger(params.expectedCount) || params.expectedCount < 1)) {
    throw makeError('INVALID_REPLACEMENT', 'expectedCount 必须为正整数。');
  }
  const range = selectNoteRange(body, params);
  const normalizeEol = (value) => value.replace(/\r?\n/g, eol);
  const needle = normalizeEol(params.find);
  const replacement = normalizeEol(params.replace);
  const source = body.slice(range.start, range.end);
  let count = 0;
  let offset = 0;
  while ((offset = source.indexOf(needle, offset)) >= 0) {
    count++;
    offset += needle.length;
  }
  if (params.dryRun) return { range, count };
  const all = params.replaceAll === true;
  if (!count || (!all && count !== 1) || (params.expectedCount !== undefined && count !== params.expectedCount)) {
    throw makeError('REPLACEMENT_COUNT_MISMATCH', '找到 ' + count + ' 处匹配。请用 dryRun 核对数量，并在需要时限定标题或块。');
  }
  const updated = all ? source.replaceAll(needle, () => replacement) : source.replace(needle, () => replacement);
  return { range, count, body: body.slice(0, range.start) + updated + body.slice(range.end) };
}

function verifyBlockRange(body, range, lengthDelta) {
  const next = findBlockRange(body, range.id);
  if (next.start !== range.start || next.end !== range.end + lengthDelta || next.standalone !== range.standalone) {
    throw makeError('BLOCK_STRUCTURE_CHANGED', '修改会改变块的结构或引用边界，已取消写入。');
  }
}

module.exports = {
  scanMarkdownStructure,
  extractNoteMetadata,
  modifyBodyUnderHeading,
  selectNoteRange,
  replaceInBody,
  verifyBlockRange,
};
