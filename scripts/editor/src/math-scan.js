// Pure LaTeX / Markdown inline scanning helpers shared by the browser editor,
// page preview, and Node.js backend Markdown parser (zero DOM or Temml imports).

export function isEscaped(src, pos) {
  let slashes = 0;
  for (let i = pos - 1; i >= 0 && src.charCodeAt(i) === 92; i--) slashes++;
  return (slashes & 1) === 1;
}

export function findClosingDoubleDollar(text) {
  for (let i = 0; i + 1 < text.length; i++) {
    if (text.charCodeAt(i) === 36 && text.charCodeAt(i + 1) === 36 && !isEscaped(text, i)) {
      return i;
    }
  }
  return -1;
}

function isInlineSpace(code) {
  return code === 32 || code === 9;
}

function isLineBreak(code) {
  return code === 10 || code === 13;
}

function isAsciiDigit(code) {
  return code >= 48 && code <= 57;
}

// Returns the end index if a balanced Markdown inline code span starts at `pos` on the same line.
export function findInlineCodeEnd(src, pos, max = src.length) {
  let endOpen = pos;
  while (endOpen < max && src.charCodeAt(endOpen) === 96) endOpen++;
  const ticks = endOpen - pos;
  for (let i = endOpen; i < max; i++) {
    const ch = src.charCodeAt(i);
    if (isLineBreak(ch)) return -1;
    if (ch !== 96) continue;
    let endClose = i;
    while (endClose < max && src.charCodeAt(endClose) === 96) endClose++;
    if (endClose - i === ticks) return endClose;
    i = endClose - 1;
  }
  return -1;
}

// Match single-line Obsidian LaTeX starting at `pos`:
//   - $$ ... $$ (single-line display math)
//   - $ ... $ (inline math, respecting currency guards, inline code spans, and \$ escapes)
export function matchInlineMathAt(src, pos, max = src.length) {
  if (pos >= max || src.charCodeAt(pos) !== 36 || isEscaped(src, pos)) return null;

  if (pos + 1 < max && src.charCodeAt(pos + 1) === 36) {
    if (pos + 2 < max && src.charCodeAt(pos + 2) === 36) return null;
    for (let i = pos + 2; i + 1 < max; i++) {
      const ch = src.charCodeAt(i);
      if (isLineBreak(ch)) return null;
      if (ch === 96 && findInlineCodeEnd(src, i, max) > 0) return null;
      if (ch === 36 && src.charCodeAt(i + 1) === 36 && !isEscaped(src, i)) {
        const content = src.slice(pos + 2, i);
        if (!content.trim()) return null;
        return { display: true, from: pos, to: i + 2, contentFrom: pos + 2, contentTo: i };
      }
    }
    return null;
  }

  if (pos + 1 >= max) return null;
  const first = src.charCodeAt(pos + 1);
  if (isInlineSpace(first) || isLineBreak(first) || first === 36) return null;

  for (let i = pos + 1; i < max; i++) {
    const ch = src.charCodeAt(i);
    if (isLineBreak(ch)) return null;
    if (ch === 96 && findInlineCodeEnd(src, i, max) > 0) return null;
    if (ch !== 36 || isEscaped(src, i)) continue;
    if (i === pos + 1) return null;
    const prev = src.charCodeAt(i - 1);
    const next = i + 1 < max ? src.charCodeAt(i + 1) : -1;
    // Unescaped `$` cannot appear inside inline TeX; if it fails closing guards,
    // treat the opening `$` as currency text rather than swallowing later math spans.
    if (isInlineSpace(prev) || isAsciiDigit(next) || next === 36) return null;
    return { display: false, from: pos, to: i + 1, contentFrom: pos + 1, contentTo: i };
  }
  return null;
}

// Replace inline code spans and inline math spans on a single line with spaces so metadata
// scanners (wikilinks, embeds, tags) ignore syntax inside `$...$`, `$$...$$`, and `` `...` ``.
export function stripCodeAndInlineMath(text) {
  let out = '';
  for (let i = 0; i < text.length;) {
    const ch = text.charCodeAt(i);
    if (ch === 92 && i + 1 < text.length) {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === 96) {
      const end = findInlineCodeEnd(text, i);
      if (end > 0) {
        out += ' ';
        i = end;
        continue;
      }
      let runEnd = i;
      while (runEnd < text.length && text.charCodeAt(runEnd) === 96) runEnd++;
      out += text.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    if (ch === 36) {
      const match = matchInlineMathAt(text, i);
      if (match) {
        out += ' ';
        i = match.to;
        continue;
      }
    }
    out += text[i++];
  }
  return out;
}

// Obsidian / GFM table cells escape literal pipes as `\|`. Unescape table-level
// pipe escapes before handing TeX to Temml, preserving `\\` line breaks.
export function unescapeTableMath(tex) {
  return String(tex).replace(/\\\|/g, '|');
}

// Split a GFM table row on unescaped `|`, consuming backslash pairs (`\\`, `\|`)
// so an even number of backslashes before `|` still separates columns.
export function splitTableRow(row) {
  let s = String(row).trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (/(?<!\\)(?:\\\\)*\|$/.test(s)) s = s.slice(0, -1);
  const cells = [];
  let buf = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length) {
      buf += ch + s[i + 1];
      i++;
      continue;
    }
    if (ch === '|') {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}
