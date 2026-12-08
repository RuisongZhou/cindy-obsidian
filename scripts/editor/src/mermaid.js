const previews = new WeakMap();
const cache = new Map();
const maxTextSize = 50_000;
let nextId = 0;
let theme = 'light';
let configuredTheme;
let renderer;
let queue = Promise.resolve();

export function isMermaidFence(info) {
  return /^mermaid(?:\s|$)/i.test(info.trim());
}

async function renderImage(source, colorScheme) {
  const key = colorScheme + '\n' + source;
  if (cache.has(key)) return cache.get(key);
  // Mermaid otherwise returns an error graphic for an oversized diagram.
  if (source.length > maxTextSize) throw new Error('Mermaid source is too large');
  renderer ??= import('@mermaid-js/tiny').then(({ default: mermaid }) => mermaid);
  const mermaid = await renderer;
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

  const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
  if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') {
    throw new Error('Mermaid did not return a valid SVG');
  }
  const [, , width, height] = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  const image = {
    // Use the browser's SVG image mode. Diagram markup and links never become
    // interactive elements of the workbench document.
    src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg),
    width,
    height,
    title: root.querySelector('title')?.textContent,
  };
  if (image.src.length < 256_000) {
    if (cache.size >= 24) cache.delete(cache.keys().next().value);
    cache.set(key, image);
  }
  return image;
}

export function setMermaidTheme(colorScheme) {
  if (theme === colorScheme) return;
  theme = colorScheme;
  for (const preview of document.querySelectorAll('.mermaid-preview')) previews.get(preview)?.();
}

export function createMermaidPreview(source, fallback, {
  label = 'Mermaid diagram',
  error = 'Could not render the Mermaid diagram. Showing its source.',
  editLabel = 'Edit source',
  onEdit,
  resizeHandle,
} = {}) {
  const wrap = document.createElement('div');
  wrap.className = 'mermaid-preview';
  const body = document.createElement('div');
  body.className = 'mermaid-body';
  fallback.replaceWith(wrap);
  body.append(fallback);
  wrap.append(body);
  const frame = document.createElement('span');
  frame.className = 'note-image mermaid-image';
  let displayedImage;
  let displayWidth;
  const resize = resizeHandle?.(frame, () => displayedImage, () => Boolean(displayedImage?.isConnected), (width) => {
    displayWidth = width;
    displayedImage.width = width;
  }, { maxWidth: () => body.clientWidth });
  if (resize) {
    resize.hidden = false;
    frame.append(resize);
  }
  if (onEdit) {
    const button = document.createElement('button');
    button.className = 'btn-ghost small mermaid-edit';
    button.type = 'button';
    button.textContent = editLabel;
    button.addEventListener('click', onEdit);
    wrap.append(button);
  }

  let request = 0;
  const refresh = () => {
    const id = ++request;
    const colorScheme = theme;
    const active = () => id === request && wrap.isConnected;
    queue = queue.then(async () => {
      if (!active()) return;
      try {
        const { src, width, height, title } = await renderImage(source, colorScheme);
        if (!active()) return;
        const image = new Image();
        image.alt = title || label;
        if (width > 0 && height > 0) {
          image.width = Math.ceil(width);
          image.height = Math.ceil(height);
        }
        image.src = src;
        await image.decode();
        if (!active()) return;
        if (displayWidth) image.width = displayWidth;
        displayedImage?.remove();
        displayedImage = image;
        frame.prepend(image);
        if (!frame.isConnected) body.replaceChildren(frame);
      } catch {
        if (!active()) return;
        const notice = document.createElement('div');
        notice.className = 'mermaid-error';
        notice.textContent = error;
        body.replaceChildren(notice, fallback);
      }
    });
  };
  previews.set(wrap, refresh);
  refresh();
  return wrap;
}
