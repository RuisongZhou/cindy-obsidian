// Daily Note settings and date formatting.

const fs = require('node:fs');
const { makeError } = require('./errors.cjs');
const { resolveSafeVaultTarget } = require('./paths.cjs');

function readDailyNoteConfig(vaultRealPath, settings = {}) {
  let folder = typeof (settings.daily_folder ?? settings.dailyFolder) === 'string'
    ? String(settings.daily_folder ?? settings.dailyFolder).trim()
    : '';
  let format = typeof (settings.daily_format ?? settings.dailyFormat) === 'string'
    ? String(settings.daily_format ?? settings.dailyFormat).trim()
    : '';
  let template = '';

  try {
    const cfgTarget = resolveSafeVaultTarget(vaultRealPath, '.obsidian/daily-notes.json', {
      requiredExt: '.json',
      allowProtectedRoot: '.obsidian',
    });
    if (cfgTarget.exists) {
      const cfg = JSON.parse(fs.readFileSync(cfgTarget.abs, 'utf8'));
      if (!folder && typeof cfg.folder === 'string') folder = cfg.folder.trim();
      if (!format && typeof cfg.format === 'string') format = cfg.format.trim();
      if (typeof cfg.template === 'string') template = cfg.template.trim();
    }
  } catch {
    // ignore unreadable or symlinked config
  }

  return {
    folder: folder.replace(/^\/+|\/+$/g, ''),
    format: format || 'YYYY-MM-DD',
    template: template.replace(/^\/+/, ''),
  };
}

function parseStrictCalendarDate(dateInput, nowRef = new Date()) {
  if (dateInput === undefined || dateInput === null || String(dateInput).trim() === '') {
    return new Date(nowRef.getFullYear(), nowRef.getMonth(), nowRef.getDate(), nowRef.getHours(), nowRef.getMinutes(), nowRef.getSeconds());
  }
  const s = String(dateInput).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) {
    throw makeError('INVALID_DATE', '日期参数必须使用严格的 YYYY-MM-DD 格式（例如 2026-11-20）。');
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(year, month - 1, day, nowRef.getHours(), nowRef.getMinutes(), nowRef.getSeconds());
  if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) {
    throw makeError('INVALID_DATE', '无效的日历日期 "' + s + '"（如不存在的闰日或月份）。');
  }
  return dt;
}

// Single-pass Moment-compatible formatter supporting [escaped literals] and longest-token-first matching
function formatMomentPattern(dateObj, pattern) {
  const yyyy = String(dateObj.getFullYear());
  const yy = yyyy.slice(-2);
  const mNum = dateObj.getMonth() + 1;
  const mm = String(mNum).padStart(2, '0');
  const dNum = dateObj.getDate();
  const dd = String(dNum).padStart(2, '0');
  const monthsShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthsFull = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const weekdaysFull = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const weekdaysShort = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const hh = String(dateObj.getHours()).padStart(2, '0');
  const min = String(dateObj.getMinutes()).padStart(2, '0');
  const ss = String(dateObj.getSeconds()).padStart(2, '0');

  const tokenRe = /\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|mm|ss/g;
  return pattern.replace(tokenRe, (full, literal) => {
    if (literal !== undefined) return literal;
    switch (full) {
      case 'YYYY': return yyyy;
      case 'YY': return yy;
      case 'MMMM': return monthsFull[mNum - 1];
      case 'MMM': return monthsShort[mNum - 1];
      case 'MM': return mm;
      case 'M': return String(mNum);
      case 'DD': return dd;
      case 'D': return String(dNum);
      case 'dddd': return weekdaysFull[dateObj.getDay()];
      case 'ddd': return weekdaysShort[dateObj.getDay()];
      case 'HH': return hh;
      case 'mm': return min;
      case 'ss': return ss;
      default: return full;
    }
  });
}

module.exports = { readDailyNoteConfig, parseStrictCalendarDate, formatMomentPattern };
