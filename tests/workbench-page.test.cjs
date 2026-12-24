// Runs the real workbench page in headless Chrome against the real worker, to check what the reader sees
// when a note was changed by Cindy or a partner. Skipped when no Chrome is installed (set CHROME_BIN to point at one).
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const { test } = require('node:test');

const ui = path.join(__dirname, '../obsidian-vault/ui');
const worker = path.join(__dirname, '../obsidian-vault/node/worker.cjs');

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return candidates.find((file) => file && existsSync(file));
}

// The page normally talks to the plugin through a same-origin channel. Here it talks to this test server,
// which hands every tool call to the real worker and remembers it.
const buildLocalTransport = (mermaidBody = 'return ProductionLocalWorkbench.prototype.loadMermaid.call(this);') => `
import { LocalWorkbench as ProductionLocalWorkbench } from './local-transport-prod.js';
export class LocalWorkbench {
  supportsExternalImages = true;
  loadMermaid() { ${mermaidBody} }
  #context = { locale: 'en' };
  async connect() {
    const status = await this.#call('vault_status', {});
    // Like the host, hand over the opening result as soon as the page has connected.
    this.ontoolresult?.({ structuredContent: { status: status.structuredContent, initialNote: { path: 'Plan.md' } } });
  }
  constructor() {
    window.__setHostTheme = (theme) => {
      this.#context = { ...this.#context, theme };
      this.onhostcontextchanged?.();
    };
    window.__setHostLocale = (locale) => {
      this.#context = { ...this.#context, locale };
      this.onhostcontextchanged?.();
    };
    // The test reads the page from here instead of waiting on the browser's own clock.
    setInterval(() => fetch('/dom', { method: 'POST', body: document.documentElement.outerHTML }), 150);
  }
  getHostContext() { return this.#context; }
  async #call(tool, args) {
    const reply = await fetch('/rpc', { method: 'POST', body: JSON.stringify({ tool, args }) });
    const { result, error } = await reply.json();
    return error ? { isError: true, structuredContent: { ok: false, ...error } } : { structuredContent: result };
  }
  callServerTool({ name, arguments: args }) { return this.#call(name, args); }
  async openLink() {}
  async storePendingWrite() {}
  readPendingWrite() { return null; }
}
`;

const mockExtApps = `
export class App {
  #context = { locale: 'en' };
  constructor() {
    window.__setHostLocale = (locale) => {
      this.#context = { ...this.#context, locale };
      this.onhostcontextchanged?.();
    };
    setInterval(() => fetch('/dom', { method: 'POST', body: document.documentElement.outerHTML }), 150);
  }
  async connect() {
    const status = await this.#call('vault_status', {});
    this.ontoolresult?.({ structuredContent: { status: status.structuredContent, initialNote: { path: 'Plan.md' } } });
  }
  getHostContext() { return this.#context; }
  async #call(tool, args) {
    const reply = await fetch('/rpc', { method: 'POST', body: JSON.stringify({ tool, args }) });
    const { result, error } = await reply.json();
    return error ? { isError: true, structuredContent: { ok: false, ...error } } : { structuredContent: result };
  }
  callServerTool({ name, arguments: args }) { return this.#call(name, args); }
  async openLink() {}
}
`;

async function openInChrome(t, chrome, prepare, pageScript = '', workerPreload = '', { mode = 'local', mermaidBody } = {}) {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-page-'));
  let browser = null;
  let closed = null;
  let server = null;
  let child = null;
  let exited = null;
  // Shut down Chrome, HTTP server, and worker in reverse order before deleting the fixture directory.
  t.after(async () => {
    try {
      if (browser && browser.exitCode === null && browser.signalCode === null) {
        browser.kill();
        await closed;
      }
    } finally {
      try {
        if (server) await new Promise((resolve) => server.close(resolve));
      } finally {
        try {
          if (child && child.exitCode === null && child.signalCode === null) {
            child.stdin.end();
            await exited;
          }
        } finally {
          await fs.rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }
    }
  });
  const vault = path.join(fixture, 'vault');
  await fs.mkdir(vault);
  await fs.writeFile(path.join(vault, 'Plan.md'), '# 计划\n\n第一段\n');
  const home = path.join(fixture, 'home');
  await fs.mkdir(home);

  const nodeOptions = [];
  if (workerPreload) {
    const preloadPath = path.join(fixture, 'preload.cjs');
    await fs.writeFile(preloadPath, workerPreload);
    nodeOptions.push('--require', preloadPath);
  }
  child = spawn(process.execPath, [...nodeOptions, worker], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_STATE_HOME: home },
  });
  exited = once(child, 'exit');
  const replies = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const response = JSON.parse(line);
    replies.get(response.id)?.(response);
    replies.delete(response.id);
  });
  let next = 0;
  const calls = [];
  const requests = [];
  let dom = '';
  async function rpc(method, params = {}) {
    const id = ++next;
    const response = await new Promise((resolve) => {
      replies.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: { settings: { custom_vaults: [vault], daily_folder: 'Journal' }, ...params } }) + '\n');
    });
    if (response.error) throw Object.assign(new Error(response.error.message), { errorCode: response.error.data?.errorCode });
    return response.result;
  }
  const afterCall = await prepare({ vault, rpc });

  server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://x');
    try {
      if (url.pathname === '/rpc') {
        let body = '';
        for await (const chunk of request) body += chunk;
        const { tool, args } = JSON.parse(body);
        calls.push(tool);
        const reply = await rpc(tool, { vault, ...args }).then((result) => ({ result }), (error) => ({
          error: { message: error.message, errorCode: error.errorCode },
        }));
        await afterCall?.(tool, args, reply);
        response.setHeader('content-type', 'application/json').end(JSON.stringify(reply));
      } else if (url.pathname === '/dom') {
        dom = '';
        for await (const chunk of request) dom += chunk;
        response.end();
      } else if (url.pathname === '/ui/local-transport.js') {
        requests.push(url.pathname);
        response.setHeader('content-type', 'text/javascript').end(buildLocalTransport(mermaidBody) + '\n' + pageScript);
      } else if (url.pathname === '/ui/local-transport-prod.js') {
        requests.push(url.pathname);
        const file = await fs.readFile(path.join(ui, 'local-transport.js'));
        response.setHeader('content-type', 'text/javascript').end(file);
      } else if (url.pathname === '/ui/mock-ext-apps.js') {
        requests.push(url.pathname);
        response.setHeader('content-type', 'text/javascript').end(mockExtApps);
      } else if (url.pathname === '/ui/test-probe.js') {
        requests.push(url.pathname);
        response.setHeader('content-type', 'text/javascript').end(pageScript);
      } else if (url.pathname === '/ui/page.html') {
        requests.push(url.pathname);
        let html = await fs.readFile(path.join(ui, 'page.html'), 'utf8');
        const importMap = '<script type="importmap">{"imports":{"@modelcontextprotocol/ext-apps":"/ui/mock-ext-apps.js"}}</script>\n';
        html = html.replace('<head>\n', '<head>\n' + importMap);
        if (pageScript) html = html.replace('</body>', '<script type="module" src="/ui/test-probe.js"></script>\n</body>');
        response.setHeader('content-type', 'text/html').end(html);
      } else if (['/ui/local-bootstrap.js', '/ui/local-workbench.js', '/ui/local-workbench.html', '/ui/mermaid-vendor.js'].includes(url.pathname)) {
        requests.push(url.pathname);
        const file = await fs.readFile(path.join(ui, path.basename(url.pathname)));
        if (url.pathname.endsWith('.html')) {
          response.setHeader('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' data: blob:");
        }
        response.setHeader('content-type', url.pathname.endsWith('.js') ? 'text/javascript' : 'text/html').end(file);
      } else {
        response.statusCode = 404;
        response.end();
      }
    } catch (error) {
      response.statusCode = 500;
      response.end(String(error));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const entryUrl = mode === 'mcp' ? '/ui/page.html' : '/ui/local-workbench.html';
  browser = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--user-data-dir=' + path.join(fixture, 'chrome'),
    `http://127.0.0.1:${server.address().port}${entryUrl}`,
  ], { stdio: 'ignore' });
  closed = once(browser, 'exit');

  // Wait until the page has asked for the changes, then give it a moment to draw them.
  const deadline = Date.now() + 30000;
  while (!calls.includes('read_note_changes') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise((resolve) => setTimeout(resolve, 800));
  const pill = /<div[^>]*id="change-pill"[^>]*>/.exec(dom)?.[0] ?? '';
  return {
    calls,
    requests,
    shown: Boolean(pill) && !/class="[^"]*\bhidden\b/.test(pill),
    label: /id="change-pill-label"[^>]*>([^<]*)</.exec(dom)?.[1] ?? '',
    get dom() { return dom; },
    async waitFor(pattern, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      while (!pattern.test(dom) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(pattern.test(dom), 'Browser did not report ' + pattern);
    },
  };
}

const chrome = findChrome();
const partner = { kind: 'partner', id: 'bot-1', name: 'Helper' };

test('a cold index does not delay the editor and metadata arrives afterwards', { skip: !chrome && 'no Chrome found' }, async (t) => {
  let openedWithoutMetadata = false;
  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), '# Plan\n\nBody before links. [[Other]]');
    return async (tool, _args, reply) => {
      if (tool === 'vault_status') {
        // This write invalidates the index built by the initial status request.
        await rpc('write_note', { path: 'Other.md', mode: 'create', content: '[[Plan]]' });
      } else if (tool === 'open_note_editor') {
        openedWithoutMetadata = reply.result?.metadataPending === true;
      } else if (tool === 'read_note') {
        await new Promise((resolve) => setTimeout(resolve, 650));
      }
    };
  }, `
    const timer = setInterval(() => {
      const links = document.querySelector('#prev-links').textContent;
      if (links === 'Loading links…' && document.querySelector('#doc .cm-content')?.textContent.includes('Body before links.')) {
        document.body.dataset.bodyBeforeLinks = 'yes';
      }
      if (links === '1 outgoing · 1 backlinks') clearInterval(timer);
    }, 30);
  `);
  assert.equal(openedWithoutMetadata, true);
  await page.waitFor(/data-body-before-links="yes"/);
  await page.waitFor(/1 outgoing · 1 backlinks/);
  assert.ok(!page.calls.includes('resolve_links'), 'the editor used the metadata result for its wiki link');
});

test('a note whose changes can be marked shows them and is not marked as seen', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    await rpc('write_note', { vault, path: 'Plan.md', mode: 'append', content: '第二段', _actor: partner });
  });
  assert.ok(page.calls.includes('read_note_changes'), 'the page asked for the changes: ' + page.calls.join(','));
  assert.equal(page.shown, true, 'the change pill is visible');
  assert.match(page.label, /Helper/);
  assert.ok(!page.calls.includes('mark_changes_seen'), page.calls.join(','));
});

test('attachment wikilinks and Markdown file links open on the vault computer', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const name = '麒麟100-MemoryService-架构图.pptx';
  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    await fs.mkdir(path.join(vault, 'Attachments'));
    await fs.writeFile(path.join(vault, 'Attachments', name), '');
    await fs.writeFile(path.join(vault, 'Attachments', '图 纸.pdf'), '');
    await fs.writeFile(path.join(vault, 'Attachments', '图纸.sketch'), '');
    await fs.writeFile(path.join(vault, 'Plan.md'), [
      '> 可编辑源文件：[[' + name + ']]', '[设计文件](Attachments/图%20纸.pdf)',
      '[[图纸.sketch]]', '[未支持的附件](Attachments/图纸.sketch)', '[[Other]]',
    ].join('\n\n'));
    await fs.writeFile(path.join(vault, 'Other.md'), 'Other note body');
    await fs.writeFile(path.join(path.dirname(vault), 'outside.pptx'), '');
    await fs.writeFile(path.join(vault, 'start.command'), '');
    const { links } = await rpc('resolve_links', { from: 'Plan.md', targets: [name, '图 纸.pdf', 'Other', '../outside.pptx', 'Missing.pptx'] });
    assert.deepEqual(links.map(({ path, attachment }) => [path, attachment]), [
      ['Attachments/' + name, true], ['Attachments/图 纸.pdf', true], ['Other.md', undefined], [null, true], [null, true],
    ]);
    const uri = pathToFileURL(path.join(await fs.realpath(vault), 'Attachments', '图 纸.pdf')).href;
    const markdown = await rpc('resolve_links', { from: 'Plan.md', markdown: true, targets: [uri, 'Other.md'] });
    assert.deepEqual(markdown.links.map(({ path, attachment }) => [path, attachment]), [
      ['Attachments/图 纸.pdf', true], ['Other.md', false],
    ]);
    for (const file of ['说明.docx', '数据.xlsx']) {
      const relative = 'Attachments/' + file;
      await fs.writeFile(path.join(vault, relative), '');
      assert.deepEqual(await rpc('open_note_attachment', { path: relative }), { launchRequested: true, path: relative });
    }
    await assert.rejects(rpc('resolve_links', { markdown: true, targets: [pathToFileURL(path.join(path.dirname(vault), 'outside.pptx')).href] }), { errorCode: 'PATH_OUTSIDE_VAULT' });
    await assert.rejects(rpc('open_note_attachment', { path: '../outside.pptx' }), { errorCode: 'PATH_OUTSIDE_VAULT' });
    await assert.rejects(rpc('open_note_attachment', { path: 'Missing.pptx' }), { errorCode: 'NOTE_NOT_FOUND' });
    for (const file of ['start.command', 'Attachments/图纸.sketch']) {
      await assert.rejects(rpc('open_note_attachment', { path: file }), { errorCode: 'UNSUPPORTED_ATTACHMENT_FORMAT' });
    }
    await fs.mkdir(path.join(vault, 'folder.pdf'));
    await assert.rejects(rpc('open_note_attachment', { path: 'folder.pdf' }), { errorCode: 'NOT_REGULAR_FILE' });
    if (process.platform !== 'win32') {
      await fs.symlink(path.join(path.dirname(vault), 'outside.pptx'), path.join(vault, 'symlink.pptx'));
      await assert.rejects(rpc('open_note_attachment', { path: 'symlink.pptx' }), { errorCode: 'SYMLINK_FORBIDDEN' });
    }
  }, `
    let step = 0;
    function clickMarkdown(label) {
      const link = [...document.querySelectorAll('#doc .cm-atomic-link')].find((node) => node.textContent === label);
      const rect = link?.getBoundingClientRect();
      if (!rect?.width) return false;
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.right - 2, clientY: rect.top + rect.height / 2 }));
      return true;
    }
    const timer = setInterval(() => {
      const status = document.querySelector('#status');
      if (step === 0) {
        const link = document.querySelector('#doc .cm-atomic-wiki-link-resolved[data-wiki-link-target$=".pptx"]');
        if (!link) return;
        link.click();
        step++;
      } else if (step === 1 && status.textContent.includes('.pptx') && clickMarkdown('设计文件')) {
        step++;
      } else if (step === 2 && status.textContent.includes('Attachments/图 纸.pdf')) {
        const link = document.querySelector('#doc .cm-atomic-wiki-link-resolved[data-wiki-link-target$=".sketch"]');
        if (!link) return;
        link.click();
        step++;
      } else if (step === 3 && status.textContent.startsWith('Unsupported attachment format') && clickMarkdown('未支持的附件')) {
        status.textContent = '';
        document.body.dataset.wikiRejected = 'yes';
        step++;
      } else if (step === 4 && status.textContent.startsWith('Unsupported attachment format')) {
        document.body.dataset.markdownRejected = 'yes';
        clearInterval(timer);
      }
    }, 30);
  `, `
    const assert = require('node:assert/strict');
    const path = require('node:path');
    const { pathToFileURL } = require('node:url');
    const files = [${JSON.stringify(name)}, '图 纸.pdf', '说明.docx', '数据.xlsx']
      .map((name) => path.join(__dirname, 'vault', 'Attachments', name));
    require('node:child_process').execFile = (command, args, options, callback) => {
      if (process.platform === 'darwin') {
        assert.equal(command, '/usr/bin/open');
        assert.equal(args.length, 1);
        assert.ok(files.includes(args[0]));
      } else if (process.platform === 'win32') {
        assert.deepEqual([command, ...args.slice(0, 1)], ['rundll32.exe', 'url.dll,FileProtocolHandler']);
        assert.equal(args.length, 2);
        assert.ok(files.some((file) => pathToFileURL(file).href === args[1]));
      } else {
        assert.equal(command, 'xdg-open');
        assert.equal(args.length, 1);
        assert.ok(files.includes(args[0]));
      }
      callback(null, '', '');
    };
  `);
  await page.waitFor(/data-wiki-rejected="yes"[^>]*data-markdown-rejected="yes"/);
  assert.equal(page.calls.filter((tool) => tool === 'open_note_attachment').length, 4);
  assert.equal(page.calls.filter((tool) => tool === 'open_note_editor').length, 1, 'the attachment click does not replace the open note');
});

test('workbench renders local images in all three views and retries a failed table image', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    const png = path.join(__dirname, '../obsidian-vault/assets/icon.png');
    await fs.mkdir(path.join(vault, 'attachments'));
    await fs.copyFile(png, path.join(vault, 'attachments', '示意 图.png'));
    await fs.writeFile(path.join(vault, 'Plan.md'), [
      '![Body](attachments/示意%20图.png)',
      '',
      '![[示意 图.png|120]]',
      '',
      '![Reference][picture]',
      '',
      '| Picture |',
      '| --- |',
      '| ![Table](./missing.png) |',
      '',
      '![External](https://images.example.invalid/picture.png?token=example)',
      '',
      '[picture]: <attachments/示意 图.png>',
    ].join('\n'));
    await rpc('daily_note', { action: 'append', content: '![Daily](../attachments/示意%20图.png)', timestamp: false });
    return async (tool, args, reply) => {
      if (tool === 'read_note_image' && args.reference === './missing.png' && reply.error?.errorCode === 'IMAGE_NOT_FOUND') {
        await fs.copyFile(png, path.join(vault, 'missing.png'));
      }
    };
  }, `
    let externalSrc = '';
    const recordExternal = new MutationObserver(() => {
      const image = document.querySelector('img[alt="External"][src]');
      if (image) externalSrc = image.getAttribute('src');
    });
    recordExternal.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['src'] });
    const interval = setInterval(() => {
      const found = (label) => Array.from(document.images).find((image) => image.alt === label &&
        image.loading === 'lazy' && image.complete && image.naturalWidth > 0);
      const retry = document.querySelector('button[aria-label="Retry loading image · Table"]');
      if (retry && !retry.closest('[hidden]')) retry.click();
      if (!document.body.dataset.noteImages &&
          found('Body') && found('Table') && found('Reference') && found('示意 图.png')?.width === 120 && externalSrc) {
        document.body.dataset.noteImages = externalSrc;
        document.querySelector('[data-tab="daily"]').click();
      }
      if (found('Daily')) {
        document.body.dataset.dailyImage = 'loaded';
        clearInterval(interval);
        recordExternal.disconnect();
      }
    }, 100);
  `);
  await page.waitFor(/data-note-images="https:\/\/images\.example\.invalid\/picture\.png\?token=example"/);
  await page.waitFor(/data-daily-image="loaded"/);
});

test('Mermaid diagrams fit narrow panes, resize, and fall back to source in every preview', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const flowchart = ['```mermaid', 'flowchart LR', 'A[开始] --> B[Check the available width] --> C[Render and review the output] --> D[完成]', '```'].join('\n');
  const invalid = ['```mermaid', 'flowchart TD', 'A --> [', '```'].join('\n');
  const sequence = ['~~~Mermaid', 'sequenceDiagram', 'Alice->>Bob: Hello', '~~~'].join('\n');
  const markdown = [flowchart, invalid, sequence].join('\n\n');
  const note = '# Plan\n\n' + markdown + '\n';
  let saveRequests = 0;
  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), note);
    await rpc('daily_note', { action: 'append', content: markdown, timestamp: false });
    return (tool, args, reply) => {
      if (tool === 'save_note_source') saveRequests++;
      const mock = {
        list_chat_companions: { canRead: true, companions: [{ id: 'bot-1', name: 'Helper' }] },
        ask_companion: { sentAt: Date.now(), sentText: args.question },
        companion_reply: { state: 'replied', reply: { text: markdown } },
      }[tool];
      if (mock) {
        delete reply.error;
        reply.result = { ok: true, ...mock };
      }
    };
  }, `
    document.body.style.width = '340px';
    const editor = () => document.querySelector('#doc .cm-editor');
    function diagramStates(root) {
      return [...root.querySelectorAll('.mermaid-preview')].map((preview) => {
        const image = preview.querySelector('img');
        if (image?.naturalWidth) {
          const svg = decodeURIComponent(image.src.split(',')[1]);
          return svg.includes('开始') ? 'flowchart' : svg.includes('Hello') ? 'sequence' : 'unknown';
        }
        if (preview.querySelector('.mermaid-error') && preview.querySelector('code').textContent.includes('A --> [')) return 'source';
        return 'pending';
      }).join(',');
    }
    function checkResize(root) {
      const body = root.querySelector('.mermaid-body');
      const image = body?.querySelector('img');
      const handle = body?.querySelector('.note-image-resize');
      if (!image?.naturalWidth || !handle || handle.hidden) return false;
      const initial = image.getBoundingClientRect();
      if (image.width >= Number(image.getAttribute('width')) || initial.width < 100 ||
          initial.width > body.clientWidth || body.scrollWidth > body.clientWidth + 1) return false;
      handle.setPointerCapture = () => {};
      const send = (type, clientX) => handle.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId: 1, button: 0, clientX,
      }));
      send('pointerdown', 100);
      send('pointermove', 36);
      send('pointerup', 36);
      const smaller = image.getBoundingClientRect();
      const pane = body.getBoundingClientRect();
      const centered = (rect) => Math.abs((rect.left + rect.right) - (pane.left + pane.right)) < 2;
      if (Math.abs(initial.width - smaller.width - 64) > 2 ||
          Math.abs(initial.height / initial.width - smaller.height / smaller.width) > 0.02 ||
          !centered(initial) || !centered(smaller)) return false;
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      return Math.abs(image.width - smaller.width - 16) < 2 && image.width <= body.clientWidth;
    }
    const expected = 'flowchart,source,sequence';
    let step = 0;
    let originalChart;
    const tick = setInterval(() => {
      if (step === 0 && editor() && diagramStates(editor()) === expected) {
        document.body.dataset.mermaidNoteResize = checkResize(editor()) ? 'yes' : 'no';
        document.body.dataset.mermaidNote = 'rendered';
        editor().querySelector('.mermaid-edit').click();
        step++;
      } else if (step === 1 && editor().querySelector('.cm-line.cm-atomic-fenced-code')?.textContent.includes('mermaid') &&
          diagramStates(editor()) === 'source,sequence') {
        document.body.dataset.mermaidEdit = 'source';
        editor().querySelector('.cm-content').blur();
        step++;
      } else if (step === 2 && diagramStates(editor()) === expected) {
        document.body.dataset.mermaidBlur = 'rendered';
        document.querySelector('#btn-ask').click();
        step++;
      } else if (step === 3 && !document.querySelector('#btn-ask-send').disabled) {
        document.querySelector('#ask-input').value = 'Show a diagram';
        document.querySelector('#ask-form').requestSubmit();
        step++;
      } else if (step === 4 && diagramStates(document.querySelector('#ask-sheet')) === expected) {
        document.body.dataset.mermaidReplyResize = checkResize(document.querySelector('#ask-sheet')) ? 'yes' : 'no';
        document.body.dataset.mermaidReply = 'rendered';
        document.querySelector('#btn-ask-close').click();
        document.querySelector('[data-tab="daily"]').click();
        step++;
      } else if (step === 5 && diagramStates(document.querySelector('#daily-body')) === expected &&
          !document.querySelector('.mermaid-stage')) {
        document.body.dataset.mermaidDailyResize = checkResize(document.querySelector('#daily-body')) ? 'yes' : 'no';
        document.body.dataset.mermaidDaily = 'rendered';
        const image = document.querySelector('#daily-body .mermaid-preview img');
        originalChart = { src: image.src, width: image.width };
        const dark = document.documentElement.dataset.theme === 'dark';
        document.body.style.color = dark ? '#000' : '#fff';
        document.documentElement.style.setProperty('--color-text-primary', dark ? '#000' : '#fff');
        step++;
      } else if (step === 6 && diagramStates(document.querySelector('#daily-body')) === expected &&
          document.querySelector('#daily-body .mermaid-preview img').src !== originalChart.src) {
        const image = document.querySelector('#daily-body .mermaid-preview img');
        document.body.dataset.mermaidTheme = image.width === originalChart.width ? 'updated' : 'lost-width';
        document.body.style.width = '240px';
        const body = image.closest('.mermaid-body');
        document.body.dataset.mermaidNarrower = image.width < originalChart.width &&
          image.width <= body.clientWidth && body.scrollWidth <= body.clientWidth + 1 ? 'fits' : 'overflows';
        clearInterval(tick);
      }
    }, 100);
  `);
  await page.waitFor(/data-mermaid-note="rendered"/);
  await page.waitFor(/data-mermaid-note-resize="yes"/);
  await page.waitFor(/data-mermaid-edit="source"/);
  await page.waitFor(/data-mermaid-blur="rendered"/);
  await page.waitFor(/data-mermaid-reply="rendered"/);
  await page.waitFor(/data-mermaid-reply-resize="yes"/);
  await page.waitFor(/data-mermaid-daily="rendered"/);
  await page.waitFor(/data-mermaid-daily-resize="yes"/);
  await page.waitFor(/data-mermaid-theme="updated"/);
  await page.waitFor(/data-mermaid-narrower="fits"/);
  assert.ok(page.requests.includes('/ui/mermaid-vendor.js'), 'Mermaid vendor chunk is loaded on demand');
  assert.equal(saveRequests, 0, 'viewing and editing focus do not change the Markdown');
});

test('Mermaid labels with line breaks and HTML entities render as diagrams', { skip: !chrome && 'no Chrome found' }, async (t) => {
  // Mermaid returns HTML text: an unclosed <br> or a named entity is not valid in the XML an SVG image needs.
  const diagrams = [
    ['~~~mermaid', 'flowchart TB', '  subgraph RT["平台层"]', '    REG["Service Registry\\n注册·发现·版本"]',
      '    CTRL["调用控制面\\n身份·权限·租约"]', '    REG --> CTRL', '  end',
      '  CTRL -.->|"注册/能力\\n版本声明"| REG', '~~~'],
    ['```mermaid', 'flowchart LR', 'A["First<br>Second"] --> B["Third<br/>Fourth"]', '```'],
    ['```mermaid', 'flowchart LR', 'A["Wide&nbsp;gap"] --> B["R&amp;D"]', '```'],
  ].map((lines) => lines.join('\n'));
  const note = '# Plan\n\n' + diagrams.join('\n\n') + '\n';
  const page = await openInChrome(t, chrome, async ({ vault }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), note);
  }, `
    const tick = setInterval(() => {
      const previews = [...document.querySelectorAll('#doc .cm-editor .mermaid-preview')];
      if (previews.length !== 3 || previews.some((item) => !item.querySelector('img')?.naturalWidth && !item.querySelector('.mermaid-error'))) return;
      clearInterval(tick);
      document.body.dataset.mermaidLabels = previews.map((item) => {
        const image = item.querySelector('img');
        if (!image) return 'source';
        const svg = new DOMParser().parseFromString(decodeURIComponent(image.src.split(',')[1]), 'image/svg+xml');
        if (svg.querySelector('parsererror')) return 'invalid';
        const breaks = [...svg.querySelectorAll('foreignObject')].filter((label) => label.querySelector('br')).length;
        return breaks + (svg.documentElement.textContent.includes('Wide\\u00a0gap') ? '+entity' : '');
      }).join(',');
    }, 100);
  `);
  await page.waitFor(/data-mermaid-labels="[^"]+"/);
  await page.waitFor(/data-mermaid-labels="3,2,0\+entity"/, 0);
});

test('notes without Mermaid skip mermaid-vendor and real MCP page.html falls back with live locale updates', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const plainPage = await openInChrome(t, chrome, async ({ vault }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), '# Plan\n\nPlain Markdown without diagrams.\n');
  }, `
    const tick = setInterval(() => {
      if (document.querySelector('#doc .cm-content')?.textContent.includes('Plain Markdown without diagrams.')) {
        document.body.dataset.plainLoaded = 'yes';
        clearInterval(tick);
      }
    }, 50);
  `);
  await plainPage.waitFor(/data-plain-loaded="yes"/);
  assert.ok(!plainPage.requests.includes('/ui/mermaid-vendor.js'), 'plain notes must not fetch mermaid-vendor.js');

  const diagram = ['```mermaid', 'flowchart LR', 'A[Start] --> B[End]', '```'].join('\n');
  let saveRequests = 0;
  const mcpPage = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), '# Plan\n\n' + diagram + '\n');
    await rpc('daily_note', { action: 'append', content: diagram, timestamp: false });
    return (tool, args, reply) => {
      if (tool === 'save_note_source') saveRequests++;
      const mock = {
        list_chat_companions: { canRead: true, companions: [{ id: 'bot-1', name: 'Helper' }] },
        ask_companion: { sentAt: Date.now(), sentText: args.question },
        companion_reply: { state: 'replied', reply: { text: diagram } },
      }[tool];
      if (mock) {
        delete reply.error;
        reply.result = { ok: true, ...mock };
      }
    };
  }, `
    let step = 0;
    const tick = setInterval(() => {
      const editor = document.querySelector('#doc .cm-editor');
      if (step === 0 && editor?.querySelector('.mermaid-notice')?.textContent.includes('sidebar workbench') &&
          editor.querySelector('.mermaid-edit')?.textContent === 'Edit source' &&
          editor.querySelector('.mermaid-preview code')?.textContent.includes('A[Start]')) {
        document.body.dataset.mcpFallbackEn = 'shown';
        window.__setHostLocale('zh-CN');
        step++;
      } else if (step === 1 && editor?.querySelector('.mermaid-notice')?.textContent.includes('侧栏工作台') &&
          editor.querySelector('.mermaid-edit')?.textContent === '编辑源码') {
        document.body.dataset.mcpFallbackZh = 'updated';
        editor.querySelector('.mermaid-edit').click();
        step++;
      } else if (step === 2 && editor?.querySelector('.cm-line.cm-atomic-fenced-code')?.textContent.includes('mermaid')) {
        document.body.dataset.mcpFallbackEdit = 'source';
        document.querySelector('#btn-ask').click();
        step++;
      } else if (step === 3 && !document.querySelector('#btn-ask-send').disabled) {
        document.querySelector('#ask-input').value = 'Explain diagram';
        document.querySelector('#ask-form').requestSubmit();
        step++;
      } else if (step === 4 && document.querySelector('#ask-sheet .mermaid-notice')?.textContent.includes('侧栏工作台') &&
          document.querySelector('#ask-sheet .mermaid-preview code')?.textContent.includes('A[Start]')) {
        document.body.dataset.mcpFallbackReply = 'shown';
        document.querySelector('#btn-ask-close').click();
        document.querySelector('[data-tab="daily"]').click();
        step++;
      } else if (step === 5 && document.querySelector('#daily-body .mermaid-notice')?.textContent.includes('侧栏工作台') &&
          document.querySelector('#daily-body .mermaid-preview code')?.textContent.includes('A[Start]')) {
        window.__setHostLocale('en');
        step++;
      } else if (step === 6 && document.querySelector('#daily-body .mermaid-notice')?.textContent.includes('sidebar workbench')) {
        document.body.dataset.mcpFallbackDaily = 'updated';
        clearInterval(tick);
      }
    }, 50);
  `, '', { mode: 'mcp' });
  await mcpPage.waitFor(/data-mcp-fallback-en="shown"/);
  await mcpPage.waitFor(/data-mcp-fallback-zh="updated"/);
  await mcpPage.waitFor(/data-mcp-fallback-edit="source"/);
  await mcpPage.waitFor(/data-mcp-fallback-reply="shown"/);
  await mcpPage.waitFor(/data-mcp-fallback-daily="updated"/);
  assert.ok(!mcpPage.requests.includes('/ui/mermaid-vendor.js'), 'MCP page.html must not fetch mermaid-vendor.js');
  assert.ok(!mcpPage.requests.includes('/ui/local-workbench.js'), 'MCP page.html must not fetch local-workbench.js');
  assert.equal(saveRequests, 0, 'MCP fallback must not dirty or save the note');
});

test('Mermaid loader recovers from incomplete/failed loads, updates alt across decode, and unblocks stalled loader swaps', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const first = ['```mermaid', 'flowchart LR', 'A[One] --> B[Two]', '```'].join('\n');
  const second = ['```mermaid', 'sequenceDiagram', 'Alice->>Bob: Hi', '```'].join('\n');

  // Same-note dual diagrams: a single transient load failure recovers automatically on bounded retry.
  const sameNoteRetryPage = await openInChrome(t, chrome, async ({ vault }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), '# Plan\n\n' + first + '\n\n' + second + '\n');
  }, `
    const tick = setInterval(() => {
      const images = [...document.querySelectorAll('#doc .mermaid-preview img')];
      if (images.length === 2 && images.every((img) => img.naturalWidth > 0)) {
        document.body.dataset.mermaidSameNoteRetry = 'rendered';
        clearInterval(tick);
      }
    }, 50);
  `, '', {
    mermaidBody: `
      window.__mermaidLoadCalls = (window.__mermaidLoadCalls || 0) + 1;
      if (window.__mermaidLoadCalls === 1) return Promise.reject(new Error('transient load error'));
      return ProductionLocalWorkbench.prototype.loadMermaid.call(this);
    `,
  });
  await sameNoteRetryPage.waitFor(/data-mermaid-same-note-retry="rendered"/);

  // Persistent failure across both attempts (incomplete module + reject) shows error, then recovers across all views when a later load succeeds; locale switch during decode updates alt.
  const retryPage = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), '# Plan\n\n' + first + '\n');
    await rpc('daily_note', { action: 'append', content: second, timestamp: false });
    return (tool, args, reply) => {
      const mock = {
        list_chat_companions: { canRead: true, companions: [{ id: 'bot-1', name: 'Helper' }] },
        ask_companion: { sentAt: Date.now(), sentText: args.question },
        companion_reply: { state: 'replied', reply: { text: second } },
      }[tool];
      if (mock) {
        delete reply.error;
        reply.result = { ok: true, ...mock };
      }
    };
  }, `
    const origDecode = HTMLImageElement.prototype.decode;
    let interceptedDecode = false;
    HTMLImageElement.prototype.decode = function (...args) {
      if (!interceptedDecode && this.src?.startsWith('data:image/svg+xml')) {
        interceptedDecode = true;
        return new Promise((resolve, reject) => {
          window.__setHostLocale('zh-CN');
          setTimeout(() => origDecode.apply(this, args).then(resolve, reject), 30);
        });
      }
      return origDecode.apply(this, args);
    };
    let step = 0;
    const tick = setInterval(() => {
      if (step === 0 && document.querySelector('#doc .mermaid-error')) {
        // Calls 1 (incomplete module) & 2 (bounded auto-retry reject) left #doc in loadFailed state; Daily triggers call 3 which succeeds and must auto-retry #doc too.
        document.querySelector('[data-tab="daily"]').click();
        step++;
      } else if (step === 1) {
        const noteImg = document.querySelector('#doc .mermaid-preview img');
        const dailyImg = document.querySelector('#daily-body .mermaid-preview img');
        if (noteImg?.naturalWidth > 0 && dailyImg?.naturalWidth > 0 &&
            [noteImg, dailyImg].every((img) => img.alt === 'Mermaid 图表')) {
          document.body.dataset.mermaidRetryBoth = 'rendered';
          clearInterval(tick);
        }
      }
    }, 50);
  `, '', {
    mermaidBody: `
      window.__mermaidLoadCalls = (window.__mermaidLoadCalls || 0) + 1;
      if (window.__mermaidLoadCalls === 1) return Promise.resolve({ render: async () => ({ svg: '<svg/>' }) });
      if (window.__mermaidLoadCalls === 2) return Promise.reject(new Error('transient load error'));
      return ProductionLocalWorkbench.prototype.loadMermaid.call(this);
    `,
  });
  await retryPage.waitFor(/data-mermaid-retry-both="rendered"/);

  // Stalled loader swap: wait until Loader A has actually entered and is pending, then replace it with working Loader B.
  const swapPage = await openInChrome(t, chrome, async ({ vault }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), '# Plan\n\n' + first + '\n');
  }, `
    let phase = 0;
    const tick = setInterval(() => {
      const editor = document.querySelector('#doc .cm-editor');
      if (phase === 0 && editor?.querySelector('.mermaid-notice')) {
        phase = 1;
        window.NoteEditorBundle.setMermaidLoader(() => {
          window.__stalledLoaderEntered = true;
          return new Promise(() => {});
        });
      } else if (phase === 1 && window.__stalledLoaderEntered) {
        phase = 2;
        window.NoteEditorBundle.setMermaidLoader(() => import('/ui/mermaid-vendor.js').then((m) => m.default));
      } else if (phase === 2) {
        const img = editor?.querySelector('.mermaid-preview img');
        if (img && img.naturalWidth > 0) {
          document.body.dataset.mermaidSwapUnblocked = 'rendered';
          clearInterval(tick);
        }
      }
    }, 50);
  `, '', { mode: 'mcp' });
  await swapPage.waitFor(/data-mermaid-swap-unblocked="rendered"/);
});

test('table cells wrap in narrow panes and extra columns scroll within the table', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const longToken = 'AgentRuntimeService'.repeat(14);
  const table = [
    '| 调用链路 | 通道与职责 |',
    '| --- | --- |',
    '| **Agent App → MemoryService** 对外提供进程内存与状态查询功能 | 受控 Binder / AIDL |',
    '| `' + longToken + '` | 宿主内部 IPC |',
  ].join('\n');
  const wideTable = [
    Array.from({ length: 20 }, (_, index) => 'Column ' + (index + 1)),
    Array(20).fill('---'),
    Array(20).fill('Data'),
  ].map((row) => '| ' + row.join(' | ') + ' |').join('\n');
  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), table + '\n\n' + wideTable);
    await rpc('daily_note', { action: 'append', content: table, timestamp: false });
  }, `
    document.body.style.width = '360px';
    const fitsWithWrappedText = (wrapper, sourceSelector) => {
      if (!wrapper || wrapper.clientWidth === 0 || wrapper.scrollWidth > wrapper.clientWidth) return false;
      const source = wrapper.querySelector(sourceSelector);
      return source.textContent.includes(${JSON.stringify(longToken)}) &&
        source.clientHeight > parseFloat(getComputedStyle(source).lineHeight) * 2;
    };
    const interval = setInterval(() => {
      if (!document.body.dataset.noteTables) {
        const [regular, wide] = document.querySelectorAll('#doc .cm-atomic-table');
        if (!fitsWithWrappedText(regular, 'tbody tr:last-child td .cm-atomic-table-rendered')) return;
        if (!wide || wide.scrollWidth <= wide.clientWidth) return;
        wide.scrollLeft = wide.scrollWidth;
        const lastColumn = wide.querySelector('th:last-child').getBoundingClientRect();
        if (lastColumn.right > wide.getBoundingClientRect().right + 1) return;
        const editor = document.querySelector('#doc .cm-scroller');
        if (editor.scrollWidth > editor.clientWidth) return;
        document.body.dataset.noteTables = 'wrapped-and-scrollable';
        document.querySelector('[data-tab="daily"]').click();
      }
      if (fitsWithWrappedText(document.querySelector('.md-table-wrap'), 'tbody tr:last-child td')) {
        document.body.dataset.dailyTable = 'wrapped';
        clearInterval(interval);
      }
    }, 50);
  `);
  await page.waitFor(/data-note-tables="wrapped-and-scrollable"/);
  await page.waitFor(/data-daily-table="wrapped"/);
});

test('table code and line breaks render and round-trip through an edited cell', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const cell = '`Parcelable`<br>入参：`A  \\| B`<BR />出参：`` <br> ` literal ``<br/>done \\<br> <br class="ordinary">';
  const markdown = [
    '| 接口<br>说明 | 保留列 |',
    '| --- | --- |',
    `| ${cell} | intact |`,
  ].join('\n');
  const edited = markdown.replace('done', 'saved');
  let saved;
  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    const note = path.join(vault, 'Plan.md');
    await fs.writeFile(note, markdown + '\n');
    await rpc('daily_note', { action: 'append', content: markdown, timestamp: false });
    return async (tool, _args, reply) => {
      if (tool === 'save_note_source' && !reply.error) saved = await fs.readFile(note, 'utf8');
    };
  }, `
    function renders(table) {
      const td = table?.querySelector('tbody td');
      const cell = td?.querySelector('.cm-atomic-table-rendered') ?? td;
      const neighbor = td?.nextElementSibling;
      const neighborText = neighbor?.querySelector('.cm-atomic-table-rendered')?.textContent ?? neighbor?.textContent;
      if (!cell || table.querySelector('th br') === null || neighborText !== 'intact') return false;
      const code = [...cell.querySelectorAll('code')].map((span) => span.textContent);
      return code.join(',') === ${JSON.stringify('Parcelable,A  \\| B,<br> ` literal')} &&
        cell.querySelectorAll('br').length === 3 &&
        cell.innerText.includes('done <br> <br class="ordinary">');
    }
    let dailyOpened = false;
    const tick = setInterval(() => {
      if (document.body.dataset.tableCodeEdited) {
        if (!dailyOpened && document.querySelector('#save-state').textContent === 'Saved') {
          dailyOpened = true;
          document.querySelector('[data-tab="daily"]').click();
        }
        if (renders(document.querySelector('#daily-body table'))) {
          document.body.dataset.tableCodeDaily = 'rendered';
          clearInterval(tick);
        }
        return;
      }
      const table = document.querySelector('#doc .cm-atomic-table table');
      if (!renders(table)) return;
      const source = table.querySelector('tbody td .cm-atomic-table-cell-source');
      source.focus();
      const walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT);
      let text;
      while ((text = walker.nextNode()) && !text.data.includes('done')) {}
      text.data = text.data.replace('done', 'saved');
      source.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      source.blur();
      document.body.dataset.tableCodeEdited = source.previousElementSibling.innerText.includes('saved <br>') ? 'rendered' : 'failed';
    }, 50);
  `);
  await page.waitFor(/data-table-code-edited="rendered"/);
  await page.waitFor(/data-table-code-daily="rendered"/);
  assert.equal(saved, edited + '\n');
});

test('table previews use Obsidian formatting and retain alignment and side insets when editing', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const markdown = [
    '| Left | Center | Right |',
    '| :-- | :--: | --: |',
    '| [[Other\\|Alias]] | before %%hidden%% **bold `**` tail** #tag/sub | A &amp; B H<sub>2</sub> [Reference][ref] |',
    '',
    '[ref]: https://example.com/reference "Ref"',
    '',
  ].join('\n');
  let saved;
  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    const note = path.join(vault, 'Plan.md');
    await fs.writeFile(note, markdown);
    await fs.writeFile(path.join(vault, 'Other.md'), '# Other\n');
    await rpc('daily_note', { action: 'append', content: markdown, timestamp: false });
    return async (tool, _args, reply) => {
      if (tool === 'save_note_source' && !reply.error) saved = await fs.readFile(note, 'utf8');
    };
  }, `
    document.body.style.width = '360px';
    const hasInset = (element, edge = document.body) => {
      const bounds = edge.getBoundingClientRect();
      const content = element.getBoundingClientRect();
      return content.left - bounds.left >= 20 && bounds.right - content.right >= 20;
    };
    function matches(table) {
      if (!table) return false;
      const alignment = [...table.querySelectorAll('th')].map(th => getComputedStyle(th).textAlign);
      return alignment.join(',') === 'left,center,right' &&
        table.querySelector('button[data-target="Other"]')?.textContent === 'Alias' &&
        table.querySelector('strong code')?.textContent === '**' &&
        table.querySelector('.md-tag')?.textContent === '#tag/sub' &&
        table.querySelector('sub')?.textContent === '2' &&
        table.querySelector('a[title="Ref"]')?.href === 'https://example.com/reference';
    }
    const tick = setInterval(() => {
      if (!document.body.dataset.tableCompatibility) {
        const wrap = document.querySelector('#doc .cm-atomic-table');
        const table = wrap?.querySelector('table');
        const rendered = table?.querySelector('tbody td:nth-child(2) .cm-atomic-table-rendered');
        if (!matches(table) || rendered.textContent.includes('hidden') || !hasInset(wrap)) return;
        const source = table.querySelector('tbody .cm-atomic-table-cell-source');
        source.focus();
        source.textContent += ' updated';
        source.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
        source.blur();
        document.body.dataset.tableCompatibility = 'live';
      } else if (!document.body.dataset.tableDailyOpened && document.querySelector('#save-state').textContent === 'Saved') {
        document.body.dataset.tableDailyOpened = 'yes';
        document.querySelector('[data-tab="daily"]').click();
      } else if (document.body.dataset.tableDailyOpened) {
        const daily = document.querySelector('#daily-body');
        if (!matches(daily.querySelector('table')) || !hasInset(daily)) return;
        document.body.dataset.tableDailyCompatibility = 'rendered';
        clearInterval(tick);
      }
    }, 50);
  `);
  await page.waitFor(/data-table-compatibility="live"/);
  await page.waitFor(/data-table-daily-compatibility="rendered"/);
  assert.equal(saved, markdown.replace('[[Other\\|Alias]]', '[[Other\\|Alias]] updated'));
});

test('bold text stays heavier than body text at every weight in notes, tables, and daily notes', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const markdown = [
    'Plain **bold** text', '', '### Large **bold** heading', '', '#### Small heading', '',
    '| Key | Value |', '| --- | --- |', '| plain | **cell** |', '',
  ].join('\n');
  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), 'First line\n\n' + markdown);
    await rpc('daily_note', { action: 'append', content: markdown, timestamp: false });
  }, `
    const stroke = element => parseFloat(getComputedStyle(element).webkitTextStrokeWidth);
    function outlines(root, selectors) {
      const elements = selectors.map(selector => root.querySelector(selector));
      if (elements.some(element => !element)) return null;
      return ['normal', 'medium', 'semibold'].map(weight => {
        document.querySelector('#font-weight-group button[data-font-weight="' + weight + '"]').click();
        return elements.map(stroke);
      });
    }
    // Columns: bold in a paragraph, bold in a table, small heading, large heading, bold in a large heading, plain text.
    // PingFang has no weight above 600, so medium and semibold body text need an outline on bold.
    function check(rows) {
      const [normal, medium, semibold] = rows;
      return normal.every(width => width === 0) &&
        medium.slice(0, 3).every(width => width > 0) &&
        semibold.slice(0, 3).every((width, i) => width > medium[i]) &&
        [medium, semibold].every(row => row.slice(3).every(width => width === 0));
    }
    let opened = false;
    const tick = setInterval(() => {
      if (!opened) {
        const rows = outlines(document, ['#doc .cm-line:not(.cm-atomic-h3) > .cm-atomic-strong', '#doc .cm-atomic-table strong',
          '#doc .cm-atomic-h4', '#doc .cm-atomic-h3', '#doc .cm-atomic-h3 .cm-atomic-strong', '#doc .cm-content']);
        if (!rows) return;
        document.body.dataset.boldNote = check(rows) ? 'ok' : JSON.stringify(rows);
        opened = true;
        document.querySelector('[data-tab="daily"]').click();
      } else {
        const rows = outlines(document, ['#daily-body p strong', '#daily-body td strong',
          '#daily-body h4', '#daily-body h3', '#daily-body h3 strong', '#daily-body p']);
        if (!rows) return;
        document.body.dataset.boldDaily = check(rows) ? 'ok' : JSON.stringify(rows);
        clearInterval(tick);
      }
    }, 50);
  `);
  await page.waitFor(/data-bold-note="/);
  await page.waitFor(/data-bold-daily="/);
  assert.equal(/data-bold-note="([^"]*)"/.exec(page.dom)[1], 'ok');
  assert.equal(/data-bold-daily="([^"]*)"/.exec(page.dom)[1], 'ok');
});

test('the selection shows through properties, inline code, quotes, and math source, and lines up with the text', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const markdown = [
    '---', 'title: Plan', 'tags:', '  - design', '---', '# Heading', '', 'Text with `code` and $x^2$ inline.', '',
    '> [!quote] Said', '> Quoted', '', '$$', 'y = 1', '$$', '', 'Last line',
  ].join('\n');
  const page = await openInChrome(t, chrome, async ({ vault }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), markdown);
  }, `
    // Cindy themes hand over a solid secondary background.
    document.documentElement.style.setProperty('--color-background-secondary', '#e8e9e4');
    const opacity = element => {
      const canvas = new OffscreenCanvas(1, 1).getContext('2d');
      canvas.fillStyle = getComputedStyle(element).backgroundColor;
      canvas.fillRect(0, 0, 1, 1);
      return canvas.getImageData(0, 0, 1, 1).data[3] / 255;
    };
    const tick = setInterval(() => {
      const content = document.querySelector('#doc .cm-content');
      if (!content?.querySelector('.cm-frontmatter')) return;
      content.focus();
      const range = document.createRange();
      range.selectNodeContents(content);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      const marks = [...document.querySelectorAll('#doc .cm-selectionBackground')].map(mark => mark.getBoundingClientRect());
      const parts = ['.cm-frontmatter', '.cm-atomic-inline-code', '.cm-callout', '.cm-math-inline-source', '.cm-math-block-source']
        .map(selector => content.querySelector(selector));
      if (!marks.length || parts.some(part => !part)) return;
      clearInterval(tick);
      // The selection is painted behind the text, so a solid background would hide it.
      const hidden = parts.filter(part => opacity(part) > 0.2).map(part => part.className);
      const text = content.getBoundingClientRect();
      const edges = [Math.min(...marks.map(mark => mark.left)) - text.left, text.right - Math.max(...marks.map(mark => mark.right))];
      document.body.dataset.selection = !hidden.length && edges.every(gap => Math.abs(gap) < 1) ? 'ok' : JSON.stringify({ hidden, edges });
    }, 50);
  `);
  await page.waitFor(/data-selection="/);
  assert.equal(/data-selection="([^"]*)"/.exec(page.dom)[1], 'ok');
});

test('open notes refresh table cells and local images after an agent edit', { skip: !chrome && 'no Chrome found' }, async (t) => {
  let edit;
  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    const svg = (width) => '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="16"><rect width="100%" height="100%"/></svg>';
    const markdown = (label, direct, definition) => [
      '![Body](body.svg)',
      '',
      '| Label | Direct | Via reference |',
      '| --- | --- | --- |',
      '| ' + label + ' | ![Direct](' + direct + ') | ![Reference][picture] |',
      '',
      '[picture]: ' + definition,
    ].join('\n');
    await fs.writeFile(path.join(vault, 'body.svg'), svg(16));
    await fs.writeFile(path.join(vault, 'old.svg'), svg(24));
    await fs.writeFile(path.join(vault, 'new.svg'), svg(48));
    await fs.writeFile(path.join(vault, 'Plan.md'), markdown('Before', 'old.svg', 'old.svg'));
    edit = async (label, direct, definition) => {
      await fs.writeFile(path.join(vault, 'body.svg'), svg(32));
      await rpc('write_note', {
        path: 'Plan.md', mode: 'overwrite', content: markdown(label, direct, definition), _actor: partner,
      });
    };
  }, `
    const interval = setInterval(() => {
      const width = (alt) => Array.from(document.querySelectorAll('#doc img')).find((image) => image.alt === alt)?.naturalWidth;
      const cell = document.querySelector('#doc tbody td')?.dataset.raw;
      if (cell === 'Before' && width('Body') === 16 && width('Direct') === 24 && width('Reference') === 24) {
        document.body.dataset.beforeEdit = 'loaded';
      }
      if (cell === 'After' && width('Body') === 32 && width('Direct') === 48 && width('Reference') === 24) {
        document.body.dataset.afterEdit = 'loaded';
      }
      if (document.body.dataset.afterEdit && width('Reference') === 48) {
        document.body.dataset.afterDefinitionEdit = 'loaded';
        clearInterval(interval);
      }
    }, 50);
  `);
  await page.waitFor(/data-before-edit="loaded"/);
  await edit('After', 'new.svg', 'old.svg');
  await page.waitFor(/data-after-edit="loaded"/);
  await edit('After', 'new.svg', 'new.svg');
  await page.waitFor(/data-after-definition-edit="loaded"/);
});

test('resizing images keeps loaded previews and saves only the selected widths', { skip: !chrome && 'no Chrome found' }, async (t) => {
  let notePath;
  const initial = [
    'Before ![[diagram.svg|Caption|120]] ![Other](diagram.svg) after',
    '',
    '|   Label | Diagram   |',
    '|   ---:  | :---:     |',
    '|   Keep  | ![Ref][] ![Cell peer](diagram.svg)  |',
    '',
    '[Ref]: diagram.svg',
  ].join('\n');
  const page = await openInChrome(t, chrome, async ({ vault }) => {
    notePath = path.join(vault, 'Plan.md');
    await fs.writeFile(notePath, initial);
    await fs.writeFile(path.join(vault, 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80"/></svg>');
    return async (tool, _args, reply) => {
      if (tool === 'save_note_source') assert.equal(reply.error, undefined);
    };
  }, `
    const image = (alt) => Array.from(document.querySelectorAll('#doc img')).find((candidate) => candidate.alt === alt);
    const centered = (first, container, last = first) => {
      const frame = first.closest(container).getBoundingClientRect();
      const left = first.getBoundingClientRect().left;
      const right = last.getBoundingClientRect().right;
      return Math.abs((left - frame.left) - (frame.right - right)) < 2;
    };
    const drag = (img, delta, finish) => {
      const handle = img?.parentElement.querySelector('.note-image-resize:not([hidden])');
      if (!handle) return false;
      handle.setPointerCapture = () => {};
      const send = (type, clientX) => handle.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId: 1, button: 0, clientX,
      }));
      send('pointerdown', 100);
      send('pointermove', 100 + delta);
      const preview = img.getBoundingClientRect().width;
      send(finish, 100 + delta);
      return preview;
    };
    const resizeAgain = (img) => {
      const handle = img.parentElement.querySelector('.note-image-resize:not([hidden])');
      handle?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    };
    const kept = (img) => img === image(img.alt) && img.naturalWidth === 80;
    const timer = setInterval(() => {
      const caption = image('Caption');
      const ref = image('Ref');
      const other = image('Other');
      const cellPeer = image('Cell peer');
      if (!document.body.dataset.resizeCanceled && [caption, ref, other, cellPeer].every((img) => img?.naturalWidth)) {
        if (drag(caption, -20, 'pointercancel') !== 100) return;
        document.body.dataset.resizeCanceled = caption.width === 120 ? 'yes' : 'no';
        drag(caption, 35, 'pointerup');
        document.body.dataset.bodyReused = kept(caption) && kept(other) && caption.width === 155 ? 'yes' : 'no';
        if (document.body.dataset.bodyReused === 'yes') resizeAgain(caption);
      } else if (!document.body.dataset.tableReused && caption?.width === 171 && ref?.naturalWidth) {
        drag(ref, 136, 'pointerup');
        document.body.dataset.tableReused = kept(ref) && kept(cellPeer) && ref.width === 216 ? 'yes' : 'no';
        if (document.body.dataset.tableReused === 'yes') resizeAgain(ref);
      } else if (document.body.dataset.tableReused === 'yes' && ref?.width === 232 && ref.height === 232 && other?.width === 80 &&
          centered(caption, '.cm-atomic-image') && centered(ref, '.cm-atomic-table-cell-preview', cellPeer)) {
        document.body.dataset.tableResize = 'yes';
        clearInterval(timer);
      }
    }, 80);
  `);
  await page.waitFor(/data-resize-canceled="yes"/);
  await page.waitFor(/data-body-reused="yes"/);
  await page.waitFor(/data-table-reused="yes"/);
  await page.waitFor(/data-table-resize="yes"/);
  const expected = initial.replace('Caption|120', 'Caption|171').replace('![Ref][]', '![Ref\\|232][Ref]');
  const deadline = Date.now() + 8000;
  let saved = await fs.readFile(notePath, 'utf8');
  while (saved !== expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    saved = await fs.readFile(notePath, 'utf8');
  }
  assert.equal(saved, expected);
  assert.equal(page.calls.filter((tool) => tool === 'read_note_image').length, 4, 'each image was fetched only on initial load');
});

test('changes that cannot be marked are announced, not silently marked as seen', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    await rpc('write_note', { vault, path: 'Plan.md', mode: 'append', content: '第二段', _actor: partner });
    // Another program saves the file afterwards, so the text from before no longer lines up with it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fs.appendFile(path.join(vault, 'Plan.md'), '外部\n');
  });
  assert.ok(page.calls.includes('read_note_changes'), 'the page asked for the changes: ' + page.calls.join(','));
  assert.equal(page.shown, true, 'the change pill is visible');
  assert.match(page.label, /Helper.*can’t be marked/);
  assert.ok(!page.calls.includes('mark_changes_seen'), page.calls.join(','));
});

test('body LaTeX renders in editor, daily note, partner reply, and MCP page with click-to-edit and currency guards', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const markdown = [
    'Inline $x_1 + x_2 = \\frac{a * b}{2}$ and $a == b == c$ and escaped \\$5 to \\$10 and price $5 to $10 and `$not_math$` and broken $\\frac{1}{$.',
    '',
    '$$',
    '\\sum_{i=1}^{n} x_i^2 = \\int_0^1 f(t)\\,dt',
    '$$',
    '',
    '> $$\\alpha + \\beta = \\gamma$$',
  ].join('\n');
  let saveRequests = 0;
  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), '# Plan\n\n' + markdown + '\n');
    await rpc('daily_note', { action: 'append', content: markdown, timestamp: false });
    return (tool, args, reply) => {
      if (tool === 'save_note_source') saveRequests++;
      const mock = {
        list_chat_companions: { canRead: true, companions: [{ id: 'bot-1', name: 'Helper' }] },
        ask_companion: { sentAt: Date.now(), sentText: args.question },
        companion_reply: { state: 'replied', reply: { text: markdown } },
      }[tool];
      if (mock) {
        delete reply.error;
        reply.result = { ok: true, ...mock };
      }
    };
  }, `
    function hasBodyMath(root) {
      if (!root) return false;
      const maths = [...root.querySelectorAll('math')];
      const hasFrac = Boolean(root.querySelector('math mfrac'));
      const hasBlock = Boolean(root.querySelector('math[display="block"]'));
      const hasError = root.querySelector('.md-math-error')?.textContent.includes('\\\\frac{1}{');
      const hasInlineCode = [...root.querySelectorAll('code, .cm-atomic-inline-code')].some((el) => el.textContent === '$not_math$');
      const text = root.textContent || '';
      const keepsCurrency = text.includes('$5 to $10') && !root.querySelector('.cm-atomic-highlight, mark');
      return maths.length >= 4 && hasFrac && hasBlock && hasError && hasInlineCode && keepsCurrency;
    }
    let step = 0;
    const tick = setInterval(() => {
      const editor = document.querySelector('#doc .cm-editor');
      if (step === 0 && hasBodyMath(editor) && !editor.querySelector('.cm-atomic-em')) {
        document.body.dataset.latexNote = 'rendered';
        editor.querySelector('.cm-math-inline').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        step++;
      } else if (step === 1 && editor?.querySelector('.cm-math-inline-source')?.textContent.includes('x_1 + x_2')) {
        document.body.dataset.latexInlineEdit = 'source';
        editor.querySelector('.cm-math-block').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        step++;
      } else if (step === 2 && editor?.querySelector('.cm-math-block-source') && editor.querySelector('.cm-math-live-preview math[display="block"]')) {
        document.body.dataset.latexBlockEdit = 'live-preview';
        editor.querySelector('.cm-content').blur();
        step++;
      } else if (step === 3 && editor && !editor.querySelector('.cm-math-block-source') && editor.querySelectorAll('.cm-math-block math[display="block"]').length === 2) {
        document.body.dataset.latexBlur = 'rendered';
        document.querySelector('#btn-ask').click();
        step++;
      } else if (step === 4 && !document.querySelector('#btn-ask-send').disabled) {
        document.querySelector('#ask-input').value = 'Show math';
        document.querySelector('#ask-form').requestSubmit();
        step++;
      } else if (step === 5 && hasBodyMath(document.querySelector('#ask-sheet'))) {
        document.body.dataset.latexReply = 'rendered';
        document.querySelector('#btn-ask-close').click();
        document.querySelector('[data-tab="daily"]').click();
        step++;
      } else if (step === 6 && hasBodyMath(document.querySelector('#daily-body'))) {
        document.body.dataset.latexDaily = 'rendered';
        clearInterval(tick);
      }
    }, 50);
  `);
  await page.waitFor(/data-latex-note="rendered"/);
  await page.waitFor(/data-latex-inline-edit="source"/);
  await page.waitFor(/data-latex-block-edit="live-preview"/);
  await page.waitFor(/data-latex-blur="rendered"/);
  await page.waitFor(/data-latex-reply="rendered"/);
  await page.waitFor(/data-latex-daily="rendered"/);
  assert.equal(saveRequests, 0, 'viewing and focusing LaTeX must not dirty or save the note');

  // Also verify single-file MCP page.html renders body LaTeX cleanly with zero external scripts.
  const mcpPage = await openInChrome(t, chrome, async ({ vault }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), '# Plan\n\n' + markdown + '\n');
  }, `
    const tick = setInterval(() => {
      const editor = document.querySelector('#doc .cm-editor');
      if (editor?.querySelector('math mfrac') && editor.querySelector('math[display="block"]') && editor.querySelector('.md-math-error')) {
        document.body.dataset.mcpLatex = 'rendered';
        clearInterval(tick);
      }
    }, 50);
  `, '', { mode: 'mcp' });
  await mcpPage.waitFor(/data-mcp-latex="rendered"/);
  assert.ok(!mcpPage.requests.includes('/ui/mermaid-vendor.js'));
});

test('table LaTeX renders escaped pipes, matrices, and display formulas and round-trips through editing', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const markdown = [
    '| Formula | Pipe & Matrix | Display |',
    '| :-- | :--: | --: |',
    '| $x_1 + x_2 = \\sqrt{y}$ | $P(A\\|B) = \\frac{P(A \\cap B)}{P(B)}$ and $\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}$ | $$E = mc^2$$ |',
    '',
  ].join('\n');
  let saved;
  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    const note = path.join(vault, 'Plan.md');
    await fs.writeFile(note, markdown);
    await rpc('daily_note', { action: 'append', content: markdown, timestamp: false });
    return async (tool, _args, reply) => {
      if (tool === 'save_note_source' && !reply.error) saved = await fs.readFile(note, 'utf8');
    };
  }, `
    function matchesTableMath(table) {
      if (!table) return false;
      const cells = [...table.querySelectorAll('tbody td')].map((td) => td.querySelector('.cm-atomic-table-rendered') ?? td);
      if (cells.length !== 3) return false;
      const hasSqrt = Boolean(cells[0].querySelector('math msqrt'));
      const hasFracAndMatrix = Boolean(cells[1].querySelector('math mfrac') && cells[1].querySelector('math mtable'));
      // Table pipe escape \\| must render as single | rather than double-bar norm (‖).
      const singlePipe = [...cells[1].querySelectorAll('math mi, math mo')].some((el) => el.textContent.trim() === '|') &&
        ![...cells[1].querySelectorAll('math mi, math mo')].some((el) => el.textContent.includes('‖'));
      const hasDisplay = Boolean(cells[2].querySelector('math[display="block"]'));
      return hasSqrt && hasFracAndMatrix && singlePipe && hasDisplay;
    }
    let step = 0;
    const tick = setInterval(() => {
      const table = document.querySelector('#doc .cm-atomic-table table');
      if (step === 0 && matchesTableMath(table)) {
        const source = table.querySelector('tbody td .cm-atomic-table-cell-source');
        source.focus();
        // Inside focused cell, LaTeX underscores must stay intact inside .cm-atomic-table-math (no hidden em marks).
        const intactSource = Boolean(source.querySelector('.cm-atomic-table-math')) && !source.querySelector('.cm-atomic-em-wrap');
        if (!intactSource) return;
        source.textContent += ' + z';
        source.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
        source.blur();
        document.body.dataset.tableLatexLive = 'edited';
        step++;
      } else if (step === 1 && document.querySelector('#save-state')?.textContent === 'Saved') {
        document.querySelector('[data-tab="daily"]').click();
        step++;
      } else if (step === 2 && matchesTableMath(document.querySelector('#daily-body table'))) {
        document.body.dataset.tableLatexDaily = 'rendered';
        clearInterval(tick);
      }
    }, 50);
  `);
  await page.waitFor(/data-table-latex-live="edited"/);
  await page.waitFor(/data-table-latex-daily="rendered"/);
  assert.equal(saved, markdown.replace('$x_1 + x_2 = \\sqrt{y}$', '$x_1 + x_2 = \\sqrt{y}$ + z'));
});

test('LaTeX edge cases: nested containers, callout math, highlight math, header escapes, >25KB fallback, narrow overflow, and Backspace', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const oversized = '$$\n' + 'x+'.repeat(13000) + '1\n$$';
  const longInline = '$\\text{VeryLongUnbreakableInlineFormulaIdentifierForNarrowPaneScrollVerification0123456789} = \\frac{1}{2}$';
  const markdown = [
    '> > $$',
    '> > a + b',
    '> > $$',
    '',
    '10. $$',
    '    c + d',
    '    $$',
    '',
    '- $$',
    '',
    'outside',
    '',
    '$$',
    '',
    '> [!note]',
    '> $$',
    '> p + q',
    '> $$',
    '',
    '==before $u==v$ after==',
    '',
    '| A\\\\| B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    longInline,
    '',
    'Before $a [[Thing]]+b$ end',
    '',
    oversized,
    '',
    '| SetextNotTable |',
    '-',
    'ordinary text',
    '',
    'ListNotTable | B',
    '- | -',
    '1 | 2',
  ].join('\n');

  // Also test upstream 65,536 autocompleted-cell cutoff in mdParser table rule (200 cols * 329 short rows = 65,471 <= 65,536; row 330 stops).
  const wideShortTable = [
    '| ' + Array.from({ length: 200 }, (_, i) => 'C' + i).join(' | ') + ' |',
    '| ' + Array(200).fill('---').join(' | ') + ' |',
    ...Array(340).fill('x'),
  ].join('\n');

  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), '# Plan\n\n' + markdown + '\n');
    await rpc('daily_note', { action: 'append', content: markdown + '\n\n' + wideShortTable, timestamp: false });
    return (tool, args, reply) => {
      const mock = {
        list_chat_companions: { canRead: true, companions: [{ id: 'bot-1', name: 'Helper' }] },
        ask_companion: { sentAt: Date.now(), sentText: args.question },
        companion_reply: { state: 'replied', reply: { text: longInline } },
      }[tool];
      if (mock) {
        delete reply.error;
        reply.result = { ok: true, ...mock };
      }
    };
  }, `
    document.body.style.width = '240px';
    function hasEdgeCases(root, isEditor) {
      if (!root) return false;
      const blocks = [...root.querySelectorAll('math[display="block"]')];
      const hasOutsideNotInMath = [...root.querySelectorAll(isEditor ? '.cm-line' : 'p')].some((el) => el.textContent.trim() === 'outside');
      const hasTable = [...root.querySelectorAll('table')].some((tbl) => tbl.querySelectorAll('thead th').length === 2);
      const hasOversizedErr = Boolean(root.querySelector('.md-math-error'));
      const highlightMath = isEditor
        ? Boolean(root.querySelector('.cm-atomic-highlight') && [...root.querySelectorAll('math')].some((m) => m.textContent.includes('u') && m.textContent.includes('v')))
        : Boolean(root.querySelector('mark math'));
      return blocks.length >= 3 && hasOutsideNotInMath && hasTable && hasOversizedErr && highlightMath;
    }
    let step = 0;
    const tick = setInterval(() => {
      const editor = document.querySelector('#doc .cm-editor');
      if (step === 0 && hasEdgeCases(editor, true)) {
        document.body.dataset.edgeEditor = 'ok';
        // Open the inline math containing [[Thing]], place caret right after ]], and press Backspace:
        // wikiLinks keymap must NOT hijack Backspace inside math.
        const mathSpan = [...editor.querySelectorAll('.cm-math-inline')].find((el) => el.textContent.includes('Thing'));
        if (!mathSpan) return;
        mathSpan.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        step++;
      } else if (step === 1 && editor?.querySelector('.cm-math-inline-source')?.textContent.includes('[[Thing]]')) {
        const src = editor.querySelector('.cm-math-inline-source');
        const walker = document.createTreeWalker(src, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node && !node.data.includes('[[Thing]]')) node = walker.nextNode();
        if (node) {
          const offset = node.data.indexOf('[[Thing]]') + '[[Thing]]'.length;
          window.getSelection().collapse(node, offset);
          document.dispatchEvent(new Event('selectionchange'));
          step++;
        }
      } else if (step === 2) {
        editor.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
        const srcText = editor.querySelector('.cm-math-inline-source')?.textContent ?? '';
        document.body.dataset.edgeBackspace = srcText.includes('$a [[Thing]+b$') ? 'not-hijacked' : ('unexpected:' + srcText);
        document.querySelector('#btn-ask').click();
        step++;
      } else if (step === 3 && !document.querySelector('#btn-ask-send').disabled) {
        document.querySelector('#ask-input').value = 'Long inline';
        document.querySelector('#ask-form').requestSubmit();
        step++;
      } else if (step === 4 && document.querySelector('#ask-sheet .md math')) {
        const replyBody = document.querySelector('#ask-sheet .md');
        const fitsReply = replyBody && replyBody.scrollWidth <= replyBody.clientWidth + 2;
        document.body.dataset.edgeReplyWidth = fitsReply ? 'fits' : ('overflow:' + replyBody?.scrollWidth + '>' + replyBody?.clientWidth);
        document.querySelector('#btn-ask-close').click();
        document.querySelector('[data-tab="daily"]').click();
        step++;
      } else if (step === 5 && hasEdgeCases(document.querySelector('#daily-body'), false)) {
        const daily = document.querySelector('#daily-body');
        const fitsDaily = daily.scrollWidth <= daily.clientWidth + 2;
        const setextPreserved = [...daily.querySelectorAll('h2')].some((h) => h.textContent.includes('| SetextNotTable |')) &&
          [...daily.querySelectorAll('p')].some((p) => p.textContent.trim() === 'ordinary text');
        const listPreserved = [...daily.querySelectorAll('p')].some((p) => p.textContent.trim() === 'ListNotTable | B') &&
          [...daily.querySelectorAll('ul li')].some((li) => li.textContent.includes('| -'));
        const tables = [...daily.querySelectorAll('table')];
        const wideTable = tables.find((tbl) => tbl.querySelectorAll('thead th').length === 200);
        const cappedRows = wideTable?.querySelectorAll('tbody tr').length === 329;
        document.body.dataset.edgeDaily = (fitsDaily && setextPreserved && listPreserved && cappedRows)
          ? 'fits'
          : ('fail:' + JSON.stringify({ fitsDaily, setextPreserved, listPreserved, rows: wideTable?.querySelectorAll('tbody tr').length }));
        clearInterval(tick);
      }
    }, 50);
  `);
  await page.waitFor(/data-edge-editor="ok"/);
  await page.waitFor(/data-edge-backspace="not-hijacked"/);
  await page.waitFor(/data-edge-reply-width="fits"/);
  await page.waitFor(/data-edge-daily="fits"/);
});

test('three-way heading parity across page preview, live editor, and backend scanner with safe HTML blocks', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const { extractNoteMetadata } = require('../obsidian-vault/node/lib/markdown.cjs');
  const tail = '# B\nkeep\n\n$$\ny\n$$\n# C\n';
  const cases = [
    { name: 'Case0_lazyPara', src: '# A\n- item\ncontinued\n\n  $$\n  x\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case1_u3000Math', src: '# A\n\u3000$$\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case2_emptyOrdInPara', src: '# A\n- item\n  1.\ncontinued\n\n  $$\n  x\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case3_crossQuoteSetext', src: '# A\n- > item\n  =====\ncontinued\n\n  $$\n  x\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case4_linkRefSetext', src: '# A\n- [id]: url\n  =====\ncontinued\n\n  $$\n  x\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case5_topMathInterrupt', src: '# A\n- item\n$$\n\nx\n$$\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case6_htmlDivBlock', src: '# A\n- item\n<div>\n\n  $$\n  x\n\n' + tail, expected: ['A', 'C'] },
    { name: 'Case7_htmlScriptSafe', src: '# A\n<script>window.__xss=1</script>\n# B\n', expected: ['A', 'B'] },
    { name: 'Case8_htmlDivMath', src: '# A\n<div>\n$$\n</div>\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case9_htmlCommentMath', src: '# A\n<!--\n$$\n-->\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case10_linkRefInvalid', src: '# A\n- [id]:\ncontinued with words\n\n  $$\n  x\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case11_linkRefMultiTitle', src: '# A\n- [id]: url "multi\n  line"\n  =====\ncontinued\n\n  $$\n  x\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case12_zero01Para', src: '# A\n- item\n01. more\n\n   $$\n   x\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case13_zero001Paren', src: '# A\n- item\n001) more\n\n    $$\n    x\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case14_plain1_2sp', src: '# A\n- item\n1. more\n\n  $$\n  x\n\n' + tail, expected: ['A', 'C'] },
    { name: 'Case15_plain1_3sp', src: '# A\n- item\n1. more\n\n   $$\n   x\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case16_refSameLineTitle', src: '# A\n[id]: /note "draft\n# B\nkeep"\n# C\n', expected: ['A', 'B', 'C'] },
    { name: 'Case17_refMultiLabel', src: '# A\n[draft\n# B\nkeep]: /note\n# C\n', expected: ['A', 'B', 'C'] },
    { name: 'Case18_refNextLineTitle', src: '# A\n[id]: /note\n"draft\n# B\nkeep"\n# C\n', expected: ['A', 'B', 'C'] },
    { name: 'Case19_htmlSourceAfterPara', src: '# A\np\n<source>\n$$\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case20_htmlSearchAfterPara', src: '# A\np\n<search>\n$$\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case21_divNbsp', src: '# A\np\n<div\u00a0class=x>\n$$\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case22_sourceNbsp', src: '# A\np\n<source\u00a0src=x>\n$$\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case23_searchNbsp', src: '# A\np\n<search\u00a0id=x>\n$$\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case24_refTitleTable', src: '# A\n- [id]: /u "title\n  A | B\n  ---|---\n  end"\n  =====\ncontinued\n\n  $$\n' + tail, expected: ['A', 'C'], expectPreviewH1: ['A', 'A | B\n---|---\nend"', 'C'], expectEditorH1: ['A', 'A | B', '---|---', 'end"', '', 'C'], expectTables: 0 },
    { name: 'Case25_refTitlePipeNotTable', src: '# A\n- [id]: /u "title\n  A | B\n  not-sep\n  end"\n  =====\ncontinued\n\n  $$\n  x\n\n' + tail, expected: ['A', 'B', 'C'] },
    { name: 'Case26_ordQuoteMath', src: '# A\n10. > $$\n    > x_q + 1\n    > $$\n\n$$\nz\n$$\n', expected: ['A'], expectBlocks: ['xq+1', 'z'] },
    { name: 'Case27_nestedBulletQuoteMath', src: '# A\n- outer\n  - > $$\n    > y_q + 2\n    > $$\n\n$$\nz\n$$\n', expected: ['A'], expectBlocks: ['yq+2', 'z'] },
    { name: 'Case28_atxPipeNbsp', src: '# A\n# B |\u00a0\n--- | ---\nkeep\n# C\n', expected: ['A', 'B |', 'C'] },
    { name: 'Case29_atxPipeBudget', src: '# A\n# B | budget\n--- | ---\nkeep\n# C\n', expected: ['A', 'B | budget', 'C'] },
    { name: 'Case30_fenceInfoPipe', src: '# A\n~~~a|b\n---|---\n# B\nkeep\n~~~\n# C\n', expected: ['A', 'C'] },
    { name: 'Case31_listShortRowLazy', src: '# A\n- A | B\n  --- | ---\n  row\ncontinued\n\n  $$\n  x\n\n' + tail, expected: ['A', 'B', 'C'], expectTableRows: 2 },
    { name: 'Case32_indentedOrd1', src: '# A\n 10. > $$\n     > x\n     > $$\n', expected: ['A'], expectBlocks: ['x'] },
    { name: 'Case33_indentedOrd2', src: '# A\n  10. > $$\n      > x\n      > $$\n', expected: ['A'], expectBlocks: ['x'] },
    { name: 'Case34_indentedOrd3', src: '# A\n   10. > $$\n       > x\n       > $$\n', expected: ['A'], expectBlocks: ['x'] },
    { name: 'Case35_tableExitStar', src: '# A\n- A | B\n  ---|---\n  row\n*\n\n  $$\n  x\n\n' + tail, expected: ['A', 'C'], expectTables: 1 },
    { name: 'Case36_tableExitPlus', src: '# A\n- A | B\n  ---|---\n  row\n+\n\n  $$\n  x\n\n' + tail, expected: ['A', 'C'], expectTables: 1 },
    { name: 'Case37_mathMultiPipeTable', src: '# A\n$$a|b\n---|---\n# B\nkeep\n$$\n# C\n', expected: ['A', 'C'], expectTables: 0, expectBlockCount: 1 },
    { name: 'Case38_mathSinglePipeTable', src: '# A\n$$a|b$$\n---|---\n# B\n', expected: ['A', 'B'], expectTables: 0, expectBlocks: ['a|b'] },
    { name: 'Case39_mathUnclosedPipeTable', src: '# A\n$$a|b\n---|---\n1 | 2\n\n# B\n', expected: ['A', 'B'], expectTables: 1, expectBlockCount: 0 },
    { name: 'Case40_type7HtmlPipeTable', src: '# A\n<widget title="a|b">\n---|---\n# B\nkeep\n\n# C\n', expected: ['A', 'C'], expectTables: 0, expectBlockCount: 0 },
    { name: 'Case41_plainPipeTable', src: '# A\nA | B\n---|---\n1 | 2\n\n# B\n', expected: ['A', 'B'], expectTables: 1, expectBlockCount: 0 },
    { name: 'Case42_introType7Pipe', src: '# A\nintro\n<widget title="a|b">\n---|---\n# B\nkeep\n\n# C\n', expected: ['A', 'C'], expectTables: 0 },
    { name: 'Case43_introType7NoPipe', src: '# A\nintro\n<widget title="ab">\n---|---\n# B\nkeep\n\n# C\n', expected: ['A', 'B', 'C'], expectTables: 0 },
    { name: 'Case44_quoteTableOrd2', src: '# A\n> A | B\n> ---|---\n> row\n2. item\n\n   $$\n   x\n\n' + tail, expected: ['A', 'C'], expectTables: 1, expectTableRows: 2 },
    { name: 'Case45_quoteTablePlain', src: '# A\n> A | B\n> ---|---\n> row\ncontinued\n\n   $$\n   x\n\n' + tail, expected: ['A', 'C'], expectTables: 1, expectTableRows: 2 },
    { name: 'Case46_quoteTableOrd1', src: '# A\n> A | B\n> ---|---\n> row\n1. item\n\n   $$\n   x\n\n' + tail, expected: ['A', 'B', 'C'], expectTables: 1, expectTableRows: 1 },
    { name: 'Case47_setextOverTable', src: 'A | B\n---|---\nr | s\n===\nafter\n', expected: ['A | B\n---|---\nr | s'], expectEditorH1: ['A | B', '---|---', 'r | s', ''], expectTables: 0, expectParagraphText: 'after' },
    { name: 'Case48_quoteParaOrd2', src: '# A\n> para\n2. item\n\n   $$\n   x\n\n' + tail, expected: ['A', 'C'] },
    { name: 'Case49_quoteTableLoneMathOrd2', src: '# A\n> A | B\n> ---|---\n> row\n> $$\n2. item\n\n   $$\n   x\n\n' + tail, expected: ['A', 'C'], expectTables: 1, expectTableRows: 3 },
    { name: 'Case50_quoteClosedMathOrd2', src: '# A\n> $$\n> z\n> $$\n2. item\n\n   $$\n   x\n\n' + tail, expected: ['A', 'B', 'C'], expectBlockCount: 2 },
    { name: 'Case51_setextH1BetweenAC', src: '# A\nA | B\n---|---\nr | s\n===\nkeep\n# C\n', expected: ['A', 'A | B\n---|---\nr | s', 'C'], expectEditorH1: ['A', 'A | B', '---|---', 'r | s', '', 'C'], expectTables: 0, expectParagraphText: 'keep' },
    { name: 'Case52_quoteEscapedMathOrd2', src: '# A\n> $$x\\$$\n2. item\n\n   $$\n   x\n\n' + tail, expected: ['A', 'C'] },
    { name: 'Case53_quoteHtmlCommentMathOrd2', src: '# A\n> <!--\n> $$\n> -->\n> para\n> $$\n2. item\n\n   $$\n   x\n\n' + tail, expected: ['A', 'C'] },
    { name: 'Case54_singleColSetextH2', src: '## A\n| Title |\n---\nkeep\n## C\n', expected: ['A', '| Title |', 'C'], expectPreviewH1: [], expectEditorH1: [], expectPreviewH2: ['A', '| Title |', 'C'], expectEditorH2: ['A', '| Title |', '', 'C'], expectTables: 0, expectParagraphText: 'keep' },
    { name: 'Case55_singleColPipeTable', src: '## A\n| Title |\n|---|\nkeep\n## C\n', expected: ['A', 'C'], expectPreviewH1: [], expectEditorH1: [], expectPreviewH2: ['A', 'C'], expectEditorH2: ['A', 'C'], expectTables: 1, expectTableRows: 1 },
    { name: 'Case56_listIndent1Math', src: '# A\n- item\n $$\n# B\nkeep\n$$\n# C\n', expected: ['A', 'C'], expectBlockCount: 1 },
    { name: 'Case57_selfClosingWidgetMath', src: '# A\n<widget/>\n$$\n\n# B\nkeep\n$$\n# C\n', expected: ['A', 'C'], expectBlockCount: 1 },
    { name: 'Case58_tableIndent4RowOrd2', src: '# A\na|b\n---|---\n    row\n2. item\n\n   $$\n# B\nkeep\n$$\n# C\n', expected: ['A', 'C'], expectTables: 1, expectBlockCount: 1 },
    { name: 'Case59_tableCurrencyWikilinkTag', src: '# A\n| a | b | c |\n|---|---|---|\n| $5 | [[Real]] #todo | US$ |\n', expected: ['A'], expectTables: 1, expectBlockCount: 0 },
  ];

  for (const c of cases) {
    assert.deepEqual(extractNoteMetadata(c.src).headings.map((h) => h.text), c.expected, 'backend:' + c.name);
  }

  let dailyIndex = 0;
  const page = await openInChrome(t, chrome, async ({ vault }) => {
    for (const c of cases) {
      await fs.writeFile(path.join(vault, c.name + '.md'), c.src);
    }
    return (tool, args, reply) => {
      if (tool === 'open_note_editor' && reply.result?.note?.path) {
        reply.result.note.title = reply.result.note.path.replace(/\.md$/, '');
      }
      if (tool === 'daily_note' && args.action === 'read') {
        const cur = cases[Math.min(dailyIndex, cases.length - 1)];
        delete reply.error;
        reply.result = {
          ok: true,
          exists: true,
          title: 'Daily-' + cur.name,
          date: 'Daily-' + cur.name,
          path: 'Daily/2026-12-11.md',
          content: cur.src,
        };
        dailyIndex++;
      }
    };
  }, `
    const cases = ${JSON.stringify(cases)};
    const results = [];
    let idx = 0;
    let phase = 'open-editor';
    let lastDailyTitle = '';
    const tick = setInterval(() => {
      if (idx >= cases.length) {
        const failed = results.filter((r) => !r.ok);
        document.body.dataset.threeWayParity = failed.length === 0 ? 'ok' : ('fail:' + JSON.stringify(failed));
        clearInterval(tick);
        return;
      }
      const c = cases[idx];
      if (phase === 'open-editor') {
        document.querySelector('[data-tab="browse"]')?.click();
        document.querySelector('#btn-back')?.click();
        const btn = [...document.querySelectorAll('.tree-row')].find((el) => el.textContent.trim() === c.name);
        if (!btn) return;
        btn.click();
        phase = 'read-editor';
      } else if (phase === 'read-editor') {
        const title = document.querySelector('#prev-title')?.textContent?.trim();
        const editor = document.querySelector('#doc .cm-editor');
        if (title !== c.name || !editor) return;
        const editorH1 = [...editor.querySelectorAll('.cm-line.cm-atomic-h1')]
          .map((el) => el.textContent.replace(/^#\\s*/, '').trim());
        const editorH2 = [...editor.querySelectorAll('.cm-line.cm-atomic-h2')]
          .map((el) => el.textContent.replace(/^##\\s*/, '').trim());
        const editorBlocks = [...editor.querySelectorAll('math[display="block"]')].map((m) => m.textContent.replace(/\\s+/g, ''));
        const editorMathBlocks = editor.querySelectorAll('.md-math-block').length;
        const editorTables = editor.querySelectorAll('table').length;
        const editorLines = [...editor.querySelectorAll('.cm-line')].map((el) => el.textContent.trim());
        results.push({ name: c.name, expected: c.expected, editorH1, editorH2, editorBlocks, editorMathBlocks, editorTables, editorLines });
        document.querySelector('[data-tab="daily"]')?.click();
        phase = 'read-daily';
      } else if (phase === 'read-daily') {
        const daily = document.querySelector('#daily-body');
        const dailyTitle = document.querySelector('#daily-title')?.textContent?.trim() ?? '';
        if (!daily || dailyTitle !== ('Daily-' + c.name) || !daily.querySelector('h1, h2')) return;
        const previewH1 = [...daily.querySelectorAll('h1')].map((h) => h.innerText.trim());
        const previewH2 = [...daily.querySelectorAll('h2')].map((h) => h.innerText.trim());
        const previewBlocks = [...daily.querySelectorAll('math[display="block"]')].map((m) => m.textContent.replace(/\\s+/g, ''));
        const previewMathBlocks = daily.querySelectorAll('.md-math-block').length;
        const previewTables = daily.querySelectorAll('table').length;
        const rawHtmlLeak = Boolean(daily.querySelector('div:not(.md-math-block):not(.md-table-wrap), script, source, search, widget')) || Boolean(window.__xss);
        const htmlTextKept = c.name === 'Case6_htmlDivBlock'
          ? daily.textContent.includes('<div>')
          : c.name === 'Case7_htmlScriptSafe'
            ? daily.textContent.includes('<script>window.__xss=1</script>')
            : c.name === 'Case19_htmlSourceAfterPara'
              ? daily.textContent.includes('<source>')
              : c.name === 'Case20_htmlSearchAfterPara'
                ? daily.textContent.includes('<search>')
                : c.name === 'Case40_type7HtmlPipeTable' || c.name === 'Case42_introType7Pipe'
                  ? daily.textContent.includes('<widget title="a|b">')
                  : true;
        const cur = results[idx];
        const expectedPreviewH1 = c.expectPreviewH1 ?? c.expected;
        const expectedEditorH1 = c.expectEditorH1 ?? c.expected;
        const blocksOk = (!c.expectBlocks || (
          JSON.stringify(cur.editorBlocks) === JSON.stringify(c.expectBlocks) &&
          JSON.stringify(previewBlocks) === JSON.stringify(c.expectBlocks)
        )) && (c.expectBlockCount === undefined || (
          cur.editorMathBlocks === c.expectBlockCount &&
          previewMathBlocks === c.expectBlockCount
        ));
        const tablesOk = c.expectTables === undefined || (
          cur.editorTables === c.expectTables &&
          previewTables === c.expectTables
        );
        const tableRowsOk = !c.expectTableRows || daily.querySelectorAll('table tbody tr').length === c.expectTableRows;
        const paraOk = !c.expectParagraphText || (
          [...daily.querySelectorAll('p')].some((p) => p.textContent.trim() === c.expectParagraphText) &&
          cur.editorLines.includes(c.expectParagraphText)
        );
        const h2Ok = (!c.expectPreviewH2 || JSON.stringify(previewH2) === JSON.stringify(c.expectPreviewH2)) &&
          (!c.expectEditorH2 || JSON.stringify(cur.editorH2) === JSON.stringify(c.expectEditorH2));
        cur.previewH1 = previewH1;
        cur.previewH2 = previewH2;
        cur.previewBlocks = previewBlocks;
        cur.previewTables = previewTables;
        cur.rawHtmlLeak = rawHtmlLeak;
        cur.htmlTextKept = htmlTextKept;
        cur.ok = JSON.stringify(previewH1) === JSON.stringify(expectedPreviewH1) &&
          JSON.stringify(cur.editorH1) === JSON.stringify(expectedEditorH1) &&
          h2Ok && !rawHtmlLeak && htmlTextKept && blocksOk && tablesOk && tableRowsOk && paraOk;
        idx++;
        phase = 'open-editor';
      }
    }, 25);
  `);
  try {
    await page.waitFor(/data-three-way-parity="ok"/, 20000);
  } catch (err) {
    throw new Error(err.message + ' | body=' + (/<body[^>]*>/.exec(page.dom)?.[0] ?? 'none'));
  }

  // P1 regression: incremental edit inserting a closing `$$` at EOF must invalidate previously
  // parsed blocks so the live editor immediately collapses the newly closed MathBlock.
  const incInitial = '# A\n$$\n\n# B\n' + 'long ordinary paragraph '.repeat(13) + '\n\n# C\nend\n';
  const incPage = await openInChrome(t, chrome, async ({ vault }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), incInitial);
    return () => {};
  }, `
    let phase = 'edit';
    const tick = setInterval(() => {
      const cm = document.querySelector('#doc .cm-editor');
      const content = cm?.querySelector('.cm-content');
      if (!cm || !content) return;
      if (phase === 'edit') {
        const h1Before = [...cm.querySelectorAll('.cm-line.cm-atomic-h1')].map((el) => el.textContent.replace(/^#\\s*/, '').trim());
        const mathBefore = cm.querySelectorAll('.md-math-block').length;
        if (JSON.stringify(h1Before) !== JSON.stringify(['A', 'B', 'C']) || mathBefore !== 0) return;
        const lines = cm.querySelectorAll('.cm-line');
        const lastLine = lines[lines.length - 1];
        if (!lastLine) return;
        content.focus();
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(lastLine);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('insertText', false, '$$\\n');
        phase = 'verify';
      } else if (phase === 'verify') {
        const h1After = [...cm.querySelectorAll('.cm-line.cm-atomic-h1')].map((el) => el.textContent.replace(/^#\\s*/, '').trim());
        const mathAfter = cm.querySelectorAll('.md-math-block').length;
        if (JSON.stringify(h1After) === JSON.stringify(['A']) && mathAfter === 1) {
          document.body.dataset.incrementalMath = 'ok';
          clearInterval(tick);
        }
      }
    }, 30);
  `);
  await incPage.waitFor(/data-incremental-math="ok"/, 15000);

  // P0 + P1 + P2 real Chrome Daily regression: standalone CR task toggle toggles the exact clicked
  // line without corrupting CR endings, bare URLs keep query/fragment, brackets render inner math/em,
  // and table overflow preserves trailing prose.
  const wideRow = (x) => Array(257).fill(x).join('|');
  const dailyDoc = [
    '# A\nfirst\r# B\nkeep\n# C\n- [ ] first\n- [ ] second',
    'https://example.org?ticket=42 and https://example.org#current',
    '[sum $x$ or *y*]',
    wideRow('field') + '\n' + wideRow('---') + '\n' + 'item\n'.repeat(256) + 'final recorded total',
    '# Next',
  ].join('\n\n') + '\n';
  let dailyFilePath = '';
  const crDailyPage = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    const res = await rpc('daily_note', { action: 'read' });
    dailyFilePath = path.join(vault, res.path);
    await fs.mkdir(path.dirname(dailyFilePath), { recursive: true });
    await fs.writeFile(dailyFilePath, dailyDoc);
    return () => {};
  }, `
    let phase = 'open-daily';
    const tick = setInterval(() => {
      if (phase === 'open-daily') {
        document.querySelector('[data-tab="daily"]')?.click();
        phase = 'click-task';
      } else if (phase === 'click-task') {
        const body = document.querySelector('#daily-body');
        const boxes = body?.querySelectorAll('input.md-check');
        if (!boxes || boxes.length < 2) return;
        const links = [...body.querySelectorAll('a')].map((a) => a.getAttribute('href'));
        const hasUrls = links.includes('https://example.org?ticket=42') && links.includes('https://example.org#current');
        const hasBracketMath = Boolean(body.querySelector('math') && body.querySelector('em')?.textContent === 'y');
        const hasOverflowText = body.textContent.includes('final recorded total') && [...body.querySelectorAll('h1')].some((h) => h.textContent.trim() === 'Next');
        if (!hasUrls || !hasBracketMath || !hasOverflowText) {
          document.body.dataset.crDaily = 'fail:' + JSON.stringify({ links, hasBracketMath, hasOverflowText });
          clearInterval(tick);
          return;
        }
        boxes[0].click();
        phase = 'wait-checked';
      } else if (phase === 'wait-checked') {
        const boxes = document.querySelectorAll('#daily-body input.md-check');
        if (boxes.length >= 2 && boxes[0].checked && !boxes[1].checked) {
          document.body.dataset.crDaily = 'ok';
          clearInterval(tick);
        }
      }
    }, 40);
  `);
  await crDailyPage.waitFor(/data-cr-daily="ok"/, 15000);
  const dailyAfter = await fs.readFile(dailyFilePath, 'utf8');
  assert.equal(dailyAfter, dailyDoc.replace('- [ ] first', '- [x] first'));

  // P1 regressions: Daily task toggle with empty LF frontmatter, pure-CR frontmatter,
  // and external prepend between preview and click (must refresh instead of toggling wrong line).
  const dailyEdgeCases = [
    {
      name: 'empty-fm',
      initial: '---\n---\n- [ ] first\n- [ ] second\n- [ ] third\n',
      clickIndex: 2,
      expected: '---\n---\n- [ ] first\n- [ ] second\n- [x] third\n',
    },
    {
      name: 'cr-fm',
      initial: '---\rtitle: Daily\r---\r- [ ] first\r- [ ] second\r- [ ] third\r- [ ] fourth\r',
      clickIndex: 0,
      expected: '---\rtitle: Daily\r---\r- [x] first\r- [ ] second\r- [ ] third\r- [ ] fourth\r',
    },
  ];
  for (const tc of dailyEdgeCases) {
    let targetFile = '';
    const p = await openInChrome(t, chrome, async ({ vault, rpc }) => {
      const res = await rpc('daily_note', { action: 'read' });
      targetFile = path.join(vault, res.path);
      await fs.mkdir(path.dirname(targetFile), { recursive: true });
      await fs.writeFile(targetFile, tc.initial);
      return () => {};
    }, `
      let phase = 'open';
      const tick = setInterval(() => {
        if (phase === 'open') {
          document.querySelector('[data-tab="daily"]')?.click();
          phase = 'click';
        } else if (phase === 'click') {
          const boxes = document.querySelectorAll('#daily-body input.md-check');
          if (boxes.length <= ${tc.clickIndex}) return;
          boxes[${tc.clickIndex}].click();
          phase = 'wait';
        } else if (phase === 'wait') {
          const boxes = document.querySelectorAll('#daily-body input.md-check');
          if (boxes[${tc.clickIndex}]?.checked) {
            document.body.dataset.dailyEdge = 'ok';
            clearInterval(tick);
          }
        }
      }, 30);
    `);
    await p.waitFor(/data-daily-edge="ok"/, 12000);
    assert.equal(await fs.readFile(targetFile, 'utf8'), tc.expected, tc.name);
  }

  let staleFile = '';
  let staleRel = '';
  let staleRpc;
  let prepended = false;
  const staleInitial = '- [ ] alpha\n- [ ] beta\n- [ ] gamma\n';
  const stalePage = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    staleRpc = rpc;
    const res = await rpc('daily_note', { action: 'read' });
    staleRel = res.path;
    staleFile = path.join(vault, res.path);
    await fs.mkdir(path.dirname(staleFile), { recursive: true });
    await fs.writeFile(staleFile, staleInitial);
    return async (tool) => {
      if (tool === 'daily_note' && !prepended) {
        prepended = true;
        await staleRpc('write_note', { path: staleRel, mode: 'prepend', content: '- [ ] inserted' });
      }
    };
  }, `
    let phase = 'open';
    const tick = setInterval(() => {
      if (phase === 'open') {
        document.querySelector('[data-tab="daily"]')?.click();
        phase = 'click-stale';
      } else if (phase === 'click-stale') {
        const boxes = document.querySelectorAll('#daily-body input.md-check');
        if (boxes.length !== 3) return;
        boxes[2].click();
        phase = 'wait-refreshed';
      } else if (phase === 'wait-refreshed') {
        const boxes = document.querySelectorAll('#daily-body input.md-check');
        if (boxes.length === 4 && [...boxes].every((b) => !b.checked)) {
          document.body.dataset.dailyStale = 'refreshed';
          clearInterval(tick);
        }
      }
    }, 40);
  `);
  await stalePage.waitFor(/data-daily-stale="refreshed"/, 12000);
  assert.equal(await fs.readFile(staleFile, 'utf8'), '- [ ] inserted\n\n' + staleInitial);
});

for (const mode of ['local', 'mcp']) {
  test(mode + ' editor sends its revision and sees a same-time replacement', { skip: !chrome && 'no Chrome found' }, async (t) => {
    let revision, saved, polled;
    const page = await openInChrome(t, chrome, async ({ vault }) => {
      const note = path.join(vault, 'Plan.md');
      await fs.writeFile(note, 'initial');
      return async (tool, args, reply) => {
        if (tool === 'open_note_editor') revision = reply.result?.source?.revision;
        if (tool === 'save_note_source' && reply.result) {
          saved = { expected: args.expectedRevision, actual: reply.result.revision, text: await fs.readFile(note, 'utf8') };
          await fs.writeFile(note + '.swap', 'Z'.repeat(saved.text.length));
          const time = reply.result.mtimeMs / 1000;
          await fs.utimes(note + '.swap', time, time);
          await fs.rename(note + '.swap', note);
        }
        if (tool === 'read_note_source' && reply.result?.source?.startsWith('ZZZ')) polled = args.knownRevision;
      };
    }, "const timer = setInterval(() => { const el = document.querySelector('#doc .cm-content'); if (el?.textContent === 'initial') { clearInterval(timer); el.focus(); document.execCommand('insertText', false, 'edit'); } }, 50);", '', { mode });
    await page.waitFor(/ZZZZZZZZZZZ/, 12000);
    assert.match(revision, /^[0-9a-f]{64}$/);
    assert.match(saved.text, /edit/);
    assert.equal(saved.expected, revision);
    assert.equal(polled, saved.actual);
    assert.notEqual(polled, revision);
  });
}

test('sidebar discovers vaults automatically, toggles local-only and keeps daily drafts separate', { skip: !chrome && 'no Chrome found' }, async t => {
  const id = 'cindy-remote:win:00000000-0000-4000-8000-000001abcdef';
  const otherId = 'cindy-remote:win:00000000-0000-4000-8000-000002abcdef';
  const peers = [{ id: 'win', name: 'Windows' }];
  let visibility;
  const page = await openInChrome(t, chrome, async ({ rpc }) => {
    const {activeVault} = await rpc('vault_status', { _workbench: true });
    return async (tool, args, reply) => {
      if (tool === 'remote_local_only') visibility = args;
      if (tool === 'remote_devices' || tool === 'remote_local_only') {
        delete reply.error;
        reply.result = { available: true, online: true, peers, vaults: [{...activeVault, localOnly: !!visibility?.localOnly}] };
      }
      if (tool === 'remote_catalog') {
        delete reply.error;
        reply.result = { vaults: [id, otherId].map(id => ({ id, name: 'Remote notes', access: 'read' })) };
      }
      if (tool === 'vault_status' && args.vault === id) {
        delete reply.error;
        const status = await rpc('vault_status', { _workbench: true });
        const activeVault = { id, peer: 'win', name: 'Remote notes', exists: true };
        reply.result = { ...status, activeVault, vaults: [activeVault], writePolicy: { readOnly: true, writeFolders: null } };
      }
    };
  }, `
    LocalWorkbench.prototype.supportsRemoteVaults = true;
    const probe = setInterval(async () => {
      const select = document.querySelector('#vault-select');
      if (!document.body.classList.contains('reading') || !select.querySelector('option[value^="cindy-remote:"]')) return;
      clearInterval(probe);
      const local = select.value;
      await document.querySelector('#btn-back').onclick();
      const toggle = document.querySelector('#share-list input');
      if (toggle.checked || select.querySelector('option[value^="device:"]')) return;
      toggle.checked = true;
      await toggle.onchange();
      const daily = document.querySelector('#daily-input');
      daily.value = 'local draft';
      const remote = select.querySelector('option[value^="cindy-remote:"]');
      if (!remote?.textContent.includes('Windows / Remote notes · 1abcdef') ||
          !remote.nextElementSibling?.textContent.includes('Remote notes · 2abcdef')) {
        document.body.dataset.popupIssue = 'duplicate vault names';
        return;
      }
      // Native popup windows may be white even when the sidebar is dark.
      // Each group and option needs its own opaque foreground/background pair.
      for (const theme of ['dark', 'light', 'dark']) {
        window.__setHostTheme(theme);
        const picker = getComputedStyle(select);
        if (picker.appearance === 'base-select' &&
            (picker.alignItems !== 'center' || picker.whiteSpace !== 'nowrap' || picker.overflowX !== 'hidden')) {
          document.body.dataset.popupIssue = 'vault label alignment';
          return;
        }
        const rows = document.querySelectorAll('#vault-select :is(option, optgroup), #vault-write-scope option');
        const dark = theme === 'dark';
        if (select.querySelectorAll('optgroup').length < 2) { document.body.dataset.popupIssue = 'groups'; return; }
        for (const row of rows) {
          const style = getComputedStyle(row);
          if (row.matches(':checked, :disabled') || row.closest('select:disabled')) continue;
          if (style.color !== (dark ? 'rgb(242, 242, 245)' : 'rgb(24, 24, 27)') ||
              style.backgroundColor !== (dark ? 'rgb(24, 24, 27)' : 'rgb(255, 255, 255)')) {
            document.body.dataset.popupIssue = [theme,row.textContent,style.color,style.backgroundColor].join(' ');
            return;
          }
        }
      }
      select.value = remote.value;
      await select.onchange();
      if (daily.value || !document.querySelector('#btn-new-note').disabled ||
          !document.querySelector('#vault-write-settings').classList.contains('hidden') ||
          !document.querySelector('#remote-sharing').classList.contains('hidden')) return;
      select.value = local;
      await select.onchange();
      if (daily.value === 'local draft' && !document.querySelector('#btn-new-note').disabled) {
        document.body.dataset.deviceSwitch = 'ok';
      }
    }, 50);
  `);
  await page.waitFor(/data-device-switch="ok"|data-popup-issue=/);
  assert.doesNotMatch(page.dom.match(/data-popup-issue="[^"]*"/)?.[0] || '', /data-popup-issue/);
  assert.equal(visibility.localOnly, true);
  assert.ok(!Object.hasOwn(visibility,'peer'));
});

test('back to search re-queries saved text and removes notes that no longer match', { skip: !chrome && 'no Chrome found' }, async t => {
  const page = await openInChrome(t, chrome, async ({ vault }) => {
    await fs.writeFile(path.join(vault, 'Plan.md'), 'needle oldtext');
  }, `
    const $ = id => document.querySelector(id);
    const pause = () => new Promise(resolve => setTimeout(resolve, 35));
    async function waitFor(test) { for (let n = 0; n < 110; n++) { if (test()) return; await pause(); } throw Error('timeout'); }
    async function edit(value) {
      $('#note-list button').click();
      await waitFor(() => $('#doc .cm-content')?.textContent.includes('needle'));
      const editor = $('#doc .cm-content');
      editor.focus();
      document.getSelection().selectAllChildren(editor);
      document.execCommand('insertText', false, value);
      await pause();
      await $('#btn-back').onclick();
    }
    (async () => {
      await waitFor(() => $('#doc .cm-content')?.textContent.includes('oldtext'));
      await $('#btn-back').onclick();
      $('#search-input').value = 'needle';
      $('#search-form').requestSubmit();
      await waitFor(() => $('#note-list').textContent.includes('oldtext'));
      await edit('needle updated');
      await waitFor(() => $('#note-list').textContent.includes('updated'));
      await edit('unrelated');
      await waitFor(() => $('#note-list').textContent.includes('No matching notes'));
      document.body.dataset.searchAfterSave = 'pass';
    })();
  `);
  await page.waitFor(/data-search-after-save="pass"/);
});

test('overlapping saves expose both texts and keep the other editor’s version intact', { skip: !chrome && 'no Chrome found' }, async t => {
  let file;
  const page = await openInChrome(t, chrome, async ({vault}) => {
    file = path.join(vault, 'Plan.md');
    await fs.writeFile(file,'base text');
    return async (tool) => {
      if (tool === 'open_note_editor') await fs.writeFile(file,'other device version');
    };
  }, `
    const probe = setInterval(() => {
      const editor = document.querySelector('#doc .cm-content');
      if (editor?.textContent === 'base text') {
        editor.focus();
        document.execCommand('insertText', false, 'my change ');
      }
      if (editor?.textContent.includes('my change') &&
          !document.querySelector('#edit-conflict').classList.contains('hidden') &&
          document.querySelector('#conflict-source').textContent === 'other device version') {
        clearInterval(probe);
        document.body.dataset.twoVersions = 'ok';
      }
    }, 40);
  `);
  await page.waitFor(/data-two-versions="ok"/);
  assert.equal(await fs.readFile(file,'utf8'), 'other device version');
});

// Runs the plugin's own main.js next to the pages it opens. Only the Cindy host is simulated.
// Opens a page that hosts the real main.js, connects it to the real worker, and returns what the page posts to
// /result. Settings are kept in the given object, as Cindy keeps them for the plugin.
async function runHarness(t, { fixture, home, harness, settings }) {
  const child = spawn(process.execPath, [worker], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_STATE_HOME: home },
  });
  const exited = once(child, 'exit');
  const replies = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const response = JSON.parse(line);
    replies.get(response.id)?.(response);
    replies.delete(response.id);
  });
  let next = 0;
  let report;
  const reported = new Promise((resolve) => { report = resolve; });
  const server = http.createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://x');
    let body = '';
    for await (const chunk of request) body += chunk;
    const json = (value) => response.setHeader('content-type', 'application/json').end(JSON.stringify(value));
    if (pathname === '/result') { report(body); response.end(); return; }
    if (pathname === '/harness.html') { response.setHeader('content-type', 'text/html').end(harness); return; }
    if (pathname === '/wake') { json({}); return; }
    if (pathname === '/app-context') { json({ context: { uiLocale: 'en', theme: 'light' } }); return; }
    if (pathname === '/kv') {
      if (request.method !== 'PUT') { json(settings); return; }
      for (const key of Object.keys(settings)) delete settings[key];
      Object.assign(settings, JSON.parse(body));
      response.statusCode = 204;
      response.end();
      return;
    }
    if (pathname === '/worker') {
      const id = ++next;
      const answer = await new Promise((resolve) => {
        replies.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, ...JSON.parse(body) }) + '\n');
      });
      json(answer.error ? { ok: false, message: answer.error.message, data: answer.error.data } : { ok: true, result: answer.result });
      return;
    }
    const file = ['/main.js', '/settings.html', '/settings.js'].includes(pathname) ? path.join(ui, '..', pathname)
      : pathname.startsWith('/ui/') && path.join(ui, path.basename(pathname));
    if (!file || !existsSync(file)) { response.statusCode = 404; response.end(); return; }
    response.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'text/html').end(await fs.readFile(file));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--user-data-dir=' + path.join(fixture, 'chrome'),
    `http://127.0.0.1:${server.address().port}/harness.html`,
  ], { stdio: 'ignore' });
  const closed = once(browser, 'exit');
  t.after(async () => {
    browser.kill();
    await closed;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    child.stdin.end();
    await exited;
    await fs.rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const timeout = new Promise((resolve) => setTimeout(resolve, 45000, 'No result from the browser').unref());
  return Promise.race([reported, timeout]);
}

test('a file link opens its note in the tab of the current task, whether or not the tab is already open', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-file-link-')));
  const home = path.join(fixture, 'home');
  const [first, second] = ['first', 'second'].map((name) => path.join(fixture, name));
  for (const folder of [home, first, second]) await fs.mkdir(folder);
  await fs.writeFile(path.join(first, 'One.md'), 'body of one');
  await fs.writeFile(path.join(second, 'Two.md'), 'body of two');
  await fs.writeFile(path.join(fixture, 'Outside.md'), 'not in a vault');

  const harness = `<!doctype html><body><script>
    const SESSION = 'task-1';
    const listeners = [];
    const replies = new Map();
    window.dialogs = 0;
    const tab = (session) => document.querySelector('iframe[data-session="' + session + '"]');
    function openTab(session) {
      const frame = document.createElement('iframe');
      frame.dataset.session = session;
      frame.style = 'width:600px;height:500px';
      frame.src = '/ui/local-workbench.html?session=' + session;
      document.body.append(frame);
    }
    window.cindy = {
      onHostMessage: (listener) => listeners.push(listener),
      send: async (message) => { replies.get(message.requestId)?.(message.ok); },
      confirm: async () => { window.dialogs++; }, form: async () => { window.dialogs++; },
      taskView: async ({ peek, sessionId } = {}) => {
        if (peek) return { ok: true, sessionId: SESSION };
        if (!tab(sessionId)) openTab(sessionId);
        return { ok: true, sessionId };
      },
      node: { request: async ({ method, params }) =>
        (await fetch('/worker', { method: 'POST', body: JSON.stringify({ method, params }) })).json() },
    };
    const openFile = (path) => new Promise((resolve) => {
      const requestId = crypto.randomUUID();
      replies.set(requestId, resolve);
      for (const listener of listeners) listener({ type: 'event', name: 'open-file', requestId, data: { path } });
    });
    const text = (session) => tab(session)?.contentDocument?.querySelector('#doc .cm-content')?.textContent ?? '';
    async function waitFor(check, what) {
      for (let i = 0; i < 250; i++) { if (check()) return; await new Promise((done) => setTimeout(done, 40)); }
      throw new Error('Timed out: ' + what + ' | ' + text(SESSION) + ' | ' + tab(SESSION)?.contentDocument?.querySelector('#status')?.textContent);
    }
  </script><script src="/main.js"></script><script>
    (async () => {
      const [one, two, outside] = ${JSON.stringify([path.join(first, 'One.md'), path.join(second, 'Two.md'), path.join(fixture, 'Outside.md')])};
      openTab('task-2');
      if (await openFile(outside) !== false || tab(SESSION)) throw new Error('A file outside the vaults was taken over');
      // The tab is not open yet, and the note is not in the default vault.
      if (await openFile(two) !== true) throw new Error('The note was refused');
      await waitFor(() => text(SESSION).includes('body of two'), 'first note');
      // An edit still waiting to be saved survives moving to a note in another vault.
      const frame = tab(SESSION);
      frame.contentWindow.focus();
      frame.contentDocument.querySelector('#doc .cm-content').focus();
      frame.contentDocument.execCommand('insertText', false, 'edited ');
      await waitFor(() => text(SESSION).includes('edited'), 'edit');
      if (await openFile(one) !== true) throw new Error('The second note was refused');
      await waitFor(() => text(SESSION).includes('body of one'), 'second note');
      // Two links in quick succession end on the last one.
      await Promise.all([openFile(one), openFile(two)]);
      await waitFor(() => text(SESSION).includes('body of two'), 'last of two notes');
      if (document.querySelectorAll('iframe').length !== 2) throw new Error('A second tab was opened');
      if (text('task-2')) throw new Error('The tab of another task moved');
      if (window.dialogs) throw new Error('A host dialog was shown');
      return 'pass';
    })().catch((error) => String(error)).then((body) => fetch('/result', { method: 'POST', body }));
  </script></body>`;

  assert.equal(await runHarness(t, { fixture, home, harness, settings: { custom_vaults: [first, second], default_vault: first } }), 'pass');
  assert.match(await fs.readFile(path.join(second, 'Two.md'), 'utf8'), /edited/);
  assert.equal(await fs.readFile(path.join(first, 'One.md'), 'utf8'), 'body of one');
});

// A vault on another computer, answered by the same worker. `old` is a computer whose plugin cannot say who changed what.
test('the settings page refuses a default vault that was never added, and says how to add it', { skip: !chrome && 'no Chrome found' }, async (t) => {
  const fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-settings-')));
  const home = path.join(fixture, 'home');
  const [first, second, fresh, twin] = ['first', 'second', 'fresh', 'other/first'].map((name) => path.join(fixture, name));
  for (const folder of [home, first, second, path.join(fresh, '.obsidian'), twin]) await fs.mkdir(folder, { recursive: true });
  const gone = path.join(fixture, 'gone');
  const settings = { custom_vaults: [first, second, twin], default_vault: gone, inbox_folder: 'Inbox' };
  const harness = `<!doctype html><body><script>
    let answering = true;
    let listener;
    window.cindy = {
      onHostMessage: (handler) => { listener = handler; },
      send: async () => {},
      node: { request: async ({ method, params }) => {
        if (!answering) throw new Error('worker unavailable');
        return (await fetch('/worker', { method: 'POST', body: JSON.stringify({ method, params }) })).json();
      } },
    };
    const kv = async () => (await fetch('/kv')).json();
    async function waitFor(check, what) {
      for (let i = 0; i < 250; i++) { if (await check()) return; await new Promise((done) => setTimeout(done, 40)); }
      throw new Error('Timed out: ' + what + ' | ' + problem() + ' | ' + $('msg').textContent + ' | ' + JSON.stringify(await kv()));
    }
    const frame = document.createElement('iframe');
    const $ = (id) => frame.contentDocument.getElementById(id);
    const problem = () => $('vault-problem').hidden ? '' : $('vault-problem').textContent;
    function type(id, value) {
      $(id).value = value;
      $(id).dispatchEvent(new Event('input', { bubbles: true }));
    }
    const equal = (actual, expected, what) => { if (actual !== expected) throw new Error(what + ': ' + actual); };
  </script><script src="/main.js"></script><script>
    (async () => {
      const [first, second, fresh, gone] = ${JSON.stringify([first, second, fresh, gone])};
      frame.src = '/settings.html';
      document.body.append(frame);
      await new Promise((done) => { frame.onload = done; });
      await waitFor(() => /not been added/.test(problem()), 'warning about the stored default');

      // Other settings can still be saved while the stored default is wrong.
      type('inbox_folder', 'Notes');
      $('save').click();
      await waitFor(async () => (await kv()).inbox_folder === 'Notes', 'inbox folder');
      equal((await kv()).default_vault, gone, 'The default changed');
      await waitFor(() => !$('fields').disabled, 'form ready');
      if (!problem()) throw new Error('The warning disappeared although the default is still wrong');

      type('default_vault', second);
      equal(problem(), '', 'The warning stayed while typing');
      $('save').click();
      await waitFor(async () => (await kv()).default_vault === second, 'a registered path');
      await waitFor(() => /saved/.test($('msg').textContent), 'confirmation');
      equal(problem(), '', 'A registered vault was reported');

      type('default_vault', fresh);
      $('save').click();
      await waitFor(() => /not been added/.test(problem()), 'warning about a folder that was never added');
      equal((await kv()).default_vault, second, 'An unregistered folder was saved');
      equal($('default_vault').value, fresh, 'The input was lost');
      equal($('msg').textContent, 'Not saved. Change the default vault first.', 'Wrong status');
      equal($('default_vault').getAttribute('aria-invalid'), 'true', 'Field not marked');
      equal(frame.contentDocument.activeElement.id, 'default_vault', 'Focus is elsewhere');

      type('default_vault', 'first');
      $('save').click();
      await waitFor(() => /More than one/.test(problem()), 'warning about an ambiguous name');
      equal((await kv()).default_vault, second, 'An ambiguous name was saved');

      // Following the advice clears the warning without reopening the page.
      type('default_vault', fresh);
      $('save').click();
      await waitFor(() => /not been added/.test(problem()), 'second warning');
      const workbench = new BroadcastChannel('obsidian-local-workbench-v1');
      workbench.postMessage({ kind: 'request', id: crypto.randomUUID(), tool: 'add_vault_path', args: { path: fresh, confirmed: true } });
      await waitFor(() => !problem(), 'warning cleared after adding the vault');
      $('save').click();
      await waitFor(() => /saved/.test($('msg').textContent), 'saving the added vault');
      equal((await kv()).default_vault, fresh, 'Wrong default');

      type('default_vault', '');
      $('save').click();
      await waitFor(async () => (await kv()).default_vault === '', 'an empty default');

      // If the vault list cannot be read, saving works as it did before.
      await waitFor(() => !$('fields').disabled, 'form ready');
      answering = false;
      type('default_vault', gone);
      $('save').click();
      await waitFor(async () => (await kv()).default_vault === gone, 'saving without an answer');
      return 'pass';
    })().catch((error) => String(error)).then((body) => fetch('/result', { method: 'POST', body }));
  </script></body>`;
  assert.equal(await runHarness(t, { fixture, home, harness, settings }), 'pass');
});

async function openRemoteVault(t, { old }, pageScript) {
  const id = 'cindy-remote:win:00000000-0000-4000-8000-000001abcdef';
  const asked = [];
  const remoteCalls = [];
  const page = await openInChrome(t, chrome, async ({ vault, rpc }) => {
    await rpc('write_note', { vault, path: 'Plan.md', mode: 'append', content: 'added by the partner', _actor: partner });
    const { activeVault } = await rpc('vault_status', { _workbench: true });
    const answers = {
      remote_devices: () => ({ available: true, online: true, peers: [{ id: 'win', name: 'Windows' }], vaults: [{ ...activeVault, localOnly: false }] }),
      remote_catalog: () => ({ vaults: [{ id, name: 'Remote notes', access: 'edit' }] }),
      list_chat_companions: () => ({ companions: [{ id: 'bot-1', name: 'Helper' }], canRead: true }),
      ask_companion: (args) => { asked.push(args); return { sentAt: Date.now(), sentText: args.question, companion: { id: 'bot-1', name: 'Helper' } }; },
      companion_reply: () => ({ state: 'replied', reply: { text: 'the answer' } }),
    };
    return async (tool, args, reply) => {
      if (answers[tool]) {
        delete reply.error;
        reply.result = answers[tool](args);
      } else if (args.vault === id) {
        remoteCalls.push(tool);
        if (old && ['read_note_changes', 'list_unseen_changes', 'mark_changes_seen'].includes(tool)) {
          reply.error = { message: 'denied', errorCode: 'SHARE_DENIED' };
          return;
        }
        delete reply.error;
        reply.result = await rpc(tool, { ...args, vault, ...(tool === 'vault_status' ? { _workbench: true } : {}) });
        if (tool === 'vault_status') {
          reply.result.activeVault = { id, peer: 'win', name: 'Remote notes', exists: true };
          reply.result.vaults = [reply.result.activeVault];
        }
      }
    };
  }, `
    LocalWorkbench.prototype.supportsRemoteVaults = true;
    const $ = selector => document.querySelector(selector);
    const pause = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));
    const shown = selector => $(selector) && !$(selector).classList.contains('hidden');
    let step = 'start';
    async function waitFor(name, test) {
      step = name;
      for (let n = 0; n < 200; n++) { if (test()) return; await pause(); }
      throw Error(name);
    }
    (async () => {
      await waitFor('catalog', () => document.body.classList.contains('reading') && $('#vault-select option[value^="cindy-remote:"]'));
      await $('#btn-back').onclick();
      $('#vault-select').value = $('#vault-select option[value^="cindy-remote:"]').value;
      await $('#vault-select').onchange();
      const row = () => $('#tree .tree-row[data-path="Plan.md"]');
      await waitFor('tree', row);
      ${pageScript}
      document.body.dataset.remote = 'pass';
    })().catch(error => { document.body.dataset.remote = 'failed at ' + step + ': ' + error.message; });
  `);
  await page.waitFor(/data-remote="/, 30000);
  assert.equal(page.dom.match(/data-remote="([^"]*)"/)[1], 'pass');
  return { page, id, asked, remoteCalls };
}

test('a vault on another computer shows who changed a note and lets the reader ask a partner', { skip: !chrome && 'no Chrome found' }, async t => {
  const { id, asked, remoteCalls } = await openRemoteVault(t, { old: false }, `
      await waitFor('dot', () => row().querySelector('.ai-dot'));
      row().click();
      await waitFor('marks', () => shown('#change-pill') && $('#change-pill-label').textContent.includes('Helper changed 1 place'));
      if (!shown('#btn-ask') || shown('#btn-open-obs') || shown('#vault-write-settings')) throw Error('buttons');
      $('#btn-ask').click();
      await waitFor('partners', () => $('#ask-companion').value === 'bot-1' && !$('#btn-ask-send').disabled);
      $('#ask-input').value = 'What is this?';
      $('#ask-form').requestSubmit();
      await waitFor('answer', () => $('#ask-thread').textContent.includes('the answer'));
      if (!$('#ask-thread').textContent.includes('To have it change this note, tell it in its conversation')) throw Error('reminder');
      $('#btn-ask-close').click();
      $('#change-clear').click();
      await waitFor('settled', () => !shown('#change-pill'));
      await pause(300);
      await $('#btn-back').onclick();
      await waitFor('no dot', () => row() && !row().querySelector('.ai-dot'));
  `);
  assert.deepEqual([asked[0].vault, asked[0].notePath, asked[0].question], [id, 'Plan.md', 'What is this?']);
  assert.ok(remoteCalls.includes('mark_changes_seen'));
});

test('a vault on a computer with an older plugin opens without marks or errors', { skip: !chrome && 'no Chrome found' }, async t => {
  const { remoteCalls } = await openRemoteVault(t, { old: true }, `
      row().click();
      await waitFor('note', () => $('#doc .cm-content')?.textContent.includes('added by the partner'));
      await pause(600);
      if (shown('#change-pill') || document.querySelector('.ai-dot')) throw Error('marks');
      if (/denied|failed|could not/i.test($('#status')?.textContent || '')) throw Error('status ' + $('#status').textContent);
      $('#btn-back').click();
      await waitFor('tree again', row);
      await pause(600);
  `);
  // Told once, the page stops asking until it looks at the devices again.
  const questions = remoteCalls.filter(tool => ['read_note_changes', 'list_unseen_changes'].includes(tool));
  assert.ok(questions.length <= 2, questions.join(','));
  assert.ok(!remoteCalls.includes('mark_changes_seen'));
});
