// Serialises writes to the same file inside this process.

const writeLocks = new Map();  // targetKey -> Promise

function withWriteLock(vault, relPath, fn) {
  const lockKey = vault.path + '::' + relPath;
  const prev = writeLocks.get(lockKey) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const settled = next.then(
    () => { if (writeLocks.get(lockKey) === settled) writeLocks.delete(lockKey); },
    () => { if (writeLocks.get(lockKey) === settled) writeLocks.delete(lockKey); }
  );
  writeLocks.set(lockKey, settled);
  return next;
}

module.exports = { withWriteLock };
