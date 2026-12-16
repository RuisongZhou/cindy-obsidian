// Builds the note editor and inlines it into ../../obsidian-vault/ui/page.html, then refreshes the
// package list in ../../obsidian-vault/THIRD_PARTY_NOTICES.md.   Run:  npm ci --ignore-scripts && npm run build
import { build, transform } from 'esbuild';
import { minify } from 'terser';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const vault = join(here, '..', '..', 'obsidian-vault');
const pagePath = join(vault, 'ui', 'page.html');
const mermaidVendorPath = join(vault, 'ui', 'mermaid-vendor.js');
const markdownParserPath = join(vault, 'node', 'lib', 'markdown-parser.cjs');
const noticesPath = join(vault, 'THIRD_PARTY_NOTICES.md');
const checkOnly = process.argv.includes('--check');

function replaceEditorSource(source, pattern, replacement) {
  if (!pattern.test(source)) throw new Error('Atomic Editor workbench adapter needs updating: ' + pattern);
  return source.replace(pattern, replacement);
}

// The pinned table widget assigns raw Markdown URLs to img.src. Supply the
// workbench renderer at creation and editing time, before any request starts.
const workbenchEditorAdapter = {
  name: 'workbench-editor',
  setup(build) {
    build.onLoad({ filter: /(?:table-widget|wiki-links)\.js$/ }, ({ path }) => {
      if (!path.split(sep).includes('atomic-editor') && !path.includes('@atomic-editor')) return;
      let contents = readFileSync(path, 'utf8');
      if (path.endsWith('table-widget.js')) {
        // Keep the widget's edit and caret handling, with extra tokens for table code and breaks.
        contents = 'import { matchTableInline, renderTableInline } from ' +
          JSON.stringify(join(here, 'src', 'table-inline.js')) + ';\n' + contents;
        contents = replaceEditorSource(contents, /textBuf \+= raw\[i \+ 1\];/,
          "flushText();\n            tokens.push({ type: 'escaped', text: raw[i + 1] });");
        contents = replaceEditorSource(contents, /const match = matchCellMarkAt\(raw, i\);/,
          'const match = matchTableInline(raw, i) ?? matchCellMarkAt(raw, i);');
        contents = replaceEditorSource(contents, /function renderCellToken\(tok\) \{/,
          'function renderCellToken(tok) {\n    const tableInline = renderTableInline(tok, makeCellMark);\n    if (tableInline) return tableInline;');
        contents = replaceEditorSource(contents, /const MARK_WRAP_CLASSES = \[/,
          "const MARK_WRAP_CLASSES = [\n    'cm-atomic-table-code-wrap',");
        contents = replaceEditorSource(contents, /if \(s\.endsWith\('\|'\)\)/,
          "if (/(?<!\\\\)(?:\\\\\\\\)*\\|$/.test(s))");
        contents = replaceEditorSource(contents, /\.replace\(\/\(\?<!\\\\\)\\\|\/g, '\\\\\|'\)/,
          ".replace(/(?<!\\\\)((?:\\\\\\\\)*)\\|/g, '$1\\\\|')");
        contents = replaceEditorSource(contents, /\.replace\(\/\\s\+\/g, ' '\)\.trim\(\)/,
          ".replace(/\\r\\n?|\\n/g, ' ').trim()");
        contents = replaceEditorSource(contents, /\.replace\(\/\\s\+\/g, ' '\)\n\s+\.trim\(\)/,
          ".replace(/\\r\\n?|\\n/g, ' ').trim()");
        contents = replaceEditorSource(contents, /const rows = \[\];/,
          'const rows = [];\n    let delimiters = [];');
        contents = replaceEditorSource(contents, /else if \(cursor\.name === 'TableRow'\)/,
          "else if (cursor.name === 'TableDelimiter') {\n            delimiters = collectCells(state, cursor.node);\n        }\n        else if (cursor.name === 'TableRow')");
        contents = replaceEditorSource(contents, /return \{ header, rows \};/g, 'return { header, rows, delimiters };');
        contents = replaceEditorSource(contents, /model\.header\.map\(\(\) => '---'\)/,
          "model.header.map((_, col) => model.delimiters?.[col] ?? '---')");
        contents = replaceEditorSource(contents, /const header = Array\.from\(wrap\.querySelectorAll\('thead th'\)\)\.map\(readCellSource\);/,
          "const headings = Array.from(wrap.querySelectorAll('thead th'));\n    const header = headings.map(readCellSource);\n    const delimiters = headings.map(cell => cell.dataset.delimiter);");
        contents = replaceEditorSource(contents, /for \(const text of this\.model\.header\) \{/,
          'for (const [index, text] of this.model.header.entries()) {');
        contents = replaceEditorSource(contents, /makeCell\('th', text, view\)/,
          "makeCell('th', text, view, this.model.delimiters[index])");
        contents = replaceEditorSource(contents, /makeCell\('td', row\[c\] \?\? '', view\)/,
          "makeCell('td', row[c] ?? '', view, this.model.delimiters[c])");
        contents = replaceEditorSource(contents, /function makeCell\(tag, text, view\) \{/,
          'function makeCell(tag, text, view, delimiter) {');
        contents = replaceEditorSource(contents, /const cell = document\.createElement\(tag\);/,
          'const cell = document.createElement(tag);\n    applyCellDelimiter(cell, delimiter);');
        contents = replaceEditorSource(contents, /(m\.header\.splice\((row|col)(?: \+ 1)?, (?:0, ''|1)\);)/g,
          (statement) => statement + '\n            ' + statement.replace('m.header', 'm.delimiters').replace("''", "'---'"));
        contents = replaceEditorSource(contents, /if \(target instanceof Node && source\.contains\(target\)\)/,
          "if (target instanceof Node && (source.contains(target) ||\n            (target instanceof Element ? target : target.parentElement)?.closest('.cm-atomic-table-rendered :is(a, button)')))");
        contents = replaceEditorSource(contents, /\/\/ Scan raw markdown for[\s\S]*?(?=\/\/ ---- position resolution)/, `
const tableImagesFacet = Facet.define({ combine: (values) => values[0] });
const tableTextFacet = Facet.define({ combine: (values) => values[0] });
const cellImageRefs = new WeakMap();
const cellText = new WeakMap();
function applyCellDelimiter(cell, delimiter = '---') {
    if (cell.tagName === 'TH') cell.dataset.delimiter = delimiter;
    const left = delimiter.startsWith(':');
    const right = delimiter.endsWith(':');
    cell.style.textAlign = right ? (left ? 'center' : 'right') : (left ? 'left' : '');
}
function refreshTableText(cell, view, raw) {
    const render = view.state.facet(tableTextFacet);
    if (!render) return;
    const source = getCellSource(cell);
    const doc = view.state.doc;
    const previous = cellText.get(cell);
    if (previous?.raw === raw && (previous.doc === doc || !raw.includes('['))) return;
    let preview = previous?.preview;
    if (!preview) {
        preview = document.createElement('div');
        preview.className = 'cm-atomic-table-rendered md';
        preview.contentEditable = 'false';
        source.before(preview);
    }
    render(preview, raw, doc);
    cellText.set(cell, { raw, doc, preview });
}
function resizeTableImage(cell, view, renderer, raw, ref, width) {
    if (!cell.isConnected || view.state.readOnly || cell.dataset.raw !== raw) return;
    const table = cell.closest('.cm-atomic-table');
    const range = findCurrentTableRange(view, table);
    if (!range) return;
    const row = cellRowIndex(cell);
    const header = view.state.doc.lineAt(range.from).number;
    const line = view.state.doc.line(row < 0 ? header : header + row + 2);
    let start = line.text.length - line.text.trimStart().length;
    if (line.text[start] === '|') start++;
    let columns = cellColIndex(cell);
    for (const match of line.text.matchAll(/\\\\[\\s\\S]|\\|/g)) {
        if (!columns) break;
        if (match[0] !== '|' || match.index < start) continue;
        start = match.index + 1;
        columns--;
    }
    start += line.text.slice(start).length - line.text.slice(start).trimStart().length;
    if (columns || line.text.slice(start, start + raw.length) !== raw) return;
    const source = raw.slice(ref.from, ref.to);
    const insert = renderer.resizeSource(source, ref, width, true);
    if (insert !== source) view.dispatch({
        changes: { from: line.from + start + ref.from, to: line.from + start + ref.to, insert },
        userEvent: 'input.resize',
    });
}
function refreshCellPreview(cell, view) {
    const renderer = view.state.facet(tableImagesFacet);
    const raw = cell.dataset.raw ?? '';
    refreshTableText(cell, view, raw);
    const refs = renderer?.parse(raw, view.state.doc) ?? [];
    const key = refs.length ? JSON.stringify([raw, refs]) : undefined;
    if (cellImageRefs.get(cell) === key) return;
    cellImageRefs.set(cell, key);
    let preview = cell.querySelector(':scope > .cm-atomic-table-cell-preview');
    if (!refs.length) {
        preview?.remove();
        delete cell.dataset.hasImage;
        return;
    }
    cell.dataset.hasImage = 'true';
    if (!preview) {
        preview = document.createElement('div');
        preview.className = 'cm-atomic-table-cell-preview';
        preview.contentEditable = 'false';
        cell.append(preview);
    }
    refs.forEach((ref, index) => {
        const current = preview.children[index];
        const resize = (width) => resizeTableImage(cell, view, renderer, raw, ref, width);
        if (current && renderer.update(current, ref, resize)) return;
        const next = renderer.render(ref, resize);
        if (current) current.replaceWith(next);
        else preview.append(next);
    });
    while (preview.children.length > refs.length) preview.lastElementChild.remove();
}
`);
        contents = replaceEditorSource(contents, /refreshCellPreview\(cell\);/g, 'refreshCellPreview(cell, view);');
        // Keep the cell DOM for same-size tables, but reconcile it with the current document.
        // Input handlers already update dataset.raw, so their own dispatches preserve the caret.
        contents = replaceEditorSource(contents, /    \/\/ Structure-only equality\.[\s\S]*?(?=    toDOM\(view\) \{)/, `
    updateDOM(wrap, view, previous) {
        const { header, rows } = this.model;
        if (previous.readOnly !== this.readOnly || previous.model.header.length !== header.length ||
            previous.model.rows.length !== rows.length) return false;
        const values = header.concat(rows.flatMap((row) => header.map((_, col) => row[col] ?? '')));
        getAllCells(wrap).forEach((cell, index) => {
            const raw = values[index];
            applyCellDelimiter(cell, this.model.delimiters[index % header.length]);
            if (cell.dataset.raw !== raw) {
                const source = getCellSource(cell);
                const offset = getCaretCharOffset(source);
                cell.dataset.raw = raw;
                renderCellSourceDecorated(source);
                if (offset !== null) {
                    setCaretCharOffset(source, offset);
                    updateActiveMarkForSource(source);
                }
            }
            refreshCellPreview(cell, view);
        });
        return true;
    }
`);
        contents = replaceEditorSource(contents, /if \(!changeAffectsTables\(tr, deco\)\)/,
          'if (!changeAffectsTables(tr, deco) && !tr.state.facet(tableImagesFacet)?.refreshOnChange(tr))');
        contents = replaceEditorSource(contents, /(?=        \.\.\.\(config\.onLinkClick)/,
          '        ...(config.images ? [tableImagesFacet.of(config.images)] : []),\n        ...(config.renderInline ? [tableTextFacet.of(config.renderInline)] : []),\n');
      } else {
        // An image embed or math expression is handled by its own widget (including Backspace & completions).
        contents = replaceEditorSource(contents, /if \(link.label \|\|/, 'if (this.config.ignoreLink?.(link, this.view.state) || link.label ||');
        contents = replaceEditorSource(contents, /if \(!isSingleLineRange\(state, link.from, link.to\)\)/, 'if (config.ignoreLink?.(link, state) || !isSingleLineRange(state, link.from, link.to))');
        contents = replaceEditorSource(contents, /wikiLinkEditKeymap\(\)/g, 'wikiLinkEditKeymap(config)');
        contents = replaceEditorSource(contents, /function wikiLinkEditKeymap\(config\) \{/, 'function wikiLinkEditKeymap(config) {');
        contents = replaceEditorSource(contents, /run: revealWikiLinkBeforeCursor,/, 'run: (view) => revealWikiLinkBeforeCursor(view, config),');
        contents = replaceEditorSource(contents, /function revealWikiLinkBeforeCursor\(view\) \{/, 'function revealWikiLinkBeforeCursor(view, config) {');
        contents = replaceEditorSource(contents, /if \(!link \|\| link\.label\)/, 'if (!link || link.label || config?.ignoreLink?.(link, view.state))');
        contents = replaceEditorSource(contents, /if \(!match \|\| \(match\.from === match\.to && !context\.explicit\)\)\s*return null;/,
          'if (!match || (match.from === match.to && !context.explicit) || config.ignoreLink?.({ from: match.from, to: match.to }, context.state))\n        return null;');
      }
      return { contents };
    });
  },
};

// Tiny is published as a classic browser script. Its final assignment reads
// a global variable that is local once esbuild wraps the file as a module.
const mermaidModule = {
  name: 'mermaid-module',
  setup(build) {
    build.onLoad({ filter: /mermaid\.tiny\.js$/ }, ({ path }) => {
      const source = readFileSync(path, 'utf8');
      const browserExport = 'globalThis["mermaid"] = globalThis.__esbuild_esm_mermaid_nm["mermaid"].default;';
      if (!source.endsWith(browserExport + '\n')) throw new Error('Mermaid Tiny browser export changed');
      return { contents: source.replace(browserExport, 'module.exports = __esbuild_esm_mermaid_nm["mermaid"].default;') };
    });
  },
};

const result = await build({
  absWorkingDir: here,
  entryPoints: [join(here, 'src', 'entry.js')],
  bundle: true,
  write: false,
  minify: true,
  format: 'iife',
  globalName: 'NoteEditorBundle',
  target: 'chrome110',
  legalComments: 'eof',
  charset: 'utf8',
  metafile: true,
  logLevel: 'warning',
  plugins: [workbenchEditorAdapter],
});

// Build Mermaid Tiny as a standalone ES module so the local sidebar workbench
// loads it on demand without bloating the single-file MCP workbench page.
const mermaidResult = await build({
  absWorkingDir: here,
  stdin: {
    contents: "export { default } from '@mermaid-js/tiny';",
    resolveDir: here,
    loader: 'js',
  },
  bundle: true,
  write: false,
  minify: true,
  format: 'esm',
  target: 'chrome110',
  legalComments: 'eof',
  charset: 'utf8',
  metafile: true,
  logLevel: 'warning',
  plugins: [mermaidModule],
});

// Build the Node.js CommonMark+GFM+LaTeX AST parser bundle so backend structure scanning
// shares the exact same @lezer/markdown + GFM + mathSyntax parser as the live editor with
// zero runtime node_modules dependencies in obsidian-vault/node/.
const markdownParserResult = await build({
  absWorkingDir: here,
  entryPoints: [join(here, 'src', 'markdown-parser-node.js')],
  bundle: true,
  write: false,
  minify: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  legalComments: 'eof',
  charset: 'utf8',
  metafile: true,
  logLevel: 'warning',
});

// The remote host sends this HTML in JSON. Single-quoted JS literals
// save the extra escaping required for double-quoted ones.
let { code: script } = await minify(result.outputFiles[0].text, {
  compress: { passes: 2 },
  format: { quote_style: 1, inline_script: true, comments: /@license|@preserve|^!/i },
});
script = script.replace(/^\/\*![\s\S]*?\*\//gm, (notice) => notice.replace(/^[ \t]+$/gm, ''));
if (/<\/script|<script|<!--/i.test(script)) {
  // Keep sequences the HTML parser treats specially out of the inline script.
  script = script.replace(/<(\/?script|!--)/gi, '\\x3C$1');
}

// Which packages ended up in the bundles (and that React and Mermaid did not enter the core editor).
const packages = new Map();
const collectPackages = (metafile) => {
  const names = new Set();
  const [output] = Object.values(metafile.outputs);
  for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
    if (!bytesInOutput) continue; // parsed but tree-shaken away, like the React wrapper
    const parts = input.split(sep === '\\' ? /[\\/]/ : '/');
    const at = parts.lastIndexOf('node_modules');
    if (at < 0) continue;
    const name = parts[at + 1].startsWith('@') ? parts[at + 1] + '/' + parts[at + 2] : parts[at + 1];
    names.add(name);
    packages.set(name, join(here, ...parts.slice(0, at + 1), ...name.split('/')));
  }
  return names;
};
const editorPackages = collectPackages(result.metafile);
collectPackages(mermaidResult.metafile);
collectPackages(markdownParserResult.metafile);
if ([...editorPackages].some((name) => /^react(-dom)?$/.test(name))) throw new Error('React must not be part of the bundle');
if (editorPackages.has('@mermaid-js/tiny')) throw new Error('Mermaid must not be bundled into the core note editor');

const editorCss = readFileSync(join(here, 'node_modules', '@atomic-editor', 'editor', 'dist', 'styles', 'inline-preview.css'), 'utf8');
// Strip Temml's relative Temml.woff2 @font-face (missing in single-file page.html / strict CSP)
// and let MathML use the system math font stack cleanly.
const temmlCss = readFileSync(join(here, 'node_modules', 'temml', 'dist', 'Temml-Local.css'), 'utf8')
  .replace(/@font-face\s*\{[\s\S]*?Temml\.woff2[\s\S]*?\}\s*/g, '')
  .replace(/font-family:\s*["']?Temml["']?\s*;/g, 'font-family: inherit;');
const { code: css } = await transform(editorCss + '\n' + temmlCss, { loader: 'css', minify: true });
if (/<\/style/i.test(css)) throw new Error('the editor styles contain a style end tag');

const banner = '/* Built from scripts/editor. See THIRD_PARTY_NOTICES.md. */';
const originalPage = readFileSync(pagePath, 'utf8');
let page = originalPage;
const swap = (pattern, block, anchor) => {
  if (pattern.test(page)) {
    page = page.replace(pattern, () => block);
  } else {
    if (page.split(anchor).length !== 2) throw new Error('anchor not found: ' + anchor);
    page = page.replace(anchor, () => block + anchor);
  }
};
swap(/<style id="vendor-note-editor-css">[\s\S]*?<\/style>\n/, `<style id="vendor-note-editor-css">\n${banner}\n${css}\n</style>\n`, '<style>\n:root {');
swap(/<script id="vendor-note-editor">[\s\S]*?<\/script>\n/, `<script id="vendor-note-editor">\n${banner}\n${script}\n</script>\n`, '<script type="module">\n');
// Keep the resource within the remote MCP Apps transport budget as JSON too.
const resourceBytes = Buffer.byteLength(JSON.stringify(page));
if (resourceBytes > 4 * 1024 * 1024 - 64 * 1024) {
  throw new Error(`The workbench exceeds the remote MCP Apps resource budget (${resourceBytes} bytes)`);
}
const mermaidVendor = `${banner}\n${mermaidResult.outputFiles[0].text}`;
const mermaidVendorBuffer = Buffer.from(mermaidVendor, 'utf8');
const mermaidVendorSha256 = createHash('sha256').update(mermaidVendorBuffer).digest('hex');
const markdownParserBundle = `${banner}\n${markdownParserResult.outputFiles[0].text}`;
const markdownParserBuffer = Buffer.from(markdownParserBundle, 'utf8');
const markdownParserSha256 = createHash('sha256').update(markdownParserBuffer).digest('hex');

// Package list for the notices file.
const rows = [];
const licenses = new Map();
for (const [name, dir] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
  const info = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  rows.push(`| ${name} | ${info.version} | ${typeof info.license === 'string' ? info.license : JSON.stringify(info.license)} |`);
  let text = '';
  for (const file of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license']) {
    try { text = readFileSync(join(dir, file), 'utf8').trim(); break; } catch { /* try the next name */ }
  }
  if (!text) throw new Error('no license file in ' + name);
  licenses.set(text, [...(licenses.get(text) ?? []), name]);
}
const section = [
  '<!-- editor-notices:start -->',
  '## 笔记编辑器、Markdown 预览、LaTeX 与 Mermaid 渲染',
  '',
  '笔记的实时预览编辑器、工作台 Markdown 预览（日记、伙伴回复、只读页与表格单元格）均基于同一套 [@lezer/markdown](https://github.com/lezer-parser/markdown) + GFM + LaTeX 语法扩展，由 [@atomic-editor/editor](https://github.com/kenforthewin/atomic-editor) 与 [CodeMirror 6](https://codemirror.net/) 驱动；正文、表格单元格与 Markdown 预览中的 LaTeX 公式由 [Temml](https://temml.org/) 渲染为浏览器原生 MathML。所有页面预览均禁止原始 HTML 直通并经白名单过滤。它们由 `scripts/editor` 打包后内联进 `ui/page.html`，依赖版本由 `scripts/editor/package-lock.json` 锁定。重新生成：`npm --prefix scripts/editor ci --ignore-scripts && npm --prefix scripts/editor run build`。',
  '',
  `本机侧栏工作台按需加载独立打包的 [Mermaid Tiny](https://mermaid.js.org/config/usage.html#tiny-mermaid) 渲染器（\`ui/mermaid-vendor.js\`，SHA-256: \`${mermaidVendorSha256}\`），不再内联进单文件 \`ui/page.html\`。`,
  '',
  `后端笔记结构扫描器复用了同一套 \`@lezer/markdown\` + GFM + LaTeX 语法扩展，打包为无外部依赖的单文件 \`node/lib/markdown-parser.cjs\`（SHA-256: \`${markdownParserSha256}\`）。`,
  '',
  '编辑器与侧栏 Mermaid 模块的依赖：',
  '',
  '| 包 | 版本 | 许可 |',
  '| --- | --- | --- |',
  ...rows,
  '',
  '### 许可全文',
  '',
  ...[...licenses].flatMap(([text, names]) => [`适用于：${names.join('、')}`, '', '```text', text, '```', '']),
  'Mermaid Tiny 随包提供的第三方声明：',
  '',
  '```text',
  readFileSync(join(here, 'node_modules', '@mermaid-js', 'tiny', 'THIRD_PARTY_NOTICES'), 'utf8').trim(),
  '```',
  '',
  '<!-- editor-notices:end -->',
].join('\n');
const originalNotices = readFileSync(noticesPath, 'utf8');
const block = /<!-- editor-notices:start -->[\s\S]*<!-- editor-notices:end -->/;
const notices = block.test(originalNotices)
  ? originalNotices.replace(block, () => section)
  : originalNotices.trimEnd() + '\n\n' + section + '\n';
if (checkOnly) {
  const verify = (filePath, expected) => {
    let actual = null;
    try { actual = readFileSync(filePath); } catch { /* missing */ }
    const expectedBuffer = Buffer.isBuffer(expected) ? expected : Buffer.from(expected, 'utf8');
    if (!actual || !actual.equals(expectedBuffer)) {
      throw new Error(`${relative(vault, filePath)} is stale. Run: npm --prefix scripts/editor run build`);
    }
  };
  verify(pagePath, page);
  verify(mermaidVendorPath, mermaidVendorBuffer);
  verify(markdownParserPath, markdownParserBuffer);
  verify(noticesPath, notices);
  await import('../build-local-workbench.mjs');
} else {
  writeFileSync(pagePath, page);
  writeFileSync(mermaidVendorPath, mermaidVendorBuffer);
  writeFileSync(markdownParserPath, markdownParserBuffer);
  writeFileSync(noticesPath, notices);
  await import('../build-local-workbench.mjs');
  console.log(`built note editor: ${(script.length / 1024).toFixed(0)} KB script, ${(css.length / 1024).toFixed(0)} KB styles, ${(mermaidVendorBuffer.length / 1024).toFixed(0)} KB mermaid-vendor, ${(markdownParserBuffer.length / 1024).toFixed(0)} KB markdown-parser, ${(Buffer.byteLength(page) / 1024).toFixed(0)} KB page.html (${(resourceBytes / 1024).toFixed(0)} KB JSON), ${packages.size} packages`);
}
