const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const { existsSync, mkdtempSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const { test } = require('node:test');

function vaultWorker(t, vault, { home, preload } = {}) {
  const privateHome = home || mkdtempSync(path.join(os.tmpdir(), 'obsidian-worker-home-'));
  const worker = spawn(process.execPath, [
    ...(preload ? ['--require', preload] : []),
    path.join(__dirname, '../obsidian-vault/node/worker.cjs'),
  ], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, HOME: privateHome, USERPROFILE: privateHome, LOCALAPPDATA: privateHome, XDG_STATE_HOME: privateHome },
  });
  const workerExit = once(worker, 'exit');
  const lines = createInterface({ input: worker.stdout });
  const output = lines[Symbol.asyncIterator]();
  async function stop() {
    worker.stdin.end();
    await workerExit;
  }
  t.after(async () => {
    await stop();
    if (!home) await fs.rm(privateHome, { recursive: true, force: true });
  });
  let id = 0;
  async function respond(method, params = {}) {
    worker.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: ++id, method, params: {
        vault, settings: { custom_vaults: [vault] }, ...params,
      },
    }) + '\n');
    const line = await output.next();
    if (line.done) throw new Error('Worker exited before replying');
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    return response;
  }
  async function request(method, params) {
    const response = await respond(method, params);
    return response.error?.data.errorCode ?? response.result;
  }
  request.respond = respond;
  request.stop = stop;
  return request;
}

test('note images resolve inside the vault and support bounded reads', async (t) => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-images-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const vault = path.join(fixture, 'vault');
  await fs.mkdir(path.join(vault, 'Notes'), { recursive: true });
  await fs.mkdir(path.join(vault, 'Media'));
  await fs.mkdir(path.join(vault, 'Other'));
  await fs.writeFile(path.join(vault, 'Notes', 'Doc.md'), '# Note');
  const attachment = path.join(vault, 'Media', '图 片.PNG');
  const bytes = Buffer.alloc(900000, 42);
  await fs.writeFile(attachment, bytes);
  await fs.writeFile(path.join(vault, 'Media', 'same.png'), 'one');
  await fs.writeFile(path.join(vault, 'Other', 'same.png'), 'two');
  await fs.writeFile(path.join(fixture, 'outside.png'), 'outside');
  await fs.symlink(path.join(fixture, 'outside.png'), path.join(vault, 'alias.png'));

  const request = vaultWorker(t, vault);
  const readImage = (reference, options) => request('read_note_image', { path: 'Notes/Doc.md', reference, ...options });
  const first = await readImage('../Media/图 片.PNG');
  assert.equal(first.mime, 'image/png');
  assert.ok(first.nextOffset > 0 && first.nextOffset < bytes.length);
  const next = await readImage('../Media/图 片.PNG', { offset: first.nextOffset, revision: first.revision });
  assert.equal(next.nextOffset, null);
  assert.ok(Buffer.from(first.data + next.data, 'base64').equals(bytes));
  assert.deepEqual(await readImage('../Media/图 片.PNG', { knownRevision: first.revision }), { unchanged: true });
  assert.equal((await readImage('图 片.PNG', { wiki: true })).revision, first.revision);
  assert.equal(await readImage('same.png', { wiki: true }), 'AMBIGUOUS_IMAGE_PATH');
  await fs.writeFile(path.join(vault, 'Media', 'added.png'), 'new image');
  assert.equal((await readImage('added.png', { wiki: true, refresh: true })).mime, 'image/png');
  assert.equal(await readImage('../../outside.png'), 'PATH_OUTSIDE_VAULT');
  assert.equal(await readImage('/alias.png'), 'SYMLINK_FORBIDDEN');
  assert.equal(await readImage('https://example.invalid/image.png'), 'INVALID_IMAGE_PATH');
  assert.equal(await readImage('../Media/图 片.PNG', { offset: first.nextOffset, revision: 'outdated' }), 'IMAGE_CHANGED');
});

test('vault computer and write receipts survive a new execution process', async (t) => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-reconnect-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const vault = path.join(fixture, 'vault');
  const home = path.join(fixture, 'home');
  await fs.mkdir(vault);
  await fs.mkdir(home);
  await fs.writeFile(path.join(vault, 'Note.md'), '# Initial\n');

  const request = vaultWorker(t, vault, { home });
  const status = await request('vault_status');
  assert.equal(status.executionHost, os.hostname());
  const vaultId = status.activeVault.id;
  const note = { vault: vaultId, mode: 'append', path: 'Note.md', content: 'one note append', idempotencyKey: 'note-once' };
  const daily = { vault: vaultId, action: 'add-task', date: '2026-11-24', content: 'one daily task', idempotencyKey: 'daily-once' };
  assert.deepEqual(await request('write_receipt', { vault: vaultId, method: 'write_note', idempotencyKey: note.idempotencyKey }), { state: 'missing' });
  const originalNote = await request('write_note', note);
  const originalDaily = await request('daily_note', daily);
  assert.equal(originalNote.path, 'Note.md');
  assert.equal(originalDaily.path, '2026-11-24.md');
  await request.stop();

  const reconnected = vaultWorker(t, vault, { home });
  for (const [method, args, expected] of [['write_note', note, originalNote], ['daily_note', daily, originalDaily]]) {
    const receipt = await reconnected('write_receipt', { method, vault: vaultId, idempotencyKey: args.idempotencyKey });
    assert.deepEqual(receipt, { state: 'saved', path: expected.path });
    assert.deepEqual(await reconnected(method, args), expected);
    assert.equal(await reconnected(method, { ...args, content: 'changed payload' }), 'IDEMPOTENCY_KEY_REUSED');
    const body = await fs.readFile(path.join(vault, expected.path), 'utf8');
    assert.equal(body.split(args.content).length - 1, 1);
  }
  const readOnly = { custom_vaults: [vault], vault_write_policies: { [await fs.realpath(vault)]: { readOnly: true, writeFolders: null } } };
  assert.equal(await reconnected('write_note', { ...note, settings: readOnly, idempotencyKey: 'new-write' }), 'VAULT_READ_ONLY');
  assert.deepEqual(await reconnected('write_receipt', { vault: vaultId, method: 'write_note', idempotencyKey: note.idempotencyKey, settings: readOnly }), { state: 'saved', path: note.path });

  const parallel = vaultWorker(t, vault, { home });
  const shared = { ...note, content: 'parallel retry', idempotencyKey: 'parallel' };
  const outcomes = await Promise.all([reconnected('write_note', shared), parallel('write_note', shared)]);
  assert.ok(outcomes.some((outcome) => outcome.path === note.path));
  assert.ok(outcomes.every((outcome) => outcome.path === note.path || outcome === 'WRITE_OUTCOME_UNKNOWN'));
  assert.equal((await fs.readFile(path.join(vault, note.path), 'utf8')).split(shared.content).length - 1, 1);
});

test('an interrupted write keeps its claim if the note was committed before the worker exited', async (t) => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-write-interrupted-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const vault = path.join(fixture, 'vault');
  const home = path.join(fixture, 'home');
  const notePath = path.join(vault, 'Note.md');
  const preload = path.join(fixture, 'interrupt.cjs');
  await fs.mkdir(vault);
  await fs.mkdir(home);
  await fs.writeFile(notePath, '# Initial\n');
  await fs.writeFile(preload, `
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (path.basename(to) === 'Note.md') process.exit(71);
    };
  `);

  const initial = vaultWorker(t, vault, { home, preload });
  const vaultId = (await initial('vault_status')).activeVault.id;
  const args = { vault: vaultId, path: 'Note.md', mode: 'append', content: 'interrupted append', idempotencyKey: 'interrupted' };
  await assert.rejects(initial('write_note', args), /Worker exited before replying/);
  await initial.stop();

  const reconnected = vaultWorker(t, vault, { home });
  assert.deepEqual(await reconnected('write_receipt', {
    method: 'write_note', vault: vaultId, idempotencyKey: args.idempotencyKey,
  }), { state: 'unconfirmed', path: args.path });
  assert.equal(await reconnected('write_note', args), 'WRITE_OUTCOME_UNKNOWN');
  assert.equal(await reconnected('write_note', { ...args, path: 'Other.md' }), 'IDEMPOTENCY_KEY_REUSED');
  assert.equal((await fs.readFile(notePath, 'utf8')).split(args.content).length - 1, 1);
});

test('directory enumeration, vault tag stats, and paginated body matches use the registered vault', async (t) => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-discovery-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const vault = path.join(fixture, 'vault');
  await fs.mkdir(path.join(vault, 'Notes', 'Empty'), { recursive: true });
  await fs.mkdir(path.join(vault, '.obsidian'));
  const body = '# Heading\r\nİ 🔎 needle needle #project/release\r\n' + 'x'.repeat(33000) + '\nlate hit';
  await Promise.all([
    fs.writeFile(path.join(vault, 'Notes', 'Main.md'), '---\r\ntags: [metadataonly, project]\r\n---\r\n' + body),
    fs.writeFile(path.join(vault, 'Notes', 'Other.md'), 'needle #project'),
    fs.writeFile(path.join(vault, 'Notes', 'Picture.PNG'), ''),
    fs.writeFile(path.join(vault, '.obsidian', 'Private.md'), 'needle'),
    fs.writeFile(path.join(fixture, 'Outside.md'), 'needle'),
  ]);
  await fs.symlink(fixture, path.join(vault, 'Outside'), 'dir');

  const request = vaultWorker(t, vault);

  const root = await request('list_files');
  assert.deepEqual(root.entries, [{ path: 'Notes', name: 'Notes', type: 'directory' }]);
  const listing = await request('list_files', { folder: 'Notes', extension: '.PNG' });
  assert.deepEqual(listing.entries.map(({ path, type }) => [path, type]), [
    ['Notes/Empty', 'directory'], ['Notes/Picture.PNG', 'file'],
  ]);
  assert.deepEqual((await request('list_files', { depth: 2, extension: 'md' })).entries.map((entry) => entry.path),
    ['Notes', 'Notes/Empty', 'Notes/Main.md', 'Notes/Other.md']);
  assert.equal(await request('list_files', { folder: '../' }), 'INVALID_FOLDER');
  assert.equal(await request('list_files', { folder: vault }), 'INVALID_FOLDER');
  assert.equal(await request('list_files', { folder: 'Outside' }), 'FOLDER_NOT_FOUND');
  assert.equal(await request('list_files', { folder: '.obsidian' }), 'INVALID_FOLDER');

  const allTags = await request('list_tags');
  assert.equal(allTags.totalTags, 3);
  assert.equal(allTags.tags[0].tag, 'project');
  assert.equal(allTags.tags[0].count, 2);
  const prefixed = await request('list_tags', { prefix: '#project', limit: 1 });
  assert.equal(prefixed.totalTags, 2);
  assert.equal(prefixed.truncated, true);
  assert.equal(prefixed.tags.length, 1);
  assert.equal(await request('graph_links', { mode: 'tags' }), 'USE_LIST_TAGS');

  const options = { query: 'needle', limit: 1, maxMatchesPerNote: 1 };
  const first = await request('search_notes', options);
  assert.equal(first.totalMatches, 2);
  assert.ok(first.nextCursor);
  const second = await request('search_notes', { ...options, cursor: first.nextCursor, refresh: true });
  assert.equal(second.offset, 1);
  assert.equal(second.nextCursor, null);
  const results = [...first.results, ...second.results];
  assert.equal(new Set(results.map((note) => note.path)).size, 2);
  const main = results.find((note) => note.path === 'Notes/Main.md');
  const [hit] = main.matches;
  assert.equal(main.matchesTruncated, true);
  assert.equal(hit.start, body.indexOf('needle'));
  assert.equal(body.slice(hit.start, hit.end), 'needle');
  assert.equal(hit.line, 2);
  assert.equal(hit.column, 'İ 🔎 '.length + 1);
  const late = (await request('search_notes', { query: 'late' })).results[0].matches[0];
  assert.equal(late.start, body.indexOf('late'));
  assert.equal(late.line, 4);
  assert.deepEqual((await request('search_notes', { query: '#metadataonly' })).results[0].matches, []);
  assert.equal(await request('search_notes', { ...options, cursor: 'invalid' }), 'INVALID_CURSOR');
  assert.equal(await request('search_notes', { ...options, query: 'late', cursor: first.nextCursor }), 'STALE_CURSOR');
  await fs.writeFile(path.join(vault, 'New.md'), 'needle');
  assert.equal(await request('search_notes', { ...options, cursor: first.nextCursor, refresh: true }), 'STALE_CURSOR');
});

test('precise writes keep scope, block IDs, BOM, and unrelated Markdown intact', async (t) => {
  const vault = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-edit-'));
  t.after(() => fs.rm(vault, { recursive: true, force: true }));
  const filename = path.join(vault, 'Plan.md');
  const original = '\uFEFF---\r\ntags: [old]\r\n---\r\n\r\n' +
    '# Alpha\r\n## Summary\r\nold Alpha\r\n\r\n' +
    '# Beta\r\n## Summary\r\nold Beta\r\n\r\n' +
    '- [ ] old task ^task\r\n- old neighbor\r\n\r\n' +
    '> old quote\r\n> continues\r\n\r\n^quote\r\n\r\n' +
    '~~~md\r\n## Summary\r\nfake ^fake\r\n~~~\r\n\r\n' +
    '> ```md\r\n> fake ^quote-fake\r\n> ```\r\n';
  await fs.writeFile(filename, original);
  const request = vaultWorker(t, vault);
  const read = (scope) => request('read_note', { path: 'Plan.md', ...scope });
  const write = (mode, scope, content) => request('write_note', { path: 'Plan.md', mode, content, ...scope });
  const replace = (options) => request('replace_in_note', { path: 'Plan.md', find: 'old', replace: 'new', ...options });
  const onDisk = () => fs.readFile(filename, 'utf8');

  assert.equal(await read({ heading: '## Summary' }), 'AMBIGUOUS_HEADING');
  const beta = await read({ headingPath: ['Beta', 'Summary'] });
  assert.deepEqual(beta.selectedHeadingPath, ['Beta', 'Summary']);
  assert.deepEqual(beta.headings.map((heading) => heading.path), [
    ['Alpha'], ['Alpha', 'Summary'], ['Beta'], ['Beta', 'Summary'],
  ]);
  assert.match(beta.content, /old Beta/);
  assert.doesNotMatch(beta.content, /old Alpha/);
  assert.equal((await read({ blockId: '^task' })).content, 'old task');
  assert.equal((await request('read_note', { title: '[[Plan#^task|Task]]' })).content, 'old task');
  assert.equal((await read({ blockId: 'quote' })).content, '> old quote\r\n> continues');
  assert.equal(await read({ blockId: '^fake' }), 'BLOCK_NOT_FOUND');
  assert.equal(await read({ blockId: '^quote-fake' }), 'BLOCK_NOT_FOUND');
  assert.equal(await read({ headingPath: ['Beta', 'Summary'], blockId: 'task' }), 'AMBIGUOUS_NOTE_SCOPE');
  assert.equal(await write('replace-section', { headingPath: ['Missing', 'Summary'] }, 'wrong'), 'HEADING_NOT_FOUND');
  assert.equal(await request('write_note', { path: 'Plan.md', mode: 'delete' }), 'USE_DELETE_NOTE');
  assert.equal(await request('write_note', { path: 'Plan.md', mode: 'replace-text', find: 'old', replace: 'new' }), 'INVALID_WRITE_MODE');
  assert.equal(await request('write_note', { path: 'Plan.md', mode: 'manage-tags', operation: 'list' }), 'INVALID_WRITE_MODE');
  assert.equal(await request('write_note', { path: 'Plan.md', mode: 'append', content: 'x', tags: ['a'] }), 'USE_MANAGE_TAGS');
  assert.equal(await request('write_note', { path: 'Plan.md', mode: 'update-frontmatter', frontmatter: { tags: ['a'] } }), 'USE_MANAGE_TAGS');

  const preview = await replace({ dryRun: true });
  assert.equal(preview.matchCount, 5);
  assert.equal(await replace({}), 'REPLACEMENT_COUNT_MISMATCH');
  assert.equal(await onDisk(), original);

  const edited = await replace({ blockId: '^task', expectedCount: 1, expectedMtimeMs: preview.mtimeMs, idempotencyKey: 'once' });
  assert.equal(edited.matchCount, 1);
  assert.deepEqual(await replace({ blockId: '^task', expectedCount: 1, expectedMtimeMs: preview.mtimeMs, idempotencyKey: 'once' }), edited);
  assert.equal(await onDisk(), original.replace('old task', 'new task'));
  assert.equal(await replace({ blockId: '^task', find: 'new', replace: 'changed', expectedMtimeMs: preview.mtimeMs - 5000 }), 'WRITE_CONFLICT');
  assert.equal(await write('replace-block', { blockId: 'task' }, 'bad\n\nparagraph'), 'BLOCK_STRUCTURE_CHANGED');
  assert.equal((await write('append-block', { blockId: 'task' }, 'finished')).blockId, 'task');
  assert.match(await onDisk(), /- \[ \] new task finished \^task\r\n- old neighbor/);

  const scoped = await replace({ headingPath: ['Alpha', 'Summary'], expectedCount: 1, replace: '$& is literal' });
  assert.equal(scoped.matchCount, 1);
  const afterHeadingReplace = await onDisk();
  assert.match(afterHeadingReplace, /\$& is literal Alpha/);
  assert.match(afterHeadingReplace, /old Beta/);
  assert.equal((await write('replace-section', { headingPath: ['Beta', 'Summary'] }, 'revised')).action, 'replace-section');
  const final = await onDisk();
  assert.match(final, /^\uFEFF---\r\ntags: \[old\]\r\n---\r\n\r\n/);
  assert.match(final, /# Beta\r\n## Summary\r\n\r\nrevised/);

  const created = await request('write_note', {
    path: 'Fresh.md',
    mode: 'create',
    content: '# Fresh',
    frontmatter: { tags: ['#Alpha', 'alpha', 'Beta/Sub'] },
  });
  assert.deepEqual(created.frontmatter.tags, ['Alpha', 'Beta/Sub']);

  await fs.writeFile(path.join(vault, 'Duplicate.md'), 'first ^dupe\n\nsecond ^dupe\n');
  assert.equal(await request('read_note', { path: 'Duplicate.md', blockId: 'dupe' }), 'AMBIGUOUS_BLOCK');
  const batch = { path: 'Duplicate.md', find: 'dupe', replace: 'fixture', replaceAll: true };
  assert.equal(await request('replace_in_note', { ...batch, expectedCount: 1 }), 'REPLACEMENT_COUNT_MISMATCH');
  assert.equal((await request('replace_in_note', { ...batch, expectedCount: 2 })).matchCount, 2);
});

test('write rules cover note, delete_note, daily, Canvas, and tag operations', async (t) => {
  const top = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-policy-'));
  t.after(() => fs.rm(top, { recursive: true, force: true }));
  const vault = await fs.realpath(top);
  const inbox = path.join(vault, 'Inbox');
  await fs.mkdir(inbox);
  await fs.mkdir(path.join(vault, 'Inbox-Other'));
  const original = '\uFEFF---\r\nother: keep\r\ntags: [Alpha, alpha/Child, "#Exact"]\r\ntag: Alpha\r\n---\r\n\r\nKeep #Alpha in the body.\r\n';
  const target = path.join(inbox, 'Tagged.md');
  await fs.writeFile(target, original);
  await fs.writeFile(path.join(vault, 'Outside.md'), 'outside text');
  await fs.writeFile(path.join(inbox, 'Unsafe.md'), '---\ntags: Alpha #note\n---\nbody');
  const request = vaultWorker(t, vault);
  const configuration = (policy) => ({
    custom_vaults: [vault, inbox],
    daily_folder: 'Daily',
    vault_write_policies: { [vault]: policy },
  });
  const readonly = configuration({ readOnly: true, writeFolders: null });
  const restricted = configuration({ readOnly: false, writeFolders: ['Inbox'] });
  const denied = [
    ['write_note', { path: 'Inbox/Tagged.md', mode: 'append', content: 'unexpected' }],
    ['delete_note', { path: 'Inbox/Tagged.md' }],
    ['inspect_write_target', { path: 'Inbox/Tagged.md' }],
    ['replace_in_note', { path: 'Inbox/Tagged.md', find: 'Keep', replace: 'Change' }],
    ['manage_tags', { path: 'Inbox/Tagged.md', operation: 'add', tags: ['new'] }],
    ['daily_note', { action: 'add-task', content: 'unexpected', date: '2026-11-23' }],
    ['canvas_ops', { action: 'create', path: 'Inbox/Board.canvas', nodes: [] }],
  ];
  for (const [method, args] of denied) {
    assert.equal(await request(method, { ...args, settings: readonly }), 'VAULT_READ_ONLY', method);
  }
  assert.equal(await request('delete_note', { vault: inbox, path: 'Tagged.md', settings: readonly }), 'VAULT_READ_ONLY');
  assert.equal(await request('delete_note', { path: 'Outside.md', settings: restricted }), 'WRITE_OUTSIDE_ALLOWED_FOLDERS');
  assert.equal(await request('write_note', { path: 'Inbox-Other/Blocked.md', mode: 'create', settings: restricted }), 'WRITE_OUTSIDE_ALLOWED_FOLDERS');
  assert.equal(await request('daily_note', { action: 'ensure', date: '2026-11-23', settings: restricted }), 'WRITE_OUTSIDE_ALLOWED_FOLDERS');
  assert.equal(await request('canvas_ops', { action: 'write', path: 'Inbox/Board.canvas', nodes: [], settings: restricted }), 'INVALID_CANVAS_ACTION');
  assert.equal(await request('inspect_vault_write_policy', { policy: { readOnly: false, writeFolders: ['../'] } }), 'INVALID_FOLDER');
  assert.deepEqual((await request('vault_status', { settings: restricted })).writePolicy, { readOnly: false, writeFolders: ['Inbox'] });
  assert.equal((await request('replace_in_note', { path: 'Inbox/Tagged.md', find: 'Keep', replace: 'Change', dryRun: true, settings: readonly })).matchCount, 1);
  assert.equal((await request('daily_note', { action: 'read', date: '2026-11-23', settings: readonly })).exists, false);

  const tags = (operation, values, settings = restricted) =>
    request('manage_tags', { path: 'Inbox/Tagged.md', operation, tags: values, settings });
  assert.deepEqual((await tags('list', undefined, readonly)).tags, ['Alpha', 'alpha/Child', 'Exact']);
  assert.deepEqual((await tags('add', ['ALPHA', 'Project/Next'])).applied, ['Project/Next']);
  assert.deepEqual((await tags('remove', ['#alpha', 'absent'])).tags, ['alpha/Child', 'Exact', 'Project/Next']);
  const disk = await fs.readFile(target, 'utf8');
  assert.match(disk, /^\uFEFF---\r\nother: keep\r\n/);
  assert.ok(disk.endsWith('---\r\n\r\nKeep #Alpha in the body.\r\n'));
  assert.match(disk, /tag: \[\]/);
  assert.deepEqual((await tags('remove', ['alpha'])).skipped, ['alpha']);
  assert.equal(await fs.readFile(target, 'utf8'), disk);
  assert.equal(await request('manage_tags', { path: 'Inbox/Unsafe.md', operation: 'remove', tags: ['Alpha'], settings: restricted }), 'UNSUPPORTED_TAGS_PROPERTY');
  assert.equal(await fs.readFile(path.join(inbox, 'Unsafe.md'), 'utf8'), '---\ntags: Alpha #note\n---\nbody');
  assert.equal((await request('write_note', { path: 'Inbox/New/Allowed.md', mode: 'create', content: 'allowed', settings: restricted })).action, 'created');
  assert.equal((await request('canvas_ops', { path: 'Inbox/Board.canvas', action: 'create', nodes: [], settings: restricted })).action, 'created');

  const trashed = await request('delete_note', { path: 'Inbox/New/Allowed.md', idempotencyKey: 'del-once', settings: restricted });
  assert.equal(trashed.action, 'moved_to_obsidian_trash');
  assert.match(trashed.trashFile, /^\.trash\/Inbox__New__Allowed\./);
  assert.deepEqual(await request('delete_note', { path: 'Inbox/New/Allowed.md', idempotencyKey: 'del-once', settings: restricted }), trashed);
});

test('rules and deletion are confirmed away from the host dialog, and writes fetch fresh rules', async () => {
  const vm = require('node:vm');
  const main = await fs.readFile(path.join(__dirname, '../obsidian-vault/main.js'), 'utf8');
  const vault = { id: 'test', name: 'Test vault', path: '/fixtures/test-vault' };
  let settings = { inbox_folder: 'Inbox' };
  let listener;
  let offline = false;
  const dispatched = [];
  const sent = [];
  vm.runInNewContext(main, {
    cindy: {
      onHostMessage: (handler) => { listener = handler; },
      // A dialog would open on the plugin's own computer, so chat and workbench flows must not use it.
      confirm: async () => assert.fail('no host dialog for chat or workbench confirmations'),
      send: async (message) => sent.push(message),
      node: {
        async request({ method, params }) {
          dispatched.push({ method, params });
          if (method === 'inspect_vault_write_policy') return { ok: true, result: { vault, policy: params.policy } };
          if (method === 'request_confirmation') {
            return { ok: true, result: { required: true, tool: params.tool, confirmationId: 'a'.repeat(32), expiresAt: Date.now() + 600000,
              vault, path: params.args.path, executionHost: 'host', preview: {} } };
          }
          if (method === 'resolve_confirmation') {
            return { ok: true, result: { handled: true, state: 'done', tool: 'delete_note', vaultName: vault.name, path: 'Note.md', result: { trashFile: '.trash/Note.md' } } };
          }
          if (method === 'confirmation_status') return { ok: true, result: { state: 'pending', tool: 'delete_note', vaultName: vault.name, path: 'Note.md' } };
          return { ok: false, message: 'Policy checked by worker.' };
        },
      },
    },
    fetch: async (endpoint, options) => {
      assert.equal(endpoint, '/kv');
      if (offline) return { ok: false };
      if (options?.method === 'PUT') settings = JSON.parse(options.body);
      return { ok: true, json: async () => settings };
    },
  });
  // Cindy adds a session context to every call made on this computer.
  const invoke = (tool, args) => listener({ type: 'tool-call', tool, args: { ...args, session_context: { session_id: 'here' } }, callId: 'fixture' });
  const click = (actionId, callId = 'fixture') => listener({ type: 'event', name: 'card-action', callId, actionId });
  const lastResult = () => sent.filter((message) => message.type === 'tool-result').at(-1).result;
  const count = (method) => dispatched.filter((item) => item.method === method).length;

  const proposed = { vault: vault.id, readOnly: true, restrictFolders: true, folders: ['Inbox'] };
  await invoke('set_vault_write_policy', proposed);
  assert.equal(lastResult().structuredContent.errorCode, 'CONFIRMATION_REQUIRED');
  assert.equal(settings.vault_write_policies, undefined);
  await invoke('set_vault_write_policy', { ...proposed, confirmed: true });
  assert.deepEqual(settings.vault_write_policies[vault.path], { readOnly: true, writeFolders: ['Inbox'] });
  assert.equal(settings.inbox_folder, 'Inbox');

  sent.length = 0;
  await invoke('delete_note', { vault: vault.id, path: 'Note.md' });
  // The card goes out before the result, which returns without waiting for a click.
  assert.deepEqual(sent.map((message) => message.type), ['card-update', 'tool-result']);
  assert.equal(sent[0].callId, 'fixture');
  assert.deepEqual([...sent[0].html.matchAll(/data-ghost-action="([^"]+)"/g)].map((match) => match[1]),
    ['obs:ok:' + 'a'.repeat(32), 'obs:no:' + 'a'.repeat(32)]);
  assert.equal(lastResult().structuredContent.status, 'awaiting_confirmation');
  assert.equal(lastResult().structuredContent.committed, false);
  assert.equal(count('delete_note'), 0);
  assert.equal(count('resolve_confirmation'), 0);

  await click('obs:ok:not-an-id');
  await click('something-else');
  assert.equal(count('resolve_confirmation'), 0);

  // Rules cannot be read: nothing is claimed and the card says nothing ran.
  offline = true;
  sent.length = 0;
  await click('obs:ok:' + 'a'.repeat(32));
  assert.equal(count('resolve_confirmation'), 0);
  assert.match(sent.at(-1).html, /没有执行/);
  assert.doesNotMatch(sent.at(-1).html, /data-ghost-action/);
  offline = false;

  sent.length = 0;
  await Promise.all([click('obs:ok:' + 'a'.repeat(32)), click('obs:ok:' + 'a'.repeat(32))]);
  assert.equal(count('resolve_confirmation'), 1);
  const resolved = dispatched.find((item) => item.method === 'resolve_confirmation');
  assert.equal(resolved.params.cardCallId, 'fixture');
  assert.equal(resolved.params.decision, 'confirm');
  assert.deepEqual(resolved.params.settings.vault_write_policies[vault.path], { readOnly: true, writeFolders: ['Inbox'] });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].state, 'done');
  assert.match(sent[0].html, /已移入回收站/);

  settings = { ...settings, vault_write_policies: { [vault.path]: { readOnly: false, writeFolders: [] } } };
  await invoke('write_note', { path: 'Blocked.md', content: 'fixture' });
  assert.deepEqual(dispatched.at(-1).params.settings.vault_write_policies[vault.path], { readOnly: false, writeFolders: [] });
  offline = true;
  const callsBeforeFailure = dispatched.length;
  await invoke('write_note', { path: 'Blocked.md', content: 'fixture' });
  assert.equal(dispatched.length, callsBeforeFailure);
  assert.equal(lastResult().isError, true);
});

const confirmationDirectory = (home) => path.join(home,
  ...(process.platform === 'darwin' ? ['Library', 'Application Support'] : []), 'Cindy Obsidian Vault', 'confirmations');

async function confirmationFixture(t, prefix) {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const home = path.join(fixture, 'home');
  await fs.mkdir(path.join(fixture, 'vault'));
  await fs.mkdir(home);
  const vault = await fs.realpath(path.join(fixture, 'vault'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const request = vaultWorker(t, vault, { home });
  const vaultId = (await request('vault_status')).activeVault.id;
  const ask = (tool, args, cardCallId = 'card-1') => request('request_confirmation', { tool, args: { vault: vaultId, ...args }, cardCallId });
  const decide = (confirmationId, decision = 'confirm', extra = {}) =>
    request('resolve_confirmation', { confirmationId, cardCallId: 'card-1', decision, ...extra });
  const read = (name) => fs.readFile(path.join(vault, name), 'utf8');
  return { fixture, home, vault, vaultId, request, ask, decide, read };
}

test('a confirmed operation runs once, only from its own card', async (t) => {
  const { home, vault, vaultId, request, ask, decide, read } = await confirmationFixture(t, 'obsidian-confirm-');
  await fs.writeFile(path.join(vault, 'Gone.md'), 'delete me\n');
  await fs.writeFile(path.join(vault, 'Old.md'), 'old body\n');
  await fs.writeFile(path.join(vault, 'Board.canvas'), JSON.stringify({ nodes: [], edges: [] }));

  const removal = await ask('delete_note', { path: 'Gone.md' });
  assert.equal(removal.required, true);
  assert.equal(await read('Gone.md'), 'delete me\n');
  assert.equal(await decide(removal.confirmationId, 'confirm', { cardCallId: 'another-card' }), 'CONFIRMATION_MISMATCH');
  assert.equal((await request('confirmation_status', { confirmationId: removal.confirmationId })).state, 'pending');

  // Two execution processes receiving the same click: exactly one runs it.
  const second = vaultWorker(t, vault, { home });
  const params = { confirmationId: removal.confirmationId, cardCallId: 'card-1', decision: 'confirm' };
  const outcomes = await Promise.all([request('resolve_confirmation', params), second('resolve_confirmation', params)]);
  assert.equal(outcomes.filter((outcome) => outcome.handled).length, 1);
  assert.equal(outcomes.find((outcome) => outcome.handled).state, 'done');
  await assert.rejects(read('Gone.md'), { code: 'ENOENT' });
  assert.equal((await fs.readdir(path.join(vault, '.trash'))).length, 1);
  const again = await decide(removal.confirmationId);
  assert.deepEqual([again.handled, again.state], [false, 'done']);

  const overwrite = await ask('write_note', { path: 'Old.md', mode: 'overwrite', content: 'PRIVATE new body C:\\temp\\new\n' });
  assert.equal(overwrite.preview.chars, 'PRIVATE new body C:\\temp\\new\n'.length);
  assert.equal(await read('Old.md'), 'old body\n');
  assert.equal((await decide(overwrite.confirmationId)).state, 'done');
  assert.equal(await read('Old.md'), 'PRIVATE new body C:\\temp\\new\n');

  const board = await ask('canvas_ops', { path: 'Board.canvas', action: 'overwrite', nodes: [{ id: 'a', type: 'text', text: 'PRIVATE node' }] });
  assert.deepEqual(board.preview, { nodes: 1, edges: 0 });
  assert.equal((await decide(board.confirmationId)).state, 'done');
  assert.match(await read('Board.canvas'), /PRIVATE node/);

  // Settled records keep the outcome, never the content that was waiting.
  const directory = confirmationDirectory(home);
  const stored = await fs.readdir(directory);
  assert.equal(stored.length, 3);
  assert.ok(stored.every((name) => name.endsWith('.done.json')), stored.join(','));
  for (const name of stored) assert.doesNotMatch(await fs.readFile(path.join(directory, name), 'utf8'), /PRIVATE/);

  // A new target needs no question; a delete of a missing note is refused outright.
  assert.equal((await ask('write_note', { path: 'Fresh.md', mode: 'overwrite', content: 'x' })).required, false);
  assert.equal(await ask('delete_note', { path: 'Gone.md' }), 'NOTE_NOT_FOUND');
  assert.equal(await ask('write_note', { path: 'Old.md', mode: 'append', content: 'x' }), 'INVALID_CONFIRMATION_REQUEST');
  assert.equal(await ask('daily_note', { action: 'append', content: 'x' }), 'INVALID_CONFIRMATION_REQUEST');
  assert.equal(await request('resolve_confirmation', { confirmationId: '../escape', cardCallId: 'card-1', decision: 'confirm' }), 'CONFIRMATION_NOT_FOUND');
  assert.equal((await request('confirmation_status', { vault: vaultId, confirmationId: 'f'.repeat(32) })).state, 'missing');
});

test('a confirmation is dropped when cancelled, expired, outdated or no longer allowed', async (t) => {
  const { home, vault, vaultId, request, ask, decide, read } = await confirmationFixture(t, 'obsidian-confirm-guard-');
  const note = path.join(vault, 'Keep.md');
  const reset = () => fs.writeFile(note, 'original\n');
  const state = async (id) => (await request('confirmation_status', { confirmationId: id })).state;

  await reset();
  const cancelled = await ask('delete_note', { path: 'Keep.md' });
  assert.equal((await decide(cancelled.confirmationId, 'cancel')).state, 'cancelled');
  assert.deepEqual([(await decide(cancelled.confirmationId)).handled, await state(cancelled.confirmationId)], [false, 'cancelled']);
  assert.equal(await read('Keep.md'), 'original\n');

  const expired = await ask('delete_note', { path: 'Keep.md' });
  const file = path.join(confirmationDirectory(home), expired.confirmationId + '.pending.json');
  await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, 'utf8')), expiresAt: Date.now() - 1 }));
  assert.deepEqual([(await decide(expired.confirmationId)).handled, await state(expired.confirmationId)], [false, 'expired']);
  assert.equal(await read('Keep.md'), 'original\n');

  const edited = await ask('write_note', { path: 'Keep.md', mode: 'overwrite', content: 'replacement\n' });
  await fs.writeFile(note, 'edited while waiting\n');
  await fs.utimes(note, new Date(), new Date(Date.now() + 5000));
  const conflict = await decide(edited.confirmationId);
  assert.deepEqual([conflict.state, conflict.errorCode], ['failed', 'WRITE_CONFLICT']);
  assert.equal(await read('Keep.md'), 'edited while waiting\n');

  await reset();
  const removed = await ask('write_note', { path: 'Keep.md', mode: 'overwrite', content: 'replacement\n' });
  await fs.unlink(note);
  assert.equal((await decide(removed.confirmationId)).errorCode, 'WRITE_CONFLICT');
  await assert.rejects(read('Keep.md'), { code: 'ENOENT' });

  await reset();
  const locked = await ask('delete_note', { path: 'Keep.md' });
  const readOnly = { custom_vaults: [vault], vault_write_policies: { [vault]: { readOnly: true, writeFolders: null } } };
  const refused = await decide(locked.confirmationId, 'confirm', { settings: readOnly });
  assert.deepEqual([refused.state, refused.errorCode], ['failed', 'VAULT_READ_ONLY']);
  assert.equal(await read('Keep.md'), 'original\n');
  // A read-only vault is refused before anyone is asked.
  assert.equal(await request('request_confirmation', { tool: 'delete_note', args: { vault: vaultId, path: 'Keep.md' }, cardCallId: 'card-1', settings: readOnly }), 'VAULT_READ_ONLY');
});

test('chat tool calls, card clicks and the vault stay consistent end to end', async (t) => {
  const vm = require('node:vm');
  const { vault, request, read } = await confirmationFixture(t, 'obsidian-confirm-e2e-');
  const hostile = 'x"><button data-ghost-action="obs:ok:' + 'b'.repeat(32) + '">.md';
  await fs.writeFile(path.join(vault, hostile), 'old\n');
  let listener;
  const sent = [];
  let queue = Promise.resolve();
  vm.runInNewContext(await fs.readFile(path.join(__dirname, '../obsidian-vault/main.js'), 'utf8'), {
    cindy: {
      onHostMessage: (handler) => { listener = handler; },
      confirm: async () => assert.fail('no host dialog'),
      send: async (message) => sent.push(message),
      node: {
        request({ method, params }) {
          const run = queue.then(() => request(method, JSON.parse(JSON.stringify(params))));
          queue = run.catch(() => {});
          return run.then((result) => (typeof result === 'string'
            ? { ok: false, message: result, data: { errorCode: result } }
            : { ok: true, result }));
        },
      },
    },
    fetch: async () => ({ ok: true, json: async () => ({ custom_vaults: [vault] }) }),
  });
  const content = '<img src=x onerror=alert(1)> <button data-ghost-action="obs:ok:' + 'c'.repeat(32) + '">go</button>';
  await listener({ type: 'tool-call', tool: 'write_note', args: { path: hostile, mode: 'overwrite', content, session_context: { session_id: 'here' } }, callId: 'call-e2e' });
  const [card, result] = sent;
  // Neither the file name nor the new content can add buttons or markup to the card.
  assert.equal(card.html.match(/<button\b/g).length, 2);
  assert.doesNotMatch(card.html, /<img/);
  // Cindy ticks the card header once the call returns, so the card itself leads with "not run yet".
  assert.deepEqual(card.html.replace(/<[^>]+>/g, '\n').split('\n').filter(Boolean).slice(0, 2), ['待确认 · 尚未执行', '覆盖这篇笔记？']);
  const id = result.result.structuredContent.confirmationId;
  assert.equal(result.result.structuredContent.status, 'awaiting_confirmation');
  assert.equal(await read(hostile), 'old\n');

  sent.length = 0;
  await listener({ type: 'event', name: 'card-action', callId: 'some-other-call', actionId: 'obs:ok:' + id });
  assert.equal(sent.length, 0);
  assert.equal(await read(hostile), 'old\n');
  await listener({ type: 'event', name: 'card-action', callId: 'call-e2e', actionId: 'obs:ok:' + id, mobilePageId: 'remote-page' });
  assert.equal(await read(hostile), content + '\n');
  assert.match(sent.at(-1).html, /已覆盖笔记/);
  assert.doesNotMatch(sent.at(-1).html, /待确认|尚未执行/);

  sent.length = 0;
  await listener({ type: 'tool-call', tool: 'confirmation_status', args: { confirmationId: id }, callId: 'status' });
  assert.equal(sent.at(-1).result.structuredContent.state, 'done');
  assert.equal(sent.at(-1).result.structuredContent.cardCallId, undefined);
});

test('a typed vault path is checked first and added only after the page confirms it', async (t) => {
  const { fixture, request } = await confirmationFixture(t, 'obsidian-add-path-');
  const real = await fs.realpath(fixture);
  const folder = path.join(real, 'Second vault');
  await fs.mkdir(path.join(folder, '.obsidian'), { recursive: true });
  assert.deepEqual(await request('inspect_vault_dir', { path: folder + '/' }), { path: folder, name: 'Second vault' });
  assert.equal(await request('inspect_vault_dir', { path: path.join(real, 'vault') }), 'NOT_AN_OBSIDIAN_VAULT');
  assert.equal(await request('inspect_vault_dir', { path: 'relative/folder' }), 'INVALID_VAULT_PATH');
  assert.equal(await request('inspect_vault_dir', { path: path.parse(real).root }), 'INVALID_VAULT_PATH');
  assert.equal(await request('inspect_vault_dir', { path: '~' }), 'INVALID_VAULT_PATH');
  assert.equal(await request('inspect_vault_dir', { path: path.join(real, 'missing') }), 'VAULT_PATH_NOT_FOUND');

  const vm = require('node:vm');
  let listener;
  let settings = {};
  const sent = [];
  vm.runInNewContext(await fs.readFile(path.join(__dirname, '../obsidian-vault/main.js'), 'utf8'), {
    cindy: {
      onHostMessage: (handler) => { listener = handler; },
      send: async (message) => sent.push(message),
      node: {
        async request({ method, params }) {
          if (method === 'inspect_vault_dir') return { ok: true, result: { path: folder, name: 'Second vault' } };
          return { ok: true, result: { activeVault: { path: params.vault } } };
        },
      },
    },
    fetch: async (_endpoint, options) => {
      if (options?.method === 'PUT') settings = JSON.parse(options.body);
      return { ok: true, json: async () => settings };
    },
  });
  const add = async (args) => {
    await listener({ type: 'tool-call', tool: 'add_vault_path', args, callId: 'page' });
    return sent.at(-1).result.structuredContent;
  };
  assert.deepEqual(JSON.parse(JSON.stringify((await add({ path: folder })).pending)), { path: folder, name: 'Second vault' });
  assert.equal(settings.custom_vaults, undefined);
  assert.equal((await add({ path: folder + '/../elsewhere', confirmed: true })).errorCode, 'CONFIRMATION_REQUIRED');
  assert.equal(settings.custom_vaults, undefined);
  await add({ path: folder, confirmed: true });
  assert.equal(settings.default_vault, folder);
  assert.deepEqual(JSON.parse(JSON.stringify(settings.custom_vaults)), [{ name: 'Second vault', path: folder }]);
});

test('manifest tools, visibility declarations, and all locale files stay strictly aligned', async () => {
  const root = path.join(__dirname, '../obsidian-vault');
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'ghost.json'), 'utf8'));
  assert.equal(manifest.version, '1.5.0');
  assert.equal(manifest.deviceSync, true);
  assert.equal(manifest.launch, 'resident');
  assert.deepEqual(manifest.fileOpener, { extensions: ['.md'] });
  assert.equal(manifest.taskView.html, manifest.mainView.html);
  // Opening a file never asks anything, so the plugin has no use for host dialogs.
  assert.equal(manifest.confirm, undefined);
  assert.equal(manifest.form, undefined);
  assert.ok(manifest.mcpApps.host.settings.every((setting) => setting.id !== 'md_open_prompt'));
  assert.ok(manifest.description.length > 0 && manifest.description.length <= 300);
  assert.ok(manifest.whenToUse.length > 0 && manifest.whenToUse.length <= 300);

  const toolMap = new Map(manifest.tools.map((tool) => [tool.name, tool]));
  const uiToolNames = Object.keys(manifest.mcpApps.ui.tools);
  assert.deepEqual([...toolMap.keys()].sort(), [...uiToolNames].sort());

  for (const tool of manifest.tools) {
    assert.ok(Buffer.byteLength(JSON.stringify(tool.parameters), 'utf8') <= 16384, tool.name);
  }

  for (const [locale, relFile] of Object.entries(manifest.locales)) {
    const raw = await fs.readFile(path.join(root, relFile), 'utf8');
    assert.ok(Buffer.byteLength(raw, 'utf8') <= 65536, locale);
    const data = JSON.parse(raw);
    assert.ok(data.description.length > 0 && data.description.length <= 300, locale + ' description');
    assert.ok(data.whenToUse.length > 0 && data.whenToUse.length <= 300, locale + ' whenToUse');
    assert.deepEqual(Object.keys(data.tools).sort(), [...toolMap.keys()].sort(), locale + ' tool keys');
    for (const [toolName, locTool] of Object.entries(data.tools)) {
      const schemaProps = toolMap.get(toolName).parameters.properties || {};
      for (const pointer of Object.keys(locTool.parameters || {})) {
        const match = /^\/properties\/([^/]+)$/.exec(pointer);
        assert.ok(match && Object.hasOwn(schemaProps, match[1]), `${locale}:${toolName} invalid pointer ${pointer}`);
      }
    }
  }
});

test('the sidebar has a single Obsidian entry and both pages come from one source', async () => {
  const root = path.join(__dirname, '../obsidian-vault');
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'ghost.json'), 'utf8'));
  const host = manifest.mcpApps.host;

  // Opening the vault yourself is a local matter: the native page is the only entry the reader starts.
  // The MCP page stays for the workbench Cindy opens in the chat and one-click save.
  assert.ok(manifest.mainView);
  assert.equal(manifest.mainView.open, 'sidebar');
  assert.equal(manifest.mainView.html, 'ui/local-workbench.html');
  assert.ok(!host.contributions.some(item => item.position === 'composer.toolbar'));
  assert.ok(!host.views.some(view => view.id === 'task-capture'));
  const capture = host.contributions.find(item => item.position === 'message.body' && item.view === 'reply-capture');
  assert.deepEqual(capture.match.roles, ['assistant']);
  assert.equal(capture.arguments.mode, 'capture');
  assert.equal(host.views.find(view => view.id === capture.view).resourceUri, manifest.mcpApps.ui.tools.open_workbench.resourceUri);
  assert.equal(manifest.mainView.title, manifest.name);
  assert.equal(host.contributions.filter((item) => item.position === 'sidebar.navigation').length, 0);
  assert.equal(host.views.filter((view) => view.scope === 'global').length, 0);
  assert.equal(host.commands, undefined);
  assert.ok(host.views.length > 0 && host.views.every((view) => view.scope === 'task'));
  assert.ok(manifest.mcpApps.ui.tools.open_workbench.resourceUri);

  // Every locale renames the entry exactly like the plugin.
  for (const relFile of Object.values(manifest.locales)) {
    const data = JSON.parse(await fs.readFile(path.join(root, relFile), 'utf8'));
    assert.equal(data.mainView.title, data.name, relFile);
  }

  // The native page, mermaid-vendor.js, markdown-parser.cjs, and THIRD_PARTY_NOTICES are verified against the editor build.
  execFileSync(process.execPath, [path.join(__dirname, '../scripts/build-local-workbench.mjs'), '--check']);
  // Always validate bundled vendor artifacts syntax and raw-byte SHA-256 even on a clean checkout without editor node_modules.
  const mermaidVendorPath = path.join(root, 'ui/mermaid-vendor.js');
  execFileSync(process.execPath, ['--check', mermaidVendorPath]);
  const mermaidVendorBytes = await fs.readFile(mermaidVendorPath);
  const notices = await fs.readFile(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  const recordedSha = /`ui\/mermaid-vendor\.js`[^`\n]*SHA-256:\s*`([a-f0-9]{64})`/i.exec(notices)?.[1];
  assert.ok(recordedSha, 'THIRD_PARTY_NOTICES.md must record the SHA-256 of ui/mermaid-vendor.js');
  assert.equal(createHash('sha256').update(mermaidVendorBytes).digest('hex'), recordedSha, 'ui/mermaid-vendor.js SHA-256 mismatch');
  assert.ok(mermaidVendorBytes.length > 100 * 1024 && /\bexport\s*\{/.test(mermaidVendorBytes.toString('utf8')), 'mermaid-vendor.js must be a valid ESM bundle');
  const markdownParserPath = path.join(root, 'node/lib/markdown-parser.cjs');
  execFileSync(process.execPath, ['--check', markdownParserPath]);
  const markdownParserBytes = await fs.readFile(markdownParserPath);
  const recordedParserSha = /`node\/lib\/markdown-parser\.cjs`[^`\n]*SHA-256:\s*`([a-f0-9]{64})`/i.exec(notices)?.[1];
  assert.ok(recordedParserSha, 'THIRD_PARTY_NOTICES.md must record the SHA-256 of node/lib/markdown-parser.cjs');
  assert.equal(createHash('sha256').update(markdownParserBytes).digest('hex'), recordedParserSha, 'node/lib/markdown-parser.cjs SHA-256 mismatch');
  const parserMod = require(markdownParserPath);
  assert.equal(typeof parserMod.parseMarkdownTree, 'function');
  assert.equal(typeof parserMod.stripCodeAndInlineMath, 'function');
  if (existsSync(path.join(__dirname, '../scripts/editor/node_modules')) || process.env.CI) {
    execFileSync(process.execPath, [path.join(__dirname, '../scripts/editor/build.mjs'), '--check']);
  }
  const pageHtmlStat = await fs.stat(path.join(root, 'ui/page.html'));
  assert.ok(pageHtmlStat.size < 1.5 * 1024 * 1024, 'page.html should not inline Mermaid');
});

test('partner folders take default destinations only, and reply capture never duplicates', async (t) => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-partner-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const vault = path.join(fixture, 'vault');
  await fs.mkdir(path.join(vault, 'Projects'), { recursive: true });
  const request = vaultWorker(t, vault);
  const partner = { id: 'bot-1', name: '小助手', folder: '伙伴/小助手' };

  const status = await request('vault_status', { _companion: partner });
  assert.equal(status.summary.defaultFolder, '伙伴/小助手');
  assert.equal((await request('vault_status')).summary.defaultFolder, 'Inbox');

  const bare = await request('write_note', { path: '周报', content: 'a', _companion: partner });
  assert.equal(bare.path, '伙伴/小助手/周报.md');
  assert.equal(bare.redirectedFrom, '周报.md');
  const inbox = await request('write_note', { path: 'Inbox/Sub/想法.md', content: 'b', _companion: partner });
  assert.equal(inbox.path, '伙伴/小助手/Sub/想法.md');
  const explicit = await request('write_note', { path: 'Projects/计划.md', content: 'c', _companion: partner });
  assert.equal(explicit.path, 'Projects/计划.md');
  assert.equal(explicit.redirectedFrom, undefined);
  const inside = await request('write_note', { path: '伙伴/小助手/已在.md', content: 'd', _companion: partner });
  assert.equal(inside.path, '伙伴/小助手/已在.md');
  const appended = await request('write_note', { path: 'Root.md', mode: 'append', content: 'e', _companion: partner });
  assert.equal(appended.path, 'Root.md');
  const broken = await request('write_note', { path: 'Loose.md', content: 'f', _companion: { ...partner, folder: '../out' } });
  assert.equal(broken.path, 'Loose.md');
  assert.match(broken.companionFolderWarning, /无效/);

  const reply = '# 会议结论\n\n- 第一条\n';
  const first = await request('capture_note', { folder: partner.folder, content: reply, idempotencyKey: 'reply-1', frontmatter: { source: 'Cindy' } });
  assert.equal(first.path, '伙伴/小助手/会议结论.md');
  const again = await request('capture_note', { folder: partner.folder, content: reply, idempotencyKey: 'reply-1', frontmatter: { source: 'Cindy' } });
  assert.equal(again.path, first.path);
  assert.equal(again.replayed, true);
  const second = await request('capture_note', { folder: partner.folder, content: reply, idempotencyKey: 'reply-2' });
  assert.equal(second.path, '伙伴/小助手/会议结论 2.md');
  const saved = await fs.readFile(path.join(vault, first.path), 'utf8');
  assert.match(saved, /^---\nsource: Cindy\n---\n# 会议结论/);
  assert.equal(await request('capture_note', { folder: 'Inbox', content: '   ' }), 'EMPTY_CONTENT');
  assert.equal(await request('check_folder', { folder: '../x' }), 'INVALID_FOLDER');
  assert.deepEqual(await request('check_folder', { folder: '伙伴/新目录/' }), { folder: '伙伴/新目录' });

  const defaulted = await request('capture_note', { content: '# 默认位置', settings: { custom_vaults: [vault], inbox_folder: ' 收件/新/ ' } });
  assert.equal(defaulted.path, '收件/新/默认位置.md');
  assert.equal((await request('capture_note', { folder: '', content: '# 根目录' })).path, '根目录.md');
  assert.equal(await request('capture_note', { content: '# 非法设置', settings: { custom_vaults: [vault], inbox_folder: '../x' } }), 'INVALID_FOLDER');

  const resolved = await request('resolve_companion_folders', {
    companions: [{ id: 'bot-1', name: ' ..a/b:c ' }, { id: 'bot-2', name: '' }, { id: 'bot-3', name: 'Saved' }, { name: 'no id' }],
    settings: { inbox_folder: 'In', companion_folder_root: '\\Agents\\', companion_folders: { 'bot-3': { folder: ' Mine ' } } },
  });
  assert.deepEqual([resolved.root, resolved.inboxFolder], ['Agents', 'In']);
  assert.deepEqual(resolved.companions.map((item) => [item.id, item.folder, item.custom]),
    [['bot-1', 'Agents/a-b-c', false], ['bot-2', 'Agents/bot-2', false], ['bot-3', 'Mine', true]]);
  const rootOff = await request('resolve_companion_folders', { companions: [{ id: 'bot-1', name: 'x' }], settings: { companion_folder_root: '' } });
  assert.deepEqual([rootOff.companions[0].folder, rootOff.inboxFolder], [null, 'Inbox']);
});

test('the host-resolved partner sets default folders', async () => {
  const vm = require('node:vm');
  const main = await fs.readFile(path.join(__dirname, '../obsidian-vault/main.js'), 'utf8');
  let settings = { inbox_folder: 'Inbox' };
  let listener;
  const dispatched = [];
  const results = [];
  const sent = [];
  let folderRulesDown = false;
  const { resolve_companion_folders: resolveFolders } = require('../obsidian-vault/node/tools/vault.cjs');
  const bots = { 'session-bot': { kind: 'bot', id: 'bot-1', label: '小助手' }, 'session-task': { kind: 'task', id: 'session-task', label: '普通任务' } };
  vm.runInNewContext(main, {
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
    cindy: {
      onHostMessage: (handler) => { listener = handler; },
      send: async (message) => (message.type === 'tool-result' ? results : sent).push(message),
      targets: {
        resolve: async ({ session, target }) => {
          if (target) return { kind: 'bot', id: target.id, label: '小助手' };
          if (!bots[session]) throw Object.assign(new Error('gone'), { code: 'TARGET_UNAVAILABLE' });
          return bots[session];
        },
        list: async () => ({ targets: [{ kind: 'bot', id: 'bot-1', label: '小助手' }, { kind: 'bot', id: 'bot-2', label: 'Writer' }] }),
      },
      node: {
        async request({ method, params }) {
          dispatched.push({ method, params });
          if (method === 'resolve_companion_folders') {
            if (folderRulesDown) return { ok: false, message: 'worker unavailable' };
            return { ok: true, result: await resolveFolders(JSON.parse(JSON.stringify(params))) };
          }
          if (method === 'check_folder') return { ok: true, result: { folder: params.folder.replace(/\/+$/, '') } };
          return { ok: true, result: { vault: { id: 'v', name: 'Vault' }, path: params.path || 'x.md', action: 'created' } };
        },
      },
    },
    fetch: async (endpoint, options) => {
      if (options?.method === 'PUT') settings = JSON.parse(options.body);
      return { ok: true, json: async () => settings };
    },
  });
  const invoke = (tool, args) => listener({ type: 'tool-call', tool, args, callId: 'fixture' });
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const lastCall = (method) => dispatched.filter((call) => call.method === method).at(-1);

  await invoke('write_note', { path: 'a.md', content: 'x', session_context: { session_id: 'session-bot' }, _companion: { id: 'forged', folder: 'Elsewhere' } });
  assert.deepEqual(plain(lastCall('write_note').params._companion), { id: 'bot-1', name: '小助手', folder: '伙伴/小助手' });
  assert.equal(lastCall('write_note').params.session_context, undefined);
  await invoke('write_note', { path: 'b.md', content: 'x', _companion: { id: 'forged', folder: 'Elsewhere' } });
  assert.equal(lastCall('write_note').params._companion, undefined);
  await invoke('write_note', { path: 'c.md', content: 'x', session_context: { session_id: 'session-task' } });
  assert.equal(lastCall('write_note').params._companion, undefined);
  await invoke('write_note', { path: 'd.md', mode: 'append', content: 'x', session_context: { session_id: 'session-bot' } });
  assert.equal(lastCall('write_note').params._companion, undefined);

  await invoke('set_companion_folder', { companionId: 'bot-1', folder: 'Agents/Helper/' });
  assert.deepEqual(settings.companion_folders['bot-1'], { folder: 'Agents/Helper', name: '小助手' });
  await invoke('vault_status', { session_context: { session_id: 'session-bot' } });
  assert.equal(lastCall('vault_status').params._companion.folder, 'Agents/Helper');
  await invoke('companion_folders', { sessionId: 'session-bot' });
  const listed = results.at(-1).result.structuredContent;
  assert.deepEqual(plain(listed.companions.map((item) => [item.name, item.folder, item.custom])), [['小助手', 'Agents/Helper', true], ['Writer', '伙伴/Writer', false]]);
  assert.equal(listed.current.folder, 'Agents/Helper');
  await invoke('set_companion_folder', { companionId: 'bot-1', folder: '' });
  assert.equal(settings.companion_folders['bot-1'], undefined);

  await invoke('capture_reply', { content: '# Hi', sessionId: 'session-bot', idempotencyKey: 'reply-x' });
  assert.equal(lastCall('capture_note').params.folder, '伙伴/小助手');
  assert.equal(lastCall('capture_note').params.frontmatter.companion, '小助手');
  await invoke('capture_reply', { content: '# Hi', sessionId: 'session-task', idempotencyKey: 'reply-y' });
  // No folder is sent, so the worker applies the inbox setting.
  assert.equal('folder' in lastCall('capture_note').params, false);
  settings = { ...settings, companion_folder_root: '' };
  await invoke('capture_reply', { content: '# Hi', sessionId: 'session-bot', idempotencyKey: 'reply-z' });
  assert.equal('folder' in lastCall('capture_note').params, false);
  settings = { inbox_folder: 'Inbox' };

  // If the folder rules cannot be read, nothing is saved anywhere and the page is told so.
  folderRulesDown = true;
  const dispatchedBefore = dispatched.length;
  await invoke('capture_reply', { content: '# Hi', sessionId: 'session-bot', idempotencyKey: 'reply-down' });
  assert.equal(results.at(-1).result.structuredContent.writeNotCommitted, true);
  await invoke('write_note', { path: 'down.md', content: 'x', session_context: { session_id: 'session-bot' } });
  assert.equal(results.at(-1).result.structuredContent.writeNotCommitted, true);
  await invoke('set_companion_folder', { companionId: 'bot-1', folder: 'Agents/Down' });
  assert.equal(settings.companion_folders?.['bot-1'], undefined);
  assert.deepEqual(dispatched.slice(dispatchedBefore).map((call) => call.method).filter((method) => method !== 'resolve_companion_folders'), ['check_folder']);
  folderRulesDown = false;

  // Hosts without a workbench channel or task tabs still get an answer, so Cindy opens the file as usual.
  const callsBeforeOpen = dispatched.length;
  await listener({ type: 'event', name: 'open-file', requestId: 'old-host', data: { path: '/outside.md' } });
  assert.equal(dispatched.length, callsBeforeOpen);
  assert.equal(JSON.stringify(sent.at(-1)), JSON.stringify({ type: 'file-open-result', requestId: 'old-host', ok: false }));
});

test('a file is matched to the innermost registered vault, and only when the workbench may open it', async (t) => {
  const { fixture, vault, vaultId, request } = await confirmationFixture(t, 'obsidian-locate-');
  const inner = path.join(vault, 'Inner');
  const sibling = vault + '-other';
  for (const folder of [path.join(vault, '日 记'), inner, path.join(vault, '.obsidian'), sibling]) await fs.mkdir(folder);
  const files = ['日 记/今天.MD', 'Inner/Deep.md', '.obsidian/hidden.md'];
  for (const file of files) await fs.writeFile(path.join(vault, file), '# x\n');
  await fs.writeFile(path.join(sibling, 'Near.md'), '# x\n');
  await fs.symlink(vault, path.join(fixture, 'link'));
  const locate = (file, vaults = [vault]) => request('locate_note', { file, settings: { custom_vaults: vaults } });

  assert.deepEqual(await locate(path.join(vault, files[0])), { note: { vault: vaultId, path: files[0] } });
  assert.deepEqual(await locate(path.join(fixture, 'link', files[0])), { note: { vault: vaultId, path: files[0] } });
  assert.deepEqual((await locate(path.join(vault, files[1]))).note, { vault: vaultId, path: files[1] });
  const nested = (await locate(path.join(vault, files[1]), [vault, inner])).note;
  assert.equal(nested.path, 'Deep.md');
  assert.notEqual(nested.vault, vaultId);

  for (const file of [path.join(sibling, 'Near.md'), path.join(vault, 'Missing.md'), 'Inner/Deep.md', undefined]) {
    assert.deepEqual(await locate(file), { note: null }, String(file));
  }
  assert.equal(await locate(path.join(vault, files[2])), 'PROTECTED_PATH');
});

// Stands in for the official Obsidian CLI: answers from `responses`, records every call in `log`.
async function fakeObsidianCli(fixture, { vaultPath, responses }) {
  const preload = path.join(fixture, 'fake-obsidian-cli.cjs');
  const log = path.join(fixture, 'cli-calls.jsonl');
  await fs.writeFile(preload, `
    const fs = require('node:fs');
    const childProcess = require('node:child_process');
    const responses = ${JSON.stringify(responses)};
    const vaultPath = ${JSON.stringify(vaultPath)};
    const isCli = (file) => /(obsidian-cli|Obsidian\\.com|[\\\\/]obsidian)$/.test(String(file));
    const existsSync = fs.existsSync;
    const statSync = fs.statSync;
    fs.existsSync = (file) => isCli(file) || existsSync(file);
    fs.statSync = (file, ...rest) => (isCli(file) ? { isFile: () => true } : statSync(file, ...rest));
    childProcess.execFile = (file, args, options, callback) => {
      if (typeof options === 'function') { callback = options; options = {}; }
      let out = '';
      if (file === 'pgrep' || file === 'tasklist') out = '4242 Obsidian.exe\\n';
      else if (isCli(file)) {
        fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
        const command = args[0] && args[0].startsWith('vault=') ? args[1] : args[0];
        if (command === 'vault') out = responses.vault ?? vaultPath;
        else out = responses[command] ?? 'Error: Command "' + command + '" not found.';
      }
      process.nextTick(() => callback(null, out + '\\n', ''));
      return { on() {}, kill() {} };
    };
  `);
  return {
    preload,
    async calls() {
      const text = await fs.readFile(log, 'utf8').catch(() => '');
      return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
  };
}

async function registeredVaultFixture(prefix) {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const vault = path.join(fixture, 'vault');
  const home = path.join(fixture, 'home');
  await fs.mkdir(vault);
  const configDir = process.platform === 'darwin'
    ? path.join(home, 'Library', 'Application Support', 'obsidian')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'obsidian');
  await fs.mkdir(configDir, { recursive: true });
  const real = await fs.realpath(vault);
  await fs.writeFile(path.join(configDir, 'obsidian.json'), JSON.stringify({
    vaults: { abc123: { path: real, ts: 1, open: true } },
  }));
  return { fixture, vault: real, home };
}

const skipCliTests = process.platform === 'win32' || (process.platform !== 'darwin' && process.env.XDG_CONFIG_HOME)
  ? 'needs a private Obsidian config directory'
  : false;

test('link, tag and daily queries use the Obsidian CLI and never send it writes', { skip: skipCliTests }, async (t) => {
  const { fixture, vault, home } = await registeredVaultFixture('obsidian-cli-queries-');
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  await fs.mkdir(path.join(vault, 'Journal'));
  await fs.writeFile(path.join(vault, 'Hub.md'), 'see [[Spoke]] and [[Ghost]] #topic\n');
  await fs.writeFile(path.join(vault, 'Spoke.md'), 'plain text, no links #topic/sub\n');
  await fs.writeFile(path.join(vault, 'Journal', 'Today in Obsidian.md'), '# today\n');
  const cli = await fakeObsidianCli(fixture, {
    vaultPath: vault,
    responses: {
      version: '1.15.1 (installer 1.15.1)',
      backlinks: JSON.stringify([{ file: 'Spoke.md' }]),
      links: 'Spoke.md\nGhost (unresolved)',
      tags: JSON.stringify([{ tag: '#topic', count: '7' }, { tag: '#topic/sub', count: '3' }, { tag: '#other', count: '1' }]),
      'daily:path': 'Journal/Today in Obsidian.md',
    },
  });
  const request = vaultWorker(t, vault, { home, preload: cli.preload });

  const graph = await request('graph_links', { vault: 'abc123', path: 'Hub.md' });
  assert.equal(graph.linkSource, 'obsidian-cli');
  assert.deepEqual(graph.backlinks.map((b) => b.path), ['Spoke.md']);
  assert.deepEqual(graph.outlinks.map((o) => [o.target, o.exists, o.resolvedPath]), [['Spoke', true, 'Spoke.md'], ['Ghost', false, null]]);

  const tags = await request('list_tags', { vault: 'abc123', prefix: 'topic' });
  assert.equal(tags.tagSource, 'obsidian-cli');
  assert.deepEqual(tags.tags.map((x) => [x.tag, x.count]), [['topic', 7], ['topic/sub', 3]]);
  assert.deepEqual(tags.tags[0].sampleNotes, ['Hub.md']);

  const today = await request('daily_note', { vault: 'abc123', action: 'read' });
  assert.equal(today.pathSource, 'obsidian-cli');
  assert.equal(today.path, 'Journal/Today in Obsidian.md');
  const pastDay = await request('daily_note', { vault: 'abc123', action: 'read', date: '2020-01-02' });
  assert.equal(pastDay.pathSource, 'daily-notes-config');
  assert.equal(pastDay.path, '2020-01-02.md');
  const overridden = await request('daily_note', { vault: 'abc123', action: 'read', settings: { daily_format: 'YYYY-MM-DD' } });
  assert.equal(overridden.pathSource, 'daily-notes-config');

  await request('daily_note', { vault: 'abc123', action: 'append', content: 'C:\\temp\\new and $\\theta$' });
  const written = await fs.readFile(path.join(vault, 'Journal', 'Today in Obsidian.md'), 'utf8');
  assert.match(written, /C:\\temp\\new and \$\\theta\$/);

  const commands = (await cli.calls()).map((args) => args.find((a) => !a.startsWith('vault=')));
  assert.ok(commands.every((c) => ['version', 'vault', 'backlinks', 'links', 'tags', 'daily:path'].includes(c)), commands.join(','));
  assert.ok((await cli.calls()).every((args) => args[0] === 'version' || args[0] === 'vault=abc123'));
});

test('CLI problems fall back to the local index', { skip: skipCliTests }, async (t) => {
  for (const [label, responses, reason] of [
    ['disabled', { version: 'Command line interface is not enabled. Please turn it on in Settings > General > Advanced.' }, 'CLI_UNAVAILABLE'],
    ['other vault', { version: '1.15.1', vault: '/somewhere/else' }, 'CLI_VAULT_MISMATCH'],
    ['error text', { version: '1.15.1', backlinks: 'Error: File "Hub.md" not found.' }, 'CLI_COMMAND_ERROR'],
    ['not json', { version: '1.15.1', backlinks: 'Hub.md', links: 'No links found.' }, 'CLI_UNEXPECTED_OUTPUT'],
  ]) {
    const { fixture, vault, home } = await registeredVaultFixture('obsidian-cli-fallback-');
    t.after(() => fs.rm(fixture, { recursive: true, force: true }));
    await fs.writeFile(path.join(vault, 'Hub.md'), 'see [[Spoke]]\n');
    await fs.writeFile(path.join(vault, 'Spoke.md'), 'back to [[Hub]]\n');
    const cli = await fakeObsidianCli(fixture, { vaultPath: vault, responses });
    const request = vaultWorker(t, vault, { home, preload: cli.preload });
    const graph = await request('graph_links', { vault: 'abc123', path: 'Hub.md' });
    assert.equal(graph.linkSource, 'filesystem', label);
    assert.equal(graph.cliFallbackReason, reason, label);
    assert.deepEqual(graph.backlinks.map((b) => b.path), ['Spoke.md'], label);
  }
});

test('the CLI adapter refuses values the CLI would rewrite', () => {
  const { _internal } = require('../obsidian-vault/node/obsidian-cli.cjs');
  assert.throws(() => _internal.assertSafeValue('Notes\\new.md'), { code: 'CLI_UNSAFE_ARGUMENT' });
  assert.throws(() => _internal.assertSafeValue('a\tb'), { code: 'CLI_UNSAFE_ARGUMENT' });
  assert.equal(_internal.assertSafeValue('笔记/a b.md'), '笔记/a b.md');
  assert.throws(() => _internal.parseOutput('Vault not found.'), { code: 'CLI_COMMAND_ERROR' });
  assert.deepEqual(_internal.parseJsonList('No backlinks found.'), []);
  assert.equal(_internal.ALLOWED_COMMANDS.has('create'), false);
  assert.equal(_internal.ALLOWED_COMMANDS.has('eval'), false);
});

test('workbench editor reads the exact file text and saves it back without touching other bytes', async (t) => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-editor-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const vault = path.join(fixture, 'vault');
  await fs.mkdir(path.join(vault, 'Notes'), { recursive: true });
  const original = '---\ntags: [a]\n---\n\n# Title\r\n\r\nBody with 中文 and a trailing space \n';
  await fs.writeFile(path.join(vault, 'Notes', 'Edit.md'), '﻿' + original);
  await fs.writeFile(path.join(vault, 'Notes', 'Other.md'), '[[Edit]]\n');
  const request = vaultWorker(t, vault);

  const read = await request('read_note_source', { path: 'Notes/Edit.md' });
  assert.equal(read.source, original);
  assert.equal(read.lineEnding, 'mixed');
  assert.deepEqual([read.crlfLines, read.lfLines], [2, 5]);
  assert.equal(read.hasBom, true);
  assert.equal(await request('read_note_source', { path: 'Notes/Missing.md' }), 'NOTE_NOT_FOUND');

  const cold = await request('open_note_editor', { path: 'Notes/Edit.md', deferMetadata: true });
  assert.deepEqual(cold, { note: { path: 'Notes/Edit.md', title: 'Edit' }, source: read, metadataPending: true });
  const opened = await request('open_note_editor', { path: 'Notes/Edit.md' });
  assert.deepEqual(opened.source, read);
  assert.equal(opened.note.path, 'Notes/Edit.md');
  assert.deepEqual(opened.note.tags, ['a']);
  assert.deepEqual(opened.note.backlinks.map((link) => link.path), ['Notes/Other.md']);
  assert.deepEqual(await request('open_note_editor', { path: 'Notes/Edit.md', deferMetadata: true }), opened);
  assert.deepEqual(await request('open_note_editor', { title: 'Edit' }), opened);
  const other = await request('open_note_editor', { title: 'Other' });
  assert.equal(other.note.outlinks[0].resolvedPath, 'Notes/Edit.md');
  assert.equal(await request('open_note_editor', { path: 'Notes/Missing.md' }), 'NOTE_NOT_FOUND');

  // Saving the same text leaves the file byte for byte as it was, BOM and mixed line endings included.
  const same = await request('save_note_source', { path: 'Notes/Edit.md', content: read.source, expectedMtimeMs: read.mtimeMs });
  assert.equal(same.action, 'edited');
  assert.equal(await fs.readFile(path.join(vault, 'Notes', 'Edit.md'), 'utf8'), '﻿' + original);

  const edited = original.replace('Body', 'Changed body');
  const saved = await request('save_note_source', { path: 'Notes/Edit.md', content: edited, expectedMtimeMs: same.mtimeMs, idempotencyKey: 'edit-1' });
  assert.equal(await fs.readFile(path.join(vault, 'Notes', 'Edit.md'), 'utf8'), '﻿' + edited);
  // A retry of the same save returns the first result instead of writing again.
  assert.deepEqual(await request('save_note_source', { path: 'Notes/Edit.md', content: edited, expectedMtimeMs: same.mtimeMs, idempotencyKey: 'edit-1' }), saved);
  assert.equal(await request('save_note_source', { path: 'Notes/Edit.md', content: edited + 'x', expectedMtimeMs: saved.mtimeMs, idempotencyKey: 'edit-1' }), 'IDEMPOTENCY_KEY_REUSED');

  // An edit made elsewhere after the read is never overwritten, and the failed request number stays reusable.
  await fs.writeFile(path.join(vault, 'Notes', 'Edit.md'), 'changed elsewhere\n');
  assert.equal(await request('save_note_source', { path: 'Notes/Edit.md', content: 'mine', expectedMtimeMs: saved.mtimeMs, idempotencyKey: 'edit-2' }), 'WRITE_CONFLICT');
  assert.equal(await fs.readFile(path.join(vault, 'Notes', 'Edit.md'), 'utf8'), 'changed elsewhere\n');
  const fresh = await request('read_note_source', { path: 'Notes/Edit.md' });
  assert.equal((await request('save_note_source', { path: 'Notes/Edit.md', content: 'mine', expectedMtimeMs: fresh.mtimeMs, idempotencyKey: 'edit-2' })).action, 'edited');

  // Guards: the modification time is required, notes must exist, and write rules still apply.
  assert.equal(await request('save_note_source', { path: 'Notes/Edit.md', content: 'x' }), 'MISSING_EXPECTED_MTIME');
  assert.equal(await request('save_note_source', { path: 'Notes/Nope.md', content: 'x', expectedMtimeMs: 1 }), 'NOTE_NOT_FOUND');
  assert.equal(await request('save_note_source', { path: 'Notes/Edit.md', content: 5, expectedMtimeMs: 1 }), 'INVALID_CONTENT');
  assert.equal(await request('save_note_source', { path: '../Escape.md', content: 'x', expectedMtimeMs: 1 }), 'PATH_OUTSIDE_VAULT');
  const real = await fs.realpath(vault);
  const locked = { custom_vaults: [vault], vault_write_policies: { [real]: { readOnly: true, writeFolders: null } } };
  assert.equal(await request('save_note_source', { path: 'Notes/Other.md', content: 'y', expectedMtimeMs: 1, settings: locked }), 'VAULT_READ_ONLY');
  assert.equal(await fs.readFile(path.join(vault, 'Notes', 'Other.md'), 'utf8'), '[[Edit]]\n');

  await fs.writeFile(path.join(vault, 'Big.md'), 'a'.repeat(1024 * 1024 + 1));
  const big = await request('open_note_editor', { path: 'Big.md' });
  assert.equal(big.source, null);
  assert.equal(big.preview, (await request('read_note', { path: 'Big.md', maxChars: 25000 })).content);
  assert.equal(await request('read_note_source', { path: 'Big.md' }), 'FILE_TOO_LARGE');
  assert.equal(await request('save_note_source', { path: 'Big.md', content: 'a'.repeat(1024 * 1024 + 1), expectedMtimeMs: 1 }), 'NOTE_TOO_LARGE_TO_EDIT');

  // The workbench "+" creates an empty note; it can then be opened and edited.
  const created = await request('write_note', { path: 'Notes/未命名.md', mode: 'create', content: '' });
  assert.equal(created.path, 'Notes/未命名.md');
  assert.equal(await fs.readFile(path.join(vault, 'Notes', '未命名.md'), 'utf8'), '');
  assert.equal(await request('write_note', { path: 'Notes/未命名.md', mode: 'create', content: '' }), 'NOTE_ALREADY_EXISTS');
  const empty = await request('read_note_source', { path: 'Notes/未命名.md' });
  assert.equal(empty.source, '');
  assert.equal((await request('save_note_source', { path: 'Notes/未命名.md', content: '# Hi\n', expectedMtimeMs: empty.mtimeMs })).action, 'edited');
});

test('asking a partner about selected text sends the passage as material and finds the reply', async () => {
  const vm = require('node:vm');
  let listener;
  const sent = [];
  const calls = [];
  const state = {
    context: true,
    denied: false,
    companions: [{ id: 'bot-1', status: 'idle', home: { online: true }, activity: { phase: 'idle' } }],
    messages: [],
    reply: null,
  };
  const denied = () => Object.assign(new Error('no'), { code: 'PERMISSION_DENIED' });
  vm.runInNewContext(await fs.readFile(path.join(__dirname, '../obsidian-vault/main.js'), 'utf8'), {
    cindy: {
      onHostMessage: (handler) => { listener = handler; },
      send: async (message) => sent.push(message),
      node: { request: async () => ({ ok: true, result: { companions: [{ id: 'bot-1', folder: null }], root: null, inboxFolder: 'Inbox' } }) },
      tasks: { capabilities: async () => ({ messageContext: state.context }) },
      targets: {
        list: async () => ({ targets: [{ id: 'bot-1', label: '小助手' }, { id: 'bot-2', label: '研究员' }] }),
        resolve: async ({ target, session }) => {
          if (session) return session === 'chat-1' ? { kind: 'bot', id: 'bot-2', label: '研究员' } : null;
          if (target.id === 'gone') throw Object.assign(new Error('x'), { code: 'TARGET_UNAVAILABLE' });
          return { kind: 'bot', id: target.id, label: target.id === 'bot-2' ? '研究员' : '小助手' };
        },
        send: async (request) => {
          calls.push(request);
          if (state.sendError) throw Object.assign(new Error('x'), { code: state.sendError });
          return { taskId: 'task-1', accepted: true, delivery: 'queue' };
        },
      },
      companions: {
        list: async () => { if (state.denied) throw denied(); return { companions: state.companions }; },
        history: async () => ({ history: { messages: state.messages, more: false } }),
        reply: async () => ({ reply: state.reply }),
        open: async ({ companionId }) => calls.push({ open: companionId }),
      },
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  });
  const call = async (tool, args) => {
    await listener({ type: 'tool-call', tool, args, callId: 'c' + sent.length });
    // The plugin runs in its own realm; compare plain data.
    return JSON.parse(JSON.stringify(sent.at(-1).result));
  };

  // The picker lists sendable partners, with their status, and the partner that owns this conversation.
  const listed = (await call('list_chat_companions', { sessionId: 'chat-1' })).structuredContent;
  assert.deepEqual(listed.companions.map((item) => [item.id, item.name, item.status]), [['bot-1', '小助手', 'idle'], ['bot-2', '研究员', '']]);
  assert.deepEqual(listed.current, { id: 'bot-2', name: '研究员' });
  assert.equal(listed.canRead, true);

  // The question is the visible text; the note and passage travel as attached material.
  const ask = { companionId: 'bot-1', requestKey: 'key-0000001', question: '这句话什么意思？', quote: '第一行\n第二行', notePath: 'Inbox/想法.md', noteTitle: '想法', vault: 'v1', vaultName: '我的库' };
  const sentOk = (await call('ask_companion', ask)).structuredContent;
  assert.equal(calls[0].text, '这句话什么意思？');
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].target)), { kind: 'bot', id: 'bot-1' });
  assert.equal(calls[0].requestKey, 'key-0000001');
  assert.match(calls[0].context, /知识库：我的库（ID：v1）\n笔记：Inbox\/想法\.md（标题：想法）\n选中的内容：\n> 第一行\n> 第二行/);
  assert.equal(sentOk.companion.name, '小助手');
  assert.equal(sentOk.sentText, '这句话什么意思？');
  // Without a question the partner is asked to read the passage; the note itself can be asked about too.
  await call('ask_companion', { ...ask, question: '', requestKey: 'key-0000002' });
  assert.match(calls[1].text, /请解读我选中的这段内容/);
  await call('ask_companion', { companionId: 'bot-1', requestKey: 'key-0000003', notePath: 'A.md' });
  assert.match(calls[2].text, /概括要点/);
  assert.match(calls[2].context, /没有选中具体段落/);
  // Older hosts without the attached-material field get everything in the message itself.
  state.context = false;
  const merged = (await call('ask_companion', { ...ask, requestKey: 'key-0000004' })).structuredContent;
  assert.equal(calls[3].context, undefined);
  assert.match(calls[3].text, /^这句话什么意思？\n\n用户正在 Obsidian 知识库里阅读/);
  assert.equal(merged.sentText, calls[3].text);
  state.context = true;
  // A follow-up carries only the question.
  await call('ask_companion', { companionId: 'bot-1', requestKey: 'key-followup', question: '再详细一点' });
  assert.equal(calls[4].text, '再详细一点');
  assert.equal(calls[4].context, undefined);
  calls.length = 4;

  // Bad input and refusals are reported without sending anything twice.
  const before = calls.length;
  assert.equal((await call('ask_companion', { ...ask, companionId: '' })).structuredContent.errorCode, 'INVALID_COMPANION');
  assert.equal((await call('ask_companion', { ...ask, requestKey: 'x' })).structuredContent.errorCode, 'INVALID_REQUEST_KEY');
  assert.equal((await call('ask_companion', { companionId: 'bot-1', requestKey: 'key-0000005' })).structuredContent.errorCode, 'EMPTY_MESSAGE');
  assert.equal((await call('ask_companion', { ...ask, quote: 'x'.repeat(12001) })).structuredContent.errorCode, 'CONTENT_TOO_LONG');
  assert.equal((await call('ask_companion', { ...ask, companionId: 'gone' })).structuredContent.errorCode, 'TARGET_UNAVAILABLE');
  assert.equal(calls.length, before);
  for (const code of ['PERMISSION_DENIED', 'DELIVERY_UNCERTAIN', 'DELIVERY_REJECTED', 'TASK_BUSY']) {
    state.sendError = code;
    const failed = (await call('ask_companion', { ...ask, requestKey: 'key-1' + code })).structuredContent;
    assert.equal(failed.errorCode, code);
    assert.match(failed.message, /[一-龥]/);
  }
  state.sendError = 'DELIVERY_UNCERTAIN';
  assert.match((await call('ask_companion', { ...ask, requestKey: 'key-uncertain' })).structuredContent.message, /不要重复发送/);
  state.sendError = null;

  // Replies are matched to the message that was sent, not to whatever the partner said last.
  const sentAt = Date.now();
  const text = '这句话什么意思？';
  const reply = async () => (await call('companion_reply', { companionId: 'bot-1', question: text, sentAt })).structuredContent;
  state.messages = [{ role: 'assistant', text: '更早的回复', createdAt: sentAt - 5000 }];
  assert.equal((await reply()).state, 'queued');
  state.companions[0] = { id: 'bot-1', status: 'running', home: { online: true }, activity: { phase: 'running', summary: '正在思考' } };
  assert.deepEqual(await reply(), { state: 'working', summary: '正在思考' });
  state.messages = [...state.messages, { role: 'user', text: '[插件] ' + text, createdAt: sentAt + 1000 }];
  assert.equal((await reply()).state, 'working');
  state.messages = [...state.messages, { role: 'assistant', text: '第一段。', createdAt: sentAt + 9000 }, { role: 'assistant', text: '第二段。', createdAt: sentAt + 9500, truncated: true }];
  assert.equal((await reply()).state, 'working');
  state.companions[0] = { id: 'bot-1', status: 'done', home: { online: true }, activity: { phase: 'completed' } };
  assert.deepEqual(await reply(), { state: 'replied', reply: { text: '第一段。\n\n第二段。', truncated: true } });
  // A later question from the user ends the answer.
  state.messages = [...state.messages, { role: 'user', text: '另一个问题', createdAt: sentAt + 20000 }, { role: 'assistant', text: '别的回答', createdAt: sentAt + 21000 }];
  assert.equal((await reply()).reply.text, '第一段。\n\n第二段。');
  // Not yet visible in the history: after a while an idle partner's latest reply is used, marked as approximate.
  state.messages = [];
  state.reply = { text: '最新回复', createdAt: sentAt + 3000, truncated: false };
  assert.equal((await reply()).state, 'queued');
  const longAgo = Date.now() - 60000;
  state.reply = { text: '最新回复', createdAt: longAgo + 3000 };
  const approx = (await call('companion_reply', { companionId: 'bot-1', question: text, sentAt: longAgo })).structuredContent;
  assert.deepEqual([approx.state, approx.approximate, approx.reply.text], ['replied', true, '最新回复']);
  // The partner may be waiting for the user, offline, gone or the permission refused.
  state.companions[0] = { id: 'bot-1', status: 'awaiting', home: { online: true }, activity: { phase: 'needs-interaction', summary: '需要确认' } };
  assert.deepEqual(await reply(), { state: 'needs-you', summary: '需要确认' });
  state.companions[0] = { id: 'bot-1', status: 'offline', home: { online: false } };
  assert.equal((await reply()).state, 'offline');
  state.companions = [];
  assert.equal((await reply()).state, 'unavailable');
  state.denied = true;
  assert.equal((await reply()).state, 'denied');
  assert.equal((await call('companion_reply', { companionId: 'bot-1' })).structuredContent.errorCode, 'INVALID_PARAMS');

  assert.equal((await call('open_companion', { companionId: 'bot-1' })).structuredContent.opened, true);
  assert.deepEqual(calls.at(-1), { open: 'bot-1' });
  assert.equal((await call('open_companion', {})).structuredContent.errorCode, 'INVALID_COMPANION');
});

test('open notes are checked cheaply, and wiki links resolve to the notes they name', async (t) => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-live-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const vault = path.join(fixture, 'vault');
  await fs.mkdir(path.join(vault, 'Notes'), { recursive: true });
  await fs.mkdir(path.join(vault, 'Other'), { recursive: true });
  await fs.writeFile(path.join(vault, 'Notes', 'A.md'), 'a\n');
  await fs.writeFile(path.join(vault, 'Notes', 'Twin.md'), 'near\n');
  await fs.writeFile(path.join(vault, 'Other', 'Twin.md'), 'far\n');
  await fs.writeFile(path.join(vault, 'Other', 'Solo.md'), 'solo\n');
  const request = vaultWorker(t, vault);

  const first = await request('read_note_source', { path: 'Notes/A.md' });
  // Same time and size: no text comes back. Anything else sends the text again.
  const same = await request('read_note_source', { path: 'Notes/A.md', knownMtimeMs: first.mtimeMs, knownSize: first.size });
  assert.deepEqual([same.unchanged, same.source, same.mtimeMs], [true, undefined, first.mtimeMs]);
  assert.equal((await request('read_note_source', { path: 'Notes/A.md', knownMtimeMs: first.mtimeMs })).unchanged, true);
  assert.equal((await request('read_note_source', { path: 'Notes/A.md', knownMtimeMs: first.mtimeMs - 5000 })).source, 'a\n');
  assert.equal((await request('read_note_source', { path: 'Notes/A.md', knownMtimeMs: first.mtimeMs, knownSize: first.size + 1 })).source, 'a\n');
  await fs.writeFile(path.join(vault, 'Notes', 'A.md'), 'changed outside\n');
  const later = new Date(first.mtimeMs + 5000);
  await fs.utimes(path.join(vault, 'Notes', 'A.md'), later, later);
  const changed = await request('read_note_source', { path: 'Notes/A.md', knownMtimeMs: first.mtimeMs, knownSize: first.size });
  assert.deepEqual([changed.unchanged, changed.source], [undefined, 'changed outside\n']);
  assert.equal(await request('read_note_source', { path: 'Notes/Gone.md', knownMtimeMs: 1 }), 'NOTE_NOT_FOUND');

  const resolved = await request('resolve_links', { from: 'Notes/A.md', targets: ['Solo', 'Twin', 'Nowhere', 'Other/Twin'] });
  const byTarget = Object.fromEntries(resolved.links.map((link) => [link.target, link]));
  assert.equal(byTarget.Solo.path, 'Other/Solo.md');
  assert.equal(byTarget.Twin.path, 'Notes/Twin.md');
  assert.equal(byTarget.Nowhere.path, null);
  assert.equal(byTarget['Other/Twin'].path, 'Other/Twin.md');
  assert.equal((await request('resolve_links', { targets: ['x', 5, null] })).links.length, 1);
  assert.deepEqual((await request('resolve_links', { targets: 'nope' })).links, []);
});

test('the native workbench uses its own channel and enforces write rules', { timeout: 5000 }, async (t) => {
  const vm = require('node:vm');
  const { vault, request, read } = await confirmationFixture(t, 'obsidian-local-workbench-');
  await fs.writeFile(path.join(vault, 'Local.md'), '# Local\n');
  const channels = new Map();
  let settings = { custom_vaults: [vault], default_vault: vault };
  let resolveReply;
  const workerCalls = [];
  class NativeChannel {
    constructor(name) {
      channels.set(name, this);
    }

    postMessage(message) {
      resolveReply(message.result);
    }
  }
  vm.runInNewContext(await fs.readFile(path.join(__dirname, '../obsidian-vault/main.js'), 'utf8'), {
    BroadcastChannel: NativeChannel,
    cindy: {
      onHostMessage() {},
      send: async () => assert.fail('native responses must stay on the local channel'),
      node: {
        async request({ method, params, callId }) {
          assert.equal(callId, undefined);
          workerCalls.push(method);
          const data = await request(method, JSON.parse(JSON.stringify(params)));
          return typeof data === 'string' ? { ok: false, data: { errorCode: data } } : { ok: true, result: data };
        },
      },
    },
    fetch: async () => ({ ok: true, json: async () => settings }),
  });
  const channel = channels.get('obsidian-local-workbench-v1');
  const call = (tool, args = {}) => new Promise((resolve) => {
    resolveReply = resolve;
    channel.onmessage({ data: { kind: 'request', id: require('node:crypto').randomUUID(), tool, args } });
  });

  const status = (await call('vault_status')).structuredContent;
  assert.equal(status.rootListing.entries.some((entry) => entry.path === 'Local.md'), true);
  assert.equal(status.obsidianCli, undefined);
  assert.deepEqual(workerCalls, ['vault_status']);
  const opened = (await call('open_note_editor', { path: 'Local.md' })).structuredContent;
  assert.equal(opened.source.source, '# Local\n');
  const attempt = { path: 'Local.md', content: '# New\n', expectedMtimeMs: opened.source.mtimeMs };
  assert.equal((await call('write_note', { ...attempt, mode: 'overwrite' })).structuredContent.errorCode, 'LOCAL_TOOL_NOT_AVAILABLE');
  assert.equal((await call('delete_note', { path: 'Local.md' })).structuredContent.errorCode, 'LOCAL_TOOL_NOT_AVAILABLE');
  assert.equal((await read('Local.md')), '# Local\n');

  // A changed write policy takes effect even while reads still have cached settings.
  settings = { ...settings, vault_write_policies: { [await fs.realpath(vault)]: { readOnly: true, writeFolders: null } } };
  assert.equal((await call('save_note_source', attempt)).structuredContent.errorCode, 'VAULT_READ_ONLY');
  assert.equal((await read('Local.md')), '# Local\n');
  delete settings.vault_write_policies;
  assert.equal((await call('save_note_source', attempt)).structuredContent.action, 'edited');
  assert.equal((await read('Local.md')), '# New\n');
});

test('edits by Cindy or a partner are logged with who made them, and what they changed can be shown again', async (t) => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-changes-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const vault = path.join(fixture, 'vault');
  await fs.mkdir(vault);
  const original = '# 计划\n\n第一段\n\n第二段\n';
  await fs.writeFile(path.join(vault, 'Plan.md'), original);
  await fs.writeFile(path.join(vault, 'Mine.md'), 'mine\n');
  const request = vaultWorker(t, vault);
  const partner = { kind: 'partner', id: 'bot-1', name: '小助手' };

  // An edit nobody claimed (the reader's own, or a tool without a session) is not logged.
  await request('write_note', { path: 'Mine.md', mode: 'append', content: 'x' });
  assert.deepEqual((await request('list_unseen_changes')).notes, []);

  await request('write_note', { path: 'Plan.md', mode: 'append', content: '第三段', _actor: partner });
  let found = await request('read_note_changes', { path: 'Plan.md' });
  assert.equal(found.intact, true);
  assert.equal(found.baseline, original);
  assert.equal(found.unseen.length, 1);
  assert.deepEqual(found.unseen[0].actor, partner);
  assert.equal(found.created, false);

  // The same author carrying on is one entry that still starts from the text before the first edit.
  await request('write_note', { path: 'Plan.md', mode: 'append', content: '第四段', _actor: partner });
  found = await request('read_note_changes', { path: 'Plan.md' });
  assert.equal(found.unseen.length, 1);
  assert.equal(found.baseline, original);

  // Somebody else in between starts a new entry; the baseline is still the oldest edit's.
  await request('replace_in_note', { path: 'Plan.md', find: '第一段', replace: '首段', _actor: { kind: 'agent' } });
  found = await request('read_note_changes', { path: 'Plan.md' });
  assert.equal(found.unseen.length, 2);
  assert.deepEqual(found.unseen[0].actor, { kind: 'agent' });
  assert.equal(found.baseline, original);
  assert.deepEqual((await request('list_unseen_changes')).notes.map((note) => [note.path, note.count]), [['Plan.md', 2]]);

  // Without the baseline the reply is small.
  assert.equal((await request('read_note_changes', { path: 'Plan.md', withBaseline: false })).baseline, null);

  // A write from another program means the file is no longer what the log describes: nothing is marked.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await fs.appendFile(path.join(vault, 'Plan.md'), '外部\n');
  found = await request('read_note_changes', { path: 'Plan.md' });
  assert.equal(found.intact, false);
  assert.equal(found.baseline, null);

  // The reader taking the changes in clears them.
  await request('mark_changes_seen', { path: 'Plan.md' });
  assert.deepEqual((await request('list_unseen_changes')).notes, []);
  assert.equal((await request('read_note_changes', { path: 'Plan.md' })).unseen.length, 0);

  // A note the partner created has no text from before it.
  await request('write_note', { path: 'New.md', content: '新笔记\n', _actor: partner });
  found = await request('read_note_changes', { path: 'New.md' });
  assert.equal(found.created, true);
  assert.equal(found.baseline, null);
  const source = await request('read_note_source', { path: 'New.md' });
  await request('save_note_source', { path: 'New.md', content: '新笔记\n改\n', expectedMtimeMs: source.mtimeMs });
  // An autosave is not the reader looking at the changes: they stay until the page says they were seen.
  assert.deepEqual((await request('list_unseen_changes')).notes.map((note) => note.path), ['New.md']);
});

test('a run of edits by different authors keeps its first baseline when the last author carries on', async (t) => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-run-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const vault = path.join(fixture, 'vault');
  await fs.mkdir(vault);
  const original = '# 计划\n\n第一段\n\n第二段\n';
  await fs.writeFile(path.join(vault, 'Plan.md'), original);
  const request = vaultWorker(t, vault);
  const partner = { kind: 'partner', id: 'bot-1', name: '小助手' };

  // Cindy edits first, then a partner edits twice in a row (the second edit joins the partner's entry).
  await request('replace_in_note', { path: 'Plan.md', find: '第一段', replace: '首段', _actor: { kind: 'agent' } });
  await request('write_note', { path: 'Plan.md', mode: 'append', content: '第三段', _actor: partner });
  await request('write_note', { path: 'Plan.md', mode: 'append', content: '第四段', _actor: partner });

  const found = await request('read_note_changes', { path: 'Plan.md' });
  assert.equal(found.intact, true);
  assert.equal(found.unseen.length, 2);
  // Both authors' work is one run that starts from the text before Cindy's edit.
  assert.equal(found.baseline, original);
  assert.deepEqual(found.baselineActors.map((actor) => actor.kind).sort(), ['agent', 'partner']);
});

test('only the edits the page was told about are marked as seen, and saving does not mark any', async (t) => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-seen-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const vault = path.join(fixture, 'vault');
  await fs.mkdir(vault);
  await fs.writeFile(path.join(vault, 'Plan.md'), '# 计划\n\n第一段\n');
  const request = vaultWorker(t, vault);
  const partner = { kind: 'partner', id: 'bot-1', name: '小助手' };

  await request('write_note', { path: 'Plan.md', mode: 'append', content: '第二段', _actor: partner });
  const opened = await request('read_note_changes', { path: 'Plan.md' });

  // The reader types: the editor saves. That is not the reader taking the changes in.
  const source = await request('read_note_source', { path: 'Plan.md' });
  await request('save_note_source', { path: 'Plan.md', content: source.content + '我写的\n', expectedMtimeMs: source.mtimeMs });
  assert.equal((await request('read_note_changes', { path: 'Plan.md', withBaseline: false })).unseen.length, 1);

  // An edit arrives after the page asked, and was never shown.
  await request('write_note', { path: 'Plan.md', mode: 'append', content: '第三段', _actor: { kind: 'agent' } });
  await request('mark_changes_seen', { path: 'Plan.md', upTo: opened.latestId });
  const later = await request('read_note_changes', { path: 'Plan.md', withBaseline: false });
  assert.equal(later.unseen.length, 1);
  assert.deepEqual(later.unseen[0].actor, { kind: 'agent' });

  // Without a limit everything logged so far is seen.
  await request('mark_changes_seen', { path: 'Plan.md' });
  assert.equal((await request('read_note_changes', { path: 'Plan.md', withBaseline: false })).unseen.length, 0);
});

test('the editor change layer keeps the same state while a note has no marks', async (t) => {
  const editorDir = path.join(__dirname, '../scripts/editor');
  if (!(await fs.stat(path.join(editorDir, 'node_modules')).catch(() => null))) {
    t.skip('run npm ci in scripts/editor to test the editor');
    return;
  }
  // The editor's own imports are written for a bundler, so bundle it the way the page does.
  const { build } = require(path.join(editorDir, 'node_modules/esbuild'));
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-editor-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const bundled = path.join(folder, 'editor.mjs');
  // One bundle for the layer and the state library, so both use the same copy of @codemirror/state.
  await build({
    stdin: {
      contents: "export { changeLayer, addHunks } from './src/entry.js'; export { EditorState } from '@codemirror/state';",
      resolveDir: editorDir,
    },
    bundle: true, format: 'esm', platform: 'node', outfile: bundled, logLevel: 'silent',
  });
  const { changeLayer, addHunks, EditorState } = await import(require('node:url').pathToFileURL(bundled).href);

  // Typing in an unmarked note must not create a new layer state: every new state wakes the page.
  let state = EditorState.create({ doc: 'hello', extensions: [changeLayer] });
  const before = state.field(changeLayer);
  for (const character of 'abc') state = state.update({ changes: { from: state.doc.length, insert: character } }).state;
  assert.equal(state.field(changeLayer), before);

  // Marks are still added and follow the text while the reader types.
  state = state.update({ effects: addHunks.of([{ id: 1, from: 0, to: 5, deleted: false, tail: false }]) }).state;
  assert.equal(state.field(changeLayer).hunks.length, 1);
  state = state.update({ changes: { from: 0, insert: '>> ' } }).state;
  assert.deepEqual(state.field(changeLayer).hunks.map((hunk) => [hunk.from, hunk.to]), [[3, 8]]);
});

test('markdown metadata scanner and range edits handle LaTeX blocks, inline escapes, block IDs, and O(n) unclosed delimiters', async (t) => {
  const { extractNoteMetadata, modifyBodyUnderHeading, replaceInBody, scanMarkdownStructure, selectNoteRange } = require('../obsidian-vault/node/lib/markdown.cjs');
  const note = [
    '# Real Heading',
    '',
    'Keep #real-tag and [[RealLink]] while ignoring $#fake-tag + [[FakeInline]]$ in math.',
    'Also ignore escaped dollar math $x + \\$1 + [[FakeEscaped]]$ then [[RealAfterEscaped]].',
    '',
    '$$',
    '# Not A Heading',
    '\\text{#fake-block} + [[FakeBlock]]',
    '$$',
    '',
    '> $$',
    '> [[FakeQuoted]] #fake-quoted',
    '> $$',
    '',
    '10. item',
    '',
    '    $$',
    '    x [[FakeListContinuation]] #fake-list',
    '    $$',
    '',
    'Price $5 #after-price [[AfterPrice]] to $10 stays intact.',
  ].join('\n');
  const meta = extractNoteMetadata(note);
  assert.deepEqual(meta.headings.map((h) => h.text), ['Real Heading']);
  assert.deepEqual(meta.tags.sort(), ['after-price', 'real-tag']);
  assert.deepEqual(meta.wikilinks.map((w) => w.target).sort(), ['AfterPrice', 'RealAfterEscaped', 'RealLink']);

  // P0 regression 1: single-line `$$x$$ tail` must never borrow a later `$$` and delete the next heading.
  const adjacent = '# A\n$$x$$ tail\n# B\n- [ ] keep [[Keep]] #keep\n$$y$$\n# C\n';
  const adjacentMeta = extractNoteMetadata(adjacent);
  assert.deepEqual(adjacentMeta.headings.map((h) => h.text), ['A', 'B', 'C']);
  assert.equal(adjacentMeta.tasks.total, 1);
  assert.deepEqual(adjacentMeta.tags, ['keep']);
  assert.deepEqual(adjacentMeta.wikilinks.map((w) => w.target), ['Keep']);
  const replacedSection = modifyBodyUnderHeading(adjacent, 'A', 'new', 'replace-section');
  assert.equal(replacedSection, '# A\n\nnew\n\n# B\n- [ ] keep [[Keep]] #keep\n$$y$$\n# C\n');
  const replacedHeading = replaceInBody(adjacent, { heading: 'A', find: 'tail', replace: 'TAIL' }, '\n');
  assert.equal(replacedHeading.body, '# A\n$$x$$ TAIL\n# B\n- [ ] keep [[Keep]] #keep\n$$y$$\n# C\n');

  // P0 regression 2: unclosed list-continuation `  $$` (directly, after lazy paragraph continuation,
  // after child blockquote/fence, empty ordered markers, cross-container/link-ref Setext, top-level
  // closed `$$` interrupting a list paragraph, or full-width space U+3000 before `$$`) must never cross
  // `# B` to borrow a later `$$` in real worker writes or scoped replaces.
  const tailFromB = '# B\nkeep\n\n$$\ny\n$$\n# C\n';
  const listContCases = [
    ['ListMath.md', '# A\n- item\n\n  $$\n  x\n\n' + tailFromB, 'item'],
    ['ListLazyParaMath.md', '# A\n- item\ncontinued\n\n  $$\n  x\n\n' + tailFromB, 'item'],
    ['ListLazyQuoteMath.md', '# A\n- item\n  > child\ncontinued\n\n  $$\n  x\n\n' + tailFromB, 'item'],
    ['ListQuoteMath.md', '# A\n- item\n\n  > child\n\n  $$\n  x\n\n' + tailFromB, 'item'],
    ['ListFenceMath.md', '# A\n- item\n\n  ~~~js\n  let x = 1\n  ~~~\n\n  $$\n  x\n\n' + tailFromB, 'item'],
    ['ListQuoteBlankMath.md', '# A\n> - item\n>\n>   $$\n>   x\n>\n' + tailFromB, 'item'],
    ['ListNestedMixedMath.md', '# A\n- item\n  - sub\n\n    > child\n\n    ```js\n    const k = 1\n    ```\n\n    $$\n    x\n\n' + tailFromB, 'item'],
    ['ListEmptyOrdMath.md', '# A\n- item\n  1.\ncontinued\n\n  $$\n  x\n\n' + tailFromB, 'item'],
    ['ListEmptyOrdSiblingMath.md', '# A\n- item\n1.\ncontinued\n\n  $$\n  x\n\n' + tailFromB, 'item'],
    ['ListCrossQuoteSetextMath.md', '# A\n- > item\n  =====\ncontinued\n\n  $$\n  x\n\n' + tailFromB, 'item'],
    ['ListLinkRefSetextMath.md', '# A\n- [id]: url\n  =====\ncontinued\n\n  $$\n  x\n\n' + tailFromB, 'url'],
    ['ListLinkRefMultiSetextMath.md', '# A\n- [id]:\n  url\n  =====\ncontinued\n\n  $$\n  x\n\n' + tailFromB, 'url'],
    ['ListLinkRefInvalid.md', '# A\n- [id]:\ncontinued with words\n\n  $$\n  x\n\n' + tailFromB, 'continued'],
    ['ListLinkRefMultiTitle.md', '# A\n- [id]: url "multi\n  line"\n  =====\ncontinued\n\n  $$\n  x\n\n' + tailFromB, 'continued'],
    ['HtmlDivMath.md', '# A\n<div>\n$$\n</div>\n\n' + tailFromB, null],
    ['HtmlCommentMath.md', '# A\n<!--\n$$\n-->\n\n' + tailFromB, null],
    ['HtmlSourceAfterPara.md', '# A\np\n<source>\n$$\n\n' + tailFromB, null],
    ['HtmlSearchAfterPara.md', '# A\np\n<search>\n$$\n\n' + tailFromB, null],
    ['HtmlDivNbsp.md', '# A\np\n<div\u00a0class=x>\n$$\n\n' + tailFromB, null],
    ['HtmlSourceNbsp.md', '# A\np\n<source\u00a0src=x>\n$$\n\n' + tailFromB, null],
    ['HtmlSearchNbsp.md', '# A\np\n<search\u00a0id=x>\n$$\n\n' + tailFromB, null],
    ['ListU2028Math.md', '# A\n- before\u2028after\n\n  $$\n  x\n\n' + tailFromB, 'before'],
    ['ListU2029Math.md', '# A\n- before\u2029after\n\n  $$\n  x\n\n' + tailFromB, 'before'],
    ['RefTitlePipeNotTable.md', '# A\n- [id]: /u "title\n  A | B\n  not-sep\n  end"\n  =====\ncontinued\n\n  $$\n  x\n\n' + tailFromB, 'continued'],
    ['ListShortRowLazy.md', '# A\n- A | B\n  --- | ---\n  row\ncontinued\n\n  $$\n  x\n\n' + tailFromB, 'row'],
    ['ListPipeRowLazy.md', '# A\n- A | B\n  --- | ---\n  r1 | r2\ncontinued\n\n  $$\n  x\n\n' + tailFromB, 'r1'],
    ['QuoteTableOrd1.md', '# A\n> A | B\n> ---|---\n> row\n1. item\n\n   $$\n   x\n\n' + tailFromB, 'item'],
    ['QuoteClosedMathOrd2.md', '# A\n> $$\n> z\n> $$\n2. item\n\n   $$\n   x\n\n' + tailFromB, 'item'],
    ['QuoteSingleMathOrd2.md', '# A\n> $$z$$\n2. item\n\n   $$\n   x\n\n' + tailFromB, 'item'],
    ['QuoteCodeOrd2.md', '# A\n> ```\n> code\n> ```\n2. item\n\n   $$\n   x\n\n' + tailFromB, 'item'],
    ['Zero01ParaMath.md', '# A\n- item\n01. more\n\n   $$\n   x\n\n' + tailFromB, 'item'],
    ['Zero001ParenMath.md', '# A\n- item\n001) more\n\n    $$\n    x\n\n' + tailFromB, 'item'],
    ['Plain1IndentedMath.md', '# A\n- item\n1. more\n\n   $$\n   x\n\n' + tailFromB, 'more'],
    ['ListTopMathInterrupt.md', '# A\n- item\n$$\n\nx\n$$\n' + tailFromB, 'item'],
    ['FullwidthSpaceMath.md', '# A\n\u3000$$\n' + tailFromB, null],
    ['FullwidthSpaceFence.md', '# A\n\u3000```\n' + tailFromB, null],
  ];
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-math-write-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const vault = path.join(fixture, 'vault');
  await fs.mkdir(vault);
  const request = vaultWorker(t, vault);
  for (const [filename, content, inSectionToken] of listContCases) {
    assert.deepEqual(extractNoteMetadata(content).headings.map((h) => h.text), ['A', 'B', 'C'], filename);
    const noteFile = path.join(vault, filename);
    await fs.writeFile(noteFile, content);
    // Scoped replace under `# A` for text that only exists in `# B` must fail and leave the file untouched.
    assert.equal(await request('replace_in_note', { path: filename, heading: 'A', find: 'keep', replace: 'wrong-edit' }), 'REPLACEMENT_COUNT_MISMATCH');
    assert.equal(await fs.readFile(noteFile, 'utf8'), content);
    if (inSectionToken) {
      await request('replace_in_note', { path: filename, heading: 'A', find: inSectionToken, replace: 'ITEM' });
      const afterReplace = await fs.readFile(noteFile, 'utf8');
      assert.equal(afterReplace, content.replace(inSectionToken, 'ITEM'));
      assert.ok(afterReplace.endsWith(tailFromB));
    }
    await request('write_note', { path: filename, mode: 'replace-section', heading: 'A', content: 'new' });
    assert.equal(await fs.readFile(noteFile, 'utf8'), '# A\n\nnew\n\n' + tailFromB);
  }

  // P0 regression 3: multi-line link reference definitions and ATX headings containing `|` must never
  // be swallowed as link-ref continuations or GFM table headers.
  const refHeadingCases = [
    ['RefSameLineTitleHeading.md', '# A\n[id]: /note "draft\n', '# B\nkeep"\n# C\n', ['A', 'B', 'C']],
    ['RefMultiLabelHeading.md', '# A\n[draft\n', '# B\nkeep]: /note\n# C\n', ['A', 'B', 'C']],
    ['RefNextLineTitleHeading.md', '# A\n[id]: /note\n"draft\n', '# B\nkeep"\n# C\n', ['A', 'B', 'C']],
    ['AtxPipeNbsp.md', '# A\n', '# B |\u00a0\n--- | ---\nkeep\n# C\n', ['A', 'B |', 'C']],
    ['AtxPipeBudget.md', '# A\n', '# B | budget\n--- | ---\nkeep\n# C\n', ['A', 'B | budget', 'C']],
    ['IntroType7NoPipe.md', '# A\nintro\n<widget title="ab">\n---|---\n', '# B\nkeep\n\n# C\n', ['A', 'B', 'C']],
    ['SetextTableH1.md', '# A\n', 'A | B\n---|---\nr | s\n===\nkeep\n# C\n', ['A', 'A | B\n---|---\nr | s', 'C']],
    ['SetextPlainH1.md', '# A\n', 'Title\n===\nkeep\n# C\n', ['A', 'Title', 'C']],
  ];
  for (const [filename, headPart, tailPart, expectedHeadings] of refHeadingCases) {
    const content = headPart + tailPart;
    assert.deepEqual(extractNoteMetadata(content).headings.map((h) => h.text), expectedHeadings, filename);
    const noteFile = path.join(vault, filename);
    await fs.writeFile(noteFile, content);
    assert.equal(await request('replace_in_note', { path: filename, heading: 'A', find: 'keep', replace: 'wrong-edit' }), 'REPLACEMENT_COUNT_MISMATCH');
    assert.equal(await fs.readFile(noteFile, 'utf8'), content);
    await request('write_note', { path: filename, mode: 'replace-section', heading: 'A', content: 'new' });
    assert.equal(await fs.readFile(noteFile, 'utf8'), '# A\n\nnew\n\n' + tailPart);
  }
  const setextH2Tail = 'SubTitle\n---\nkeep\n## C\n';
  const setextH2Content = '## A\n' + setextH2Tail;
  assert.deepEqual(extractNoteMetadata(setextH2Content).headings.map((h) => h.text), ['A', 'SubTitle', 'C']);
  const setextH2File = path.join(vault, 'SetextH2SameLevel.md');
  await fs.writeFile(setextH2File, setextH2Content);
  assert.equal(await request('replace_in_note', { path: 'SetextH2SameLevel.md', heading: 'A', find: 'keep', replace: 'wrong-edit' }), 'REPLACEMENT_COUNT_MISMATCH');
  assert.equal(await fs.readFile(setextH2File, 'utf8'), setextH2Content);
  await request('write_note', { path: 'SetextH2SameLevel.md', mode: 'replace-section', heading: 'A', content: 'new' });
  assert.equal(await fs.readFile(setextH2File, 'utf8'), '## A\n\nnew\n\n' + setextH2Tail);

  // Single-column pipe header followed by bare `---` (no `|` in separator) is a Setext H2 (matching Lezer/CM6),
  // whereas `|---|` remains a valid 1-column table.
  const singleColSetextTail = '| Title |\n---\nkeep\n## C\n';
  const singleColSetextContent = '## A\n' + singleColSetextTail;
  assert.deepEqual(extractNoteMetadata(singleColSetextContent).headings.map((h) => h.text), ['A', '| Title |', 'C']);
  const singleColSetextFile = path.join(vault, 'SingleColSetextH2.md');
  await fs.writeFile(singleColSetextFile, singleColSetextContent);
  assert.equal(await request('replace_in_note', { path: 'SingleColSetextH2.md', heading: 'A', find: 'keep', replace: 'wrong-edit' }), 'REPLACEMENT_COUNT_MISMATCH');
  assert.equal(await fs.readFile(singleColSetextFile, 'utf8'), singleColSetextContent);
  await request('write_note', { path: 'SingleColSetextH2.md', mode: 'replace-section', heading: 'A', content: 'new' });
  assert.equal(await fs.readFile(singleColSetextFile, 'utf8'), '## A\n\nnew\n\n' + singleColSetextTail);
  assert.deepEqual(extractNoteMetadata('## A\n| Title |\n|---|\nkeep\n## C\n').headings.map((h) => h.text), ['A', 'C']);

  // CRLF line endings must preserve HTML block termination, single-line math blocks, and GFM tables identically to LF.
  assert.deepEqual(extractNoteMetadata('# A\r\n<div>\r\nx\r\n\r\n# B\r\n').headings.map((h) => h.text), ['A', 'B']);
  assert.equal(scanMarkdownStructure('$$x^2$$\r\n').lines[0].inMath, true);
  assert.deepEqual(extractNoteMetadata('# A\r\n| a | b |\r\n|---|---|\r\n| 1 | 2 |\r\n\r\n# B\r\n').headings.map((h) => h.text), ['A', 'B']);

  // Fence info string containing `|` must remain a fenced code block (not a table exposing `# B`).
  const fencePipeContent = '# A\n~~~a|b\n---|---\n# B\nkeep\n~~~\n# C\n';
  assert.deepEqual(extractNoteMetadata(fencePipeContent).headings.map((h) => h.text), ['A', 'C']);
  const fencePipeFile = path.join(vault, 'FenceInfoPipe.md');
  await fs.writeFile(fencePipeFile, fencePipeContent);
  assert.equal(await request('replace_in_note', { path: 'FenceInfoPipe.md', heading: 'B', find: 'keep', replace: 'wrong' }), 'HEADING_NOT_FOUND');
  assert.equal(await fs.readFile(fencePipeFile, 'utf8'), fencePipeContent);

  // P0 regression 4: GFM table inside a multi-line link-ref title, empty `*`/`+` exiting a list table,
  // closed math blocks with `|`, and type-7 HTML blocks with `|` must not create phantom `# B` headings.
  const noPhantomBCases = [
    ['RefTitleTable.md', '# A\n- [id]: /u "title\n  A | B\n  ---|---\n  end"\n  =====\ncontinued\n\n  $$\n' + tailFromB],
    ['TableExitStar.md', '# A\n- A | B\n  ---|---\n  row\n*\n\n  $$\n  x\n\n' + tailFromB],
    ['TableExitPlus.md', '# A\n- A | B\n  ---|---\n  row\n+\n\n  $$\n  x\n\n' + tailFromB],
    ['MathMultiPipeTable.md', '# A\n$$a|b\n---|---\n# B\nkeep\n$$\n# C\n'],
    ['Type7HtmlPipeTable.md', '# A\n<widget title="a|b">\n---|---\n# B\nkeep\n\n# C\n'],
    ['IntroType7Pipe.md', '# A\nintro\n<widget title="a|b">\n---|---\n# B\nkeep\n\n# C\n'],
    ['QuoteTableOrd2.md', '# A\n> A | B\n> ---|---\n> row\n2. item\n\n   $$\n   x\n\n' + tailFromB],
    ['QuoteTablePlain.md', '# A\n> A | B\n> ---|---\n> row\ncontinued\n\n   $$\n   x\n\n' + tailFromB],
    ['QuoteParaOrd2.md', '# A\n> para\n2. item\n\n   $$\n   x\n\n' + tailFromB],
    ['QuoteTableLoneMathOrd2.md', '# A\n> A | B\n> ---|---\n> row\n> $$\n2. item\n\n   $$\n   x\n\n' + tailFromB],
    ['QuoteEscapedMathOrd2.md', '# A\n> $$x\\$$\n2. item\n\n   $$\n   x\n\n' + tailFromB],
    ['QuoteHtmlCommentMathOrd2.md', '# A\n> <!--\n> $$\n> -->\n> para\n> $$\n2. item\n\n   $$\n   x\n\n' + tailFromB],
    ['ListIndent1Math.md', '# A\n- item\n $$\n# B\nkeep\n$$\n# C\n'],
    ['SelfClosingWidgetMath.md', '# A\n<widget/>\n$$\n\n# B\nkeep\n$$\n# C\n'],
    ['TableIndent4RowOrd2.md', '# A\na|b\n---|---\n    row\n2. item\n\n   $$\n# B\nkeep\n$$\n# C\n'],
  ];
  for (const [filename, content] of noPhantomBCases) {
    assert.deepEqual(extractNoteMetadata(content).headings.map((h) => h.text), ['A', 'C'], filename);
    const noteFile = path.join(vault, filename);
    await fs.writeFile(noteFile, content);
    assert.equal(await request('replace_in_note', { path: filename, heading: 'B', find: 'keep', replace: 'wrong' }), 'HEADING_NOT_FOUND');
    assert.equal(await request('write_note', { path: filename, mode: 'replace-section', headingPath: ['B'], content: 'new' }), 'HEADING_NOT_FOUND');
    assert.equal(await fs.readFile(noteFile, 'utf8'), content);
  }
  assert.deepEqual(extractNoteMetadata('# A\n$$a|b$$\n---|---\n# B\n').headings.map((h) => h.text), ['A', 'B']);
  assert.deepEqual(extractNoteMetadata('# A\n$$a|b\n---|---\n1 | 2\n\n# B\n').headings.map((h) => h.text), ['A', 'B']);

  // Negative controls for lazy continuation: de-indented headings, HTML blocks, or non-paragraph blocks must exit the list stack.
  assert.deepEqual(
    extractNoteMetadata('# A\n- item\n# Mid\n\n  $$\n  x\n\n' + tailFromB).headings.map((h) => h.text),
    ['A', 'Mid', 'C'],
  );
  assert.deepEqual(
    extractNoteMetadata('# A\n- # ListH\nnot-lazy\n\n  $$\n  x\n\n' + tailFromB).headings.map((h) => h.text),
    ['A', 'C'],
  );
  assert.deepEqual(
    extractNoteMetadata('# A\n- item\n\nnot-lazy\n\n  $$\n  x\n\n' + tailFromB).headings.map((h) => h.text),
    ['A', 'C'],
  );
  assert.deepEqual(
    extractNoteMetadata('# A\n- item\n  ===\nnot-lazy\n\n  $$\n  x\n\n' + tailFromB).headings.map((h) => h.text),
    ['A', 'C'],
  );
  assert.deepEqual(
    extractNoteMetadata('# A\n- item\n<div>\n\n  $$\n  x\n\n' + tailFromB).headings.map((h) => h.text),
    ['A', 'C'],
  );
  assert.deepEqual(
    extractNoteMetadata('# A\n- item\n1. more\n\n  $$\n  x\n\n' + tailFromB).headings.map((h) => h.text),
    ['A', 'C'],
  );
  // Fake block ID inside an HTML block must also be ignored.
  assert.throws(() => selectNoteRange('<div>\nfake ^h1\n</div>\n', { blockId: 'h1' }), { code: 'BLOCK_NOT_FOUND' });

  // P1 regression: fake `^id` inside a math block is ignored, while external block IDs work.
  const withFakeBlockId = '$$\nx ^2\n$$\n\nreal ^2\n';
  const range2 = selectNoteRange(withFakeBlockId, { blockId: '2' });
  assert.equal(range2.content, 'real');
  assert.equal(replaceInBody(withFakeBlockId, { blockId: '2', find: 'real', replace: 'updated', dryRun: true }, '\n').count, 1);
  assert.throws(() => selectNoteRange('$$\nx ^only\n$$\n', { blockId: 'only' }), { code: 'BLOCK_NOT_FOUND' });
  assert.equal(selectNoteRange('$$\nx^2\n$$\n\n^eq1\n', { blockId: 'eq1' }).content, '$$\nx^2\n$$');
  assert.equal(selectNoteRange('$$x^2$$ ^eq2\n', { blockId: 'eq2' }).content, '$$x^2$$');

  // P0 regressions: standalone CR (`\r`) line breaks and empty ATX headings (`#`) must act as section boundaries.
  const crTail = '# B\nkeep\n# C\n- [ ] first\n- [ ] second\n';
  const crDoc = '# A\nfirst\r' + crTail;
  assert.deepEqual(extractNoteMetadata(crDoc).headings.map((h) => h.text), ['A', 'B', 'C']);
  const crFile = path.join(vault, 'StandaloneCr.md');
  await fs.writeFile(crFile, crDoc);
  assert.equal(await request('replace_in_note', { path: 'StandaloneCr.md', heading: 'A', find: 'keep', replace: 'wrong' }), 'REPLACEMENT_COUNT_MISMATCH');
  assert.equal(await fs.readFile(crFile, 'utf8'), crDoc);
  await request('write_note', { path: 'StandaloneCr.md', mode: 'replace-section', heading: 'A', content: 'new' });
  assert.equal(await fs.readFile(crFile, 'utf8'), '# A\n\nnew\n\n' + crTail);

  const emptyHeadingTail = '#\nkeep\n# C\n';
  const emptyHeadingDoc = '# A\n' + emptyHeadingTail;
  const emptyHeadingFile = path.join(vault, 'EmptyAtxHeading.md');
  await fs.writeFile(emptyHeadingFile, emptyHeadingDoc);
  assert.equal(await request('replace_in_note', { path: 'EmptyAtxHeading.md', heading: 'A', find: 'keep', replace: 'wrong' }), 'REPLACEMENT_COUNT_MISMATCH');
  assert.equal(await fs.readFile(emptyHeadingFile, 'utf8'), emptyHeadingDoc);
  await request('write_note', { path: 'EmptyAtxHeading.md', mode: 'replace-section', heading: 'A', content: 'new' });
  assert.equal(await fs.readFile(emptyHeadingFile, 'utf8'), '# A\n\nnew\n\n' + emptyHeadingTail);

  // P1 regression: unclosed fenced code inside a blockquote or list item ends on dedent/blank line,
  // so appending a new heading must NOT inject a stray top-level closing ``` that opens a new code block;
  // top-level unclosed ~~~ or ```` fences must close with their matching marker.
  for (const [filename, content, expectCloser] of [
    ['QuotedUnclosedFence.md', '# A\n> ```\n> example\n', null],
    ['ListUnclosedFence.md', '# A\n- ```\n  example\n', null],
    ['TopTildeUnclosedFence.md', '# A\n~~~\ncode\n', '~~~'],
    ['TopFourTickUnclosedFence.md', '# A\n````\ncode\n', '````'],
  ]) {
    const file = path.join(vault, filename);
    await fs.writeFile(file, content);
    await request('write_note', { path: filename, mode: 'append-heading', heading: 'New', content: 'body' });
    const readNew = await request('read_note', { path: filename, heading: 'New' });
    assert.equal(readNew.content.includes('body'), true, filename);
    const written = await fs.readFile(file, 'utf8');
    if (expectCloser === null) {
      assert.ok(!/^```$/m.test(written), `${filename} must not add a stray top-level fence`);
    } else {
      assert.ok(written.includes('\n' + expectCloser + '\n'), `${filename} must close with ${expectCloser}`);
    }
  }

  // P2 regression: currency `$` in adjacent table cells must not swallow real wikilinks/tags in middle columns.
  const currencyTable = '| a | b | c |\n|---|---|---|\n| $5 | [[Real]] #todo | US$ |\n';
  const currencyMeta = extractNoteMetadata(currencyTable);
  assert.deepEqual(currencyMeta.wikilinks.map((w) => w.target), ['Real']);
  assert.ok(currencyMeta.tags.includes('todo'));

  // P1/P2 regression: truly unclosed `$$ x` lines (zero closed math blocks) must stay linear via `noCloseUntil`.
  const makeUnclosed = (count) => Array(count).fill('$$ x').join('\n') + '\n';
  const smallDoc = makeUnclosed(2000);
  const largeDoc = makeUnclosed(10000);
  const tSmallStart = process.hrtime.bigint();
  const smallStruct = scanMarkdownStructure(smallDoc);
  const tSmallMs = Number(process.hrtime.bigint() - tSmallStart) / 1e6;
  const tLargeStart = process.hrtime.bigint();
  const largeStruct = scanMarkdownStructure(largeDoc);
  const tLargeMs = Number(process.hrtime.bigint() - tLargeStart) / 1e6;
  assert.ok(smallStruct.lines.every((line) => !line.inMath), 'unclosed $$ x fixture must contain zero closed math blocks');
  assert.ok(largeStruct.lines.every((line) => !line.inMath), 'large unclosed $$ x fixture must contain zero closed math blocks');
  assert.ok(tLargeMs < 250 && tLargeMs < Math.max(tSmallMs * 12, 50), `expected linear scaling, got ${tSmallMs.toFixed(1)}ms -> ${tLargeMs.toFixed(1)}ms`);

  // P1/P2 regressions on page.html's unified @lezer/markdown preview renderer:
  // linear scaling on repeated `> para\n2. item\n`, table overflow text preservation,
  // full bare URLs with query/fragment, and inline rendering inside unresolved brackets.
  const vm = require('node:vm');
  const pageHtml = await fs.readFile(path.join(__dirname, '../obsidian-vault/ui/page.html'), 'utf8');
  assert.ok(!pageHtml.includes('id="vendor-markdown-it"'), 'page.html must no longer inline vendor-markdown-it');
  const vendorEditor = pageHtml.match(/<script id="vendor-note-editor">([\s\S]*?)<\/script>/)[1];
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(vendorEditor, sandbox);
  const { renderMarkdownHtml } = sandbox.NoteEditorBundle;
  assert.equal(typeof renderMarkdownHtml, 'function');
  const tQ256Start = process.hrtime.bigint();
  renderMarkdownHtml('> para\n2. item\n'.repeat(256));
  const tQ256Ms = Number(process.hrtime.bigint() - tQ256Start) / 1e6;
  const tQ1024Start = process.hrtime.bigint();
  const q1024Html = renderMarkdownHtml('> para\n2. item\n'.repeat(1024));
  const tQ1024Ms = Number(process.hrtime.bigint() - tQ1024Start) / 1e6;
  assert.ok(q1024Html.includes('<blockquote>'), 'repeated quote fixture must render blockquote');
  assert.ok(tQ1024Ms < 150 && tQ1024Ms < Math.max(tQ256Ms * 10, 40), `expected linear quote preview scaling, got ${tQ256Ms.toFixed(1)}ms -> ${tQ1024Ms.toFixed(1)}ms`);

  const wideRow = (x) => Array(257).fill(x).join('|');
  const overflowHtml = renderMarkdownHtml(wideRow('field') + '\n' + wideRow('---') + '\n' + 'item\n'.repeat(256) + 'final recorded total\n\n# Next\n');
  assert.ok(overflowHtml.includes('final recorded total'), 'table overflow must preserve remaining prose');
  assert.ok(overflowHtml.includes('<h1>Next</h1>'), 'heading after table overflow must still render');
  const bareUrlHtml = renderMarkdownHtml('https://example.org?ticket=42 and https://example.org#current and [https://example.org](https://example.net/page) and **https://example.org**\n');
  assert.ok(bareUrlHtml.includes('href="https://example.org?ticket=42"'));
  assert.ok(bareUrlHtml.includes('href="https://example.org#current"'));
  assert.ok(bareUrlHtml.includes('<a href="https://example.net/page">https://example.org</a>'));
  assert.ok(bareUrlHtml.includes('<strong><a href="https://example.org">https://example.org</a></strong>'));
  const bracketHtml = renderMarkdownHtml('[sum $x$ or *y*]\n');
  assert.ok(bracketHtml.includes('data-math="x"') && bracketHtml.includes('<em>y</em>'));
});

test('same-time replacements invalidate editor snapshots and confirmation cards', async (t) => {
  const { vault, request, ask, decide, read } = await confirmationFixture(t, 'obsidian-revision-');
  const file = path.join(vault, 'Plan.md');
  const replace = async (text) => {
    const stamp = new Date(1700000000000);
    await fs.writeFile(file + '.new', text);
    await fs.utimes(file + '.new', stamp, stamp);
    await fs.rename(file + '.new', file);
  };
  await replace('old');
  const card = await ask('delete_note', { path: 'Plan.md' });
  const first = await request('read_note_source', { path: 'Plan.md' });
  const poll = () => request('read_note_source', { path: first.path, knownRevision: first.revision, knownSize: first.size, knownMtimeMs: first.mtimeMs });
  assert.equal((await poll()).unchanged, true);
  await replace('new');
  assert.equal((await poll()).source, 'new');
  assert.equal(await request('save_note_source', { path: first.path, content: 'mine', expectedRevision: first.revision, expectedMtimeMs: first.mtimeMs }), 'WRITE_CONFLICT');
  assert.equal((await decide(card.confirmationId)).errorCode, 'WRITE_CONFLICT');
  assert.equal(await read('Plan.md'), 'new');
});

test('missing overwrite targets cannot be replaced without a card if created during dispatch', async (t) => {
  const { vault, request, read } = await confirmationFixture(t, 'obsidian-dispatch-');
  let listener;
  const sent = [];
  require('node:vm').runInNewContext(await fs.readFile(path.join(__dirname, '../obsidian-vault/main.js'), 'utf8'), {
    cindy: {
      onHostMessage(handler) { listener = handler; },
      send: async (message) => sent.push(message),
      node: { async request({ method, params }) {
        const result = await request(method, params);
        if (method === 'request_confirmation') {
          assert.equal(result.required, false);
          await fs.writeFile(path.join(vault, result.path), 'external');
        }
        return typeof result === 'string' ? { ok: false, data: { errorCode: result } } : { ok: true, result };
      } },
    },
    fetch: async () => ({ ok: true, json: async () => ({ custom_vaults: [vault] }) }),
  });
  for (const [tool, args] of [['write_note', { path: 'New.md', mode: 'overwrite', content: 'mine' }],
    ['canvas_ops', { path: 'New.canvas', action: 'overwrite', nodes: [] }]]) {
    await listener({ type: 'tool-call', tool, args, callId: 'dispatch' });
    assert.equal(await read(args.path), 'external');
    assert.equal(sent.at(-1).result.isError, true);
  }
});

test('partner defaults cannot traverse into another folder and foreign paths are rejected', async (t) => {
  const { request } = await confirmationFixture(t, 'obsidian-defaults-');
  const create = (name) => request('write_note', { path: name, content: 'draft', _companion: { id: 'a', folder: '伙伴/A' } });
  assert.equal(await create('Inbox/../B/test.md'), 'INVALID_PATH');
  assert.equal(await create('C:\\Users\\other\\draft.md'), 'INVALID_PATH');
  assert.equal(await create('\\\\MBP\\Share\\file.md'), 'INVALID_PATH');
  assert.equal((await create('Inbox\\sub\\note.md')).path, '伙伴/A/sub/note.md');
  assert.equal(await create('[[C:\\Users\\other\\draft.md]]'), 'INVALID_PATH');
  const scoped = await request('search_notes', { folder: '伙伴\\A\\sub', query: 'draft' });
  assert.equal(scoped.results[0].path, '伙伴/A/sub/note.md');
  assert.equal((await create('Projects/draft.md')).path, 'Projects/draft.md');
});

test('an invalidated scan cannot publish stale results over a newer scan', async (t) => {
  const { scanVaultIndex, invalidateVaultCache, getCachedVaultIndex } = require('../obsidian-vault/node/lib/vault-index.cjs');
  const vault = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-race-')));
  t.after(() => { invalidateVaultCache(vault); return fs.rm(vault, { recursive: true, force: true }); });
  const original = fs.readdir;
  let release;
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  t.mock.method(fs, 'readdir', async (...args) => {
    const files = await original(...args);
    if (args[0] === vault && !release) {
      started();
      await new Promise(resolve => { release = resolve; });
    }
    return files;
  });
  const old = scanVaultIndex(vault);
  await ready;
  await fs.writeFile(path.join(vault, 'New.md'), 'fresh');
  invalidateVaultCache(vault);
  const current = scanVaultIndex(vault);
  const newer = await scanVaultIndex(vault, true);
  release();
  await old;
  assert.equal((await current).notes.length, 1);
  assert.equal(getCachedVaultIndex(vault), newer);
});

test('relative links, uppercase extensions and Unicode aliases survive incremental scans', async (t) => {
  const { request, vault } = await confirmationFixture(t, 'obsidian-relative-');
  await fs.mkdir(path.join(vault, 'Sub'));
  await fs.writeFile(path.join(vault, 'Sub/A.md'), '[[../Plan.MD]]');
  await fs.writeFile(path.join(vault, 'Plan.MD'), '---\naliases: [Café]\n---\nshared token');
  const search = () => request('search_notes', { query: 'shared', refresh: true });
  const [hit] = (await search()).results;
  assert.equal(hit.title, 'Plan');
  assert.equal(hit.backlinkCount, 1);
  const links = await request('resolve_links', { from: 'Sub/A.md', targets: ['../Plan', 'Cafe\u0301', '../../Plan'] });
  assert.deepEqual(links.links.map(link => link.path), ['Plan.MD', 'Plan.MD', null]);
  await fs.writeFile(path.join(vault, 'Sub/A.md'), 'no links here');
  assert.equal((await search()).results[0].backlinkCount, 0);
  await fs.unlink(path.join(vault, 'Plan.MD'));
  assert.equal((await search()).totalMatches, 0);
});

test('failed settings reads never turn a font preference into a vault policy reset', async () => {
  const { LocalWorkbench } = await import('../obsidian-vault/ui/local-transport.js');
  const writes = [];
  const save = () => LocalWorkbench.prototype.savePreferences.call({}, { fontSize: '18' });
  const original = global.fetch;
  try {
    for (const [ok, data] of [[false, {}], [true, null], [true, []]]) {
      global.fetch = async (_, opts) => {
        if (opts) writes.push(opts);
        return { ok, json: async () => data };
      };
      await save();
    }
    assert.equal(writes.length, 0);
  } finally {
    global.fetch = original;
  }
});

test('simulated partner workbench and executor share a vault, guard stale saves and retry a lost reply', async (t) => {
  const { vault, vaultId, request, read, home } = await confirmationFixture(t, 'obsidian-partner-bridge-');
  const settings = { custom_vaults: [vault], companion_folders: { b1: { folder: 'Partners/One' }, b2: { folder: 'Partners/Two' } } };
  const main = await fs.readFile(path.join(__dirname, '../obsidian-vault/main.js'), 'utf8');
  const tools = require('../obsidian-vault/ghost.json').mcpApps.ui.tools;
  let offline = false;
  function bridge(worker) {
    let listener, response;
    require('node:vm').runInNewContext(main, {
      fetch: async () => ({ ok: true, json: async () => settings }),
      cindy: {
        onHostMessage(fn) { listener = fn; },
        send: async (msg) => { response = msg.result.structuredContent; },
        targets: { resolve: async ({ session }) => {
          if (offline) throw Object.assign(new Error('disconnected'), { code: 'REMOTE_UNAVAILABLE' });
          return { kind: 'bot', id: session === 'main-1' ? 'b1' : 'b2', label: 'Same name' };
        } },
        node: { request: async ({ method, params }) => {
          const result = await worker(method, params);
          return typeof result === 'string' ? { ok: false, data: { errorCode: result } } : { ok: true, result };
        } },
      },
    });
    return async (tool, args, session) => {
      assert.ok(tools[tool].visibility.includes(session ? 'model' : 'app'));
      response = null;
      await listener({ type: 'tool-call', tool, callId: 'synthetic', args: {
        vault: vaultId, ...args, ...(session && { session_context: { session_id: session, workdir_is_local: false, workdir: '/viewer/only' } }),
      } });
      return response;
    };
  }
  const call = bridge(request);
  const first = await call('write_note', { path: 'Plan.md', content: '# Hello' }, 'main-1');
  assert.equal(first.path, 'Partners/One/Plan.md');
  const second = await call('write_note', { path: 'Plan.md', content: '# Other' }, 'main-2');
  assert.equal(second.path, 'Partners/Two/Plan.md');
  const completion = require('../obsidian-vault/ghost.json').mcpApps.host.contributions
    .find(item => item.position === 'composer.completion' && item.trigger === '@');
  const { items } = await call(completion.tool, { trigger: completion.trigger, query: 'Plan' });
  assert.deepEqual(Array.from(items, item => item.insertText).sort(), [
    '[[Partners/One/Plan|Plan]] (Obsidian: Partners/One/Plan.md)',
    '[[Partners/Two/Plan|Plan]] (Obsidian: Partners/Two/Plan.md)',
  ]);
  const opened = await call('open_workbench', { path: first.path }, 'main-1');
  assert.equal(opened.companion.id, 'b1');
  assert.equal(opened.status.executionHost, os.hostname());
  assert.equal(opened.initialNote.path, first.path);
  const { source } = await call('open_note_editor', { path: first.path });
  const save = { path: first.path, content: 'viewer edit', expectedMtimeMs: source.mtimeMs, expectedRevision: source.revision };
  assert.equal((await call('save_note_source', save)).action, 'edited');
  await call('write_note', { path: first.path, mode: 'append', content: 'partner edit' }, 'main-1');
  assert.equal((await call('save_note_source', save)).errorCode, 'WRITE_CONFLICT');
  assert.match((await call('read_note_source', { path: first.path })).source, /viewer edit[\s\S]+partner edit/);
  assert.equal(await read(second.path), '# Other\n');
  const capture = { sessionId: 'main-1', content: '# Reply', idempotencyKey: 'lost-response' };
  await call('capture_reply', capture);
  await request.stop();
  const reconnect = bridge(vaultWorker(t, vault, { home }));
  const replay = await reconnect('capture_reply', capture);
  assert.equal(replay.replayed, true);
  assert.equal(replay.path, 'Partners/One/Reply.md');
  assert.equal((await reconnect('capture_reply', { ...capture, content: '# Changed' })).errorCode, 'IDEMPOTENCY_KEY_REUSED');
  assert.deepEqual((await fs.readdir(path.join(vault, 'Partners/One'))).sort(), ['Plan.md', 'Reply.md']);
  offline = true;
  const next = { sessionId: 'main-2', content: '# Draft', idempotencyKey: 'after-timeout' };
  assert.equal((await reconnect('capture_reply', next)).writeNotCommitted, true);
  assert.equal(existsSync(path.join(vault, 'Inbox')), false);
  offline = false;
  assert.equal((await reconnect('capture_reply', next)).path, 'Partners/Two/Draft.md');
});

test('a scan reuses only unchanged files, skips unreadable bodies and preserves byte limits', async (t) => {
  const { scanVaultIndex, invalidateVaultCache } = require('../obsidian-vault/node/lib/vault-index.cjs');
  const { MAX_NOTE_INDEX_BYTES } = require('../obsidian-vault/node/lib/constants.cjs');
  const vault = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-budget-')));
  t.after(() => { invalidateVaultCache(vault); return fs.rm(vault, { recursive: true, force: true }); });
  const file = name => path.join(vault, name + '.md');
  const mtime = new Date(1700000000000);
  await fs.writeFile(file('bad'), Buffer.from([0xff]));
  await fs.writeFile(file('large'), Buffer.alloc(MAX_NOTE_INDEX_BYTES + 1));
  for (let i = 0; i < 12; i++) {
    await fs.writeFile(file(i), 'value ' + i);
    await fs.utimes(file(i), mtime, mtime);
  }
  const first = await scanVaultIndex(vault);
  assert.equal(first.notes.filter(note => note.bodyIndexed).length, 12);
  assert.equal(first.warnings.length, 1);
  await fs.writeFile(file('bad'), 'fixed');
  await fs.writeFile(file('1') + '.new', 'other 1');
  await fs.utimes(file('1') + '.new', mtime, mtime);
  await fs.rename(file('1') + '.new', file('1'));
  const next = await scanVaultIndex(vault, true);
  assert.equal(next.notes.filter(note => note.bodyIndexed).length, 13);
  assert.equal(next.warnings.length, 0);
  assert.equal(next.byPath.get('1.md').note.searchBody, 'other 1');
  assert.equal(next.byPath.get('2.md').note, first.byPath.get('2.md').note);
  assert.equal(next.byPath.get('large.md').note.bodyIndexed, false);
});

test('an edit cannot recreate a deleted note or replace a file that appeared before commit', async (t) => {
  const { atomicWriteUtf8File } = require('../obsidian-vault/node/lib/vault-files.cjs');
  const { resolveSafeVaultTarget } = require('../obsidian-vault/node/lib/paths.cjs');
  const { vault, read } = await confirmationFixture(t, 'obsidian-file-races-');
  const absent = resolveSafeVaultTarget(vault, 'New.md');
  await fs.writeFile(absent.abs, 'theirs');
  await assert.rejects(atomicWriteUtf8File(vault, absent, 'mine'), { code: 'NOTE_ALREADY_EXISTS' });
  assert.equal(await read('New.md'), 'theirs');
  const target = resolveSafeVaultTarget(vault, 'New.md');
  const { mtimeMs } = await fs.stat(target.abs);
  await fs.unlink(target.abs);
  await assert.rejects(atomicWriteUtf8File(vault, target, 'mine', { expectedMtimeMs: mtimeMs }), { code: 'WRITE_CONFLICT' });
  assert.equal(existsSync(target.abs), false);
});

// Two resident plugin instances, each with an independent real JSON-RPC worker.
// Only the Cindy host (device links, native BroadcastChannel and KV) is simulated.
async function pairedWorkbenches(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-peers-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = await fs.readFile(path.join(__dirname, '../obsidian-vault/main.js'), 'utf8');
  const hosts = new Map();
  const replies = new Map();
  for (const name of ['Mac', 'Windows']) {
    const home = path.join(root, name);
    const vault = path.join(home, 'Vault');
    const other = path.join(home, 'Private');
    await fs.mkdir(path.join(vault, 'Notes'), { recursive: true });
    await fs.mkdir(other);
    await fs.writeFile(path.join(vault, 'Notes/Plan.md'), '# ' + name + '\n[[Other]]');
    await fs.writeFile(path.join(vault, 'Notes/Other.md'), '[[Plan]]');
    const rpc = vaultWorker(t, vault, { home });
    const peer = name === 'Mac' ? 'Windows' : 'Mac';
    const settings = { custom_vaults: [vault, other], daily_folder: 'Journal' };
    const host = { vault, other, settings, frames: [], sent: [], ready: true, clockAhead: 0 };
    hosts.set(name, host);
    const pending = new Map();
    // The worker client in these tests answers one request at a time.
    let line = Promise.resolve();
    const inTurn = job => { const run = line.then(job); line = run.catch(() => {}); return run; };
    class Channel {
      constructor(channel) { if (channel === 'obsidian-local-workbench-v1') host.channel = this; }
      postMessage({ id, result }) { pending.get(id)(structuredClone(result.structuredContent)); pending.delete(id); }
    }
    const cindy = {
      onHostMessage(listener) { host.receive = listener; },
      async send(message) { host.sent.push(structuredClone(message)); },
      node: { async request({ method, params }) {
        const { error, result } = await inTurn(() => rpc.respond(method, { vault: undefined, ...params }));
        return error ? { ok: false, message: error.message, data: error.data } : { ok: true, result };
      } },
      async deviceSync(frame) {
        if (frame.op === 'status') return { ok: true, online: host.ready, peers: [{ deviceId: peer, deviceName: peer }] };
        const wire = JSON.stringify(frame);
        assert.ok(Buffer.byteLength(wire) < 64000);
        host.frames.push(frame);
        if (frame.op === 'reply') {
          replies.set(frame.requestId, JSON.parse(wire).data);
          return { ok: true };
        }
        if (!host.ready) return { ok: false, code: 'SYNC_OFFLINE' };
        assert.equal(frame.peer, peer);
        const requestId = crypto.randomUUID();
        await hosts.get(peer).receive({ type: 'device-sync-request', peer: host.sender || name, requestId, data: JSON.parse(wire).data });
        const data = replies.get(requestId);
        replies.delete(requestId);
        if (host.drop) {
          host.drop = false;
          return { ok: false, code: 'SYNC_RESULT_UNKNOWN' };
        }
        return { ok: true, data };
      },
    };
    host.cindy = cindy;
    host.call = (tool, args = {}) => new Promise(resolve => {
      const id = crypto.randomUUID();
      pending.set(id, resolve);
      host.channel.onmessage({ data: { kind: 'request', tool, args, id } });
    });
    // A tool call from a conversation. Cindy removes the session context from calls that come from another
    // computer and adds its own to the ones made here, whatever the model wrote into the arguments.
    host.converse = async (tool, args = {}, { elsewhere = false, callId = crypto.randomUUID() } = {}) => {
      const { session_context: _claimed, ...rest } = args;
      const before = host.sent.length;
      await host.receive({ type: 'tool-call', tool, callId,
        args: { ...rest, ...(elsewhere ? {} : { session_context: { session_id: 'task', workdir_is_local: true } }) } });
      const sent = host.sent.slice(before);
      const results = sent.filter(message => message.type === 'tool-result');
      assert.equal(results.length, 1);
      return { callId, text: results[0].result.content[0].text, data: results[0].result.structuredContent,
        card: sent.find(message => message.type === 'card-update') };
    };
    host.click = async (card, verb = 'ok') => {
      const actionId = card.html.match(new RegExp('data-ghost-action="(obs:' + verb + ':[^"]+)"'))[1];
      const before = host.sent.length;
      await host.receive({ type: 'event', name: 'card-action', callId: card.callId, actionId });
      return host.sent.slice(before).at(-1);
    };
    host.restart = () => require('node:vm').runInNewContext(source, {
      cindy, crypto, BroadcastChannel: Channel, setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout,
      Date: class extends Date { static now() { return Date.now() + host.clockAhead; } },
      fetch: async (_, opts) => {
        if (opts?.method === 'PUT' && !host.settingsUnavailable) Object.assign(settings, JSON.parse(opts.body));
        return { ok: !host.settingsUnavailable, json: async () => structuredClone(settings) };
      },
    });
    host.restart();
    const { activeVault } = await host.call('vault_status');
    host.localOnly = (localOnly, ref = activeVault) => host.call('remote_local_only', {
      localOnly, vault: ref.id, path: ref.path,
    });
    host.readOnly = () => { settings.vault_write_policies = { [vault]: {readOnly:true,writeFolders:null} }; };
    host.catalog = async () => (await host.call('remote_catalog', { peer })).vaults;
  }
  return [hosts.get('Mac'), hosts.get('Windows')];
}

test('remote discovery and owner permissions are peer-bound, revocable and fail closed', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  assert.equal((await mac.call('remote_devices')).peers[0].name, 'Windows');
  const initial = await mac.catalog();
  assert.equal(initial.length, 2);
  assert.equal(initial[0].access, 'edit');
  const {vaults} = await win.call('vault_status');
  await win.localOnly(true, vaults.find(v => v.name === 'Private'));
  win.readOnly();
  const catalog = await mac.catalog();
  assert.equal(catalog.length, 1);
  const vault = catalog[0].id;
  const status = await mac.call('vault_status', { vault });
  assert.equal(status.activeVault.id, vault);
  assert.equal(status.writePolicy.readOnly, true);
  assert.doesNotMatch(JSON.stringify([catalog, status]), /Private|obsidian-peers/);
  const create = { vault, path: 'Denied.md', mode: 'create', content: '', idempotencyKey: crypto.randomUUID() };
  assert.equal((await mac.call('write_note', create)).errorCode, 'VAULT_READ_ONLY');
  assert.equal((await mac.call('open_in_obsidian', { vault })).errorCode, 'SHARE_DENIED');
  mac.sender = 'Another';
  assert.equal((await mac.call('remote_catalog',{peer:'Windows'})).errorCode, 'SHARE_DENIED');
  assert.equal((await mac.call('vault_status', { vault })).errorCode, 'SHARE_DENIED');
  mac.sender = '';
  win.settingsUnavailable = true;
  assert.ok((await mac.call('list_files', { vault })).errorCode);
  win.settingsUnavailable = false;
  win.ready = false;
  assert.equal((await win.localOnly(true)).vaults[0].localOnly, true);
  assert.equal((await mac.call('vault_status', { vault })).errorCode, 'SHARE_DENIED');
  delete mac.cindy.deviceSync;
  assert.equal((await mac.call('remote_devices')).available, false);
  assert.equal((await mac.call('vault_status')).activeVault.path, mac.vault);
  assert.equal((await mac.call('write_note', create)).errorCode, 'SYNC_OFFLINE');
  assert.ok(!existsSync(path.join(mac.vault, 'Denied.md')));
});

test('remote tree, search, links and multi-frame Unicode edits target the owner only', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  const [{ id: vault }] = await mac.catalog();
  const file = 'Notes/Plan.md';
  const target = path.join(win.vault, file);
  const listing = await mac.call('list_files', { vault, folder: 'Notes', extension: 'md' });
  assert.equal(listing.entries.length, 2);
  const results = await mac.call('search_notes', { vault, query: 'Windows' });
  assert.equal(results.results[0].path, file);
  const links = await mac.call('resolve_links', { vault, from: file, targets: ['Other'] });
  assert.equal(links.links[0].path, 'Notes/Other.md');
  const opened = await mac.call('open_note_editor', { vault, path: file });
  assert.equal(opened.note.backlinks.length, 1);
  assert.equal(opened.source.vault.id, vault);
  const content = '雪🪴"\\\n'.repeat(16000);
  const edit = { vault, path: file, content, expectedRevision: opened.source.revision, expectedMtimeMs: opened.source.mtimeMs };
  win.settings.vault_write_policies = { [win.vault]: { readOnly: false, writeFolders: ['Journal'] } };
  assert.equal((await mac.call('save_note_source', { ...edit, settings: {} })).errorCode, 'WRITE_OUTSIDE_ALLOWED_FOLDERS');
  delete win.settings.vault_write_policies;
  assert.equal((await mac.call('save_note_source', edit)).action, 'edited');
  assert.equal((await mac.call('read_note_source', { vault, path: file })).source, content);
  assert.ok(mac.frames.some(f => f.data.op === 'pull'));
  assert.equal((await mac.call('save_note_source', edit)).errorCode, 'WRITE_CONFLICT');
  assert.equal(await fs.readFile(target, 'utf8'), content);
  assert.match(await fs.readFile(path.join(mac.vault, file), 'utf8'), /^# Mac/);
  const key = crypto.randomUUID();
  assert.equal((await mac.call('write_note', { vault, path: 'New.md', mode: 'create', content: '', idempotencyKey: key })).path, 'New.md');
  assert.ok(existsSync(path.join(win.vault, 'New.md')));
  win.settings.custom_vaults.shift();
  assert.equal((await mac.call('read_note_source', { vault, path: file })).errorCode, 'SHARE_DENIED');
});

test('a lost daily reply is reconciled once, never resubmitted automatically or redirected locally', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  const [{ id: vault }] = await mac.catalog();
  const args = { vault, date: '2026-11-02', action: 'add-task', content: 'only once', idempotencyKey: crypto.randomUUID() };
  mac.drop = true;
  const lost = await mac.call('daily_note', args);
  assert.equal(lost.errorCode, 'SYNC_RESULT_UNKNOWN');
  assert.ok(!lost.writeNotCommitted);
  assert.equal(mac.frames.filter(f => f.data.op === 'send').length, 1);
  const receipt = await mac.call('write_receipt', { vault, method: 'daily_note', idempotencyKey: args.idempotencyKey });
  assert.equal(receipt.state, 'saved');
  await mac.call('daily_note', args);
  const day = await mac.call('daily_note', { vault, date: args.date, action: 'read' });
  assert.equal(day.content.match(/only once/g).length, 1);
  assert.ok(!existsSync(path.join(mac.vault, day.path)));
  mac.ready = false;
  assert.equal((await mac.call('daily_note', args)).errorCode, 'SYNC_OFFLINE');
});

test('temporary paths stay local and reverse access to registered vaults needs no grants', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  const dir = path.join(mac.vault, '..', 'Transient');
  await fs.mkdir(path.join(dir, '.obsidian'), {recursive:true});
  await fs.writeFile(path.join(dir,'Check.md'), 'reverse-test');
  const before = structuredClone(mac.settings);
  const r = await mac.call('add_vault_path', {path:dir, confirmed:true, temporary:true});
  assert.equal(r.activeVault.path,dir);
  assert.equal((await mac.call('vault_status')).activeVault.path,mac.vault);
  assert.equal((await win.catalog()).some(v => v.name === 'Transient'),false);
  await fs.writeFile(path.join(mac.vault,'Check.md'), 'reverse-test');
  const [{id:vault}] = await win.catalog();
  const note = await win.call('read_note_source',{vault,path:'Check.md'});
  assert.equal(note.source, 'reverse-test');
  await win.call('save_note_source',{vault,path:'Check.md',content:'verified',expectedRevision:note.revision,expectedMtimeMs:note.mtimeMs});
  assert.equal(await fs.readFile(path.join(mac.vault,'Check.md'),'utf8'),'verified');
  assert.equal(await fs.readFile(path.join(dir,'Check.md'),'utf8'),'reverse-test');
  assert.deepEqual(mac.settings,before);
});

test('compact search revalidates cached pages with the owner, including revocation', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  const body = '---\nextra: ' + 'x'.repeat(2000) + '\n---\n'+('needle used in search results '.repeat(40)+'\n').repeat(10);
  for (let i = 0; i < 20; i++) await fs.writeFile(path.join(win.vault, i+'.md'), body);
  const [{id:vault}] = await mac.catalog();
  const args = {vault,query:'needle',limit:20};
  const full = await win.call('search_notes', {query:'needle',limit:20,refresh:true});
  const first = await mac.call('search_notes', args);
  assert.equal(first.results.length,20);
  assert.equal(first.results[0].matches.length,1);
  assert.equal(first.results[0].frontmatter,undefined);
  const cached = await mac.call('search_notes', args);
  assert.deepEqual(cached, first);
  const warm = JSON.parse(win.frames.at(-1).data.part);
  assert.equal(warm.unchanged,true);
  const sizes = [full, first, warm].map(v=>Buffer.byteLength(JSON.stringify(v)));
  t.diagnostic('Full, compact and validated result bytes: '+sizes.join(', '));
  assert.ok(sizes[1] < sizes[0] / 2 && sizes[2] < sizes[1] / 4);
  const file = first.results[0].path;
  const current = await mac.call('read_note_source',{vault,path:file});
  await mac.call('save_note_source',{vault,path:file,content:'changed',expectedRevision:current.revision,expectedMtimeMs:current.mtimeMs});
  assert.equal((await mac.call('search_notes',args)).results.length,19);
  await win.localOnly(true);
  assert.equal((await mac.call('search_notes',args)).errorCode,'SHARE_DENIED');
});

test('remote media checks every chunk, retries a lost read and aborts on revision changes', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  const bytes = Buffer.alloc(136731,0xfa);
  const file = path.join(win.vault,'Notes','photo.png');
  await fs.writeFile(file,bytes);
  win.readOnly();
  const [{id:vault}] = await mac.catalog();
  const args = {vault,path:'Notes/Plan.md',reference:'photo.png'};
  const parts = [];
  let revision,offset=0;
  mac.drop = true;
  do {
    const part = await mac.call('read_note_image',{...args,revision,offset});
    assert.equal(part.offset,offset);
    assert.ok(part.data.length <= 57344);
    revision = part.revision;
    parts.push(part.data);
    offset=part.nextOffset;
  } while (offset !== null);
  assert.equal(parts.length,4);
  assert.ok(bytes.equals(Buffer.from(parts.join(''),'base64')));
  assert.equal((await mac.call('read_note_image',{...args,knownRevision:revision})).unchanged,true);
  await fs.appendFile(file,'!');
  assert.equal((await mac.call('read_note_image',{...args,revision,offset:43008})).errorCode,'IMAGE_CHANGED');
});

test('remote document save uses a bounded stream, cancels on revoke and never opens an external app', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  const bytes = Buffer.alloc(92233,0x41);
  await fs.writeFile(path.join(win.vault,'Notes','Sample.pdf'),bytes);
  win.readOnly();
  const [{id:vault}] = await mac.catalog();
  const args = {vault,path:'Notes/Sample.pdf'};
  const ops = [], parts = [];
  let revoke = false;
  mac.cindy.library = async request => {
    ops.push(request.op);
    if (request.op === 'writeBegin') return {ok:true,streamId:'test'};
    if (request.op === 'writeChunk') {
      assert.equal(request.seq,parts.length+1);
      parts.push(Buffer.from(request.content,'base64'));
      if (revoke) await win.localOnly(true);
    }
    if (request.op === 'saveAs') assert.equal(request.name,'Sample.pdf');
    return {ok:true,bytes:bytes.length};
  };
  const saved = await mac.call('open_note_attachment',args);
  assert.equal(saved.bytes,bytes.length);
  assert.deepEqual(ops,['open','writeBegin','writeChunk','writeChunk','writeChunk','writeCommit','saveAs','delete']);
  assert.ok(Buffer.concat(parts).equals(bytes));
  assert.equal((await mac.call('open_note_attachment',{vault,path:'bad.exe'})).errorCode,'SHARE_DENIED');
  ops.length=0;
  parts.length=0;
  revoke=true;
  assert.equal((await mac.call('open_note_attachment',args)).errorCode,'SHARE_DENIED');
  assert.deepEqual(ops,['open','writeBegin','writeChunk','writeAbort','delete']);
});

test('conflicting edits can create an idempotent sibling without changing the owner version',async t=>{
  const [mac,win] = await pairedWorkbenches(t);
  const [{id:vault}] = await mac.catalog();
  const args = {vault,path:'Notes/Plan.md',content:'---\r\ntitle: Test\r\n---\r\n\r\nmy draft',idempotencyKey:crypto.randomUUID()};
  const copy = await mac.call('save_conflict_copy',args);
  assert.match(copy.path,/^Notes\/Plan \(conflict .+\)\.md$/);
  assert.equal((await mac.call('save_conflict_copy',args)).path,copy.path);
  assert.equal((await fs.readFile(path.join(win.vault,copy.path),'utf8')),args.content);
  assert.match(await fs.readFile(path.join(win.vault,args.path),'utf8'),/^# Windows/);
  win.readOnly();
  const [other]=await mac.catalog();
  assert.equal((await mac.call('save_conflict_copy',{...args,vault:other.id})).errorCode,'VAULT_READ_ONLY');
});

test('local-only follows a moved registration including nested vaults and preserves the old path', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  const { activeVault } = await win.call('vault_status');
  win.settings.custom_vaults.push(path.join(win.vault, 'Notes'));
  win.settings.vault_sharing = [{ id: activeVault.id, path: win.settings.custom_vaults[1],
    localOnly: true, revision: crypto.randomUUID() }];
  assert.deepEqual(await mac.catalog(), []);
  await win.localOnly(false);
  assert.deepEqual((await mac.catalog()).map(v => v.name), ['Vault', 'Notes']);
});

test('automatic sharing survives restarts, hides overlapping roots and invalidates stale routes', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  const [{id:vault}] = await mac.catalog();
  win.restart();
  assert.equal((await mac.catalog())[0].id, vault);
  const args = {vault,path:'Notes/Plan.md'};
  assert.match((await mac.call('read_note_source',args)).source,/Windows/);
  win.settings.custom_vaults.push(path.join(win.vault,'Notes'));
  await win.localOnly(true);
  win.restart();
  assert.deepEqual((await mac.catalog()).map(item => item.name), ['Private']);
  assert.equal((await mac.call('read_note_source',args)).errorCode,'SHARE_DENIED');
  await win.localOnly(false);
  const reopened = await mac.catalog();
  assert.notEqual(reopened[0].id, vault);
  assert.equal((await mac.call('read_note_source',args)).errorCode,'SHARE_DENIED');
  const child = (await win.call('remote_devices')).vaults.find(v=>v.path.endsWith('Notes'));
  await win.localOnly(true,child);
  assert.deepEqual((await mac.catalog()).map(item => item.name), ['Private']);
  win.settings.vault_sharing = 'invalid';
  assert.ok((await mac.call('remote_catalog',{peer:'Windows'})).errorCode);
});

test('a vault kept to its computer is out of reach for conversations on other computers', async t => {
  const [, win] = await pairedWorkbenches(t);
  const remote = (tool, args) => win.converse(tool, args, { elsewhere: true });
  const { vaults } = (await win.converse('vault_status')).data;
  const secret = vaults.find(v => v.name === 'Private');
  const open = vaults.find(v => v.name === 'Vault');
  const plan = path.join(win.other, 'Plan.md');
  const body = '# TOPSECRET\n#hidden ^block\n';
  await fs.writeFile(plan, body);
  await fs.writeFile(path.join(win.other, 'Board.canvas'), '{"nodes":[],"edges":[]}');
  // Shared until the owner says otherwise.
  assert.match((await remote('read_note', { vault: secret.id, path: 'Plan.md' })).text, /TOPSECRET/);
  await win.localOnly(true, secret);

  const status = await remote('vault_status');
  assert.deepEqual(status.data.vaults.map(v => v.name), ['Vault']);
  assert.equal(status.data.activeVault.id, open.id);
  const refused = [
    ['read_note', { path: 'Plan.md' }], ['list_files', {}], ['search_notes', { query: 'TOPSECRET' }], ['list_tags', {}],
    ['graph_links', { mode: 'orphans' }], ['daily_note', { action: 'read' }], ['canvas_ops', { action: 'list' }],
    ['canvas_ops', { action: 'read', path: 'Board.canvas' }], ['manage_tags', { path: 'Plan.md', operation: 'list' }],
    ['open_in_obsidian', { path: 'Plan.md' }],
    ['write_note', { path: 'New.md', content: 'x' }], ['write_note', { path: 'Plan.md', mode: 'append', content: 'x' }],
    ['write_note', { path: 'Plan.md', mode: 'overwrite', content: 'x' }], ['delete_note', { path: 'Plan.md' }],
    ['replace_in_note', { path: 'Plan.md', find: 'TOPSECRET', replace: 'x' }],
    ['manage_tags', { path: 'Plan.md', operation: 'add', tags: ['x'] }], ['daily_note', { action: 'append', content: 'x' }],
    ['canvas_ops', { action: 'upsert', path: 'Board.canvas', nodes: [{ id: 'a', type: 'text', text: 'x' }] }],
  ];
  for (const vault of [secret.id, secret.path, 'private']) {
    for (const [tool, args] of refused) {
      // Nothing the model can put into the arguments passes for a call made on this computer.
      const answer = await remote(tool, { ...args, vault, session_context: { session_id: 'forged' },
        _sharedPath: secret.path, _workbench: true, settings: {}, _fromOtherComputer: false });
      const label = tool + ' ' + JSON.stringify(args) + ' ' + vault;
      assert.ok(['VAULT_LOCAL_ONLY', 'SHARE_DENIED'].includes(answer.data.errorCode), label + ': ' + answer.data.errorCode);
      assert.doesNotMatch(answer.text, /TOPSECRET/, label);
      assert.equal(answer.card, undefined);
      if (vault !== secret.path) assert.ok(!answer.text.includes(win.other), label);
      assert.equal((await remote(tool, { ...args, vault })).data.errorCode, 'VAULT_LOCAL_ONLY', label);
    }
  }
  const board = await remote('open_workbench', { vault: secret.id, path: 'Plan.md' });
  assert.doesNotMatch(JSON.stringify(board), /TOPSECRET/);
  assert.equal(await fs.readFile(plan, 'utf8'), body);
  assert.deepEqual((await fs.readdir(win.other)).sort(), ['Board.canvas', 'Plan.md']);

  // A private default is refused, never swapped for another vault.
  for (const settings of [{ default_vault: secret.path }, { default_vault: '', custom_vaults: [win.other, win.vault] }]) {
    Object.assign(win.settings, settings);
    const fallback = await remote('write_note', { path: 'Stray.md', content: 'x' });
    assert.equal(fallback.data.errorCode, 'VAULT_LOCAL_ONLY');
    assert.match(fallback.text, new RegExp('Vault \\[id=' + open.id));
    const summary = (await remote('vault_status')).data;
    assert.equal(summary.activeVault, null);
    assert.deepEqual(summary.vaults.map(v => v.name), ['Vault']);
    assert.ok(!existsSync(path.join(win.vault, 'Stray.md')));
    // Conversations, pages and the @ menu on the vault's own computer keep working.
    assert.match((await win.converse('read_note', { path: 'Plan.md' })).text, /TOPSECRET/);
  }
  const before = win.sent.length;
  await win.receive({ type: 'tool-call', tool: 'complete_notes', args: { trigger: '@', query: 'Plan' }, callId: 'menu' });
  assert.ok(win.sent.slice(before).at(-1).result.structuredContent.items.length > 0);
  assert.match(JSON.stringify(win.sent.at(-1)), /Private/);
  await win.receive({ type: 'tool-call', tool: 'read_note', args: { path: 'Plan.md', session_context: { session_id: null } }, callId: 'page' });
  assert.match(win.sent.at(-1).result.content[0].text, /TOPSECRET/);

  // Folders that overlap a private vault are closed too, and unreadable rules close everything.
  win.settings.custom_vaults.push(path.join(win.vault, 'Notes'));
  await win.localOnly(true, { id: open.id, path: open.path });
  const nested = await remote('read_note', { vault: 'Notes', path: 'Plan.md' });
  assert.equal(nested.data.errorCode, 'VAULT_LOCAL_ONLY');
  assert.deepEqual((await remote('vault_status')).data.vaults, []);
  await win.localOnly(false, { id: open.id, path: open.path });
  assert.equal((await remote('read_note', { vault: open.id, path: 'Notes/Plan.md' })).data.path, 'Notes/Plan.md');
  win.settings.vault_sharing = 'invalid';
  assert.equal((await remote('read_note', { vault: open.id, path: 'Notes/Plan.md' })).data.errorCode, 'SHARE_DENIED');
  win.settings.vault_sharing = [];
  win.settingsUnavailable = true;
  assert.equal((await remote('read_note', { vault: open.id, path: 'Notes/Plan.md' })).data.ok, false);
});

test('what a conversation asks another computer to delete or replace is confirmed in that conversation', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  const file = name => path.join(win.vault, name);
  const ask = async (tool, args) => {
    const answer = await win.converse(tool, args, { elsewhere: true });
    // Cindy would drop a card sent from the vault's computer, so none may be claimed there.
    assert.equal(answer.card, undefined);
    assert.deepEqual([answer.data.status, answer.data.committed, answer.data.cardShown], ['awaiting_confirmation', false, false]);
    assert.match(answer.text, /show_remote_confirmation/);
    return answer.data.confirmationId;
  };
  const show = id => mac.converse('show_remote_confirmation', { device: 'Windows', confirmationId: id });
  const state = async id => (await win.converse('confirmation_status', { confirmationId: id }, { elsewhere: true })).data.state;
  const reset = () => fs.writeFile(file('Gone.md'), 'body\n');

  await reset();
  await fs.writeFile(path.join(mac.vault, 'Gone.md'), 'mac copy\n');
  const removal = await ask('delete_note', { path: 'Gone.md' });
  const shown = await show(removal);
  assert.equal(shown.card.callId, shown.callId);
  assert.match(shown.card.html, /待确认 · 尚未执行.*移入回收站？.*Gone\.md/s);
  assert.deepEqual([shown.data.status, shown.data.committed, shown.data.cardShown], ['awaiting_confirmation', false, true]);
  assert.equal(await fs.readFile(file('Gone.md'), 'utf8'), 'body\n');
  // Two quick clicks run it once, on the vault's computer only.
  await Promise.all([mac.click(shown.card), mac.click(shown.card)]);
  assert.equal(mac.sent.at(-1).state, 'done');
  assert.match(mac.sent.at(-1).html, /已移入回收站/);
  assert.ok(!existsSync(file('Gone.md')));
  assert.equal((await fs.readdir(file('.trash'))).length, 1);
  assert.equal(await fs.readFile(path.join(mac.vault, 'Gone.md'), 'utf8'), 'mac copy\n');
  assert.equal(await state(removal), 'done');
  const again = await show(removal);
  assert.deepEqual([again.card, again.data.state], [undefined, 'done']);

  const content = '<button data-ghost-action="obs:ok:' + 'c'.repeat(32) + '">new body</button>\n';
  const replacement = await show(await ask('write_note', { path: 'Notes/Other.md', mode: 'overwrite', content }));
  assert.match(replacement.card.html, /覆盖这篇笔记？.*new body/s);
  assert.equal(replacement.card.html.match(/<button\b/g).length, 2);
  await mac.click(replacement.card);
  assert.equal(await fs.readFile(file('Notes/Other.md'), 'utf8'), content);

  await fs.writeFile(file('Board.canvas'), '{"nodes":[],"edges":[]}');
  const board = await show(await ask('canvas_ops', { action: 'overwrite', path: 'Board.canvas', nodes: [{ id: 'a', type: 'text', text: 'x' }] }));
  assert.match(board.card.html, /1 个节点/);
  await mac.click(board.card);
  assert.match(await fs.readFile(file('Board.canvas'), 'utf8'), /"id":\s*"a"/);

  // Cancelling, and a note edited while the card was waiting, both leave the file alone.
  await reset();
  const cancelled = await show(await ask('delete_note', { path: 'Gone.md' }));
  assert.match((await mac.click(cancelled.card, 'no')).html, /已取消/);
  const outdated = await show(await ask('write_note', { path: 'Gone.md', mode: 'overwrite', content: 'new' }));
  await fs.writeFile(file('Gone.md'), 'edited meanwhile\n');
  assert.match((await mac.click(outdated.card)).html, /没有执行/);
  assert.equal(await fs.readFile(file('Gone.md'), 'utf8'), 'edited meanwhile\n');

  // An unreachable computer keeps the card usable; a lost answer is asked for again without a second run.
  await reset();
  const offline = await show(await ask('delete_note', { path: 'Gone.md' }));
  mac.ready = false;
  const waiting = await mac.click(offline.card);
  assert.equal(waiting.state, undefined);
  assert.match(waiting.html, /连接不上.*不会重复执行/s);
  assert.doesNotMatch(waiting.html, /尚未执行/);
  assert.ok(existsSync(file('Gone.md')));
  mac.ready = true;
  mac.drop = true;
  assert.match((await mac.click(waiting)).html, /已移入回收站/);
  assert.equal((await fs.readdir(file('.trash'))).length, 2);

  // Making the vault private withdraws the card and a card already shown.
  await reset();
  const early = await show(await ask('delete_note', { path: 'Gone.md' }));
  const late = await ask('delete_note', { path: 'Gone.md' });
  await win.localOnly(true);
  const hidden = await show(late);
  assert.deepEqual([hidden.card, hidden.data.errorCode], [undefined, 'VAULT_LOCAL_ONLY']);
  assert.doesNotMatch(hidden.text, /Gone/);
  assert.match((await mac.click(early.card)).html, /没有执行/);
  assert.ok(existsSync(file('Gone.md')));
  await win.localOnly(false);

  // A card on the vault's own computer answers to that card alone.
  const own = await win.converse('delete_note', { path: 'Gone.md' });
  assert.ok(own.card);
  const stolen = await show(own.data.confirmationId);
  assert.equal(stolen.card, undefined);
  assert.equal(stolen.data.ok, false);
  const frame = { op: 'confirmation', protocol: 'obsidian-vault/1', id: own.data.confirmationId, decision: 'confirm' };
  assert.equal((await mac.cindy.deviceSync({ op: 'request', peer: 'Windows', data: frame })).data.error, 'CONFIRMATION_MISMATCH');
  assert.ok(existsSync(file('Gone.md')));
  await win.click(own.card);
  assert.ok(!existsSync(file('Gone.md')));

  // Only a conversation on this computer can show a card, and only for a computer that is there.
  const relayed = await mac.converse('show_remote_confirmation', { device: 'Windows', confirmationId: late }, { elsewhere: true });
  assert.deepEqual([relayed.card, relayed.data.errorCode], [undefined, 'CARD_UNAVAILABLE']);
  const unknown = await mac.converse('show_remote_confirmation', { device: 'Laptop', confirmationId: late });
  assert.deepEqual([unknown.card, unknown.data.errorCode], [undefined, 'SYNC_OFFLINE']);
  const invalid = await mac.converse('show_remote_confirmation', { device: 'Windows', confirmationId: '../../etc' });
  assert.equal(invalid.data.errorCode, 'INVALID_PARAMS');
  mac.sender = 'Another';
  assert.equal((await show(late)).data.errorCode, 'SHARE_DENIED');
});

// A partner whose main conversation is the task that host.converse speaks from.
const withPartner = (host, partner = { id: 'p-lin', label: '小林' }) => {
  host.asked = [];
  host.cindy.targets = {
    async resolve({ session, target }) {
      if (session === 'task' || target?.id === partner.id) return { kind: 'bot', ...partner };
      throw Object.assign(new Error('unavailable'), { code: 'TARGET_UNAVAILABLE' });
    },
    async send(message) {
      host.asked.push(structuredClone(message));
      return { accepted: true, taskId: 'partner-task', delivery: 'queue' };
    },
  };
  host.cindy.tasks = { async capabilities() { return { messageContext: true }; } };
};
const elsewhere = { elsewhere: true };

test('a partner writing to a vault on another computer keeps its own folder and its name', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  // An ordinary conversation learns that others are online, and is sent to Cindy for which ones.
  const plain = await mac.converse('vault_status');
  assert.deepEqual(plain.data.otherComputers, { online: 1 });
  assert.match(plain.text, /1 台同账号电脑在线.*ghost_list/s);
  assert.doesNotMatch(JSON.stringify(plain), /Windows|callerTicket/);
  mac.restart();
  withPartner(mac);
  const status = await mac.converse('vault_status');
  const { callerTicket } = status.data.otherComputers;
  assert.match(callerTicket, /^[a-f0-9-]{36}$/);
  assert.ok(status.text.includes(callerTicket));
  assert.doesNotMatch(JSON.stringify(status), /Windows/);
  // A computer that was asked from elsewhere does not pass the question on, and pages are not told either.
  assert.equal((await win.converse('vault_status', { callerTicket }, elsewhere)).data.otherComputers, undefined);
  assert.equal((await mac.call('vault_status')).otherComputers, undefined);

  const remote = (tool, args) => win.converse(tool, { callerTicket, ...args }, elsewhere);
  const actors = async notePath => (await win.call('read_note_changes', { path: notePath })).entries.map(entry => entry.actor);
  const lin = { kind: 'partner', id: 'p-lin', name: '小林' };

  const created = await remote('write_note', { path: '想法.md', content: '第一版\n' });
  assert.deepEqual([created.data.path, created.data.changedBy], ['伙伴/小林/想法.md', '小林']);
  assert.match(created.text, /署名：小林/);
  assert.ok(existsSync(path.join(win.vault, '伙伴/小林/想法.md')));
  assert.ok(!existsSync(path.join(mac.vault, '伙伴')));
  assert.deepEqual(await actors(created.data.path), [lin]);
  // The vault's computer decides the folder; a path that names one is kept.
  win.settings.companion_folders = { 'p-lin': { folder: 'Team/Lin' } };
  assert.equal((await remote('write_note', { path: 'Inbox/Second.md', content: 'x' })).data.path, 'Team/Lin/Second.md');
  assert.equal((await remote('write_note', { path: 'Notes/Third.md', content: 'x' })).data.path, 'Notes/Third.md');

  for (const [tool, args, notePath] of [
    ['replace_in_note', { path: 'Notes/Plan.md', find: 'Windows', replace: 'Win' }, 'Notes/Plan.md'],
    ['manage_tags', { path: 'Notes/Other.md', operation: 'add', tags: ['x'] }, 'Notes/Other.md'],
    ['daily_note', { action: 'append', date: '2026-12-24', content: 'x' }, 'Journal/2026-12-24.md'],
  ]) {
    const answer = await remote(tool, args);
    assert.equal(answer.data.changedBy, '小林', tool);
    assert.deepEqual(await actors(notePath), [lin], tool);
  }
  // Nothing written, nobody named.
  assert.equal((await remote('manage_tags', { path: 'Notes/Other.md', operation: 'add', tags: ['x'] })).data.changedBy, undefined);
  assert.equal((await remote('daily_note', { action: 'ensure', date: '2026-12-24' })).data.changedBy, undefined);

  // The author is settled when the card is asked for, not when it is clicked.
  const asked = await remote('write_note', { path: 'Notes/Third.md', mode: 'overwrite', content: 'new\n' });
  assert.deepEqual([asked.data.status, asked.data.changedBy], ['awaiting_confirmation', '小林']);
  const shown = await mac.converse('show_remote_confirmation', { device: 'Windows', confirmationId: asked.data.confirmationId });
  mac.clockAhead = 40 * 60000;
  await mac.click(shown.card);
  mac.clockAhead = 0;
  assert.equal(await fs.readFile(path.join(win.vault, 'Notes/Third.md'), 'utf8'), 'new\n');
  assert.deepEqual((await actors('Notes/Third.md'))[0], lin);
  // Moving a note to the trash takes the ticket along without needing it.
  assert.equal((await remote('delete_note', { path: 'Notes/Third.md', callerTicket: 'x' })).data.status, 'awaiting_confirmation');

  // Without a ticket the edit is still on record, and names given in the arguments count for nothing.
  const forged = { _actor: { kind: 'partner', id: 'boss', name: 'Boss' }, _companion: { id: 'boss', name: 'Boss', folder: 'Boss' },
    session_context: { session_id: 'task' } };
  const anonymous = await win.converse('write_note', { path: 'Loose.md', content: 'x', ...forged }, elsewhere);
  assert.deepEqual([anonymous.data.path, anonymous.data.changedBy], ['Loose.md', 'Cindy']);
  assert.deepEqual(await actors('Loose.md'), [{ kind: 'agent' }]);
  // On the vault's own computer the conversation decides, never a ticket.
  const local = await win.converse('write_note', { path: 'Local.md', content: 'x', callerTicket });
  assert.deepEqual([local.data.path, local.data.changedBy], ['Local.md', 'Cindy']);
});

test('a ticket that cannot be confirmed stops the write, and a good one opens nothing', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  withPartner(mac);
  const issue = async () => (await mac.converse('vault_status')).data.otherComputers.callerTicket;
  const callerTicket = await issue();
  const tree = async dir => (await fs.readdir(dir, { recursive: true })).sort();
  const before = [await tree(win.vault), await tree(win.other)];
  const refused = async (label, ticket) => {
    for (const [tool, args] of [
      ['write_note', { path: 'New.md', content: 'x' }], ['write_note', { path: 'Notes/Plan.md', mode: 'append', content: 'x' }],
      ['write_note', { path: 'Notes/Plan.md', mode: 'overwrite', content: 'x' }],
      ['replace_in_note', { path: 'Notes/Plan.md', find: 'Windows', replace: 'x' }],
      ['manage_tags', { path: 'Notes/Plan.md', operation: 'add', tags: ['x'] }], ['daily_note', { action: 'append', content: 'x' }],
    ]) {
      const { data } = await win.converse(tool, { ...args, callerTicket: ticket }, elsewhere);
      assert.deepEqual([data.errorCode, data.writeNotCommitted], ['CALLER_TICKET_INVALID', true], label + ' ' + tool);
    }
  };
  for (const ticket of [crypto.randomUUID(), 'nonsense', '', null, 7, { id: 'p-lin' }]) await refused(JSON.stringify(ticket), ticket);
  mac.clockAhead = 31 * 60000;
  await refused('expired', callerTicket);
  mac.clockAhead = 0;
  win.ready = false;
  await refused('offline', callerTicket);
  win.ready = true;
  win.sender = 'Another';
  await refused('unknown computer', callerTicket);
  win.sender = '';
  // Reading needs no name, so a stale ticket does not get in the way.
  assert.equal((await win.converse('replace_in_note', { path: 'Notes/Plan.md', find: 'Windows', replace: 'x', dryRun: true, callerTicket: 'old' }, elsewhere)).data.matchCount, 1);
  assert.equal((await win.converse('read_note', { path: 'Notes/Plan.md', callerTicket: 'old' }, elsewhere)).data.path, 'Notes/Plan.md');

  const { vaults } = await win.call('vault_status');
  await win.localOnly(true, vaults.find(v => v.name === 'Private'));
  const write = args => win.converse('write_note', { path: 'New.md', content: 'x', callerTicket, ...args }, elsewhere);
  assert.equal((await write({ vault: vaults.find(v => v.name === 'Private').id })).data.errorCode, 'VAULT_LOCAL_ONLY');
  win.readOnly();
  assert.equal((await write()).data.errorCode, 'VAULT_READ_ONLY');
  // The sidebar's way to another computer's vault is closed to conversations.
  const [{ id: vault }] = await mac.catalog();
  for (const [tool, args] of [['read_note', { path: 'Notes/Plan.md' }], ['write_note', { path: 'New.md', content: 'x' }], ['list_unseen_changes', {}]]) {
    assert.equal((await mac.converse(tool, { ...args, vault })).data.errorCode, 'VAULT_NOT_REGISTERED', tool);
  }
  assert.deepEqual([await tree(win.vault), await tree(win.other)], before);
  // Tickets live as long as the plugin runs.
  delete win.settings.vault_write_policies;
  mac.restart();
  await refused('restarted', callerTicket);
  assert.equal((await win.converse('write_note', { path: 'New.md', content: 'x', callerTicket: await issue() }, elsewhere)).data.changedBy, '小林');
});

test('two computers writing to each other at once do not wait for one another', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  withPartner(mac);
  withPartner(win, { id: 'p-mo', label: '小莫' });
  const ticket = async host => (await host.converse('vault_status')).data.otherComputers.callerTicket;
  const [fromMac, fromWin] = [await ticket(mac), await ticket(win)];
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('deadlock')), 20000); });
  const jobs = Array.from({ length: 6 }, (_, n) => [
    win.receive({ type: 'tool-call', tool: 'write_note', callId: 'w' + n, args: { path: 'Cross ' + n + '.md', content: 'x', callerTicket: fromMac } }),
    mac.receive({ type: 'tool-call', tool: 'write_note', callId: 'm' + n, args: { path: 'Cross ' + n + '.md', content: 'x', callerTicket: fromWin } }),
  ]).flat();
  await Promise.race([Promise.all(jobs), late]).finally(() => clearTimeout(timer));
  assert.equal((await fs.readdir(path.join(win.vault, '伙伴/小林'))).length, 6);
  assert.equal((await fs.readdir(path.join(mac.vault, '伙伴/小莫'))).length, 6);
});

test('the sidebar sees and settles who changed a note on another computer', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  await win.converse('write_note', { path: 'Notes/Plan.md', mode: 'append', content: 'from Cindy' });
  const [{ id: vault }] = await mac.catalog();
  // Looking is not editing: a read-only vault keeps track of what has been seen too.
  win.readOnly();
  const unseen = await mac.call('list_unseen_changes', { vault });
  assert.deepEqual(unseen.notes.map(note => [note.path, note.actor.kind]), [['Notes/Plan.md', 'agent']]);
  const found = await mac.call('read_note_changes', { vault, path: 'Notes/Plan.md' });
  assert.equal(found.baseline, '# Windows\n[[Other]]');
  assert.equal(found.vault.id, vault);
  assert.equal((await mac.call('read_note_changes', { vault, path: 'Notes/Plan.md', withBaseline: false })).baseline, null);
  assert.doesNotMatch(JSON.stringify([unseen, found]), /obsidian-peers/);
  assert.ok((await mac.call('read_note_changes', { vault, path: '../Private/x.md' })).errorCode);
  assert.equal((await mac.call('mark_changes_seen', { vault, path: 'Notes/Plan.md', upTo: found.latestId })).marked, true);
  assert.deepEqual((await win.call('list_unseen_changes')).notes, []);
  await win.localOnly(true);
  assert.equal((await mac.call('list_unseen_changes', { vault })).errorCode, 'SHARE_DENIED');
});

test('a partner asked about a note on another computer gets the text with the question', async t => {
  const [mac, win] = await pairedWorkbenches(t);
  withPartner(mac);
  const [{ id: vault }] = await mac.catalog();
  const ask = args => mac.call('ask_companion', { companionId: 'p-lin', requestKey: crypto.randomUUID(), question: '讲什么？',
    vault, vaultName: 'Vault', notePath: 'Notes/Plan.md', noteTitle: 'Plan', ...args });
  assert.equal((await ask()).accepted, true);
  const [{ text, context }] = mac.asked;
  assert.equal(text, '讲什么？');
  assert.match(context, /另一台电脑「Windows」上（设备 ID：Windows）/);
  assert.match(context, /笔记全文：\n----- 笔记开始 -----\n# Windows\n\[\[Other\]\]\n----- 笔记结束 -----/);
  assert.match(context, /不允许在这一轮读写其他电脑上的笔记.*vault_status.*device="Windows"/s);
  assert.doesNotMatch(context, /cindy-remote|obsidian-peers|read_note/);

  // A long note is cut around the selected passage, and says so.
  const lines = Array.from({ length: 6000 }, (_, n) => 'line number ' + n);
  await fs.writeFile(path.join(win.vault, 'Notes/Long.md'), lines.join('\n'));
  await ask({ notePath: 'Notes/Long.md', quote: 'line number 4000\nline number 4001' });
  const long = mac.asked[1].context;
  assert.ok(long.length < 26000, String(long.length));
  assert.match(long, /> line number 4000\n> line number 4001/);
  assert.match(long, /只是其中一部分（中间一段）/);
  assert.match(long, /line number 3999\nline number 4000\nline number 4001\nline number 4002/);
  assert.doesNotMatch(long, /line number 0\n/);
  await ask({ notePath: 'Notes/Long.md' });
  assert.match(mac.asked[2].context, /（开头部分）.*line number 0\n/s);
  await ask({ quote: 'x\n'.repeat(6000).slice(0, 12000) });
  assert.ok(mac.asked[3].context.length <= 32768, String(mac.asked[3].context.length));

  // A follow-up carries only the question. When the note cannot be read, nothing is sent.
  await ask({ vault: undefined, notePath: undefined, question: '还有呢？' });
  assert.equal(mac.asked[4].context, undefined);
  assert.equal((await ask({ notePath: 'Notes/Missing.md' })).ok, false);
  mac.ready = false;
  assert.equal((await ask()).errorCode, 'SYNC_OFFLINE');
  assert.equal(mac.asked.length, 5);
  // Notes on this computer are still read by the partner itself.
  await ask({ vault: 'local-id' });
  assert.match(mac.asked[5].context, /可以用 Obsidian 知识库插件的 read_note 读取它/);
});
