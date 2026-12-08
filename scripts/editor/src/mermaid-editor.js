import { StateEffect, StateField } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import { createMermaidPreview, isMermaidFence } from './mermaid.js';

class MermaidWidget extends WidgetType {
  constructor(block, labels, readOnly) {
    super();
    this.block = block;
    this.labels = labels;
    this.readOnly = readOnly;
  }

  eq(other) {
    return this.block.source === other.block.source && this.block.cursor === other.block.cursor &&
      this.readOnly === other.readOnly;
  }

  toDOM(view) {
    const { source, cursor } = this.block;
    const fallback = document.createElement('pre');
    fallback.dataset.lang = 'mermaid';
    const code = document.createElement('code');
    code.textContent = source;
    fallback.append(code);
    const preview = createMermaidPreview(source, fallback, {
      ...this.labels,
      onEdit: this.readOnly ? undefined : () => {
        view.focus();
        view.dispatch({ selection: { anchor: cursor }, scrollIntoView: true });
      },
    });
    preview.setAttribute('contenteditable', 'false');
    return preview;
  }
}

function findBlocks(state) {
  const blocks = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== 'FencedCode') return;
      const fence = node.node;
      const info = fence.getChild('CodeInfo');
      if (!info || !isMermaidFence(state.sliceDoc(info.from, info.to))) return false;
      const body = fence.getChildren('CodeText');
      blocks.push({
        from: state.doc.lineAt(fence.from).from,
        to: state.doc.lineAt(fence.to).to,
        cursor: body[0]?.from ?? info.to,
        // Lezer has already stripped leading list indentation and quote markers.
        source: body.map(({ from, to }) => state.sliceDoc(from, to)).join(''),
      });
      return false;
    },
  });
  return blocks;
}

export function mermaidEditor(labels) {
  const focusChanged = StateEffect.define();
  const decorations = (state, blocks, focused) => Decoration.set(blocks.flatMap((block) => {
    const { from, to } = block;
    if (focused && !state.readOnly && state.selection.ranges.some((range) => range.from <= to && range.to >= from)) return [];
    return Decoration.replace({ block: true, widget: new MermaidWidget(block, labels, state.readOnly) }).range(from, to);
  }));
  const field = StateField.define({
    create(state) {
      const blocks = findBlocks(state);
      return { blocks, focused: false, decorations: decorations(state, blocks, false) };
    },
    update(previous, tr) {
      const focus = tr.effects.find((effect) => effect.is(focusChanged));
      const focused = focus?.value ?? previous.focused;
      const syntaxChanged = tr.docChanged || syntaxTree(tr.state) !== syntaxTree(tr.startState);
      const blocks = syntaxChanged ? findBlocks(tr.state) : previous.blocks;
      if (!syntaxChanged && !focus && !tr.selection && tr.state.readOnly === tr.startState.readOnly) return previous;
      return { blocks, focused, decorations: decorations(tr.state, blocks, focused) };
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
  });
  return [field, EditorView.focusChangeEffect.of((_, focused) => focusChanged.of(focused))];
}
