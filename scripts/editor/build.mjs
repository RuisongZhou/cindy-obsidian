// Builds the note editor and inlines it into ../../obsidian-vault/ui/page.html, then refreshes the
// package list in ../../obsidian-vault/THIRD_PARTY_NOTICES.md.   Run:  npm ci --ignore-scripts && npm run build
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const vault = join(here, '..', '..', 'obsidian-vault');
const pagePath = join(vault, 'ui', 'page.html');
const noticesPath = join(vault, 'THIRD_PARTY_NOTICES.md');

const result = await build({
  entryPoints: [join(here, 'src', 'entry.js')],
  bundle: true,
  write: false,
  minify: true,
  format: 'iife',
  globalName: 'NoteEditorBundle',
  target: 'chrome110',
  legalComments: 'none',
  charset: 'ascii',
  metafile: true,
  logLevel: 'warning',
});

let script = result.outputFiles[0].text;
if (/<\/script|<script|<!--/i.test(script)) {
  // Keep sequences the HTML parser treats specially out of the inline script.
  script = script.replace(/<(\/?script|!--)/gi, '\\x3C$1');
}

// Which packages ended up in the bundle (and that React, a peer dependency of the wrapper, did not).
const packages = new Map();
const [output] = Object.values(result.metafile.outputs);
for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
  if (!bytesInOutput) continue; // parsed but tree-shaken away, like the React wrapper
  const parts = input.split(sep === '\\' ? /[\\/]/ : '/');
  const at = parts.lastIndexOf('node_modules');
  if (at < 0) continue;
  const name = parts[at + 1].startsWith('@') ? parts[at + 1] + '/' + parts[at + 2] : parts[at + 1];
  packages.set(name, join(here, ...parts.slice(0, at + 1), ...name.split('/')));
}
if ([...packages.keys()].some((name) => /^react(-dom)?$/.test(name))) throw new Error('React must not be part of the bundle');

const css = readFileSync(join(here, 'node_modules', '@atomic-editor', 'editor', 'dist', 'styles', 'inline-preview.css'), 'utf8');
if (/<\/style/i.test(css)) throw new Error('the editor styles contain a style end tag');

const banner = '/* Built from scripts/editor with @atomic-editor/editor and CodeMirror 6 (MIT). See THIRD_PARTY_NOTICES.md. */';
let page = readFileSync(pagePath, 'utf8');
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
writeFileSync(pagePath, page);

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
  '## 笔记编辑器（CodeMirror 6 与 @atomic-editor/editor）',
  '',
  '笔记的实时预览编辑器由 [@atomic-editor/editor](https://github.com/kenforthewin/atomic-editor)（Obsidian 风格的实时预览）和 [CodeMirror 6](https://codemirror.net/) 组成。它们由 `scripts/editor` 打包后内联进 `ui/page.html`，依赖版本由 `scripts/editor/package-lock.json` 锁定。重新生成：`cd scripts/editor && npm ci --ignore-scripts && npm run build`。',
  '',
  '打包进页面的包：',
  '',
  '| 包 | 版本 | 许可 |',
  '| --- | --- | --- |',
  ...rows,
  '',
  '### 许可全文',
  '',
  ...[...licenses].flatMap(([text, names]) => [`适用于：${names.join('、')}`, '', '```text', text, '```', '']),
  '<!-- editor-notices:end -->',
].join('\n');
let notices = readFileSync(noticesPath, 'utf8');
const block = /<!-- editor-notices:start -->[\s\S]*<!-- editor-notices:end -->/;
notices = block.test(notices) ? notices.replace(block, () => section) : notices.trimEnd() + '\n\n' + section + '\n';
writeFileSync(noticesPath, notices);
await import('../build-local-workbench.mjs');
console.log(`built note editor: ${(script.length / 1024).toFixed(0)} KB script, ${(css.length / 1024).toFixed(0)} KB styles, ${packages.size} packages`);
