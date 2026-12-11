// Pure @lezer/markdown extension for Obsidian display/inline LaTeX and CommonMark 0.31 `<search>`
// HTML blocks. Shared by both the CodeMirror 6 live editor and the Node.js backend scanner.
import { findClosingDoubleDollar, matchInlineMathAt } from './math-scan.js';

const inputNoCloseCache = new WeakMap();
const LEZER_BLOCKQUOTE = 4;
const LEZER_LIST_ITEM = 8;

export function measureIndent(text) {
  let cols = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 32) cols++;
    else if (ch === 9) cols += 4 - (cols % 4);
    else break;
  }
  return cols;
}

export function isAsciiBlank(text) {
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch !== 32 && ch !== 9) return false;
  }
  return true;
}

export function stripIndentCols(text, targetCols) {
  let cols = 0;
  let i = 0;
  while (i < text.length && cols < targetCols) {
    const ch = text.charCodeAt(i);
    if (ch === 32) { cols++; i++; }
    else if (ch === 9) {
      const nextCols = cols + (4 - (cols % 4));
      if (nextCols > targetCols) return ' '.repeat(nextCols - targetCols) + text.slice(i + 1);
      cols = nextCols;
      i++;
    } else {
      break;
    }
  }
  return text.slice(i);
}

export function stripOneQuote(text) {
  let idx = 0;
  while (idx < text.length && idx < 3 && text.charCodeAt(idx) === 32) idx++;
  if (idx >= text.length || text.charCodeAt(idx) !== 62) return null;
  idx++;
  if (idx < text.length) {
    const ch = text.charCodeAt(idx);
    if (ch === 32) idx++;
    else if (ch === 9) {
      const tabWidth = 4 - (idx % 4);
      return ' '.repeat(tabWidth - 1) + text.slice(idx + 1);
    }
  }
  return text.slice(idx);
}

// Build ordered outer-to-inner container steps (`{ kind: 'indent', cols }` / `{ kind: 'quote' }`)
// directly from Lezer's active block stack so list-inside-quote and quote-inside-list match exact order.
export function containerStepsFromStack(cx, line, forEndLeaf) {
  const steps = [];
  const limit = forEndLeaf ? Math.min(cx.stack.length, line.depth) : cx.stack.length;
  for (let i = 0; i < limit; i++) {
    const bl = cx.stack[i];
    if (bl.type === LEZER_BLOCKQUOTE) {
      steps.push({ kind: 'quote' });
    } else if (bl.type === LEZER_LIST_ITEM && bl.value > 0) {
      steps.push({ kind: 'indent', cols: bl.value });
    }
  }
  return steps;
}

export function stripContainerSteps(text, steps, allowBlank = true) {
  let rest = text;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.kind === 'quote') {
      const next = stripOneQuote(rest);
      if (next === null) return null;
      rest = next;
    } else {
      if (allowBlank && isAsciiBlank(rest)) continue;
      if (measureIndent(rest) < step.cols) return null;
      rest = stripIndentCols(rest, step.cols);
    }
  }
  return rest;
}

// Compute outer-to-inner container steps for any AST node inside Blockquote/ListItem ancestors.
// `lineAt(offset)` returns `{ from, text }` for the line containing `offset`.
export function containerStepsFromAncestors(lineAt, node) {
  const ancestors = [];
  for (let p = node.parent; p; p = p.parent) {
    if (p.name === 'Blockquote' || p.name === 'ListItem') ancestors.push(p);
  }
  ancestors.reverse();
  const steps = [];
  for (let i = 0; i < ancestors.length; i++) {
    const anc = ancestors[i];
    if (anc.name === 'Blockquote') {
      steps.push({ kind: 'quote' });
    } else {
      const line = lineAt(anc.from);
      const markNode = anc.getChild('ListMark');
      const markStart = markNode ? markNode.from - line.from : anc.from - line.from;
      let prefixBeforeMarker = stripContainerSteps(line.text.slice(0, markStart), steps, false);
      if (prefixBeforeMarker === null) prefixBeforeMarker = '';
      const relIndent = measureIndent(prefixBeforeMarker);
      const rest = line.text.slice(markStart);
      const m = /^((?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$))/.exec(rest);
      let cols = 2;
      if (m) {
        const marker = m[1].replace(/[ \t]+$/, '');
        const spaces = m[1].slice(marker.length);
        const restAfter = rest.slice(m[0].length);
        let c = relIndent + marker.length;
        for (let j = 0; j < spaces.length; j++) c += spaces.charCodeAt(j) === 9 ? 4 - (c % 4) : 1;
        const spacesCols = c - (relIndent + marker.length);
        const hasContent = !isAsciiBlank(restAfter);
        cols = relIndent + (!hasContent || spacesCols >= 5 ? marker.length + 1 : marker.length + spacesCols);
      }
      steps.push({ kind: 'indent', cols });
    }
  }
  return steps;
}

// Look ahead in `cx.input` to find the relative line offset of a valid closing `$$`
// within the same quote/list container without advancing `cx`. Memoizes failed ranges
// per `cx.input` and container scope so worst-case parsing stays O(n).
function findMathBlockClose(cx, line, forEndLeaf = false) {
  if (line.indent - line.baseIndent >= 4) return null;
  const content = line.text.slice(line.pos);
  if (!content.startsWith('$$') || content.startsWith('$$$')) return null;
  const afterOpen = content.slice(2);
  const sameLineClose = findClosingDoubleDollar(afterOpen);
  if (sameLineClose >= 0) {
    if (!isAsciiBlank(afterOpen.slice(sameLineClose + 2)) || !afterOpen.slice(0, sameLineClose).trim()) {
      return null;
    }
    return { closeOffset: 0 };
  }

  const steps = containerStepsFromStack(cx, line, forEndLeaf);
  const scopeKey = steps.map((s) => (s.kind === 'quote' ? 'q' : 'i' + s.cols)).join('|');
  let cache = inputNoCloseCache.get(cx.input);
  if (!cache) {
    cache = new Map();
    inputNoCloseCache.set(cx.input, cache);
  }
  if (cx.lineStart < (cache.get(scopeKey) ?? -1)) return null;

  const scanStart = cx.lineStart + line.text.length + 1;
  if (scanStart > cx.input.length) {
    cache.set(scopeKey, cx.input.length);
    return null;
  }

  let offset = scanStart;
  let lineIndex = 0;
  let breakOffset = cx.input.length;
  const CHUNK = 65536;
  let buf = '';
  let bufStart = offset;
  while (offset <= cx.input.length) {
    if (offset >= bufStart + buf.length && offset < cx.input.length) {
      bufStart = offset;
      buf = cx.input.read(bufStart, Math.min(cx.input.length, bufStart + CHUNK));
    }
    let nl = buf.indexOf('\n', offset - bufStart);
    let rawLine;
    let nextOffset;
    if (nl >= 0) {
      rawLine = buf.slice(offset - bufStart, nl);
      nextOffset = bufStart + nl + 1;
    } else if (bufStart + buf.length < cx.input.length) {
      // Line spans across chunk boundary; grow buffer until newline or EOF.
      const more = cx.input.read(bufStart + buf.length, Math.min(cx.input.length, bufStart + buf.length + CHUNK));
      buf += more;
      continue;
    } else {
      rawLine = buf.slice(offset - bufStart);
      nextOffset = cx.input.length + 1;
    }
    if (rawLine.endsWith('\r')) rawLine = rawLine.slice(0, -1);
    lineIndex++;

    const stripped = steps.length > 0 ? stripContainerSteps(rawLine, steps) : rawLine;
    if (stripped === null) {
      breakOffset = offset;
      break;
    }
    const close = findClosingDoubleDollar(stripped);
    if (close >= 0) {
      if (isAsciiBlank(stripped.slice(close + 2))) return { closeOffset: lineIndex };
      breakOffset = offset;
      break;
    }
    offset = nextOffset;
  }
  cache.set(scopeKey, breakOffset);
  return null;
}

export const mathSyntax = {
  defineNodes: [{ name: 'MathBlock', block: true }, 'InlineMath'],
  parseBlock: [{
    name: 'HtmlSearchBlock',
    before: 'HTMLBlock',
    endLeaf(cx, line) {
      return line.indent - line.baseIndent < 4 && /^<\/?search(?=\s|\/?>|$)/i.test(line.text.slice(line.pos));
    },
    parse(cx, line) {
      if (line.indent - line.baseIndent >= 4 || !/^<\/?search(?=\s|\/?>|$)/i.test(line.text.slice(line.pos))) {
        return false;
      }
      const from = cx.lineStart + line.pos;
      const depth = cx.stack.length;
      while (cx.nextLine()) {
        if (line.depth < depth || line.pos === line.text.length) break;
      }
      cx.addElement(cx.elt('HTMLBlock', from, cx.prevLineEnd()));
      return true;
    },
  }, {
    name: 'MathBlock',
    before: 'FencedCode',
    endLeaf(cx, line) {
      return Boolean(findMathBlockClose(cx, line, true));
    },
    parse(cx, line) {
      const found = findMathBlockClose(cx, line, false);
      if (!found) return false;
      const from = cx.lineStart + line.pos;
      if (found.closeOffset === 0) {
        const to = cx.lineStart + line.text.length;
        cx.addElement(cx.elt('MathBlock', from, to));
        cx.nextLine();
        return true;
      }
      for (let step = 0; step < found.closeOffset; step++) {
        if (!cx.nextLine()) return false;
      }
      const to = cx.lineStart + line.text.length;
      cx.addElement(cx.elt('MathBlock', from, to));
      cx.nextLine();
      return true;
    },
  }],
  parseInline: [{
    name: 'InlineMath',
    after: 'InlineCode',
    parse(cx, next, pos) {
      if (next !== 36) return -1;
      const found = matchInlineMathAt(cx.slice(pos, cx.end), 0);
      if (!found) return -1;
      return cx.addElement(cx.elt('InlineMath', pos, pos + found.to));
    },
  }],
};
