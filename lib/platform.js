// Where programs live on Windows, macOS and Linux: Chromium browsers (for PDFs and form filling)
// and command-line tools such as claude and codex.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const HOME = os.homedir();

function isExecutable(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (!WIN) fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch (_) { return false; }
}

// Finds the first of `names` in PATH or in `extraDirs` (macOS/Linux; Windows has its own lookup in claude.js/codex.js).
// An app started from the Dock, a desktop launcher or cron often has a short PATH, hence the usual install folders.
function findExecutable(names, extraDirs = []) {
  const dirs = [...String(process.env.PATH || '').split(path.delimiter), ...extraDirs].filter(d => d && path.isAbsolute(d));
  for (const name of [].concat(names)) {
    // A path (absolute or like ./bin/claude) is taken as is.
    if (/[\\/]/.test(name)) { if (isExecutable(path.resolve(name))) return path.resolve(name); continue; }
    for (const d of dirs) {
      const p = path.join(d, name);
      if (isExecutable(p)) return p;
    }
  }
  return null;
}

// Folders where installers usually put command-line tools on macOS and Linux.
const UNIX_BIN_DIRS = [
  path.join(HOME, '.local', 'bin'),            // Claude Code native installer
  path.join(HOME, '.claude', 'local'),         // older Claude Code local install
  path.join(HOME, '.npm-global', 'bin'),       // npm -g with a user prefix
  path.join(HOME, '.volta', 'bin'),
  path.join(HOME, '.bun', 'bin'),
  path.dirname(process.execPath),              // npm -g next to this node (nvm, Homebrew)
  '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/snap/bin',
];

// Chromium-based browsers. On macOS: app bundles, on Linux: program names in PATH.
const PF = process.env.ProgramFiles || 'C:\\Program Files';
const PF86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
const LAD = process.env.LOCALAPPDATA || '';
const macApp = (...apps) => apps.flatMap(([app, bin]) =>
  ['/Applications', path.join(HOME, 'Applications')].map(d => path.join(d, app + '.app', 'Contents', 'MacOS', bin)));

const WIN_PATHS = {
  brave: [`${PF}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`, `${LAD}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`],
  chrome: [`${PF}\\Google\\Chrome\\Application\\chrome.exe`, `${PF86}\\Google\\Chrome\\Application\\chrome.exe`, `${LAD}\\Google\\Chrome\\Application\\chrome.exe`],
  edge: [`${PF86}\\Microsoft\\Edge\\Application\\msedge.exe`, `${PF}\\Microsoft\\Edge\\Application\\msedge.exe`],
  opera: [`${LAD}\\Programs\\Opera\\opera.exe`, `${LAD}\\Programs\\Opera GX\\opera.exe`],
  yandex: [`${LAD}\\Yandex\\YandexBrowser\\Application\\browser.exe`],
  vivaldi: [`${LAD}\\Vivaldi\\Application\\vivaldi.exe`, `${PF}\\Vivaldi\\Application\\vivaldi.exe`],
};
const MAC_PATHS = {
  brave: macApp(['Brave Browser', 'Brave Browser']),
  chrome: macApp(['Google Chrome', 'Google Chrome'], ['Chromium', 'Chromium']),
  edge: macApp(['Microsoft Edge', 'Microsoft Edge']),
  opera: macApp(['Opera', 'Opera'], ['Opera GX', 'Opera']),
  yandex: macApp(['Yandex', 'Yandex']),
  vivaldi: macApp(['Vivaldi', 'Vivaldi']),
};
const LINUX_NAMES = {
  brave: ['brave-browser', 'brave-browser-stable', 'brave'],
  chrome: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'],
  edge: ['microsoft-edge', 'microsoft-edge-stable'],
  opera: ['opera'],
  yandex: ['yandex-browser', 'yandex-browser-stable'],
  vivaldi: ['vivaldi', 'vivaldi-stable'],
};

const BROWSER_NAMES = { brave: 'Brave', chrome: 'Chrome', edge: 'Edge', opera: 'Opera', yandex: 'Yandex Browser', vivaldi: 'Vivaldi' };

// Path of the installed browser of this kind, or '' (Windows registry lookup is in apply.js).
function browserPath(kind) {
  if (WIN) return (WIN_PATHS[kind] || []).find(p => fs.existsSync(p)) || '';
  if (MAC) return (MAC_PATHS[kind] || []).find(isExecutable) || '';
  return findExecutable(LINUX_NAMES[kind] || [], ['/usr/bin', '/usr/local/bin', '/snap/bin', '/opt/google/chrome']) || '';
}

module.exports = { findExecutable, UNIX_BIN_DIRS, BROWSER_NAMES, browserPath };
