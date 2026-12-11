// Markdown structure scanning, headings, block IDs and literal replacement.
// Block-level CommonMark/GFM/LaTeX structure is parsed by the bundled `@lezer/markdown`
// + `GFM` + `mathSyntax` parser (`./markdown-parser.cjs`), the exact same parser used
// by the CodeMirror 6 live editor.

const { makeError } = require('./errors.cjs');
const { parseFrontmatter } = require('./frontmatter.cjs');
const { parseMarkdownTree } = require('./markdown-parser.cjs');

const ATX_LEVELS = {
  ATXHeading1: 1,
  ATXHeading2: 2,
  ATXHeading3: 3,
  ATXHeading4: 4,
  ATXHeading5: 5,
  ATXHeading6: 6,
};

const SETEXT_LEVELS = {
  SetextHeading1: 1,
  SetextHeading2: 2,
};

const HTML_BLOCK_NODES = new Set(['HTMLBlock', 'CommentBlock', 'ProcessingInstructionBlock']);

function lineIndexAt(lines, offset) {
  let lo = 0;
  let hi = lines.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lines[mid].lfStart <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(0, hi);
}

// Mask AST byte ranges (fenced/indented code, display/inline math, inline code, HTML blocks)
// while preserving line breaks so inline tag/wikilink regexes never see code/math content
// and never pair currency `$` across adjacent table cells.
function buildNonCodeText(lfBody, maskedRanges) {
  if (!maskedRanges.length) return lfBody;
  let out = '';
  let cursor = 0;
  for (let i = 0; i < maskedRanges.length; i++) {
    const [from, to] = maskedRanges[i];
    if (from > cursor) out += lfBody.slice(cursor, from);
    if (to > cursor) {
      const start = Math.max(from, cursor);
      const slice = lfBody.slice(start, to);
      const newlines = slice.match(/\n/g);
      out += newlines ? '\n'.repeat(newlines.length) : ' ';
      cursor = to;
    }
  }
  if (cursor < lfBody.length) out += lfBody.slice(cursor);
  return out;
}

// AST-backed Markdown structure scanner: returns original-offset lines, top-level headings,
// tasks, non-code/math/html text, and unclosed-fence state.
function scanMarkdownStructure(body) {
  const lines = [];
  let pos = 0;
  let lfPos = 0;
  while (pos <= body.length) {
    let lineEnd = pos;
    while (lineEnd < body.length) {
      const ch = body.charCodeAt(lineEnd);
      if (ch === 10 || ch === 13) break;
      lineEnd++;
    }
    const text = body.slice(pos, lineEnd);
    if (lineEnd === body.length) {
      lines.push({ text, start: pos, end: lineEnd, fullEnd: lineEnd, lfStart: lfPos });
      break;
    }
    const nextPos = body.charCodeAt(lineEnd) === 13 && body.charCodeAt(lineEnd + 1) === 10
      ? lineEnd + 2
      : lineEnd + 1;
    lines.push({ text, start: pos, end: lineEnd, fullEnd: nextPos, lfStart: lfPos });
    lfPos += text.length + 1;
    pos = nextPos;
    if (pos === body.length) break;
  }

  // Normalize CRLF and standalone CR to LF for `@lezer/markdown` (matching CommonMark 2.2,
  // CodeMirror 6, and preview rendering), while mapping every AST node back to exact `body` offsets.
  const endsWithBreak = body.length > 0 && (body.charCodeAt(body.length - 1) === 10 || body.charCodeAt(body.length - 1) === 13);
  const lfBody = body.includes('\r')
    ? lines.map((ln) => ln.text).join('\n') + (endsWithBreak ? '\n' : '')
    : body;

  const headingBounds = [];
  const tasks = { total: 0, open: 0, done: 0, openItems: [] };
  const maskedRanges = [];
  let nextMathBlockId = 0;
  let unclosedFence = false;
  let unclosedFenceCloser = '';

  const tree = parseMarkdownTree(lfBody);
  tree.iterate({
    enter(node) {
      const { name, from, to } = node;
      if (to <= from) return;
      if (name === 'FencedCode' || name === 'CodeBlock') {
        const firstLine = lineIndexAt(lines, from);
        const lastLine = lineIndexAt(lines, to - 1);
        for (let k = firstLine; k <= lastLine; k++) lines[k].inFence = true;
        maskedRanges.push([from, to]);
        // Only a top-level unclosed fenced code block needs a matching closer when appending at EOF;
        // fences inside blockquotes or list items terminate automatically on dedent/blank line.
        if (name === 'FencedCode' && node.node.parent?.name === 'Document' && lastLine === lines.length - 1) {
          const marks = node.node.getChildren('CodeMark');
          if (marks.length < 2) {
            unclosedFence = true;
            unclosedFenceCloser = marks[0] ? lfBody.slice(marks[0].from, marks[0].to) : '```';
          }
        }
        return false;
      }
      if (name === 'MathBlock') {
        const firstLine = lineIndexAt(lines, from);
        const lastLine = lineIndexAt(lines, to - 1);
        const blockId = ++nextMathBlockId;
        for (let k = firstLine; k <= lastLine; k++) {
          lines[k].inMath = true;
          lines[k].mathBlockId = blockId;
        }
        maskedRanges.push([from, to]);
        return false;
      }
      if (HTML_BLOCK_NODES.has(name)) {
        const firstLine = lineIndexAt(lines, from);
        const lastLine = lineIndexAt(lines, to - 1);
        for (let k = firstLine; k <= lastLine; k++) lines[k].inHtml = true;
        maskedRanges.push([from, to]);
        return false;
      }
      if (name === 'InlineCode' || name === 'InlineMath') {
        maskedRanges.push([from, to]);
        return false;
      }
      if (node.node.parent?.name === 'Document') {
        const atxLevel = ATX_LEVELS[name];
        if (atxLevel) {
          const marks = node.node.getChildren('HeaderMark');
          const contentStart = marks.length > 0 ? marks[0].to : from;
          const contentEnd = marks.length > 1 ? marks[marks.length - 1].from : to;
          const cleanHeading = lfBody.slice(contentStart, contentEnd).trim();
          const lineIndex = lineIndexAt(lines, from);
          headingBounds.push({
            level: atxLevel,
            text: cleanHeading,
            empty: !cleanHeading,
            lineIndex,
            startOffset: lines[lineIndex].start,
            afterHeadingOffset: lines[lineIndex].fullEnd,
          });
          return;
        }
        const setextLevel = SETEXT_LEVELS[name];
        if (setextLevel) {
          const firstLine = lineIndexAt(lines, from);
          const lastLine = lineIndexAt(lines, to - 1);
          const mark = node.node.getChild('HeaderMark');
          const underlineLine = mark ? lineIndexAt(lines, mark.from) : lastLine;
          const setextText = lines
            .slice(firstLine, underlineLine)
            .map((item) => item.text.trim())
            .join('\n')
            .trim();
          if (setextText) {
            headingBounds.push({
              level: setextLevel,
              text: setextText,
              empty: false,
              lineIndex: firstLine,
              endLineIndex: lastLine,
              startOffset: lines[firstLine].start,
              afterHeadingOffset: lines[lastLine].fullEnd,
              setext: true,
            });
          }
          return;
        }
      }
    },
  });

  for (let idx = 0; idx < lines.length; idx++) {
    const ln = lines[idx];
    if (ln.inFence || ln.inMath || ln.inHtml) continue;
    const tm = ln.text.match(/^[ \t]*[-*+][ \t]+\[([ xX])\][ \t]+(.*)$/s);
    if (tm) {
      tasks.total++;
      if (tm[1] === ' ') {
        tasks.open++;
        if (tasks.openItems.length < 20) tasks.openItems.push(tm[2].trim());
      } else {
        tasks.done++;
      }
    }
  }

  const parents = [];
  for (const heading of headingBounds) {
    while (parents.length && parents.at(-1).level >= heading.level) parents.pop();
    parents.push(heading);
    if (!heading.empty) heading.path = parents.filter((item) => !item.empty).map((item) => item.text);
  }
  const headings = headingBounds.filter((heading) => !heading.empty);
  return {
    lines,
    headings,
    headingBounds,
    tasks,
    nonCodeText: buildNonCodeText(lfBody, maskedRanges),
    unclosedFence,
    unclosedFenceCloser,
  };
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
  const bounds = struct.headingBounds ?? struct.headings;
  const targetIdxInBounds = bounds.indexOf(target);
  let sectionEndOffset = body.length;
  for (let i = targetIdxInBounds + 1; i < bounds.length; i++) {
    if (bounds[i].level <= target.level) {
      sectionEndOffset = bounds[i].startOffset;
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
    const fenceClosure = sec.struct.unclosedFence ? eol + (sec.struct.unclosedFenceCloser || '```') + eol : '';
    const headingLine = /^#{1,6}\s/.test(headingQuery.trim())
      ? headingQuery.trim()
      : '## ' + headingQuery.trim();
    const baseTrimmed = (body + fenceClosure).replace(/(\r?\n)+$/, '');
    return (baseTrimmed ? baseTrimmed + eol + eol : '') + headingLine + eol + eol + payload + eol;
  }

  const prefix = body.slice(0, sec.afterHeadingOffset) + (sec.afterHeadingOffset === body.length && !/[\r\n]$/.test(body) ? eol : '');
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
  const safeMid = midStruct.unclosedFence ? middle + eol + (midStruct.unclosedFenceCloser || '```') : middle;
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
  const { lines, headingBounds, headings } = scanMarkdownStructure(body);
  const headingLines = new Set();
  for (const heading of (headingBounds ?? headings)) {
    const endIdx = heading.endLineIndex ?? heading.lineIndex;
    for (let k = heading.lineIndex; k <= endIdx; k++) headingLines.add(k);
  }
  const markers = [];
  const quotedCodeLines = new Set();
  let quotedFence = null;
  for (const [index, line] of lines.entries()) {
    const quote = /^(?: {0,3}>[ \t]?)+/.exec(line.text);
    if (!quote) quotedFence = null;
    else if (!line.inFence) {
      const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line.text.slice(quote[0].length));
      const fenceTail = fence ? line.text.slice(quote[0].length + fence[0].length) : '';
      if (quotedFence) {
        quotedCodeLines.add(index);
        if (fence?.[1].startsWith(quotedFence) && !fenceTail.trim()) quotedFence = null;
        continue;
      }
      if (fence && (fence[1][0] === '~' || !fenceTail.includes('`'))) {
        quotedFence = fence[1];
        quotedCodeLines.add(index);
        continue;
      }
    }
    if (line.inFence || line.inMath || line.inHtml || headingLines.has(index) || /^(?: {4}|\t)/.test(line.text)) continue;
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
  const standaloneMathBlock = standalone && last >= 0 && lines[last].inMath ? lines[last].mathBlockId : 0;
  const isContent = (n) => n >= 0 && !lines[n].inFence && !lines[n].inHtml && !quotedCodeLines.has(n) && !headingLines.has(n) &&
    (standaloneMathBlock ? lines[n].mathBlockId === standaloneMathBlock : !lines[n].inMath) &&
    Boolean(lines[n].text.trim()) && !separator.test(lines[n].text) &&
    !/^\s*\^[A-Za-z0-9-]+\s*$/.test(lines[n].text);
  if (!isContent(last)) throw makeError('UNSUPPORTED_BLOCK', '该块 ID 没有可安全定位的正文。');
  const listPrefix = /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/;
  const quotePrefix = /^[ \t]*>[ \t]?/;
  let first = last;
  if (standaloneMathBlock) {
    while (first > 0 && lines[first - 1].mathBlockId === standaloneMathBlock) first--;
  } else if (standalone || (!listPrefix.test(prefix) && !quotePrefix.test(prefix))) {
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
