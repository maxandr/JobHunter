// First-run setup (the Setup tab): is the AI provider (Claude Code or Codex) installed and logged in, is there a resume.
// Can install Claude Code with the official script and open a window to log in.
'use strict';

const { spawn, execFileSync } = require('node:child_process');
const path = require('node:path');
const store = require('./store');
const { resolveClaude, resetClaude, claudeVersion, loginStarted, taskContext } = require('./claude');
const { checkAgent } = require('./ai');
const { findExecutable } = require('./platform');

async function status() {
  let config = store.config();
  let agent = await checkAgent(config);
  let detected = '';
  // First run without Claude Code: if Codex is installed, use it until the user picks a provider.
  if (config.aiProvider === 'claude' && !config.aiProviderChosen && !agent.installed) {
    const codex = await checkAgent({ ...config, aiProvider: 'codex' });
    if (codex.installed) {
      store.saveConfig({ aiProvider: 'codex', aiProviderChosen: false });
      config = store.config();
      agent = codex;
      detected = 'codex';
    }
  }
  const resume = !!store.readText(store.FILES.resume).trim();
  const profile = !!store.readText(store.FILES.profile).trim();
  return {
    platform: process.platform,
    provider: agent.provider, detected, providerChosen: !!config.aiProviderChosen, agent, resume, profile,
    resumeSource: config.resumePdfPath || config.resumeDrive || '',
    done: agent.ok && resume,
  };
}

// The installer puts claude.exe into %USERPROFILE%\.local\bin but does not always add it to PATH.
function addToUserPath(dir, log) {
  const cur = String(execFileSync('powershell', ['-NoProfile', '-Command',
    "[Environment]::GetEnvironmentVariable('Path','User')"], { encoding: 'utf8', windowsHide: true })).trim();
  const has = cur.split(';').some(d => d.trim().replace(/\\$/, '').toLowerCase() === dir.toLowerCase());
  if (!has) {
    const next = cur ? cur.replace(/;$/, '') + ';' + dir : dir;
    execFileSync('powershell', ['-NoProfile', '-Command',
      `[Environment]::SetEnvironmentVariable('Path', '${next.replace(/'/g, "''")}', 'User')`], { windowsHide: true });
    log('Added ' + dir + ' to your PATH');
  }
  if (!process.env.PATH.toLowerCase().includes(dir.toLowerCase())) process.env.PATH += ';' + dir;
}

// Runs the official installer (https://claude.ai/install.ps1, or install.sh on Mac/Linux) as a task.
function installClaude(onLog) {
  const win = process.platform === 'win32';
  const [cmd, args] = win
    ? ['powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://claude.ai/install.ps1 | iex']]
    : ['bash', ['-c', 'curl -fsSL https://claude.ai/install.sh | bash']];
  const signal = taskContext.getStore() && taskContext.getStore().signal;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    const onAbort = () => { child.kill(); reject(new Error('Cancelled')); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    let tail = '';
    const onData = d => {
      tail = (tail + d).slice(-2000);
      String(d).split(/\r?\n/).map(s => s.trim()).filter(Boolean).forEach(onLog);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', e => reject(new Error(`Cannot start ${cmd}: ${e.message}`)));
    child.on('close', async code => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (code !== 0) return reject(new Error(`Installer exited with code ${code}: ${tail.trim().slice(-400)}`));
      const bin = path.join(process.env.USERPROFILE || process.env.HOME || '', '.local', 'bin');
      if (win) {
        try { addToUserPath(bin, onLog); } catch (e) { onLog('Could not add to PATH: ' + e.message); }
      } else if (!process.env.PATH.includes(bin)) process.env.PATH += ':' + bin;
      resetClaude();
      const v = await claudeVersion(store.config().claudeBin);
      if (!v.ok) return reject(new Error(`Installed, but claude does not start (${v.cmd}): ${v.error}`));
      resolve({ version: v.version });
    });
  });
}

// Opens a console window with `claude auth login`: it shows a link to sign in to your claude.ai account.
function openLogin() {
  const launcher = resolveClaude(store.config().claudeBin);
  const exe = launcher.cmd.replace(/^"|"$/g, '');
  loginStarted();
  if (process.platform === 'win32') {
    // cmd /k drops the outer pair of quotes, so the quoted path survives even with spaces in it.
    spawn('cmd.exe', ['/c', 'start', '"Claude Code login"', 'cmd', '/k', `""${exe}" auth login"`],
      { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
    return { ok: true };
  }
  const sh = `'${exe.replace(/'/g, `'\\''`)}' auth login`;
  if (process.platform === 'darwin') {
    spawn('osascript', ['-e', `tell application "Terminal" to do script "${sh.replace(/["\\]/g, '\\$&')}"`,
      '-e', 'tell application "Terminal" to activate'], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true };
  }
  // Linux: the first terminal that is installed; it stays open after login so the result can be read.
  const keep = `${sh}; echo; read -p 'Press Enter to close' _`;
  const terminals = [
    ['x-terminal-emulator', ['-e', 'bash', '-c', keep]], ['gnome-terminal', ['--', 'bash', '-c', keep]],
    ['konsole', ['-e', 'bash', '-c', keep]], ['xfce4-terminal', ['-x', 'bash', '-c', keep]],
    ['kitty', ['bash', '-c', keep]], ['alacritty', ['-e', 'bash', '-c', keep]], ['xterm', ['-e', 'bash', '-c', keep]],
  ];
  for (const [name, args] of terminals) {
    const bin = findExecutable(name);
    if (!bin) continue;
    spawn(bin, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    return { ok: true };
  }
  return { ok: false, error: 'Open a terminal and run: claude auth login' };
}

// Browsers do not let a program install an extension from a folder, so this does the rest of the work:
// opens the browser's extensions page (the page itself cannot link to it) and shows the extension folder.
const EXT_PAGES = { brave: 'brave://extensions', edge: 'edge://extensions', opera: 'opera://extensions', yandex: 'browser://extensions', vivaldi: 'vivaldi://extensions' };
function openExtensionSetup(kind, showFolder = true) {
  const folder = path.join(store.ROOT, 'extension');
  const page = Object.hasOwn(EXT_PAGES, kind) ? EXT_PAGES[kind] : 'chrome://extensions';
  const launch = (cmd, args, opts = {}) => {
    try { spawn(cmd, args, { detached: true, stdio: 'ignore', ...opts }).on('error', () => {}).unref(); return true; } catch (_) { return false; }
  };
  // Started again with a page, a running browser opens it as a new tab in its open window.
  const exe = (Object.hasOwn(EXT_PAGES, kind) || kind === 'chrome') ? require('./apply').installedPath(kind) : '';
  const pageOpened = !!exe && launch(exe, [page]);
  if (showFolder) {
    if (process.platform === 'win32') launch('explorer.exe', [`/select,"${folder}"`], { windowsVerbatimArguments: true });
    else if (process.platform === 'darwin') launch('open', ['-R', folder]);
    else { const bin = findExecutable('xdg-open'); if (bin) launch(bin, [folder]); }
  }
  return { folder, page, pageOpened };
}

module.exports = { status, installClaude, openLogin, openExtensionSetup };
