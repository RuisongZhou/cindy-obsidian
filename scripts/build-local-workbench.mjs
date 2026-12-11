// The MCP resource has to be self-contained. The native view uses the same
// markup and editor code, with scripts loaded separately under the native CSP.
import { readFileSync, writeFileSync } from 'node:fs';

const directory = new URL('../obsidian-vault/ui/', import.meta.url);
const page = readFileSync(new URL('page.html', directory), 'utf8');
const scripts = [...page.matchAll(/<script( id="vendor-(?:markdown-it|note-editor)"| type="module")>\n([\s\S]*?)\n<\/script>/g)];
if (scripts.length !== 3 || scripts[2][1] !== ' type="module"') throw new Error('Unexpected workbench scripts');
const importLine = "import { App } from '@modelcontextprotocol/ext-apps';";
const appLine = /^const app = new App\(.*\);$/m;
if (!scripts[2][2].includes(importLine) || !appLine.test(scripts[2][2])) throw new Error('Cannot locate MCP initialization');

const module = scripts[2][2].replace(importLine, "import { LocalWorkbench } from './local-transport.js';")
  .replace(appLine, 'const app = new LocalWorkbench();');
const html = page.slice(0, scripts[0].index) + '<script type="module" src="/ui/local-bootstrap.js"></script>\n</body>\n</html>\n';
const js = scripts.slice(0, 2).map((script) => script[2]).join('\n;\n') + '\n;\n' + module + '\n';

for (const [filename, content] of [['local-workbench.html', html], ['local-workbench.js', js]]) {
  const file = new URL(filename, directory);
  if (process.argv.includes('--check')) {
    if (!readFileSync(file).equals(Buffer.from(content, 'utf8'))) throw new Error(filename + ' is stale. Run node scripts/build-local-workbench.mjs');
  } else {
    writeFileSync(file, content);
  }
}
