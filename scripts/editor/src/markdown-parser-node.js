// Bundled to ../../obsidian-vault/node/lib/markdown-parser.cjs by scripts/editor/build.mjs.
// Uses the exact same @lezer/markdown + GFM + mathSyntax configuration as the live editor.
import { GFM, parser as baseMarkdownParser } from '@lezer/markdown';
import { mathSyntax } from './math-syntax.js';
import { stripCodeAndInlineMath } from './math-scan.js';

const markdownParser = baseMarkdownParser.configure([GFM, mathSyntax]);

export function parseMarkdownTree(body) {
  return markdownParser.parse(body);
}

export { stripCodeAndInlineMath };
