// Folder rules for the inbox and for partners. This is their only implementation:
// the host script (main.js) asks for them through resolve_companion_folders.

const { cleanName } = require('./note-names.cjs');
const { foldPath, relativeFolder } = require('./paths.cjs');

const COMPANION_ROOT_DEFAULT = '伙伴';

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// The inbox folder as the user typed it. Saving into it still validates the path.
function inboxFolderSetting(settings = {}) {
  const raw = settings.inbox_folder ?? settings.inboxFolder;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : 'Inbox';
}

// The same folder normalised for matching and as a safe default; an invalid setting falls back to Inbox.
function settingsInboxFolder(settings = {}) {
  try {
    return relativeFolder(inboxFolderSetting(settings)) || 'Inbox';
  } catch {
    return 'Inbox';
  }
}

function companionRoot(settings = {}) {
  const raw = settings.companion_folder_root;
  return typeof raw === 'string' ? raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : COMPANION_ROOT_DEFAULT;
}

// A partner uses its saved folder, otherwise <root>/<partner name>; a blank root turns the default off.
function companionFolder(companion, settings = {}) {
  const saved = isPlainObject(settings.companion_folders) ? settings.companion_folders[companion.id] : null;
  if (isPlainObject(saved) && typeof saved.folder === 'string' && saved.folder.trim()) {
    return { folder: saved.folder.trim(), custom: true };
  }
  const root = companionRoot(settings);
  const segment = cleanName(companion.name, 60) || cleanName(companion.id, 60);
  return { folder: root && segment ? root + '/' + segment : null, custom: false };
}

// main.js resolves the calling partner from the host session; the model cannot supply it.
function normalizeCompanion(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || typeof raw.folder !== 'string') return null;
  const name = typeof raw.name === 'string' ? raw.name.slice(0, 120) : '';
  try {
    const folder = relativeFolder(raw.folder.trim());
    return folder ? { id: raw.id, name, folder } : null;
  } catch {
    return { id: raw.id, name, folder: null, folderError: '伙伴专属文件夹「' + raw.folder + '」无效，已改用原路径。' };
  }
}

function startsWithFolder(segments, folderSegments) {
  return segments.length > folderSegments.length &&
    folderSegments.every((part, index) => foldPath(part) === foldPath(segments[index]));
}

// Only default destinations move: a bare file name, or a path in the inbox. Explicit folders are kept.
function companionFolderTarget(rel, companion, settings) {
  if (!companion?.folder) return null;
  const segments = rel.split('/');
  const folderSegments = companion.folder.split('/');
  if (startsWithFolder(segments, folderSegments)) return null;
  if (segments.length === 1) return companion.folder + '/' + rel;
  const inboxSegments = settingsInboxFolder(settings).split('/');
  if (startsWithFolder(segments, inboxSegments)) {
    return companion.folder + '/' + segments.slice(inboxSegments.length).join('/');
  }
  return null;
}

module.exports = {
  inboxFolderSetting,
  settingsInboxFolder,
  companionRoot,
  companionFolder,
  normalizeCompanion,
  companionFolderTarget,
};
