// The note editor: CodeMirror 6 with Obsidian-style live preview, no framework.
//
// The editing surface is @atomic-editor/editor (MIT): its inline preview, tables, wiki links, smart lists and
// theme are assembled here the same way its React wrapper does, minus React. What this file adds is the
// part a note that other programs also write to needs:
//   - it remembers what the file looked like when it was last loaded or saved (`base`) and the edits made
//     since (`pending`), so a change someone else makes to the file can be merged under the user's edits
//     instead of replacing them, and
//   - it applies such outside changes as ordinary edits that keep the cursor, scroll position and undo
//     history, and keeps what changed marked (new text tinted, removed text left as a collapsed ghost)
//     until the reader has seen it, so a partner's edit is never missed.

import { Annotation, ChangeSet, Compartment, EditorState, Facet, Prec, StateEffect, StateField, Text, Transaction } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, drawSelection, dropCursor, highlightSpecialChars, keymap, placeholder as placeholderText } from '@codemirror/view';
import { StreamLanguage, indentOnInput, syntaxTree } from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from '@codemirror/commands';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { markdown, markdownKeymap, markdownLanguage } from '@codemirror/lang-markdown';
import { diff } from '@codemirror/merge';
import {
  atomicEditorTheme,
  atomicMarkdownSyntax,
  autoCloseCodeFence,
  extendEmphasisPair,
  highlightMarkdown,
  inlinePreview,
  readOnlyExtension,
  startAsteriskList,
  tables,
  wikiLinks,
} from '@atomic-editor/editor';
import { mermaidEditor } from './mermaid-editor.js';
import { isPosInMath, mathEditor, mathSyntax } from './math-editor.js';
export { createMermaidPreview, isMermaidFence, setMermaidLabels, setMermaidLoader, setMermaidTheme } from './mermaid.js';
export { matchInlineMathAt, renderMath, splitTableRow, unescapeTableMath } from './math.js';
export { extractMarkdownReferences, parseMarkdownImageRefs, renderMarkdownHtml, renderMarkdownInlineHtml } from './markdown-render.js';
export { tableBreakAt } from './table-inline.js';

// Syntax highlighters for fenced code blocks (uses bundled Lezer parsers + lightweight stream grammars).
const plainCodeLanguage = StreamLanguage.define({
  token(stream) {
    stream.skipToEnd();
    return 'variableName';
  },
});

function makeKeywordStream({ keywords = [], types = [], atoms = [], lineComment = '//', blockComment = true, hashComment = false, decorators = false, vars = false, caseInsensitive = false }) {
  const norm = (s) => caseInsensitive ? s.toLowerCase() : s;
  const kwSet = new Set(keywords.map(norm));
  const typeSet = new Set(types.map(norm));
  const atomSet = new Set(atoms.map(norm));
  return StreamLanguage.define({
    startState: () => ({ inBlock: false }),
    token(stream, state) {
      if (state.inBlock) {
        if (stream.skipTo('*/')) { stream.pos += 2; state.inBlock = false; }
        else stream.skipToEnd();
        return 'comment';
      }
      if (stream.eatSpace()) return null;
      if (blockComment && stream.match('/*')) { state.inBlock = true; return 'comment'; }
      if (lineComment && stream.match(lineComment)) { stream.skipToEnd(); return 'comment'; }
      if (hashComment && stream.peek() === '#') { stream.skipToEnd(); return 'comment'; }
      if (decorators && stream.match(/^@[A-Za-z_][\w.]*/)) return 'meta';
      if (vars && stream.match(/^\$(?:\{[^}]+\}|[A-Za-z_]\w*|[0-9@*#?$!-])/)) return 'variableName';
      const ch = stream.peek();
      if (ch === '"' || ch === "'" || ch === '`') {
        const quote = stream.next();
        while (!stream.eol()) {
          const next = stream.next();
          if (next === '\\') { stream.next(); continue; }
          if (next === quote) break;
        }
        return 'string';
      }
      if (stream.match(/^0[xXbBoO][\da-fA-F_]+/) || stream.match(/^\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?/)) {
        return 'number';
      }
      if (stream.match(/^[A-Za-z_][\w$]*/)) {
        const word = stream.current();
        const key = norm(word);
        if (kwSet.has(key)) return 'keyword';
        if (atomSet.has(key)) return 'atom';
        if (typeSet.has(key)) return 'typeName';
        if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && !caseInsensitive) return 'typeName';
        if (stream.peek() === '(') return 'function(variableName)';
        return 'variableName';
      }
      if (stream.match(/^[+\-*/%=&|<>!^~?:]+/)) return 'operator';
      if (stream.match(/^[()[\]{},.;]/)) return 'punctuation';
      stream.next();
      return null;
    },
  });
}

const jsonStream = StreamLanguage.define({
  token(stream) {
    if (stream.eatSpace()) return null;
    if (stream.match('//')) { stream.skipToEnd(); return 'comment'; }
    if (stream.peek() === '"') {
      stream.next();
      while (!stream.eol()) {
        const ch = stream.next();
        if (ch === '\\') { stream.next(); continue; }
        if (ch === '"') break;
      }
      return stream.match(/^\s*(?=:)/, false) ? 'propertyName' : 'string';
    }
    if (stream.match(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/)) return 'number';
    if (stream.match(/^(?:true|false|null)\b/)) return 'atom';
    if (stream.match(/^[{}[\],:]/)) return 'punctuation';
    stream.next();
    return null;
  },
});

const yamlStream = StreamLanguage.define({
  token(stream) {
    if (stream.eatSpace()) return null;
    if (stream.peek() === '#') { stream.skipToEnd(); return 'comment'; }
    if (stream.sol() && stream.match(/^(?:---|\.\.\.)(?=\s|$)/)) return 'meta';
    if (stream.peek() === '"' || stream.peek() === "'") {
      const q = stream.next();
      while (!stream.eol()) {
        const ch = stream.next();
        if (ch === '\\' && q === '"') { stream.next(); continue; }
        if (ch === q) break;
      }
      return 'string';
    }
    if (stream.match(/^[A-Za-z0-9_.-]+(?=\s*[:=])/)) return 'propertyName';
    if (stream.match(/^(?:true|false|null|yes|no|on|off)\b/i)) return 'atom';
    if (stream.match(/^-?\d+(?:\.\d+)?(?=\s|$|,)/)) return 'number';
    if (stream.match(/^[:=\-[\]{},|>]/)) return 'punctuation';
    stream.next();
    return 'variableName';
  },
});

const pythonLang = makeKeywordStream({
  keywords: ['and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'match', 'case', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield'],
  types: ['int', 'float', 'str', 'bool', 'list', 'dict', 'set', 'tuple', 'bytes', 'object', 'type', 'Exception'],
  atoms: ['True', 'False', 'None', 'self', 'cls'],
  lineComment: null,
  blockComment: false,
  hashComment: true,
  decorators: true,
});

const shellLang = makeKeywordStream({
  keywords: ['if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until', 'case', 'esac', 'function', 'return', 'local', 'export', 'unset', 'readonly', 'source', 'exit', 'echo', 'printf', 'cd', 'pwd', 'sudo', 'set', 'shift', 'break', 'continue'],
  atoms: ['true', 'false'],
  lineComment: null,
  blockComment: false,
  hashComment: true,
  vars: true,
});

const sqlLang = makeKeywordStream({
  keywords: ['select', 'from', 'where', 'join', 'inner', 'left', 'right', 'full', 'outer', 'on', 'as', 'and', 'or', 'not', 'in', 'is', 'like', 'between', 'order', 'by', 'group', 'having', 'limit', 'offset', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create', 'table', 'index', 'view', 'drop', 'alter', 'add', 'column', 'primary', 'key', 'foreign', 'references', 'unique', 'default', 'distinct', 'union', 'all', 'case', 'when', 'then', 'else', 'end', 'with', 'exists', 'returning', 'asc', 'desc'],
  types: ['int', 'integer', 'bigint', 'smallint', 'text', 'varchar', 'char', 'boolean', 'bool', 'date', 'timestamp', 'json', 'jsonb', 'float', 'double', 'decimal', 'numeric', 'blob', 'uuid'],
  atoms: ['null', 'true', 'false'],
  lineComment: '--',
  blockComment: true,
  caseInsensitive: true,
});

const cLikeLang = makeKeywordStream({
  keywords: ['async', 'await', 'break', 'case', 'catch', 'chan', 'class', 'const', 'continue', 'crate', 'default', 'defer', 'do', 'dyn', 'else', 'enum', 'export', 'extends', 'extern', 'fallthrough', 'final', 'finally', 'fn', 'for', 'func', 'go', 'goto', 'guard', 'if', 'impl', 'implements', 'import', 'in', 'interface', 'internal', 'let', 'loop', 'map', 'match', 'mod', 'move', 'mut', 'namespace', 'new', 'operator', 'override', 'package', 'private', 'protected', 'pub', 'public', 'range', 'ref', 'return', 'select', 'self', 'Self', 'static', 'struct', 'super', 'switch', 'template', 'this', 'throw', 'throws', 'trait', 'try', 'type', 'typedef', 'typename', 'unsafe', 'use', 'using', 'val', 'var', 'virtual', 'void', 'where', 'while', 'yield'],
  types: ['bool', 'byte', 'char', 'double', 'error', 'f32', 'f64', 'float', 'i8', 'i16', 'i32', 'i64', 'i128', 'int', 'int8', 'int16', 'int32', 'int64', 'isize', 'long', 'rune', 'short', 'size_t', 'str', 'string', 'u8', 'u16', 'u32', 'u64', 'u128', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'usize', 'Option', 'Result', 'Vec', 'String', 'Box'],
  atoms: ['true', 'false', 'null', 'nil', 'None', 'Some', 'Ok', 'Err', 'nullptr'],
  lineComment: '//',
  blockComment: true,
  decorators: true,
});

const jsLang = javascript().language;
const jsxLang = javascript({ jsx: true }).language;
const tsLang = javascript({ typescript: true }).language;
const tsxLang = javascript({ typescript: true, jsx: true }).language;
const htmlLang = html().language;
const cssLang = css().language;

const CODE_LANGUAGES = new Map([
  ['js', jsLang], ['javascript', jsLang], ['mjs', jsLang], ['cjs', jsLang],
  ['jsx', jsxLang],
  ['ts', tsLang], ['typescript', tsLang], ['mts', tsLang], ['cts', tsLang],
  ['tsx', tsxLang],
  ['html', htmlLang], ['htm', htmlLang], ['xml', htmlLang], ['svg', htmlLang],
  ['css', cssLang], ['scss', cssLang], ['less', cssLang],
  ['json', jsonStream], ['jsonc', jsonStream], ['json5', jsonStream],
  ['yaml', yamlStream], ['yml', yamlStream], ['toml', yamlStream], ['ini', yamlStream],
  ['py', pythonLang], ['python', pythonLang],
  ['sh', shellLang], ['bash', shellLang], ['zsh', shellLang], ['shell', shellLang], ['console', shellLang],
  ['sql', sqlLang], ['mysql', sqlLang], ['postgres', sqlLang], ['postgresql', sqlLang], ['sqlite', sqlLang],
  ['go', cLikeLang], ['golang', cLikeLang], ['rust', cLikeLang], ['rs', cLikeLang],
  ['java', cLikeLang], ['kotlin', cLikeLang], ['kt', cLikeLang], ['swift', cLikeLang],
  ['c', cLikeLang], ['h', cLikeLang], ['cpp', cLikeLang], ['c++', cLikeLang], ['cc', cLikeLang], ['cxx', cLikeLang],
  ['cs', cLikeLang], ['csharp', cLikeLang], ['dart', cLikeLang], ['php', cLikeLang],
  ['md', markdownLanguage], ['markdown', markdownLanguage],
]);

function resolveCodeLanguage(info) {
  const lang = String(info || '').trim().split(/\s+/)[0].toLowerCase();
  return CODE_LANGUAGES.get(lang) ?? plainCodeLanguage;
}

// The "---" properties block at the top of a note. Left to the Markdown parser it would read as a rule and a
// heading, so it gets its own node and is shown as quiet, fixed-width text.
const frontmatterSyntax = {
  defineNodes: [{ name: 'Frontmatter', block: true }],
  parseBlock: [{
    name: 'Frontmatter',
    before: 'HorizontalRule',
    parse(cx, line) {
      if (cx.lineStart !== 0 || !/^---[ \t]*$/.test(line.text)) return false;
      const head = cx.input.read(0, Math.min(cx.input.length, 100000));
      const found = /^---[ \t]*\n(?:[^\n]*\n)*?(?:---|\.\.\.)[ \t]*(?=\n|$)/.exec(head);
      if (!found) return false;
      const end = found[0].length;
      while (cx.lineStart + line.text.length < end) cx.nextLine();
      cx.nextLine();
      cx.addElement(cx.elt('Frontmatter', 0, end));
      return true;
    },
  }],
};
const frontmatterLook = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.build(view); }
  update(update) { if (update.docChanged || update.viewportChanged || update.transactions.some((tr) => tr.reconfigured)) this.decorations = this.build(update.view); }
  build(view) {
    const { state } = view;
    const lines = [];
    syntaxTree(state).iterate({
      enter(node) {
        if (node.name !== 'Frontmatter') return;
        for (let n = state.doc.lineAt(node.from).number; n <= state.doc.lineAt(node.to).number; n++) {
          lines.push(Decoration.line({ class: 'cm-frontmatter' }).range(state.doc.line(n).from));
        }
      },
    });
    return Decoration.set(lines, true);
  }
}, { decorations: (plugin) => plugin.decorations });

const wikiPicture = /^!\[\[([^\[\]\n|]+\.(?:apng|png|jpe?g|gif|webp|svg|bmp|avif|ico))(?:\|[^\[\]\n]*)?\]\]/i;

// Obsidian's picture embeds, > [!callout] markers and #tags.
const obsidianSyntax = {
  defineNodes: ['CalloutMarker', 'Tag'],
  parseInline: [
    {
      name: 'WikiPicture',
      before: 'Image',
      parse(cx, next, pos) {
        if (next !== 33 || cx.char(pos + 1) !== 91 || cx.char(pos + 2) !== 91) return -1;
        const found = wikiPicture.exec(cx.slice(pos, Math.min(cx.end, pos + 4096)));
        return found ? cx.addElement(cx.elt('Image', pos, pos + found[0].length)) : -1;
      },
    },
    {
      name: 'CalloutMarker',
      before: 'Link',
      parse(cx, next, pos) {
        if (next !== 91 || cx.char(pos + 1) !== 33) return -1;
        const found = /^\[!([A-Za-z][\w-]*)\][+-]?/.exec(cx.slice(pos, Math.min(pos + 60, cx.end)));
        return found ? cx.addElement(cx.elt('CalloutMarker', pos, pos + found[0].length)) : -1;
      },
    },
    {
      name: 'Tag',
      before: 'Link',
      parse(cx, next, pos) {
        if (next !== 35) return -1;
        const before = pos > 0 ? cx.char(pos - 1) : -1;
        if (before > 32 && !'("\'\uff08'.includes(String.fromCharCode(before))) return -1;
        const found = /^#([\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*)/u.exec(cx.slice(pos, Math.min(pos + 100, cx.end)));
        return found ? cx.addElement(cx.elt('Tag', pos, pos + found[0].length)) : -1;
      },
    },
  ],
};
const obsidianLook = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.build(view); }
  update(update) { if (update.docChanged || update.viewportChanged || update.transactions.some((tr) => tr.reconfigured)) this.decorations = this.build(update.view); }
  build(view) {
    const { state } = view;
    const ranges = [];
    for (const { from, to } of view.visibleRanges) {
      syntaxTree(state).iterate({
        from,
        to,
        enter(node) {
          if (node.name === 'Tag') {
            ranges.push(Decoration.mark({ class: 'cm-obsidian-tag' }).range(node.from, node.to));
          } else if (node.name === 'CalloutMarker') {
            ranges.push(Decoration.mark({ class: 'cm-callout-marker' }).range(node.from, node.to));
            let quote = node.node.parent;
            while (quote && quote.name !== 'Blockquote') quote = quote.parent;
            if (!quote) return;
            const type = state.sliceDoc(node.from + 2, node.to).replace(/[\]+-]+$/, '').toLowerCase();
            for (let n = state.doc.lineAt(quote.from).number; n <= state.doc.lineAt(quote.to).number; n++) {
              const line = state.doc.line(n);
              ranges.push(Decoration.line({ class: n === state.doc.lineAt(node.from).number ? 'cm-callout cm-callout-head' : 'cm-callout', attributes: { 'data-callout': type } }).range(line.from));
            }
          }
        },
      });
    }
    return Decoration.set(ranges, true);
  }
}, { decorations: (plugin) => plugin.decorations });

const imagePreview = Facet.define({ combine: (values) => values[0] });

class PictureWidget extends WidgetType {
  constructor(ref, images, raw, distance) {
    super();
    this.ref = ref;
    this.images = images;
    this.raw = raw;
    this.distance = distance;
  }
  eq(other) {
    const { src, alt, wiki, width, height } = this.ref;
    return this.images === other.images && this.raw === other.raw && this.distance === other.distance &&
      src === other.ref.src && alt === other.ref.alt &&
      wiki === other.ref.wiki && width === other.ref.width && height === other.ref.height;
  }
  toDOM(view) {
    const box = document.createElement('div');
    box.className = 'cm-atomic-image';
    box.append(this.images.render(this.ref, this.resizeHandler(box, view)));
    return box;
  }
  updateDOM(box, view, previous) {
    return this.images === previous.images &&
      this.images.update(box.firstElementChild, this.ref, this.resizeHandler(box, view));
  }
  resizeHandler(box, view) {
    return (width) => {
      if (!box.isConnected || view.state.readOnly) return;
      const from = view.posAtDOM(box) - this.distance;
      const to = from + this.raw.length;
      if (from < 0 || view.state.sliceDoc(from, to) !== this.raw) return;
      const insert = this.images.resizeSource(this.raw, this.ref, width);
      if (insert !== this.raw) view.dispatch({ changes: { from, to, insert }, userEvent: 'input.resize' });
    };
  }
}
const pictures = StateField.define({
  create: (state) => buildPictureNotes(state),
  update: (value, tr) => (tr.docChanged || syntaxTree(tr.state) !== syntaxTree(tr.startState) ? buildPictureNotes(tr.state) : value),
  provide: (field) => EditorView.decorations.from(field),
});
function buildPictureNotes(state) {
  const images = state.facet(imagePreview);
  if (!images) return Decoration.none;
  const widgets = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === 'Table') return false;
      if (node.name !== 'Image') return;
      for (const ref of images.parse(state.sliceDoc(node.from, node.to), state.doc)) {
        const anchor = state.doc.lineAt(node.to).to;
        const from = node.from + ref.from;
        const raw = state.sliceDoc(from, node.from + ref.to);
        widgets.push(Decoration.widget({ widget: new PictureWidget(ref, images, raw, anchor - from), block: true, side: 1 }).range(anchor));
      }
      return false;
    },
  });
  return Decoration.set(widgets, true);
}

function parseTableImages(raw, doc, parse) {
  if (!raw.includes('\\|')) return parse(raw, doc);
  // GFM removes the table's pipe escapes before parsing inline Markdown.
  // Convert image offsets back to the original cell for width edits.
  const escaped = [...raw.matchAll(/\\\|/g)].map((match) => match.index);
  const original = (offset) => {
    for (const index of escaped) {
      if (index >= offset) break;
      offset++;
    }
    return offset;
  };
  return parse(raw.replace(/\\\|/g, '|'), doc).map((ref) => ({
    ...ref,
    from: original(ref.from),
    to: original(ref.to),
    labelEnd: ref.labelEnd === undefined ? undefined : original(ref.from + ref.labelEnd) - original(ref.from),
  }));
}

const remote = Annotation.define();

// ---- The layer of outside changes -----------------------------------------------------------------
// Every change that arrives from outside becomes a hunk: the range of new text now in the document (empty
// for a pure deletion) and the text it replaced. Hunks stay until the reader has seen them: clicking the
// changed text, editing it, or dismissing them all. They move with the document as the reader types.
const MAX_HUNKS = 150;
const MAX_MARKED_LINES = 400;
const GHOST_PREVIEW = 60;
const GHOST_OPEN_MAX = 4000;
const addHunks = StateEffect.define();
const dismissHunks = StateEffect.define(); // an array of ids, or null for all
const activateHunk = StateEffect.define(); // an id, or null
let nextHunkId = 1;

const changeLayer = StateField.define({
  create: () => ({ hunks: [], active: null }),
  update(value, tr) {
    // Most notes have no marks at all: typing in them must not produce a new state (and wake the page) per key.
    if (!value.hunks.length && value.active === null && !tr.effects.some((effect) => effect.is(addHunks))) return value;
    let { hunks, active } = value;
    if (tr.docChanged) {
      const touched = [];
      if (!tr.annotation(remote)) {
        // An edit made by the reader inside a changed range counts as having seen it.
        tr.changes.iterChangedRanges((from, to) => touched.push([from, to]));
      }
      hunks = hunks.flatMap((hunk) => {
        // Typing right next to a changed passage does not count: only an edit that reaches into it does.
        if (touched.some(([from, to]) => (from === to ? from > hunk.from && from < hunk.to : from < hunk.to && to > hunk.from))) return [];
        const from = tr.changes.mapPos(hunk.from, 1);
        const to = Math.max(from, tr.changes.mapPos(hunk.to, -1));
        if (to === from && !hunk.deleted) return [];
        return [{ ...hunk, from, to }];
      });
    }
    for (const effect of tr.effects) {
      if (effect.is(addHunks)) hunks = hunks.concat(effect.value).slice(-MAX_HUNKS);
      else if (effect.is(dismissHunks)) hunks = effect.value ? hunks.filter((hunk) => !effect.value.includes(hunk.id)) : [];
      else if (effect.is(activateHunk)) active = effect.value;
    }
    if (tr.selection && tr.isUserEvent('select.pointer') && tr.selection.main.empty) {
      // Clicking into a changed passage is taking it in.
      const head = tr.selection.main.head;
      hunks = hunks.filter((hunk) => hunk.to === hunk.from || head < hunk.from || head > hunk.to);
    }
    if (active !== null && !hunks.some((hunk) => hunk.id === active)) active = null;
    return hunks === value.hunks && active === value.active ? value : { hunks, active };
  },
  provide: (field) => EditorView.decorations.compute([field], (state) => buildChangeMarks(state)),
});

// Words the editor shows itself, supplied by the page so they follow its language.
const labelFacet = Facet.define({ combine: (values) => values[0] ?? {} });

class RemovedText extends WidgetType {
  constructor(text, labels) { super(); this.text = text; this.labels = labels; }
  eq(other) { return other.text === this.text; }
  toDOM() {
    const row = document.createElement('div');
    row.className = 'cm-ai-removed';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    const lines = this.text.split('\n');
    const first = lines[0].length > GHOST_PREVIEW ? lines[0].slice(0, GHOST_PREVIEW) + '\u2026' : lines[0];
    const { removedHint = 'Removed text. Click to show.', moreLines = (n) => '+' + n + ' lines' } = this.labels;
    const preview = first + (lines.length > 1 ? '  \u00b7 ' + moreLines(lines.length) : '');
    row.title = removedHint;
    const full = this.text.length > GHOST_OPEN_MAX ? this.text.slice(0, GHOST_OPEN_MAX) + '\u2026' : this.text;
    const render = (open) => {
      row.classList.toggle('cm-ai-removed-open', open);
      row.textContent = open ? full : preview;
      row.setAttribute('aria-expanded', String(open));
    };
    render(false);
    const toggle = () => render(!row.classList.contains('cm-ai-removed-open'));
    row.addEventListener('mousedown', (event) => event.preventDefault());
    row.addEventListener('click', toggle);
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(); }
    });
    return row;
  }
  // The row handles its own clicks: the editor must not treat them as a change of selection.
  ignoreEvent() { return true; }
}

function buildChangeMarks(state) {
  const { hunks, active } = state.field(changeLayer);
  if (!hunks.length) return Decoration.none;
  const ranges = [];
  const lines = new Set();
  for (const hunk of hunks) {
    const cls = 'cm-ai-added' + (hunk.id === active ? ' cm-ai-active' : '');
    if (hunk.to > hunk.from) {
      ranges.push(Decoration.mark({ class: cls }).range(hunk.from, hunk.to));
      const first = state.doc.lineAt(hunk.from).number;
      const last = state.doc.lineAt(hunk.to).number;
      for (let n = first; n <= last && lines.size < MAX_MARKED_LINES; n++) lines.add(n);
    }
    if (hunk.deleted) {
      // A row of its own above the changed lines; at the very end of the note, below the last line.
      const line = state.doc.lineAt(Math.min(hunk.from, state.doc.length));
      ranges.push(Decoration.widget({ widget: new RemovedText(hunk.deleted, state.facet(labelFacet)), block: true, side: hunk.tail ? 1 : -1 }).range(hunk.tail ? line.to : line.from));
    }
  }
  for (const n of lines) ranges.push(Decoration.line({ class: 'cm-ai-line' }).range(state.doc.line(n).from));
  return Decoration.set(ranges, true);
}

// The hunks for a change that has just been applied, found by comparing the document before and after line by
// line (a character diff pairs up unrelated words and reads badly). Each hunk covers whole lines of the new
// text and carries the lines it replaced. Edits to blank lines are not worth marking.
function buildHunks(before, after) {
  const names = new Map();
  // One character per distinct line. String.fromCharCode takes its arguments on the stack, so long notes go in chunks.
  const encode = (doc) => {
    const parts = [];
    for (let from = 1; from <= doc.lines; from += 4000) {
      const codes = [];
      for (let n = from; n < Math.min(doc.lines + 1, from + 4000); n++) {
        const text = doc.line(n).text;
        let code = names.get(text);
        if (code === undefined) {
          code = 0x100 + names.size;
          if (code >= 0xd800) return null;
          names.set(text, code);
        }
        codes.push(code);
      }
      parts.push(String.fromCharCode(...codes));
    }
    return parts.join('');
  };
  const a = encode(before);
  const b = encode(after);
  if (a === null || b === null) return [];
  const blank = (doc, n) => !doc.line(n).text.trim();
  const result = [];
  for (const change of diff(a, b, { timeout: 150 })) {
    let [fromA, toA, fromB, toB] = [change.fromA + 1, change.toA + 1, change.fromB + 1, change.toB + 1]; // line numbers, end exclusive
    while (fromA < toA && blank(before, fromA)) fromA++;
    while (toA > fromA && blank(before, toA - 1)) toA--;
    while (fromB < toB && blank(after, fromB)) fromB++;
    while (toB > fromB && blank(after, toB - 1)) toB--;
    if (fromA === toA && fromB === toB) continue;
    const deleted = fromA < toA ? before.sliceString(before.line(fromA).from, before.line(toA - 1).to) : '';
    const from = fromB < toB ? after.line(fromB).from : after.line(Math.min(fromB, after.lines)).from;
    const to = fromB < toB ? after.line(toB - 1).to : from;
    // A deletion at the very end of the note has no line after it to sit above.
    const tail = fromB >= toB && fromB > after.lines;
    result.push({ id: nextHunkId++, from: tail ? after.length : from, to: tail ? after.length : to, deleted, tail });
  }
  return result;
}

// The edits that turn text `a` into text `b`, as a change set over `a`.
function changesBetween(a, b) {
  const changes = diff(a, b).map((change) => ({ from: change.fromA, to: change.toA, insert: b.slice(change.fromB, change.toB) }));
  return ChangeSet.of(changes, a.length);
}

// The lines of `text` that a change set touches. Two edits on different lines never conflict.
function touchedLines(text, changes) {
  const doc = Text.of(text.split('\n'));
  const lines = new Set();
  changes.iterChangedRanges((from, to) => {
    for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) lines.add(n);
  });
  return lines;
}

function create(options) {
  const {
    parent,
    doc = '',
    readOnly = false,
    onChange,
    onSelection,
    onLinkClick,
    onSave,
    onChanges,
    wiki = {},
    images,
    renderTableInline,
    placeholder,
    labels = {},
  } = options;

  const readOnlyCompartment = new Compartment();
  let base = doc;
  let pending = ChangeSet.empty(doc.length);
  let inFlight = null;
  let lastEditAt = 0;

  const inputContainsDoubleDollar = (input) => {
    const CHUNK = 65536;
    let prevDollar = false;
    for (let pos = 0; pos < input.length; pos += CHUNK) {
      const chunk = input.read(pos, Math.min(input.length, pos + CHUNK));
      if (!chunk) continue;
      if (prevDollar && chunk.charCodeAt(0) === 36) return true;
      if (chunk.includes('$$')) return true;
      prevDollar = chunk.charCodeAt(chunk.length - 1) === 36;
    }
    return false;
  };
  const mdSupport = markdown({
    base: markdownLanguage,
    codeLanguages: resolveCodeLanguage,
    defaultCodeLanguage: plainCodeLanguage,
    extensions: [frontmatterSyntax, mathSyntax, obsidianSyntax, highlightMarkdown],
  });
  const origCreateParse = mdSupport.language.parser.createParse.bind(mdSupport.language.parser);
  mdSupport.language.parser.createParse = (input, fragments, ranges) => {
    // MathBlock looks ahead across blocks for closing `$$`; drop reused fragments whenever the
    // document contains `$$` so inserting/deleting a distant `$$` never leaves stale AST nodes.
    if (fragments.length > 0 && inputContainsDoubleDollar(input)) {
      return origCreateParse(input, [], ranges);
    }
    return origCreateParse(input, fragments, ranges);
  };

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        highlightSpecialChars(),
        history(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        closeBrackets(),
        startAsteriskList,
        extendEmphasisPair,
        autoCloseCodeFence,
        EditorView.lineWrapping,
        mdSupport,
        frontmatterLook,
        obsidianLook,
        mathEditor(),
        mermaidEditor(labels.mermaid),
        ...(images ? [imagePreview.of(images), pictures] : []),
        markdownLanguage.data.of({ closeBrackets: { brackets: ['(', '[', '{', "'", '"', '*', '_', '`'] } }),
        atomicMarkdownSyntax,
        atomicEditorTheme,
        Prec.high(keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { onSave?.(); return true; } }])),
        keymap.of([...closeBracketsKeymap, ...historyKeymap, ...markdownKeymap, indentWithTab, ...defaultKeymap]),
        tables({
          onLinkClick,
          renderInline: renderTableInline,
          images: images && {
            parse: (raw, doc) => parseTableImages(raw, doc, images.parse),
            render: images.render,
            update: images.update,
            resizeSource: images.resizeSource,
            // Reference-style images can change when the edit only touches a definition outside the table.
            refreshOnChange: (tr) => tr.annotation(remote),
          },
        }),
        inlinePreview({ onLinkClick }),
        wikiLinks({
          ...wiki,
          ignoreLink: (link, state) => {
            if (isPosInMath(state, link.from)) return true;
            if (link.from < 1 || state.doc.sliceString(link.from - 1, link.from) !== '!') return false;
            return wikiPicture.test(state.doc.sliceString(link.from - 1, link.to));
          },
        }),
        changeLayer,
        labelFacet.of(labels),
        ...(placeholder ? [placeholderText(placeholder), EditorView.contentAttributes.of({ 'aria-label': placeholder })] : []),
        EditorView.contentAttributes.of({ spellcheck: 'false' }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !update.transactions.some((tr) => tr.annotation(remote))) {
            pending = pending.compose(update.changes);
            lastEditAt = Date.now();
            onChange?.();
          }
          if (update.state.field(changeLayer) !== update.startState.field(changeLayer)) onChanges?.(layerSummary());
          if (update.selectionSet || update.docChanged || update.focusChanged) onSelection?.();
        }),
        readOnlyCompartment.of(readOnlyExtension(readOnly)),
      ],
    }),
  });

  const text = () => view.state.doc.toString();

  const layer = () => view.state.field(changeLayer);
  const ordered = () => [...layer().hunks].sort((x, y) => x.from - y.from);
  function layerSummary() {
    const { hunks, active } = layer();
    const index = active === null ? 0 : ordered().findIndex((hunk) => hunk.id === active) + 1;
    return { count: hunks.length, index };
  }

  // The vertical band the reader can actually see the editor in: the window, cut down by the editor's own
  // scroller and by every ancestor that clips or scrolls its content (a pane below a header, a scrolling page).
  // The scroller always counts; other ancestors only when their overflow is not visible.
  const visibleBand = () => {
    let top = 0;
    let bottom = window.innerHeight;
    for (let node = view.scrollDOM; node && node !== document.documentElement; node = node.parentElement) {
      if (node !== view.scrollDOM && getComputedStyle(node).overflowY === 'visible') continue;
      const box = node.getBoundingClientRect();
      top = Math.max(top, box.top);
      bottom = Math.min(bottom, box.bottom);
    }
    return { top, bottom };
  };

  const onScreen = (pos) => {
    const box = view.coordsAtPos(pos);
    if (!box) return false;
    const band = visibleBand();
    return box.top >= band.top && box.bottom <= band.bottom;
  };

  // Brings the reader to the first new change, unless they are in the middle of typing or it is already visible.
  function revealFirst() {
    const first = ordered()[0];
    if (!first || (view.hasFocus && Date.now() - lastEditAt < 5000) || onScreen(first.from)) return;
    view.dispatch({ effects: EditorView.scrollIntoView(first.from, { y: 'center' }), annotations: [remote.of(true)] });
  }

  // Puts a change set that came from outside into the document and marks what it did.
  function dispatchRemote(changes) {
    const before = view.state.doc;
    const hunks = buildHunks(before, changes.apply(before));
    view.dispatch({
      changes,
      effects: hunks.length ? addHunks.of(hunks) : [],
      annotations: [remote.of(true), Transaction.addToHistory.of(false)],
    });
    if (hunks.length) revealFirst();
  }

  return {
    view,
    getText: text,
    focus: ({ atEnd = false } = {}) => {
      if (atEnd) view.dispatch({ selection: { anchor: view.state.doc.length }, scrollIntoView: true });
      view.focus();
    },
    hasFocus: () => view.hasFocus,
    // True while an input method is composing text (pinyin typed but not yet confirmed).
    isComposing: () => view.composing || view.compositionStarted,
    setReadOnly: (value) => view.dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtension(value)) }),
    undo: () => undo(view),
    redo: () => redo(view),
    destroy: () => view.destroy(),

    // ---- The layer of outside changes --------------------------------------------------------
    changeSummary: layerSummary,
    // Moves to the next (or previous) marked change, wrapping around, and pulses it. Returns the new summary.
    stepChange(direction = 1) {
      const list = ordered();
      if (!list.length) return layerSummary();
      const at = list.findIndex((hunk) => hunk.id === layer().active);
      const target = list[at < 0 ? (direction > 0 ? 0 : list.length - 1) : (at + direction + list.length) % list.length];
      view.dispatch({
        effects: [activateHunk.of(target.id), EditorView.scrollIntoView(target.from, { y: 'center' })],
        annotations: [remote.of(true)],
      });
      return layerSummary();
    },
    // Marks what differs between an earlier text of the note and the text shown now, without touching the text:
    // for a note that was changed while it was closed. Returns how many changes were marked.
    showChangesFrom(earlier) {
      const hunks = buildHunks(Text.of(earlier.split('\n')), view.state.doc);
      if (!hunks.length) return 0;
      view.dispatch({ effects: addHunks.of(hunks), annotations: [remote.of(true)] });
      revealFirst();
      return hunks.length;
    },
    // The reader has seen everything: remove all marks.
    dismissChanges: () => view.dispatch({ effects: dismissHunks.of(null), annotations: [remote.of(true)] }),

    // The selected text and where it is on screen, or null when nothing is selected.
    getSelection() {
      const { from, to } = view.state.selection.main;
      if (from === to) return null;
      const start = view.coordsAtPos(from);
      const end = view.coordsAtPos(to);
      if (!start || !end) return null;
      return {
        text: view.state.sliceDoc(from, to),
        rect: { top: start.top, bottom: end.bottom, left: Math.min(start.left, end.left), right: Math.max(start.right, end.right) },
      };
    },

    // ---- Keeping in step with the file -------------------------------------------------------
    isDirty: () => text() !== base,
    // Start saving: returns the text to write. Edits made while the write is in flight are kept apart.
    beginSave() {
      inFlight = pending;
      pending = ChangeSet.empty(view.state.doc.length);
      return text();
    },
    // The write finished. On success the saved text becomes the new base; on failure nothing is lost.
    finishSave(saved, ok) {
      if (ok) base = saved;
      else pending = inFlight.compose(pending);
      inFlight = null;
    },
    // The file's current text arrived from outside. 'same': nothing to do. 'applied': the document now matches
    // the file. 'merged': the file's changes went in under the user's own edits. 'conflict': both changed the
    // same lines, nothing was touched. 'busy': an input method is composing text and changing the document
    // underneath it would cancel the composition, so nothing was touched; try again after it ends.
    applyRemote(theirs) {
      if (view.composing || view.compositionStarted) return 'busy';
      const mine = text();
      if (theirs === mine) {
        base = theirs;
        pending = ChangeSet.empty(theirs.length);
        return 'same';
      }
      if (theirs === base) return 'same';
      const incoming = changesBetween(base, theirs);
      if (mine === base) {
        dispatchRemote(incoming);
        base = theirs;
        pending = ChangeSet.empty(theirs.length);
        return 'applied';
      }
      const mineLines = touchedLines(base, pending);
      for (const line of touchedLines(base, incoming)) {
        if (mineLines.has(line)) return 'conflict';
      }
      const onTop = incoming.map(pending);
      const rebased = pending.map(incoming);
      dispatchRemote(onTop);
      base = theirs;
      pending = rebased;
      return 'merged';
    },
    // After a conflict: keep the user's text and treat the file's text as the new base to save over.
    keepMine(theirs) {
      pending = changesBetween(theirs, text());
      base = theirs;
    },
    // After a conflict: drop the user's edits and show the file's text.
    takeTheirs(theirs) {
      const all = changesBetween(text(), theirs);
      dispatchRemote(all);
      base = theirs;
      pending = ChangeSet.empty(theirs.length);
    },
  };
}

// The change layer is exported so a test can check its state handling without a browser.
export { create, changeLayer, addHunks };
