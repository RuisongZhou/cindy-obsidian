import { StateEffect, StateField } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import { findClosingDoubleDollar, renderMath } from './math.js';
import { containerStepsFromAncestors as collectAncestorSteps, mathSyntax, stripContainerSteps } from './math-syntax.js';

export { mathSyntax };

function containerStepsFromAncestors(state, node) {
  return collectAncestorSteps((pos) => state.doc.lineAt(pos), node);
}

export function isPosInMath(state, pos) {
  let node = syntaxTree(state).resolveInner(pos, 1);
  while (node) {
    if (node.name === 'MathBlock' || node.name === 'InlineMath') return true;
    node = node.parent;
  }
  return false;
}

class BlockMathWidget extends WidgetType {
  constructor(block, readOnly, livePreview) {
    super();
    this.block = block;
    this.readOnly = readOnly;
    this.livePreview = livePreview;
  }

  eq(other) {
    return this.block.tex === other.block.tex &&
      this.block.raw === other.block.raw &&
      this.block.cursor === other.block.cursor &&
      this.block.quoted === other.block.quoted &&
      this.readOnly === other.readOnly &&
      this.livePreview === other.livePreview;
  }

  toDOM(view) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-math-block' +
      (this.block.quoted ? ' cm-math-quoted' : '') +
      (this.livePreview ? ' cm-math-live-preview' : '');
    wrap.setAttribute('contenteditable', 'false');
    wrap.append(renderMath(this.block.tex, { displayMode: true, raw: this.block.raw }));
    if (!this.readOnly && !this.livePreview) {
      wrap.addEventListener('mousedown', (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        view.focus();
        view.dispatch({ selection: { anchor: this.block.cursor }, scrollIntoView: true });
      });
    }
    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

class InlineMathWidget extends WidgetType {
  constructor(item, readOnly) {
    super();
    this.item = item;
    this.readOnly = readOnly;
  }

  eq(other) {
    return this.item.tex === other.item.tex &&
      this.item.display === other.item.display &&
      this.item.raw === other.item.raw &&
      this.item.cursor === other.item.cursor &&
      this.readOnly === other.readOnly;
  }

  toDOM(view) {
    const wrap = document.createElement('span');
    wrap.className = 'cm-math-inline' + (this.item.display ? ' cm-math-inline-display' : '');
    wrap.setAttribute('contenteditable', 'false');
    wrap.append(renderMath(this.item.tex, { displayMode: this.item.display, raw: this.item.raw }));
    if (!this.readOnly) {
      wrap.addEventListener('mousedown', (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        view.focus();
        view.dispatch({ selection: { anchor: this.item.cursor }, scrollIntoView: true });
      });
    }
    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

function extractMathBlock(state, node) {
  const firstLine = state.doc.lineAt(node.from);
  const lastLine = state.doc.lineAt(node.to);
  const raw = state.sliceDoc(node.from, node.to);
  const steps = containerStepsFromAncestors(state, node);
  const hasQuote = steps.some((s) => s.kind === 'quote');
  const inList = steps.some((s) => s.kind === 'indent');

  let tex;
  let cursor;
  if (firstLine.number === lastLine.number) {
    const afterOpen = raw.slice(2);
    const close = findClosingDoubleDollar(afterOpen);
    tex = close >= 0 ? afterOpen.slice(0, close).trim() : afterOpen.trim();
    cursor = node.from + 2;
  } else {
    const parts = [];
    const firstBody = firstLine.text.slice(node.from - firstLine.from + 2);
    if (firstBody.trim()) parts.push(firstBody);
    for (let n = firstLine.number + 1; n < lastLine.number; n++) {
      const text = state.doc.line(n).text;
      parts.push(steps.length > 0 ? (stripContainerSteps(text, steps) ?? text) : text);
    }
    const lastRaw = steps.length > 0 ? (stripContainerSteps(lastLine.text, steps) ?? lastLine.text) : lastLine.text;
    const close = findClosingDoubleDollar(lastRaw);
    const lastBefore = close >= 0 ? lastRaw.slice(0, close) : lastRaw;
    if (lastBefore.trim()) parts.push(lastBefore);
    tex = parts.join('\n').trim();
    cursor = firstBody.trim() ? node.from + 2 : state.doc.line(firstLine.number + 1).from;
  }

  return {
    from: inList ? node.from : firstLine.from,
    to: lastLine.to,
    firstLine: firstLine.number,
    lastLine: lastLine.number,
    cursor,
    quoted: hasQuote && !inList,
    tex,
    raw,
  };
}

function findMathNodes(state) {
  const blocks = [];
  const inlines = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === 'Table') return false;
      if (node.name === 'MathBlock') {
        blocks.push(extractMathBlock(state, node.node));
        return false;
      }
      if (node.name === 'InlineMath') {
        const raw = state.sliceDoc(node.from, node.to);
        const display = raw.startsWith('$$') && raw.endsWith('$$') && raw.length >= 4;
        const delim = display ? 2 : 1;
        inlines.push({
          from: node.from,
          to: node.to,
          cursor: node.from + delim,
          display,
          tex: raw.slice(delim, raw.length - delim).trim(),
          raw,
        });
        return false;
      }
    },
  });
  return { blocks, inlines };
}

function overlapsSelection(state, from, to) {
  return state.selection.ranges.some((range) => range.from <= to && range.to >= from);
}

export function mathEditor() {
  const focusChanged = StateEffect.define();
  const buildDecorations = (state, { blocks, inlines }, focused) => {
    const ranges = [];
    const interactive = focused && !state.readOnly;
    for (const block of blocks) {
      if (interactive && overlapsSelection(state, block.from, block.to)) {
        for (let n = block.firstLine; n <= block.lastLine; n++) {
          ranges.push(Decoration.line({ class: 'cm-math-block-source' }).range(state.doc.line(n).from));
        }
        ranges.push(Decoration.widget({
          block: true,
          side: 1,
          widget: new BlockMathWidget(block, true, true),
        }).range(block.to));
      } else {
        ranges.push(Decoration.replace({
          block: true,
          widget: new BlockMathWidget(block, state.readOnly, false),
        }).range(block.from, block.to));
      }
    }
    for (const item of inlines) {
      if (interactive && overlapsSelection(state, item.from, item.to)) {
        ranges.push(Decoration.mark({ class: 'cm-math-inline-source' }).range(item.from, item.to));
      } else {
        ranges.push(Decoration.replace({
          widget: new InlineMathWidget(item, state.readOnly),
        }).range(item.from, item.to));
      }
    }
    return Decoration.set(ranges, true);
  };

  const field = StateField.define({
    create(state) {
      const nodes = findMathNodes(state);
      return { nodes, focused: false, decorations: buildDecorations(state, nodes, false) };
    },
    update(previous, tr) {
      const focus = tr.effects.find((effect) => effect.is(focusChanged));
      const focused = focus?.value ?? previous.focused;
      const syntaxChanged = tr.docChanged || syntaxTree(tr.state) !== syntaxTree(tr.startState);
      const nodes = syntaxChanged ? findMathNodes(tr.state) : previous.nodes;
      if (!syntaxChanged && !focus && !tr.selection && tr.state.readOnly === tr.startState.readOnly) return previous;
      return { nodes, focused, decorations: buildDecorations(tr.state, nodes, focused) };
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
  });

  return [field, EditorView.focusChangeEffect.of((_, focused) => focusChanged.of(focused))];
}
