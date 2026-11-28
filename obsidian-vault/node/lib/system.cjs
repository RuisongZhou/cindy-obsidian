// Things that touch the computer running the worker: host name and the default app.

const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const executionHostName = () => os.hostname().replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 120);

async function openWithDefaultApp(file) {
  if (process.platform === 'darwin') {
    await execFileAsync('/usr/bin/open', [file], { timeout: 5000 });
  } else if (process.platform === 'win32') {
    // explorer.exe exits with status 1 even after it opens the file.
    await execFileAsync('explorer.exe', [file], { timeout: 5000 }).catch((err) => {
      if (err?.code !== 1) throw err;
    });
  } else {
    await execFileAsync('xdg-open', [file], { timeout: 5000 });
  }
}

module.exports = { execFileAsync, executionHostName, openWithDefaultApp };
