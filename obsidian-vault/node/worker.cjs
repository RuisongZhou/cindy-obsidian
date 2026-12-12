// Worker process entry: reads JSON-RPC requests from stdin and dispatches them to the tool modules.
//   lib/    vault access, parsing, indexing and write rules (no tool handling)
//   tools/  one module per tool group; each exports its JSON-RPC handlers
const readline = require('node:readline');
const vaultTools = require('./tools/vault.cjs');
const notesRead = require('./tools/notes-read.cjs');
const notesWrite = require('./tools/notes-write.cjs');
const dailyTools = require('./tools/daily.cjs');
const canvasTools = require('./tools/canvas.cjs');
const confirmTools = require('./tools/confirm.cjs');
const changeTools = require('./tools/changes.cjs');

const MAX_RPC_LINE_BYTES = 4 * 1024 * 1024;

// Every method the host can call, keyed by its JSON-RPC method name.
const handlers = Object.assign(
  {},
  vaultTools,
  notesRead,
  notesWrite,
  dailyTools,
  canvasTools,
  confirmTools,
  changeTools,
  require('./tools/remote.cjs'),
);

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line || !line.trim()) return;
  if (Buffer.byteLength(line, 'utf8') > MAX_RPC_LINE_BYTES) {
    reply({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'RPC request payload too large' } });
    return;
  }
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (!request || typeof request !== 'object' || Array.isArray(request) || typeof request.method !== 'string') {
    const reqId = request && typeof request === 'object' && ('id' in request) ? request.id : null;
    reply({ jsonrpc: '2.0', id: reqId, error: { code: -32600, message: 'Invalid JSON-RPC request' } });
    return;
  }
  if (!Object.prototype.hasOwnProperty.call(handlers, request.method)) {
    reply({ jsonrpc: '2.0', id: request.id ?? null, error: { code: -32601, message: 'Unknown method: ' + request.method } });
    return;
  }
  const params = request.params === undefined ? {} : request.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    reply({ jsonrpc: '2.0', id: request.id ?? null, error: { code: -32602, message: 'Invalid params: expected JSON object' } });
    return;
  }

  try {
    const result = await handlers[request.method](params);
    reply({ jsonrpc: '2.0', id: request.id ?? null, result });
  } catch (err) {
    reply({
      jsonrpc: '2.0',
      id: request.id ?? null,
      error: {
        code: -32000,
        message: err && err.message ? err.message : '操作执行失败',
        data: { errorCode: (err && err.code) || 'WORKER_ERROR' },
      },
    });
  }
});
