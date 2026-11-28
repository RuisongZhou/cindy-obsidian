// Note titles and file names derived from Markdown content.

const { parseFrontmatter } = require('./frontmatter.cjs');

// Characters that are unsafe in a file or folder name become spaces or "-".
function cleanName(value, maxLength) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|#^[\]]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '')
    .slice(0, maxLength)
    .trim();
}

function safeFileStem(value, fallback) {
  return cleanName(String(value || '').replace(/\.(md|markdown)$/i, ''), 80) || fallback;
}

function noteTitleFromMarkdown(content) {
  let fenced = false;
  for (const line of parseFrontmatter(content).body.split(/\r?\n/)) {
    const text = line.trim();
    if (/^(```|~~~)/.test(text)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !text || /^(-{3,}|\*{3,}|_{3,}|<!--|\|)/.test(text)) continue;
    return text
      .replace(/^#{1,6}\s+/, '')
      .replace(/^(?:[-*+>]|\d+[.)])\s+/, '')
      .replace(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_, target, alias) => alias || target)
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[*_`~]/g, '')
      .trim()
      .slice(0, 80);
  }
  return '';
}

module.exports = { cleanName, safeFileStem, noteTitleFromMarkdown };
