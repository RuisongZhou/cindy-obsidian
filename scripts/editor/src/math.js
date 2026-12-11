import temml from 'temml';
export {
  findClosingDoubleDollar,
  findInlineCodeEnd,
  isEscaped,
  matchInlineMathAt,
  splitTableRow,
  stripCodeAndInlineMath,
  unescapeTableMath,
} from './math-scan.js';

const MAX_MATH_LENGTH = 20_000;
const MAX_CACHE_ENTRIES = 256;
const mathCache = new Map();

function renderToFragment(tex, displayMode) {
  const key = (displayMode ? 'D:' : 'I:') + tex;
  const cached = mathCache.get(key);
  if (cached) {
    // Refresh LRU recency.
    mathCache.delete(key);
    mathCache.set(key, cached);
    return cached;
  }
  let entry;
  if (tex.length > MAX_MATH_LENGTH) {
    entry = { ok: false, message: 'LaTeX expression is too long' };
  } else {
    try {
      const host = document.createElement('span');
      temml.render(tex, host, {
        displayMode,
        throwOnError: true,
        trust: false,
        strict: false,
        colorIsTextColor: true,
        maxSize: [50, 50],
        maxExpand: 1000,
      });
      const fragment = document.createDocumentFragment();
      fragment.append(...host.childNodes);
      entry = { ok: true, fragment };
    } catch (err) {
      entry = { ok: false, message: err?.message || 'Invalid LaTeX expression' };
    }
  }
  if (tex.length <= 2048) {
    if (mathCache.size >= MAX_CACHE_ENTRIES) mathCache.delete(mathCache.keys().next().value);
    mathCache.set(key, entry);
  }
  return entry;
}

export function renderMath(tex, { displayMode = false, raw } = {}) {
  const source = String(tex ?? '');
  const trimmed = source.trim();
  const wrapper = document.createElement(displayMode ? 'div' : 'span');
  wrapper.className = displayMode ? 'md-math-block' : 'md-math-inline';
  const result = renderToFragment(trimmed, displayMode);
  if (result.ok) {
    wrapper.append(result.fragment.cloneNode(true));
    return wrapper;
  }
  wrapper.classList.add('md-math-invalid');
  const code = document.createElement('code');
  code.className = 'md-math-error';
  code.title = result.message;
  code.textContent = raw ?? (displayMode ? `$$\n${trimmed}\n$$` : `$${trimmed}$`);
  wrapper.append(code);
  return wrapper;
}
