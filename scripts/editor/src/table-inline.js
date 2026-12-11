import { matchInlineMathAt } from './math.js';

const lineBreak = /<br[ \t]*\/?>/iy;
const backticks = /`+/gy;

export function tableBreakAt(source, from) {
  lineBreak.lastIndex = from;
  return lineBreak.exec(source)?.[0];
}

export function matchTableInline(source, from) {
  if (source[from] === '<') {
    const markup = tableBreakAt(source, from);
    if (markup) return { token: { type: 'tableBreak', markup }, end: from + markup.length };
  }
  if (source[from] === '$') {
    const math = matchInlineMathAt(source, from);
    if (math) return { token: { type: 'tableMath', raw: source.slice(math.from, math.to) }, end: math.to };
  }
  if (source[from] !== '`') return null;
  backticks.lastIndex = from;
  const marker = backticks.exec(source)[0];
  const start = from + marker.length;
  for (let close = source.indexOf('`', start); close !== -1; close = source.indexOf('`', backticks.lastIndex)) {
    backticks.lastIndex = close;
    if (backticks.exec(source)[0].length === marker.length) {
      const text = source.slice(start, close);
      return { token: { type: 'tableCode', marker, text }, end: backticks.lastIndex };
    }
  }
  // An unmatched run is literal in its entirety. Its suffix cannot open another span.
  return { token: { type: 'text', text: marker }, end: start };
}

function escapedCharacter(text, makeMark) {
  const wrap = document.createElement('span');
  wrap.className = 'cm-atomic-table-escape';
  wrap.append(makeMark('\\'), text);
  return wrap;
}

export function renderTableInline(token, makeMark) {
  if (token.type === 'escaped') return escapedCharacter(token.text, makeMark);
  if (token.type === 'tableBreak') {
    const wrap = document.createElement('span');
    wrap.className = 'cm-atomic-table-break';
    wrap.append(makeMark(token.markup), document.createElement('br'));
    return wrap;
  }
  if (token.type === 'tableMath') {
    const span = document.createElement('span');
    span.className = 'cm-atomic-table-math';
    span.textContent = token.raw;
    return span;
  }
  if (token.type !== 'tableCode') return null;
  const { marker, text } = token;
  const padded = text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text);
  const code = document.createElement('code');
  code.className = 'cm-atomic-inline-code';
  code.textContent = padded ? text.slice(1, -1) : text;
  const wrap = document.createElement('span');
  wrap.className = 'cm-atomic-table-code-wrap';
  wrap.append(makeMark(marker + (padded ? ' ' : '')), code, makeMark((padded ? ' ' : '') + marker));
  return wrap;
}
