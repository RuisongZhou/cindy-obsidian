const previews = new WeakMap();
const cache = new Map();
const maxTextSize = 50_000;
const defaultLabels = {
  label: 'Mermaid diagram',
  error: 'Could not render the Mermaid diagram. Showing its source.',
  unavailable: 'Mermaid diagram preview is available in the sidebar workbench. Showing its source.',
  editLabel: 'Edit source',
  resizeTitle: 'Drag to resize diagram',
  resizeLabel: 'Resize diagram with the left and right arrow keys',
};
let currentLabels = { ...defaultLabels };
let nextId = 0;
let theme = 'light';
let configuredTheme;
let mermaidLoader = null;
let loaderGeneration = 0;
let renderer;
let resolvedRenderer = null;
let generationRetried = false;
let queue = Promise.resolve();
const generationCancelListeners = new Set();

class MermaidLoadError extends Error {}
class MermaidStaleError extends Error {}

function allPreviews() {
  return [...document.querySelectorAll('.mermaid-preview')];
}

export function setMermaidLabels(next = {}) {
  for (const key of Object.keys(defaultLabels)) {
    if (typeof next[key] === 'string') currentLabels[key] = next[key];
  }
  for (const preview of allPreviews()) previews.get(preview)?.updateLabels();
}

export function setMermaidLoader(loader) {
  loaderGeneration++;
  for (const cancel of generationCancelListeners) cancel();
  generationCancelListeners.clear();
  mermaidLoader = typeof loader === 'function' ? loader : null;
  renderer = undefined;
  resolvedRenderer = null;
  generationRetried = false;
  configuredTheme = undefined;
  cache.clear();
  for (const preview of allPreviews()) previews.get(preview)?.refresh();
}

export function isMermaidFence(info) {
  return /^mermaid(?:\s|$)/i.test(info.trim());
}

function retryLoadFailedPreviews(generation) {
  if (generation !== loaderGeneration) return;
  for (const preview of allPreviews()) {
    const entry = previews.get(preview);
    if (entry?.loadFailed) entry.refresh();
  }
}

async function loadMermaidRenderer(generation) {
  if (generation !== loaderGeneration) throw new MermaidStaleError();
  if (resolvedRenderer) return resolvedRenderer;
  const loader = mermaidLoader;
  if (!loader) throw new MermaidLoadError('Mermaid renderer is unavailable');
  let startedLoader = false;
  if (!renderer) {
    startedLoader = true;
    const invokeOnce = async () => {
      let mod;
      try {
        mod = await loader();
      } catch (err) {
        throw new MermaidLoadError(err?.message || 'Mermaid renderer failed to load');
      }
      if (generation !== loaderGeneration) throw new MermaidStaleError();
      if (!mod || typeof mod.render !== 'function' || typeof mod.initialize !== 'function') {
        throw new MermaidLoadError('Mermaid renderer is unavailable');
      }
      return mod;
    };
    const loading = (async () => {
      try {
        const mod = await invokeOnce();
        if (generation === loaderGeneration) {
          resolvedRenderer = mod;
          generationRetried = false;
        }
        return mod;
      } catch (err) {
        if (err instanceof MermaidStaleError || generation !== loaderGeneration) throw new MermaidStaleError();
        if (err instanceof MermaidLoadError && !generationRetried) {
          generationRetried = true;
          try {
            const mod = await invokeOnce();
            if (generation === loaderGeneration) {
              resolvedRenderer = mod;
              generationRetried = false;
            }
            return mod;
          } catch (retryErr) {
            if (renderer === loading) renderer = undefined;
            throw retryErr;
          }
        }
        if (renderer === loading) renderer = undefined;
        throw err;
      }
    })();
    renderer = loading;
  }
  const activeRenderer = renderer;
  let cancel;
  const stale = new Promise((_, reject) => {
    cancel = () => reject(new MermaidStaleError());
    generationCancelListeners.add(cancel);
  });
  let mermaid;
  try {
    mermaid = await Promise.race([activeRenderer, stale]);
  } finally {
    generationCancelListeners.delete(cancel);
  }
  if (generation !== loaderGeneration) throw new MermaidStaleError();
  if (startedLoader) queueMicrotask(() => retryLoadFailedPreviews(generation));
  return mermaid;
}

async function renderImage(mermaid, source, colorScheme, generation) {
  if (generation !== loaderGeneration) throw new MermaidStaleError();
  const key = colorScheme + '\n' + source;
  if (cache.has(key)) return cache.get(key);
  if (configuredTheme !== colorScheme) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      maxTextSize,
      theme: colorScheme === 'dark' ? 'dark' : 'default',
      secure: ['securityLevel', 'startOnLoad', 'suppressErrorRendering', 'maxTextSize', 'maxEdges',
        'dompurifyConfig', 'themeCSS', 'fontFamily', 'altFontFamily'],
    });
    configuredTheme = colorScheme;
  }

  // Layout needs a live element to measure text. Keep it offscreen and remove it
  // even if Mermaid throws partway through rendering.
  const stage = document.createElement('div');
  stage.className = 'mermaid-stage';
  stage.setAttribute('aria-hidden', 'true');
  document.body.append(stage);
  let svg;
  try {
    ({ svg } = await mermaid.render('obsidian-mermaid-' + ++nextId, source, stage));
  } finally {
    stage.remove();
  }
  if (generation !== loaderGeneration) throw new MermaidStaleError();

  // Strict mode returns HTML text, where labels may hold an unclosed <br> or a named entity such as &nbsp;.
  // An SVG image has to be well-formed XML, so read it as HTML in an inert document and write it back as XML.
  const root = new DOMParser().parseFromString(svg, 'text/html').body.firstElementChild;
  if (root?.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') {
    throw new Error('Mermaid did not return a valid SVG');
  }
  const [, , width, height] = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  const image = {
    // Use the browser's SVG image mode. Diagram markup and links never become
    // interactive elements of the workbench document.
    src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(root)),
    width,
    height,
    title: root.querySelector('title')?.textContent,
  };
  if (generation === loaderGeneration && image.src.length < 256_000) {
    if (cache.size >= 24) cache.delete(cache.keys().next().value);
    cache.set(key, image);
  }
  return image;
}

export function setMermaidTheme(colorScheme) {
  if (theme === colorScheme) return;
  theme = colorScheme;
  for (const preview of allPreviews()) previews.get(preview)?.refresh();
}

export function createMermaidPreview(source, fallback, {
  label,
  error,
  unavailable,
  editLabel,
  resizeTitle,
  resizeLabel,
  onEdit,
  resizeHandle,
} = {}) {
  const textFor = (key, override) => override ?? currentLabels[key];
  const wrap = document.createElement('div');
  wrap.className = 'mermaid-preview';
  const body = document.createElement('div');
  body.className = 'mermaid-body';
  fallback.replaceWith(wrap);
  body.append(fallback);
  wrap.append(body);

  let editButton = null;
  if (onEdit) {
    editButton = document.createElement('button');
    editButton.className = 'btn-ghost small mermaid-edit';
    editButton.type = 'button';
    editButton.textContent = textFor('editLabel', editLabel);
    editButton.addEventListener('click', onEdit);
    wrap.append(editButton);
  }

  const frame = document.createElement('span');
  frame.className = 'note-image mermaid-image';
  let displayedImage;
  let displayedTitle = '';
  let displayWidth;
  let noticeEl = null;
  let noticeKind = '';
  const resize = resizeHandle?.(frame, () => displayedImage, () => Boolean(displayedImage?.isConnected), (width) => {
    displayWidth = width;
    displayedImage.width = width;
  }, {
    maxWidth: () => body.clientWidth,
    title: textFor('resizeTitle', resizeTitle),
    label: textFor('resizeLabel', resizeLabel),
  });
  if (resize) {
    resize.hidden = false;
    frame.append(resize);
  }

  const showNotice = (kind) => {
    noticeKind = kind;
    noticeEl = document.createElement('div');
    noticeEl.className = kind === 'unavailable' ? 'mermaid-notice' : 'mermaid-error';
    noticeEl.textContent = textFor(kind === 'unavailable' ? 'unavailable' : 'error', kind === 'unavailable' ? unavailable : error);
    body.replaceChildren(noticeEl, fallback);
  };

  const updateLabels = () => {
    if (editButton) editButton.textContent = textFor('editLabel', editLabel);
    if (displayedImage) displayedImage.alt = displayedTitle || textFor('label', label);
    if (noticeEl && noticeKind) {
      noticeEl.textContent = textFor(noticeKind === 'unavailable' ? 'unavailable' : 'error', noticeKind === 'unavailable' ? unavailable : error);
    }
    if (resize) {
      resize.title = textFor('resizeTitle', resizeTitle);
      resize.setAttribute('aria-label', textFor('resizeLabel', resizeLabel));
    }
  };

  let request = 0;
  const entry = {
    loadFailed: false,
    updateLabels,
    refresh: () => {
      const id = ++request;
      const colorScheme = theme;
      const generation = loaderGeneration;
      const active = () => id === request && generation === loaderGeneration && wrap.isConnected;
      if (!mermaidLoader) {
        entry.loadFailed = false;
        showNotice('unavailable');
        return;
      }
      void (async () => {
        // Wait a microtask so widgets returned from CM6 toDOM() are mounted before checking isConnected.
        await Promise.resolve();
        if (!active()) return;
        try {
          // Mermaid otherwise returns an error graphic for an oversized diagram.
          if (source.length > maxTextSize) throw new Error('Mermaid source is too large');
          const key = colorScheme + '\n' + source;
          let rendered = cache.get(key);
          if (!rendered) {
            // Load the renderer outside the shared render queue so a stalled loader
            // cannot block a replacement generation from taking over.
            const mermaid = await loadMermaidRenderer(generation);
            if (!active()) return;
            const task = queue.then(() => (active() ? renderImage(mermaid, source, colorScheme, generation) : null));
            queue = task.catch(() => {});
            rendered = await task;
          }
          if (!rendered || !active()) return;
          const { src, width, height, title } = rendered;
          const image = new Image();
          if (width > 0 && height > 0) {
            image.width = Math.ceil(width);
            image.height = Math.ceil(height);
          }
          image.src = src;
          await image.decode();
          if (!active()) return;
          entry.loadFailed = false;
          noticeEl = null;
          noticeKind = '';
          displayedTitle = title || '';
          image.alt = displayedTitle || textFor('label', label);
          if (displayWidth) image.width = displayWidth;
          displayedImage?.remove();
          displayedImage = image;
          frame.prepend(image);
          if (!frame.isConnected) body.replaceChildren(frame);
        } catch (err) {
          if (err instanceof MermaidStaleError || !active()) return;
          entry.loadFailed = err instanceof MermaidLoadError;
          showNotice('error');
        }
      })();
    },
  };
  previews.set(wrap, entry);
  entry.refresh();
  return wrap;
}
