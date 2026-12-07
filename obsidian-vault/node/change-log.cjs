// The log of edits that Cindy or a partner made to notes, so the workbench can say who changed what and
// show the change again when a note is opened later. Kept in the plugin's private folder, never in the vault:
//   <state>/changes/<vault>/log.json     the recent edits, newest last, without their text
//   <state>/changes/<vault>/snap/<id>.md the note as it was before the edit, for showing what changed
//   <state>/changes/<vault>/seen.json    note path -> the newest edit the reader has already looked at
// Everything here is best effort: a failure to log must never fail or delay the edit itself.

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { stateDirectory } = require('./write-receipts.cjs');

const MAX_SNAPSHOT_BYTES = 512 * 1024;
const MAX_ENTRIES = 400;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
// Edits by the same author to the same unseen note within this long are one entry.
const MERGE_WINDOW_MS = 10 * 60 * 1000;
const MTIME_TOLERANCE_MS = 1;

const folderFor = (vault) => path.join(stateDirectory(), 'changes', createHash('sha1').update(vault.path).digest('hex').slice(0, 16));
const snapFile = (folder, id) => path.join(folder, 'snap', id + '.md');
const sameTime = (a, b) => Math.abs(a - b) <= MTIME_TOLERANCE_MS;

// Who made the edit. The host decides this from the session; the model cannot supply it.
function normalizeActor(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.kind === 'partner' && typeof raw.id === 'string' && raw.id) {
    return { kind: 'partner', id: raw.id.slice(0, 200), name: typeof raw.name === 'string' ? raw.name.trim().slice(0, 60) : '' };
  }
  return { kind: 'agent' };
}
const actorKey = (actor) => (actor.kind === 'partner' ? 'partner:' + actor.id : 'agent');

// One job at a time: the log is a small file that is read, changed and written back whole.
let chain = Promise.resolve();
const exclusive = (job) => {
  const run = chain.then(job);
  chain = run.catch(() => {});
  return run;
};

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJson(file, value) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await fs.rename(temporary, file);
}

const loadEntries = async (folder) => {
  const entries = await readJson(path.join(folder, 'log.json'), []);
  return Array.isArray(entries) ? entries.filter((entry) => entry && typeof entry.id === 'string' && typeof entry.path === 'string') : [];
};

let lastStamp = 0;
const newId = () => {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return lastStamp;
};

// Forgets edits that are too old or too many, with their snapshots.
async function prune(folder, entries) {
  const cutoff = Date.now() - MAX_AGE_MS;
  const kept = entries.filter((entry) => entry.ts >= cutoff).slice(-MAX_ENTRIES);
  const wanted = new Set(kept.map((entry) => entry.snap).filter(Boolean));
  try {
    for (const name of await fs.readdir(path.join(folder, 'snap'))) {
      if (!wanted.has(name.replace(/\.md$/, ''))) await fs.unlink(path.join(folder, 'snap', name)).catch(() => {});
    }
  } catch {
    // No snapshot folder yet.
  }
  return kept;
}

// Notes an edit by an author the reader has not looked at yet.
const unseenOf = (entries, seen, notePath) => entries.filter((entry) => entry.path === notePath && entry.id > (seen[notePath] || 0));

/**
 * Remembers that `actor` changed a note. `before` is the note's text before the edit (null for a new note),
 * `after` the text written, `prevMtimeMs` the file's time before the edit.
 */
function recordChange(vault, rawActor, { relPath, before, after, prevMtimeMs, absPath, action }) {
  const actor = normalizeActor(rawActor);
  if (!actor || before === after) return Promise.resolve();
  return exclusive(async () => {
    try {
      const folder = folderFor(vault);
      await fs.mkdir(path.join(folder, 'snap'), { recursive: true, mode: 0o700 });
      const stat = await fs.lstat(absPath);
      let entries = await loadEntries(folder);
      const seen = await readJson(path.join(folder, 'seen.json'), {});
      const id = String(newId());
      const created = before === null;
      let snap = null;
      let firstTs = Date.now();
      // Keep editing the same entry while the same author is still working on a note nobody has looked at.
      const last = [...entries].reverse().find((entry) => entry.path === relPath);
      const joins = last && !created && actorKey(last.actor) === actorKey(actor) && Number(last.id) > (seen[relPath] || 0) &&
        Date.now() - last.ts < MERGE_WINDOW_MS && Number.isFinite(prevMtimeMs) && sameTime(last.mtimeMs, prevMtimeMs);
      if (joins) {
        snap = last.snap;
        firstTs = last.firstTs ?? last.ts;
        entries = entries.filter((entry) => entry !== last);
      } else if (!created && Buffer.byteLength(before, 'utf8') <= MAX_SNAPSHOT_BYTES) {
        snap = id;
        await fs.writeFile(snapFile(folder, id), before, { mode: 0o600 });
      }
      entries.push({
        id, ts: Date.now(), firstTs, path: relPath, actor, action,
        // A joined entry still stands for the whole run, so it follows whatever came before the run's first edit.
        mtimeMs: stat.mtimeMs, prevMtimeMs: joins ? last.prevMtimeMs ?? null : Number.isFinite(prevMtimeMs) ? prevMtimeMs : null,
        created: joins ? Boolean(last.created) : created, snap,
      });
      await writeJson(path.join(folder, 'log.json'), await prune(folder, entries));
    } catch {
      // Logging is optional.
    }
  });
}

// The reader has taken in the marked edits. `upTo` is the newest edit the page knew about when it asked: an
// edit that arrived after that was never shown, so it stays unseen. Without it, everything logged so far counts.
function markSeen(vault, relPath, upTo) {
  const limit = upTo === undefined || upTo === null || upTo === '' ? Infinity : Number(upTo);
  return exclusive(async () => {
    try {
      if (Number.isNaN(limit)) return;
      const folder = folderFor(vault);
      const entries = await loadEntries(folder);
      const newest = entries
        .filter((entry) => entry.path === relPath && Number(entry.id) <= limit)
        .reduce((max, entry) => Math.max(max, Number(entry.id)), 0);
      if (!newest) return;
      const file = path.join(folder, 'seen.json');
      const seen = await readJson(file, {});
      if ((seen[relPath] || 0) >= newest) return;
      seen[relPath] = newest;
      await writeJson(file, seen);
    } catch {
      // Not worth failing for.
    }
  });
}

const summary = (entry) => ({
  id: entry.id, ts: entry.ts, firstTs: entry.firstTs ?? entry.ts, actor: entry.actor, action: entry.action, created: Boolean(entry.created),
});

/**
 * What the workbench needs to mark a note that was changed by Cindy or a partner: the unseen edits, and the
 * note's text from before the first of them (when nothing else has touched the file since, so that the
 * difference is exactly their work). `stat` is the file's current state.
 */
async function readNoteChanges(vault, relPath, stat, { withBaseline = true } = {}) {
  const folder = folderFor(vault);
  const entries = (await loadEntries(folder)).filter((entry) => entry.path === relPath);
  const seen = await readJson(path.join(folder, 'seen.json'), {});
  const unseen = entries.filter((entry) => Number(entry.id) > (seen[relPath] || 0));
  const latest = entries[entries.length - 1];
  const intact = Boolean(latest) && sameTime(latest.mtimeMs, stat.mtimeMs);
  // The run of unseen edits that follow one another with nothing in between.
  let run = [];
  if (intact) {
    for (let at = unseen.length - 1; at >= 0; at--) {
      if (at < unseen.length - 1 && !(Number.isFinite(unseen[at + 1].prevMtimeMs) && sameTime(unseen[at + 1].prevMtimeMs, unseen[at].mtimeMs))) break;
      run.unshift(unseen[at]);
    }
  }
  let baseline = null;
  if (withBaseline && run.length && !run[0].created && run[0].snap) {
    baseline = await fs.readFile(snapFile(folder, run[0].snap), 'utf8').catch(() => null);
  }
  return {
    latestId: latest ? latest.id : null,
    entries: entries.slice(-8).reverse().map(summary),
    unseen: unseen.map(summary).reverse(),
    // Whether the file is still exactly as the newest logged edit left it.
    intact,
    // Whether the unseen edits created the note.
    created: run.length > 0 && Boolean(run[0].created),
    baseline,
    baselineSince: run.length ? run[0].firstTs ?? run[0].ts : null,
    baselineActors: run.map((entry) => entry.actor),
  };
}

// The notes that have edits nobody has looked at, newest first.
async function listUnseenChanges(vault) {
  const folder = folderFor(vault);
  const entries = await loadEntries(folder);
  const seen = await readJson(path.join(folder, 'seen.json'), {});
  const byNote = new Map();
  for (const entry of entries) {
    if (Number(entry.id) <= (seen[entry.path] || 0)) continue;
    const found = byNote.get(entry.path);
    byNote.set(entry.path, { path: entry.path, ts: entry.ts, actor: entry.actor, count: (found?.count ?? 0) + 1, created: Boolean(entry.created) });
  }
  return [...byNote.values()].sort((a, b) => b.ts - a.ts).slice(0, 200);
}

module.exports = { recordChange, markSeen, readNoteChanges, listUnseenChanges, normalizeActor };
