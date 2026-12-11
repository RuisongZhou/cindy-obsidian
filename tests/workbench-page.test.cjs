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
    dom,
    async waitFor(pattern) {
      const deadline = Date.now() + 8000;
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
