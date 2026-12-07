// Host identity and process helpers for the computer running the worker.

const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const executionHostName = () => os.hostname().replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 120);

module.exports = { execFileAsync, executionHostName };
