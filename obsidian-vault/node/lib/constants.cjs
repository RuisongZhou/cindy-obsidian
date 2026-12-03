// Limits and fixed name sets shared by the vault modules.

const SKIP_DIRS = new Set(['.obsidian', '.trash', '.git', 'node_modules', '.DS_Store']);
const PROTECTED_ROOT_DIRS = new Set(['.obsidian', '.git', '.trash']);
const MAX_INDEX_FILES = 5000;
const MAX_NOTE_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_INDEX_BYTES = 32 * 1024 * 1024;
const MAX_SCAN_MS = 10000;
const MAX_READ_FILE_BYTES = 8 * 1024 * 1024;
const MAX_LIST_ENTRIES = 1000;
const MAX_EDIT_NOTE_BYTES = 1024 * 1024;
const MARKDOWN_FILE_EXTS = new Set(['.md', '.markdown']);

module.exports = {
  SKIP_DIRS,
  PROTECTED_ROOT_DIRS,
  MAX_INDEX_FILES,
  MAX_NOTE_INDEX_BYTES,
  MAX_TOTAL_INDEX_BYTES,
  MAX_SCAN_MS,
  MAX_READ_FILE_BYTES,
  MAX_LIST_ENTRIES,
  MAX_EDIT_NOTE_BYTES,
  MARKDOWN_FILE_EXTS,
};
