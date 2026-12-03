// The note editor: CodeMirror 6 with Obsidian-style live preview, no framework.
//
// The editing surface is @atomic-editor/editor (MIT): its inline preview, tables, wiki links, smart lists and
// theme are assembled here the same way its React wrapper does, minus React. What this file adds is the
// part a note that other programs also write to needs:
//   - it remembers what the file looked like when it was last loaded or saved (`base`) and the edits made
//     since (`pending`), so a change someone else makes to the file can be merged under the user's edits
//     instead of replacing them, and
//   - it applies such outside changes as ordinary edits that keep the cursor, scroll position and undo
//     history, and briefly highlights what changed.

import { Annotation, ChangeSet, Compartment, EditorState, Prec, StateEffect, StateField, Text, Transaction } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, drawSelection, dropCursor, highlightSpecialChars, keymap, placeholder as placeholderText } from '@codemirror/view';
import { indentOnInput, syntaxTree } from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from '@codemirror/commands';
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

// Obsidian's > [!callout] marker and #tags. Without their own nodes the marker would read as a link.
const obsidianSyntax = {
  defineNodes: ['CalloutMarker', 'Tag'],
  parseInline: [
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

// Pictures are not loaded: a picture the note's author chose could be a request the reader never agreed to.
// The inline preview hides the ![alt](url) text, so a line of text stands in for it.
class PictureNote extends WidgetType {
  constructor(label) { super(); this.label = label; }
  eq(other) { return other.label === this.label; }
  toDOM() {
    const box = document.createElement('div');
    box.className = 'cm-picture-note';
    box.textContent = '\ud83d\uddbc ' + this.label;
    return box;
  }
}
const pictureNotes = StateField.define({
  create: (state) => buildPictureNotes(state),
  update: (value, tr) => (tr.docChanged || syntaxTree(tr.state) !== syntaxTree(tr.startState) ? buildPictureNotes(tr.state) : value),
  provide: (field) => EditorView.decorations.from(field),
});
function buildPictureNotes(state) {
  const widgets = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === 'Table') return false;
      if (node.name !== 'Image') return;
      const text = state.sliceDoc(node.from, node.to);
      const alt = /^!\[([^\]]*)\]/.exec(text)?.[1].trim();
      const url = /\(([^)\s]+)/.exec(text)?.[1] ?? '';
      widgets.push(Decoration.widget({ widget: new PictureNote(alt || decodeURIComponent(url.split('/').pop().split('?')[0]) || 'image'), block: true, side: 1 }).range(state.doc.lineAt(node.to).to));
    },
  });
  return Decoration.set(widgets, true);
}

const remote = Annotation.define();
const flashEffect = StateEffect.define();
const flashField = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    value = value.map(tr.changes);
    for (const effect of tr.effects) {
      if (!effect.is(flashEffect)) continue;
      value = effect.value.length
        ? Decoration.set(effect.value.map(({ from, to }) => Decoration.mark({ class: 'cm-remote-flash' }).range(from, to)), true)
        : Decoration.none;
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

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
    wiki = {},
    placeholder,
  } = options;

  const readOnlyCompartment = new Compartment();
  let base = doc;
  let pending = ChangeSet.empty(doc.length);
  let inFlight = null;
  let flashTimer = 0;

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
        markdown({ base: markdownLanguage, extensions: [frontmatterSyntax, obsidianSyntax, highlightMarkdown] }),
        frontmatterLook,
        obsidianLook,
        pictureNotes,
        markdownLanguage.data.of({ closeBrackets: { brackets: ['(', '[', '{', "'", '"', '*', '_', '`'] } }),
        atomicMarkdownSyntax,
        atomicEditorTheme,
        Prec.high(keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { onSave?.(); return true; } }])),
        keymap.of([...closeBracketsKeymap, ...historyKeymap, ...markdownKeymap, indentWithTab, ...defaultKeymap]),
        tables({ onLinkClick }),
        inlinePreview({ onLinkClick }),
        wikiLinks(wiki),
        flashField,
        ...(placeholder ? [placeholderText(placeholder), EditorView.contentAttributes.of({ 'aria-label': placeholder })] : []),
        EditorView.contentAttributes.of({ spellcheck: 'false' }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !update.transactions.some((tr) => tr.annotation(remote))) {
            pending = pending.compose(update.changes);
            onChange?.();
          }
          if (update.selectionSet || update.docChanged || update.focusChanged) onSelection?.();
        }),
        readOnlyCompartment.of(readOnlyExtension(readOnly)),
      ],
    }),
  });

  const text = () => view.state.doc.toString();

  function flash(changes) {
    const ranges = [];
    changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
      if (toB > fromB) ranges.push({ from: fromB, to: toB });
    });
    if (!ranges.length) return;
    view.dispatch({ effects: flashEffect.of(ranges), annotations: [remote.of(true), Transaction.addToHistory.of(false)] });
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      if (view.dom.isConnected) view.dispatch({ effects: flashEffect.of([]), annotations: [remote.of(true), Transaction.addToHistory.of(false)] });
    }, 2200);
  }

  function dispatchRemote(changes) {
    view.dispatch({ changes, annotations: [remote.of(true), Transaction.addToHistory.of(false)] });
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
    destroy: () => {
      clearTimeout(flashTimer);
      view.destroy();
    },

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
        flash(incoming);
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
      flash(onTop);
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
      flash(all);
    },
  };
}

export { create };
