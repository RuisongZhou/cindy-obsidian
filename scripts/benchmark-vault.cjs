// node scripts/benchmark-vault.cjs [path/to/obsidian-vault/node]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../obsidian-vault/node'));
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-bench-'));
for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME']) process.env[key] = directory;
const { search_notes: search } = require(path.join(root, 'tools/notes-read.cjs'));
const vault = path.join(directory, 'fixture');
const params = { vault, settings: { custom_vaults: [vault] }, query: 'shared token', limit: 20 };

async function measure() {
  fs.mkdirSync(vault);
  for (let i = 0; i < 4000; i++) {
    fs.writeFileSync(path.join(vault, i + '.md'), '# Note ' + i + '\n#todo shared token [[0]]\n' + 'Example text. '.repeat(60));
  }
  const times = { cold: [], refreshOneEdit: [], tenPages: [] };
  for (let i = 0; i <= 5; i++) {
    if (i) fs.appendFileSync(path.join(vault, '1.md'), ' revision ' + i);
    const start = performance.now();
    let page = await search({ ...params, refresh: true });
    const ready = performance.now();
    assert.equal(page.totalMatches, 4000);
    assert.equal(page.truncatedScan, false);
    times[i ? 'refreshOneEdit' : 'cold'].push(ready - start);
    for (let n = 1; n <= 10; n++) {
      page = await search({ ...params, cursor: page.nextCursor });
      assert.equal(page.offset, n * params.limit);
    }
    if (i) times.tenPages.push(performance.now() - ready);
  }
  for (const [name, samples] of Object.entries(times)) {
    console.log(name, samples.map(ms => ms.toFixed(1)), 'median ms', samples.sort((a,b) => a-b)[samples.length >> 1].toFixed(1));
  }
}

measure().finally(() => fs.rmSync(directory, { recursive: true, force: true }));
