// Unified @lezer/markdown + GFM + mathSyntax preview renderer for Obsidian workbench pages.
// Uses the exact same block parser as the CodeMirror 6 live editor and Node.js backend scanner,
// eliminating parser divergence across all three surfaces. Raw HTML is never passed through.

import { GFM, parser as baseMarkdownParser } from '@lezer/markdown';
import { findClosingDoubleDollar, unescapeTableMath } from './math-scan.js';
import { containerStepsFromAncestors, mathSyntax, measureIndent, stripContainerSteps, stripIndentCols } from './math-syntax.js';
import { tableBreakAt } from './table-inline.js';

const IMAGE_EXT = /\.(?:apng|png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i;
const IMAGE_SIZE_SUFFIX = /\\?\|(\d{1,5})(?:x(\d{1,5}))?\s*$/i;
const MAX_AUTOCOMPLETED_CELLS = 0x10000;
const BAD_URL_PROTOCOL = /^(?:vbscript|javascript|data):/i;
const SAFE_DATA_IMAGE = /^data:image\/(?:gif|png|jpeg|webp);/i;
const UNESCAPE_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;
const ENTITY_RE = /&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/g;
const BARE_URL_RE = /\bhttps?:\/\/[^\s<>"'`[\]]+/gi;

const HighlightDelim = { resolve: 'Highlight', mark: 'HighlightMark' };

const obsidianInlineSyntax = {
  defineNodes: ['Wikilink', 'BareUrl', 'Highlight', 'HighlightMark', 'ObsidianTag'],
  parseInline: [{
    name: 'Wikilink',
    before: 'Link',
    parse(cx, next, pos) {
      const embed = next === 33;
      const open = embed ? pos + 1 : pos;
      if (cx.char(open) !== 91 || cx.char(open + 1) !== 91) return -1;
      const slice = cx.slice(open + 2, cx.end);
      const closeIdx = slice.indexOf(']]');
      if (closeIdx < 0) return -1;
      const inner = slice.slice(0, closeIdx);
      if (!inner.trim() || /[[\]\n]/.test(inner)) return -1;
      return cx.addElement(cx.elt('Wikilink', pos, open + 2 + closeIdx + 2));
    },
  }, {
    name: 'BareUrl',
    before: 'Emphasis',
    parse(cx, next, pos) {
      if (next !== 104 && next !== 72) return -1;
      if (pos > cx.offset && /[\p{L}\p{N}]/u.test(cx.slice(pos - 1, pos))) return -1;
      const match = /^https?:\/\/[^\s<>"'`[\]]+/i.exec(cx.slice(pos, cx.end));
      if (!match) return -1;
      const url = trimBareUrl(match[0]);
      if (!url) return -1;
      return cx.addElement(cx.elt('BareUrl', pos, pos + url.length));
    },
  }, {
    name: 'Highlight',
    before: 'Emphasis',
    parse(cx, next, pos) {
      if (next !== 61 || cx.char(pos + 1) !== 61) return -1;
      // Ignore runs of 3+ `=` so `===` never opens or closes a highlight.
      if (cx.char(pos + 2) === 61 || (pos > cx.offset && cx.char(pos - 1) === 61)) return -1;
      const before = pos > cx.offset ? cx.slice(pos - 1, pos) : ' ';
      const after = pos + 2 < cx.end ? cx.slice(pos + 2, pos + 3) : ' ';
      const canOpen = !/[\s=]/.test(after);
      const canClose = !/\s/.test(before);
      if (!canOpen && !canClose) return -1;
      return cx.addDelimiter(HighlightDelim, pos, pos + 2, canOpen, canClose);
    },
  }, {
    name: 'ObsidianTag',
    before: 'Emphasis',
    parse(cx, next, pos) {
      if (next !== 35) return -1;
      if (pos > cx.offset) {
        const prev = Array.from(cx.slice(Math.max(cx.offset, pos - 2), pos)).at(-1) || '';
        if (/[\p{L}\p{N}_&/#]/u.test(prev)) return -1;
      }
      const match = /^#([\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*)/u.exec(cx.slice(pos, cx.end));
      if (!match) return -1;
      return cx.addElement(cx.elt('ObsidianTag', pos, pos + match[0].length));
    },
  }],
};

const tableCellExtraSyntax = {
  defineNodes: ['ObsidianComment'],
  parseInline: [{
    name: 'ObsidianComment',
    before: 'Emphasis',
    parse(cx, next, pos) {
      if (next !== 37 || cx.char(pos + 1) !== 37) return -1;
      const end = cx.slice(pos + 2, cx.end).indexOf('%%');
      if (end < 0) return -1;
      return cx.addElement(cx.elt('ObsidianComment', pos, pos + 2 + end + 2));
    },
  }],
};

const BLOCK_RULES_TO_REMOVE = [
  'Blockquote', 'ATXHeading', 'SetextHeading', 'HorizontalRule',
  'BulletList', 'OrderedList', 'FencedCode', 'IndentedCode',
  'HTMLBlock', 'LinkReference', 'Table', 'CommentBlock',
  'ProcessingInstructionBlock', 'MathBlock', 'HtmlSearchBlock',
];

const previewParser = baseMarkdownParser.configure([GFM, mathSyntax, obsidianInlineSyntax]);
const inlineParser = previewParser.configure({ remove: BLOCK_RULES_TO_REMOVE });
const tableCellParser = inlineParser.configure([tableCellExtraSyntax]);

const BASIC_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  ndash: '\u2013', mdash: '\u2014', copy: '\u00a9', reg: '\u00ae',
  trade: '\u2122', hellip: '\u2026', lsquo: '\u2018', rsquo: '\u2019',
  ldquo: '\u201c', rdquo: '\u201d', bull: '\u2022', middot: '\u00b7',
};

let entityDecoder = null;
function decodeHtmlEntity(raw) {
  if (typeof document !== 'undefined') {
    if (!entityDecoder) entityDecoder = document.createElement('textarea');
    entityDecoder.innerHTML = raw;
    return entityDecoder.value;
  }
  return raw.replace(ENTITY_RE, (full, dec, hex, named) => {
    if (dec || hex) {
      const code = parseInt(dec || hex, dec ? 10 : 16);
      if (!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\uFFFD';
      return String.fromCodePoint(code);
    }
    return BASIC_ENTITIES[named] ?? full;
  });
}

function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function unescapeAndDecode(text) {
  return text
    .replace(UNESCAPE_RE, '$1')
    .replace(ENTITY_RE, (m) => decodeHtmlEntity(m));
}

function normalizeRefLabel(raw) {
  return raw.trim().replace(/[ \t\r\n]+/g, ' ').toLowerCase();
}

function isSafeLinkUrl(url) {
  const normalized = String(url || '').replace(/[\x00-\x20]+/g, '');
  if (!normalized) return true;
  if (/^file:\/\//i.test(normalized)) return true;
  return !BAD_URL_PROTOCOL.test(normalized) || SAFE_DATA_IMAGE.test(normalized);
}

function parseLinkUrlNode(src, urlNode) {
  let raw = src.slice(urlNode.from, urlNode.to).trim();
  if (raw.startsWith('<') && raw.endsWith('>')) raw = raw.slice(1, -1);
  return unescapeAndDecode(raw);
}

function parseLinkTitleNode(src, titleNode) {
  const raw = src.slice(titleNode.from, titleNode.to);
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === '(' && last === ')')) {
      return unescapeAndDecode(raw.slice(1, -1));
    }
  }
  return unescapeAndDecode(raw);
}

function collectReferences(src, tree) {
  const refs = Object.create(null);
  tree.iterate({
    enter(node) {
      if (node.name !== 'LinkReference') return;
      const labelNode = node.node.getChild('LinkLabel');
      const urlNode = node.node.getChild('URL');
      if (!labelNode || !urlNode) return false;
      const key = normalizeRefLabel(src.slice(labelNode.from + 1, labelNode.to - 1));
      if (!key || refs[key]) return false;
      const titleNode = node.node.getChild('LinkTitle');
      refs[key] = {
        href: parseLinkUrlNode(src, urlNode),
        title: titleNode ? parseLinkTitleNode(src, titleNode) : '',
      };
      return false;
    },
  });
  return refs;
}

export function extractMarkdownReferences(source) {
  const src = String(source || '').replace(/\r\n?/g, '\n');
  return collectReferences(src, previewParser.parse(src));
}

function buildLineIndex(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) {
    if (src.charCodeAt(i) === 10) starts.push(i + 1);
  }
  const lineNumberAt = (pos) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= pos) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(0, hi);
  };
  const lineAt = (pos) => {
    const idx = lineNumberAt(pos);
    const from = starts[idx];
    const next = idx + 1 < starts.length ? starts[idx + 1] - 1 : src.length;
    return { from, text: src.slice(from, next), number: idx };
  };
  return { lineNumberAt, lineAt };
}

function parseWikilinkMeta(raw) {
  const embed = raw.charCodeAt(0) === 33;
  const inner = raw.slice(embed ? 3 : 2, -2);
  const [targetPart, ...aliasParts] = inner.split(/\\?\|/);
  const hash = targetPart.indexOf('#');
  return {
    embed,
    target: (hash < 0 ? targetPart : targetPart.slice(0, hash)).trim(),
    heading: hash < 0 ? '' : targetPart.slice(hash + 1).trim(),
    alias: aliasParts.join('|').trim(),
  };
}

function makeWikiImageRef(meta) {
  if (!meta.embed || !IMAGE_EXT.test(meta.target)) return null;
  const label = ('|' + meta.alias).replace(IMAGE_SIZE_SUFFIX, '').slice(1);
  const size = IMAGE_SIZE_SUFFIX.exec('|' + meta.alias);
  return {
    src: meta.target,
    alt: label || meta.target.split('/').pop(),
    wiki: true,
    width: size ? Number(size[1]) : undefined,
    height: size?.[2] ? Number(size[2]) : undefined,
  };
}

function makeMdImageRef(srcUrl, altRaw) {
  const size = IMAGE_SIZE_SUFFIX.exec(altRaw);
  return {
    src: srcUrl || '',
    alt: altRaw.replace(IMAGE_SIZE_SUFFIX, '').replace(/\\\|/g, '|'),
    wiki: false,
    width: size ? Number(size[1]) : undefined,
    height: size?.[2] ? Number(size[2]) : undefined,
  };
}

function renderImageMarkup(ref, env) {
  if (env.hideInlineImages) return '';
  const attr = env.showImages ? ' data-image-ref="' + esc(JSON.stringify(ref)) + '"' : '';
  return '<span class="md-embed"' + attr + '>🖼 ' + esc(ref.alt || ref.src.split('/').pop()) + '</span>';
}

function resolveLinkOrImageTarget(src, node, references) {
  const marks = node.getChildren('LinkMark');
  if (marks.length < 2) return null;
  const labelFrom = marks[0].to;
  const labelTo = marks[1].from;
  const urlNode = node.getChild('URL');
  const titleNode = node.getChild('LinkTitle');
  // Inline syntax: `[label](url "title")` or `[label]()`.
  if (marks.length >= 4 && src.slice(marks[2].from, marks[2].to) === '(') {
    return {
      labelFrom,
      labelTo,
      href: urlNode ? parseLinkUrlNode(src, urlNode) : '',
      title: titleNode ? parseLinkTitleNode(src, titleNode) : '',
    };
  }
  const refLabelNode = node.getChild('LinkLabel');
  const refLabelText = refLabelNode ? src.slice(refLabelNode.from + 1, refLabelNode.to - 1) : '';
  const keyRaw = refLabelText.trim() ? refLabelText : src.slice(labelFrom, labelTo);
  const key = normalizeRefLabel(keyRaw);
  const def = key && references ? references[key] : null;
  if (!def) return null;
  return { labelFrom, labelTo, href: def.href, title: def.title || '' };
}

function trimBareUrl(raw) {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (/[.,;:!?*_~]/.test(ch)) { end--; continue; }
    if (ch === '=' && end >= 2 && raw[end - 2] === '=') { end -= 2; continue; }
    if (ch === ')') {
      const slice = raw.slice(0, end);
      const opens = (slice.match(/\(/g) || []).length;
      const closes = (slice.match(/\)/g) || []).length;
      if (closes > opens) { end--; continue; }
    }
    break;
  }
  return raw.slice(0, end);
}

function renderPlainText(text, ctx) {
  if (!text) return '';
  if (ctx.inLink || !text.includes('://')) {
    return esc(text).replace(/\n/g, '<br>\n');
  }
  let out = '';
  let last = 0;
  BARE_URL_RE.lastIndex = 0;
  let match;
  while ((match = BARE_URL_RE.exec(text)) !== null) {
    const url = trimBareUrl(match[0]);
    if (!url) continue;
    if (match.index > last) out += esc(text.slice(last, match.index)).replace(/\n/g, '<br>\n');
    out += '<a href="' + esc(url) + '">' + esc(url) + '</a>';
    last = match.index + url.length;
    BARE_URL_RE.lastIndex = last;
  }
  if (last < text.length) out += esc(text.slice(last)).replace(/\n/g, '<br>\n');
  return out;
}

function renderInlineRange(src, parentNode, rangeFrom, rangeTo, ctx) {
  let out = '';
  let cursor = rangeFrom;
  for (let child = parentNode.firstChild; child; child = child.nextSibling) {
    if (child.to <= rangeFrom) continue;
    if (child.from >= rangeTo) break;
    const from = Math.max(child.from, rangeFrom);
    const to = Math.min(child.to, rangeTo);
    if (from > cursor) out += renderPlainText(src.slice(cursor, from), ctx);
    out += renderInlineNode(src, child, from, to, ctx);
    cursor = child.name === 'QuoteMark' && to < rangeTo && src.charCodeAt(to) === 32 ? to + 1 : to;
  }
  if (cursor < rangeTo) out += renderPlainText(src.slice(cursor, rangeTo), ctx);
  return out;
}

function renderInlineNode(src, node, from, to, ctx) {
  switch (node.name) {
    case 'HeaderMark':
    case 'QuoteMark':
    case 'ListMark':
    case 'EmphasisMark':
    case 'StrikethroughMark':
    case 'HighlightMark':
    case 'TaskMarker':
    case 'LinkMark':
      return '';
    case 'HardBreak':
      return '<br>\n';
    case 'Escape':
      return esc(src.slice(from + 1, to));
    case 'Entity':
      return esc(decodeHtmlEntity(src.slice(from, to)));
    case 'Emphasis':
      return '<em>' + renderInlineRange(src, node, from, to, ctx) + '</em>';
    case 'StrongEmphasis':
      return '<strong>' + renderInlineRange(src, node, from, to, ctx) + '</strong>';
    case 'Strikethrough':
      return '<del>' + renderInlineRange(src, node, from, to, ctx) + '</del>';
    case 'Highlight':
      return '<mark>' + renderInlineRange(src, node, from, to, ctx) + '</mark>';
    case 'ObsidianComment':
      return ctx.tableCell ? '' : esc(src.slice(from, to));
    case 'ObsidianTag':
      return '<span class="md-tag">' + esc(src.slice(from, to)) + '</span>';
    case 'InlineCode': {
      const marks = node.getChildren('CodeMark');
      const innerFrom = marks.length >= 1 ? marks[0].to : from;
      const innerTo = marks.length >= 2 ? marks[marks.length - 1].from : to;
      let code = src.slice(innerFrom, innerTo).replace(/\n/g, ' ');
      if (code.length >= 2 && code[0] === ' ' && code[code.length - 1] === ' ' && /[^ ]/.test(code)) {
        code = code.slice(1, -1);
      }
      return '<code>' + esc(code) + '</code>';
    }
    case 'InlineMath': {
      const raw = src.slice(from, to);
      const display = raw.startsWith('$$') && raw.endsWith('$$') && raw.length >= 4;
      const inner = raw.slice(display ? 2 : 1, display ? -2 : -1);
      const tex = ctx.tableCell ? unescapeTableMath(inner) : inner;
      return '<span class="md-math-slot" data-math="' + esc(tex.trim()) +
        '" data-display="' + (display ? '1' : '0') + '" data-raw="' + esc(raw) + '"></span>';
    }
    case 'BareUrl': {
      const url = src.slice(from, to);
      if (ctx.inLink || !isSafeLinkUrl(url)) return esc(url);
      return '<a href="' + esc(url) + '">' + esc(url) + '</a>';
    }
    case 'URL':
      return esc(src.slice(from, to));
    case 'Autolink': {
      const urlNode = node.getChild('URL');
      const text = urlNode ? src.slice(urlNode.from, urlNode.to) : src.slice(from + 1, to - 1);
      const isEmail = !/^[a-z][a-z\d+.-]*:/i.test(text) && text.includes('@');
      const href = isEmail ? 'mailto:' + text : text;
      if (!isSafeLinkUrl(href)) return esc(src.slice(from, to));
      return '<a href="' + esc(href) + '">' + esc(text) + '</a>';
    }
    case 'Wikilink': {
      const meta = parseWikilinkMeta(src.slice(from, to));
      const imgRef = makeWikiImageRef(meta);
      if (imgRef) return renderImageMarkup(imgRef, ctx);
      const name = meta.target.split('/').pop();
      if (meta.embed && /\.[a-z0-9]{2,5}$/i.test(meta.target) && !/\.md$/i.test(meta.target)) {
        return '<span class="md-embed">📎 ' + esc(name) + '</span>';
      }
      const label = meta.alias || (meta.target && meta.heading ? meta.target + ' › ' + meta.heading : meta.target || meta.heading);
      if (!meta.target) return '<span>' + esc(label) + '</span>';
      return '<button type="button" class="md-link" data-target="' + esc(meta.target) + '">' +
        (meta.embed ? '↳ ' : '') + esc(label) + '</button>';
    }
    case 'Link': {
      const resolved = resolveLinkOrImageTarget(src, node, ctx.references);
      if (!resolved) {
        const marks = node.getChildren('LinkMark');
        if (marks.length >= 2) {
          return '[' + renderInlineRange(src, node, marks[0].to, marks[1].from, ctx) + ']' +
            esc(src.slice(marks[1].to, to));
        }
        return renderInlineRange(src, node, from, to, ctx);
      }
      if (!isSafeLinkUrl(resolved.href)) {
        return esc(src.slice(from, to));
      }
      const titleAttr = resolved.title ? ' title="' + esc(resolved.title) + '"' : '';
      const inner = renderInlineRange(src, node, resolved.labelFrom, resolved.labelTo, { ...ctx, inLink: true });
      return '<a href="' + esc(resolved.href) + '"' + titleAttr + '>' + inner + '</a>';
    }
    case 'Image': {
      const resolved = resolveLinkOrImageTarget(src, node, ctx.references);
      if (!resolved || !isSafeLinkUrl(resolved.href)) {
        return esc(src.slice(from, to));
      }
      const altRaw = unescapeAndDecode(src.slice(resolved.labelFrom, resolved.labelTo));
      return renderImageMarkup(makeMdImageRef(resolved.href, altRaw), ctx);
    }
    case 'HTMLTag': {
      const raw = src.slice(from, to);
      if (ctx.tableCell) {
        if (tableBreakAt(raw, 0) === raw) return '<br>';
        const tag = /^<(\/?)(kbd|sub|sup|u)[ \t]*>$/i.exec(raw);
        if (tag) return '<' + tag[1] + tag[2].toLowerCase() + '>';
      }
      return esc(raw);
    }
    case 'Comment':
    case 'ProcessingInstruction':
      return esc(src.slice(from, to));
    default:
      return renderInlineRange(src, node, from, to, ctx);
  }
}

function extractFencedCodeText(src, node, lineAt) {
  const openMark = node.getChild('CodeMark');
  const openLine = lineAt(openMark ? openMark.from : node.from);
  const steps = containerStepsFromAncestors(lineAt, node);
  const beforeMark = openLine.text.slice(0, (openMark ? openMark.from : node.from) - openLine.from);
  const strippedBefore = stripContainerSteps(beforeMark, steps, false);
  const fenceIndent = measureIndent(strippedBefore === null ? beforeMark : strippedBefore);
  const chunks = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== 'CodeText') continue;
    const text = src.slice(child.from, child.to);
    if (fenceIndent > 0) {
      chunks.push(text.split('\n').map((line) => stripIndentCols(line, fenceIndent)).join('\n'));
    } else {
      chunks.push(text);
    }
  }
  let code = chunks.join('');
  if (code && !code.endsWith('\n')) code += '\n';
  return code;
}

function extractMathBlockContent(src, node, lineAt) {
  const raw = src.slice(node.from, node.to);
  const steps = containerStepsFromAncestors(lineAt, node);
  const rawLines = raw.split('\n');
  const firstAfter = rawLines[0].slice(2);
  if (rawLines.length === 1) {
    const close = findClosingDoubleDollar(firstAfter);
    return {
      tex: (close >= 0 ? firstAfter.slice(0, close) : firstAfter).trim(),
      raw,
    };
  }
  const innerLines = [firstAfter];
  for (let i = 1; i < rawLines.length; i++) {
    const stripped = steps.length > 0 ? stripContainerSteps(rawLines[i], steps) : rawLines[i];
    const line = stripped === null ? rawLines[i] : stripped;
    if (i === rawLines.length - 1) {
      const close = findClosingDoubleDollar(line);
      innerLines.push(close >= 0 ? line.slice(0, close) : line);
    } else {
      innerLines.push(line);
    }
  }
  return { tex: innerLines.join('\n').trim(), raw };
}

function parseTableAlignments(src, delimNode) {
  const parts = src.slice(delimNode.from, delimNode.to).trim().split('|');
  const aligns = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i].trim();
    if (!part && (i === 0 || i === parts.length - 1)) continue;
    const left = part.startsWith(':');
    const right = part.endsWith(':');
    aligns.push(right ? (left ? 'center' : 'right') : (left ? 'left' : ''));
  }
  return aligns;
}

function extractRowCells(rowNode) {
  const children = [];
  for (let c = rowNode.firstChild; c; c = c.nextSibling) {
    if (c.name === 'TableCell' || c.name === 'TableDelimiter') children.push(c);
  }
  if (!children.length) return [];
  let start = 0;
  let end = children.length;
  if (children[0].name === 'TableDelimiter') start++;
  if (end > start && children[end - 1].name === 'TableDelimiter') end--;
  const cells = [];
  let expectCell = true;
  for (let i = start; i < end; i++) {
    const child = children[i];
    if (child.name === 'TableCell') {
      cells.push(child);
      expectCell = false;
    } else {
      if (expectCell) cells.push(null);
      expectCell = true;
    }
  }
  if (expectCell && end > start) cells.push(null);
  return cells;
}

function renderTableCellContent(src, cellNode, ctx) {
  if (!cellNode) return '';
  const cellSrc = src.slice(cellNode.from, cellNode.to);
  return renderMarkdownInlineHtml(cellSrc, { ...ctx, tableCell: true });
}

function renderTable(src, tableNode, ctx) {
  const headerNode = tableNode.getChild('TableHeader');
  const delimNode = tableNode.getChild('TableDelimiter');
  if (!headerNode || !delimNode) return '';
  const aligns = parseTableAlignments(src, delimNode);
  if (!aligns.length) return '';
  const styleOf = (align) => (align ? ' style="text-align:' + align + '"' : '');

  const headCells = extractRowCells(headerNode);
  let out = '<table>\n<thead>\n<tr>';
  for (let c = 0; c < aligns.length; c++) {
    out += '<th' + styleOf(aligns[c]) + '>' + renderTableCellContent(src, headCells[c] || null, ctx) + '</th>';
  }
  out += '</tr>\n</thead>\n';

  const rows = tableNode.getChildren('TableRow');
  let overflowStart = -1;
  if (rows.length) {
    const maxAutocompleted = ctx.maxAutocompletedCells ?? MAX_AUTOCOMPLETED_CELLS;
    let autocompletedCells = 0;
    let bodyHtml = '';
    for (let r = 0; r < rows.length; r++) {
      const cells = extractRowCells(rows[r]);
      if (cells.length < aligns.length) {
        autocompletedCells += aligns.length - cells.length;
        if (autocompletedCells > maxAutocompleted) {
          overflowStart = rows[r].from;
          break;
        }
      }
      bodyHtml += '<tr>';
      for (let c = 0; c < aligns.length; c++) {
        bodyHtml += '<td' + styleOf(aligns[c]) + '>' + renderTableCellContent(src, cells[c] || null, ctx) + '</td>';
      }
      bodyHtml += '</tr>\n';
    }
    if (bodyHtml) out += '<tbody>\n' + bodyHtml + '</tbody>\n';
  }
  out += '</table>\n';
  if (overflowStart >= 0 && overflowStart < tableNode.to) {
    const steps = containerStepsFromAncestors(ctx.lineAt, tableNode);
    const tail = src.slice(overflowStart, tableNode.to).replace(/\n+$/, '').split('\n')
      .map((line, idx) => {
        if (idx === 0 || !steps.length) return line;
        const stripped = stripContainerSteps(line, steps);
        return stripped === null ? line : stripped;
      })
      .join('\n');
    if (tail) out += '<p>' + renderMarkdownInlineHtml(tail, { ...ctx, tableCell: false }) + '</p>\n';
  }
  return out;
}

function trimRangeWhitespace(src, from, to) {
  while (from < to && (src.charCodeAt(from) === 32 || src.charCodeAt(from) === 9)) from++;
  while (to > from && (src.charCodeAt(to - 1) === 32 || src.charCodeAt(to - 1) === 9 || src.charCodeAt(to - 1) === 10)) to--;
  return [from, to];
}

function renderBlockChildren(src, parentNode, ctx) {
  let out = '';
  for (let child = parentNode.firstChild; child; child = child.nextSibling) {
    out += renderBlock(src, child, ctx);
  }
  return out;
}

function renderBlock(src, node, ctx) {
  switch (node.name) {
    case 'Document':
      return renderBlockChildren(src, node, ctx);
    case 'QuoteMark':
    case 'ListMark':
    case 'LinkReference':
      return '';
    case 'ATXHeading1':
    case 'ATXHeading2':
    case 'ATXHeading3':
    case 'ATXHeading4':
    case 'ATXHeading5':
    case 'ATXHeading6': {
      const level = node.name.slice(-1);
      const marks = node.getChildren('HeaderMark');
      const rawStart = marks.length > 0 ? marks[0].to : node.from;
      const rawEnd = marks.length > 1 ? marks[marks.length - 1].from : node.to;
      const [from, to] = trimRangeWhitespace(src, rawStart, rawEnd);
      return '<h' + level + '>' + renderInlineRange(src, node, from, to, ctx) + '</h' + level + '>\n';
    }
    case 'SetextHeading1':
    case 'SetextHeading2': {
      const level = node.name.slice(-1);
      const mark = node.getChild('HeaderMark');
      const [from, to] = trimRangeWhitespace(src, node.from, mark ? mark.from : node.to);
      return '<h' + level + '>' + renderInlineRange(src, node, from, to, ctx) + '</h' + level + '>\n';
    }
    case 'Paragraph':
      return '<p>' + renderInlineRange(src, node, node.from, node.to, ctx) + '</p>\n';
    case 'Blockquote':
      return '<blockquote>\n' + renderBlockChildren(src, node, ctx) + '</blockquote>\n';
    case 'BulletList':
      return '<ul>\n' + renderBlockChildren(src, node, ctx) + '</ul>\n';
    case 'OrderedList': {
      const firstItem = node.getChild('ListItem');
      const firstMark = firstItem?.getChild('ListMark');
      const startNum = firstMark ? parseInt(src.slice(firstMark.from, firstMark.to), 10) : 1;
      const startAttr = Number.isFinite(startNum) && startNum !== 1 ? ' start="' + startNum + '"' : '';
      return '<ol' + startAttr + '>\n' + renderBlockChildren(src, node, ctx) + '</ol>\n';
    }
    case 'ListItem': {
      const firstTask = node.getChild('Task');
      if (firstTask && firstTask.from === (node.firstChild?.nextSibling?.from ?? firstTask.from)) {
        const marker = firstTask.getChild('TaskMarker');
        const markerText = marker ? src.slice(marker.from, marker.to) : '[ ]';
        const done = markerText.length >= 2 && markerText[1] !== ' ';
        const line = ctx.lineNumberAt(node.from);
        const box = '<input type="checkbox" class="md-check" data-line="' + line + '"' + (done ? ' checked' : '') + ' disabled>';
        let contentStart = marker ? marker.to : firstTask.from;
        if (contentStart < firstTask.to && (src.charCodeAt(contentStart) === 32 || src.charCodeAt(contentStart) === 9)) {
          contentStart++;
        }
        let inner = '<p>' + box + renderInlineRange(src, firstTask, contentStart, firstTask.to, ctx) + '</p>\n';
        for (let child = firstTask.nextSibling; child; child = child.nextSibling) {
          inner += renderBlock(src, child, ctx);
        }
        return '<li class="md-task' + (done ? ' md-done' : '') + '">' + inner + '</li>\n';
      }
      return '<li>' + renderBlockChildren(src, node, ctx) + '</li>\n';
    }
    case 'Task': {
      const marker = node.getChild('TaskMarker');
      let contentStart = marker ? marker.to : node.from;
      if (contentStart < node.to && (src.charCodeAt(contentStart) === 32 || src.charCodeAt(contentStart) === 9)) {
        contentStart++;
      }
      return '<p>' + renderInlineRange(src, node, contentStart, node.to, ctx) + '</p>\n';
    }
    case 'FencedCode': {
      const infoNode = node.getChild('CodeInfo');
      const lang = infoNode ? unescapeAndDecode(src.slice(infoNode.from, infoNode.to)).trim().split(/\s+/)[0] : '';
      const code = extractFencedCodeText(src, node, ctx.lineAt);
      return '<pre' + (lang ? ' data-lang="' + esc(lang) + '"' : '') + '><code>' + esc(code) + '</code></pre>\n';
    }
    case 'CodeBlock': {
      const chunks = [];
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.name === 'CodeText') chunks.push(src.slice(child.from, child.to));
      }
      let code = chunks.join('');
      if (code && !code.endsWith('\n')) code += '\n';
      return '<pre><code>' + esc(code) + '</code></pre>\n';
    }
    case 'HorizontalRule':
      return '<hr>\n';
    case 'HTMLBlock':
    case 'CommentBlock':
    case 'ProcessingInstructionBlock': {
      const text = src.slice(node.from, node.to).replace(/\n$/, '');
      return '<p>' + esc(text).replace(/\n/g, '<br>') + '</p>\n';
    }
    case 'MathBlock': {
      const { tex, raw } = extractMathBlockContent(src, node, ctx.lineAt);
      return '<span class="md-math-slot" data-math="' + esc(tex) +
        '" data-display="1" data-raw="' + esc(raw) + '"></span>\n';
    }
    case 'Table':
      return renderTable(src, node, ctx);
    default:
      return renderBlockChildren(src, node, ctx);
  }
}

export function renderMarkdownHtml(source, env = {}) {
  const src = String(source || '').replace(/\r\n?/g, '\n');
  const tree = previewParser.parse(src);
  const references = env.references ?? collectReferences(src, tree);
  const { lineNumberAt, lineAt } = buildLineIndex(src);
  return renderBlock(src, tree.topNode, {
    showImages: Boolean(env.showImages),
    hideInlineImages: Boolean(env.hideInlineImages),
    tableCell: false,
    inLink: false,
    maxAutocompletedCells: env.maxAutocompletedCells,
    references,
    lineNumberAt,
    lineAt,
  });
}

export function renderMarkdownInlineHtml(source, env = {}) {
  const src = String(source || '').replace(/\r\n?/g, '\n');
  const activeParser = env.tableCell ? tableCellParser : inlineParser;
  const tree = activeParser.parse(src);
  const ctx = {
    showImages: Boolean(env.showImages),
    hideInlineImages: Boolean(env.hideInlineImages),
    tableCell: Boolean(env.tableCell),
    inLink: false,
    references: env.references || Object.create(null),
  };
  let out = '';
  let first = true;
  for (let child = tree.topNode.firstChild; child; child = child.nextSibling) {
    if (!first) out += '<br>\n';
    first = false;
    out += renderInlineRange(src, child, child.from, child.to, ctx);
  }
  return out;
}

// Parse inline Markdown & Obsidian image embeds in a single line or cell, returning exact source ranges
// so the live editor can render previews and rewrite only the resized image.
export function parseMarkdownImageRefs(text, references) {
  if (!text || !text.includes('![')) return [];
  const tree = inlineParser.parse(text);
  const images = [];
  tree.iterate({
    enter(node) {
      if (node.name === 'InlineCode' || node.name === 'InlineMath') return false;
      if (node.name === 'Wikilink') {
        const meta = parseWikilinkMeta(text.slice(node.from, node.to));
        const ref = makeWikiImageRef(meta);
        if (ref) images.push({ ...ref, from: node.from, to: node.to });
        return false;
      }
      if (node.name === 'Image') {
        const resolved = resolveLinkOrImageTarget(text, node.node, references);
        if (!resolved || !isSafeLinkUrl(resolved.href)) return false;
        const marks = node.node.getChildren('LinkMark');
        const labelEnd = marks.length >= 2 ? marks[1].from - node.from : resolved.labelTo - node.from;
        const altRaw = unescapeAndDecode(text.slice(resolved.labelFrom, resolved.labelTo));
        images.push({
          ...makeMdImageRef(resolved.href, altRaw),
          from: node.from,
          to: node.to,
          labelEnd,
        });
        return false;
      }
    },
  });
  return images;
}
