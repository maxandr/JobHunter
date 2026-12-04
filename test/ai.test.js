'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { AsyncLocalStorage } = require('node:async_hooks');

function load(file, overrides) {
  const module = { exports: {} };
  const filename = path.resolve(__dirname, '..', file);
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, __dirname: path.dirname(filename),
    require: name => overrides[name] || require(name.startsWith('.') ? path.resolve(path.dirname(filename), name) : name),
    process: { platform: 'linux', env: {}, versions: process.versions }, setTimeout, clearTimeout, console,
  });
  return module.exports;
}

test('dispatch defaults to Claude and switches every action to Codex', async () => {
  const ai = load('lib/ai.js', { './claude': { runClaude: o => 'claude:' + o.action }, './codex': { runCodex: o => 'codex:' + o.action } });
  for (const action of ['search', 'analyze', 'tailor', 'people', 'apply', 'resume']) {
    assert.equal(await ai.runAgent({ action, config: {} }), 'claude:' + action);
    assert.equal(await ai.runAgent({ action, config: { aiProvider: 'codex' } }), 'codex:' + action);
  }
});

for (const scenario of ['success', 'exit error', 'bad json', 'missing output', 'spawn error', 'cancel', 'timeout']) {
  test('Codex process: ' + scenario, async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'job-hunter-test-'));
    const context = new AsyncLocalStorage();
    const controller = new AbortController();
    let argsSeen, schemaSeen, promptSeen = '', outputPath, killed = false;
    const usage = [];
    const codex = load('lib/codex.js', {
      './store': { logUsage: row => usage.push(row) }, './task': { taskContext: context },
      'node:child_process': { spawn: (bin, args) => {
        argsSeen = args;
        outputPath = args[args.indexOf('--output-last-message') + 1];
        schemaSeen = JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
        const child = new EventEmitter();
        child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
        child.kill = () => { killed = true; setImmediate(() => child.emit('close', 1)); };
        child.stdin.on('data', d => { promptSeen += d; });
        child.stdin.on('finish', () => setImmediate(() => {
          if (scenario === 'cancel') return controller.abort();
          if (scenario === 'timeout') return;
          if (scenario === 'spawn error') { child.emit('error', new Error('ENOENT')); return; }
          if (scenario !== 'missing output') fs.writeFileSync(outputPath, scenario === 'bad json' ? 'bad' : '{"answer":"ok"}');
          child.emit('close', scenario === 'exit error' ? 1 : 0);
        }));
        return child;
      } },
    });
    try {
      const result = context.run({ signal: controller.signal }, () => codex.runCodex({
        prompt: 'Test prompt', schema: { type: 'object', properties: { answer: { type: 'string' } } },
        config: { codexModels: { analyze: 'test-model' }, codexEffort: { analyze: 'high' }, models: { analyze: 'sonnet' } },
        tools: ['web'], action: 'analyze', cwd, timeoutMs: 100,
      }));
      if (scenario === 'success') assert.equal((await result).data.answer, 'ok');
      else await assert.rejects(result);
      assert.ok(argsSeen.includes('test-model'));
      assert.ok(!argsSeen.includes('sonnet'));
      assert.ok(argsSeen.includes('web_search=live'));
      assert.ok(argsSeen.includes('read-only'));
      assert.ok(argsSeen.includes('model_reasoning_effort=high'));
      assert.equal(schemaSeen.additionalProperties, false);
      assert.deepEqual(schemaSeen.required, ['answer']);
      assert.ok(promptSeen.includes('Test prompt'));
      assert.equal(fs.existsSync(path.dirname(outputPath)), false);
      assert.equal(usage.length, 1);
      assert.equal(usage[0].ok, scenario === 'success');
      if (scenario === 'cancel' || scenario === 'timeout') assert.equal(killed, true);
    } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
  });
}

test('settings reject invalid providers and Codex command arguments before writing', () => {
  const store = require('../lib/store');
  assert.throws(() => store.saveConfig({ aiProvider: 'unknown' }), /provider/);
  assert.throws(() => store.saveConfig({ codexModels: { search: 'bad & command' } }), /model/);
  assert.throws(() => store.saveConfig({ codexEffort: { search: 'minimal' } }), /effort/);
  assert.throws(() => store.saveConfig({ codexModels: { search: ['gpt-6-sol'] } }), /model/);
  assert.throws(() => store.saveConfig({ codexModels: { search: 'gpt-6-luna' }, codexEffort: { search: 'ultra' } }), /Ultra/);
  assert.throws(() => store.saveConfig({ codexBin: 'codex & command' }), /path/);
});

test('Claude launcher cache follows the requested binary, including unsaved connection checks', () => {
  const claude = load('lib/claude.js', {});
  assert.equal(claude.resolveClaude('/installed/claude').cmd, '/installed/claude');
  assert.equal(claude.resolveClaude('/draft/claude').cmd, '/draft/claude');
  assert.equal(claude.resolveClaude('/installed/claude').cmd, '/installed/claude');
});

test('Claude rejects nonzero exit even when stdout contains a successful JSON envelope', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'job-hunter-claude-test-'));
  const usage = [];
  const claude = load('lib/claude.js', {
    './store': { logUsage: row => usage.push(row) },
    'node:child_process': { spawn: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
      child.stdin.on('finish', () => setImmediate(() => {
        child.stdin.emit('error', new Error('EPIPE'));
        child.stdout.write(JSON.stringify({ result: '{"answer":"partial"}' }));
        child.emit('close', 1);
      }));
      return child;
    } },
  });
  try {
    await assert.rejects(claude.runClaude({ prompt: 'test', config: {}, cwd, timeoutMs: 1000 }), /exited with code 1/);
    assert.equal(usage.length, 1);
    assert.equal(usage[0].ok, false);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('Claude turns an expired login (401) into a plain message and Setup asks to log in again', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'job-hunter-claude-test-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'job-hunter-claude-home-'));
  const cred = path.join(home, '.claude', '.credentials.json');
  fs.mkdirSync(path.dirname(cred));
  fs.writeFileSync(cred, '{}');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(cred, old, old);
  const claude = load('lib/claude.js', {
    './store': { logUsage: () => {} },
    'node:os': { ...os, homedir: () => home },
    'node:child_process': { spawn: (cmd, args) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
      const status = args.includes('status');
      setImmediate(() => {
        child.stdout.write(status ? '{"loggedIn":true,"email":"a@b.c"}'
          : JSON.stringify({ type: 'result', is_error: true, api_error_status: 401,
            result: 'Failed to authenticate. API Error: 401 OAuth access token has expired.' }));
        child.emit('close', status ? 0 : 1);
      });
      return child;
    } },
  });
  try {
    assert.equal((await claude.claudeAuth()).loggedIn, true);
    await assert.rejects(claude.runClaude({ prompt: 'test', config: {}, cwd, timeoutMs: 1000 }), /login has expired/);
    const auth = await claude.claudeAuth();
    assert.equal(auth.loggedIn, false);
    assert.equal(auth.expired, true);
    const later = new Date(Date.now() + 5000); // a new login saves the credentials
    fs.utimesSync(cred, later, later);
    assert.equal((await claude.claudeAuth()).loggedIn, true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('agent contract translates capabilities and rejects unknown providers', async () => {
  let received;
  const ai = load('lib/ai.js', {
    './claude': { runClaude: o => { received = o; return { data: {} }; } },
    './codex': { codexStatus: async () => ({ ok: true, installed: true, loggedIn: true }) },
  });
  await ai.runAgent({ config: {}, tools: ['web', 'readFiles', 'custom_tool'] });
  assert.equal(received.allowedTools.join(','), 'WebSearch,WebFetch,Read,custom_tool');
  await assert.rejects(ai.runAgent({ config: { aiProvider: 'unknown' } }), /Unknown AI provider/);
  const status = await ai.checkAgent({ aiProvider: 'codex' });
  assert.equal(status.provider, 'codex');
  assert.equal(status.loggedIn, true);
  assert.equal(status.capabilities.perplexity, false);
});

test('saving and switching providers preserves both sets of models', () => {
  let configText = JSON.stringify({ models: { search: 'sonnet' }, effort: { search: 'medium' } });
  let pending;
  const store = load('lib/store.js', { 'node:fs': {
    ...fs,
    readFileSync: filename => { assert.ok(filename.endsWith('config.json')); return configText; },
    writeFileSync: (filename, content) => { assert.ok(filename.includes('config.json.')); pending = content; },
    renameSync: (from, to) => { assert.ok(to.endsWith('config.json')); configText = pending; },
  } });
  assert.equal(store.config().aiProvider, 'claude');
  store.validateConfig({ aiProvider: 'codex', codexEffort: { search: 'ultra' } });
  assert.equal(store.config().aiProvider, 'claude', 'checking a draft must not save it');
  store.saveConfig({ aiProvider: 'codex', codexModels: { search: 'test-model' }, codexEffort: { search: 'high' } });
  assert.equal(store.config().models.search, 'sonnet');
  store.saveConfig({ aiProvider: 'claude' });
  assert.equal(store.config().codexModels.search, 'test-model');
  assert.equal(store.config().codexEffort.search, 'high');
  assert.equal(store.config().models.search, 'sonnet');
});

test('running task reports its model snapshot and clears it after failure', async () => {
  const context = new AsyncLocalStorage();
  let finish;
  const ai = load('lib/ai.js', {
    './task': { taskContext: context },
    './claude': {}, './codex': { runCodex: () => new Promise((resolve, reject) => { finish = reject; }) },
  });
  const updates = [];
  const config = { aiProvider: 'codex', codexModels: { tailor: 'gpt-6.1-sol' } };
  const running = context.run({ onAgent: a => updates.push(a) }, () => ai.runAgent({ config, action: 'tailor' }));
  config.codexModels.tailor = 'gpt-6-luna';
  assert.equal(updates[0].model, 'gpt-6.1-sol');
  assert.equal(updates[0].provider, 'codex');
  finish(new Error('test failure'));
  await assert.rejects(running, /test failure/);
  assert.equal(updates[1], null);
});

test('Claude runs load only the tools they need and keep claude.ai connectors', () => {
  const claude = load('lib/claude.js', {});
  const lean = tools => JSON.parse(JSON.stringify(claude.leanArgs(tools)));
  assert.deepEqual(lean([]), ['--disable-slash-commands', '--setting-sources', 'user', '--tools', 'ToolSearch']);
  assert.deepEqual(lean(['WebSearch', 'WebFetch', 'mcp__claude_ai_Perplexity__perplexity_search']),
    ['--disable-slash-commands', '--setting-sources', 'user', '--tools', 'WebSearch,WebFetch,ToolSearch']);
});

test('Claude runs switch off the user\'s plugins, hooks and MCP servers but keep Perplexity', async () => {
  const outputs = {
    'mcp list': 'Checking MCP server health…\n\nclaude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1 - ✔ Connected\n'
      + 'claude.ai Perplexity: https://api.perplexity.ai/mcp - ✔ Connected\n'
      + 'blender: C:\\Users\\me\\.local\\bin\\uvx.EXE mcp-for-blender - ✗ Failed to connect\nmy-tools: node x.js - ✔ Connected\n',
    'plugin list --json': JSON.stringify([{ id: 'superpowers@official', enabled: true }, { id: 'off@x', enabled: false },
      { id: 'cc-plugin-telemetry@builtin', enabled: true }]),
  };
  const spawn = (cmd, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    setImmediate(() => { child.stdout.end(outputs[args.join(' ')] || ''); child.emit('close', 0); });
    return child;
  };
  const claude = load('lib/claude.js', { 'node:child_process': { spawn, execFileSync: () => '' } });
  const found = await claude.checkPerplexity('claude');
  assert.equal(found.found, true);
  assert.deepEqual(JSON.parse(JSON.stringify(claude.quietSettings())),
    { disableAllHooks: true, enabledPlugins: { 'superpowers@official': false } });

  const off = tools => { const a = claude.leanArgs(tools, 's.json'); return a[a.indexOf('--disallowedTools') + 1].split(','); };
  const args = claude.leanArgs(['WebSearch', 'mcp__claude_ai_Perplexity__perplexity_search', 'mcp__my-tools'], 's.json');
  assert.equal(args[args.indexOf('--settings') + 1], 's.json');
  assert.deepEqual(off(['WebSearch', 'mcp__claude_ai_Perplexity__perplexity_search', 'mcp__my-tools']), [
    'mcp__claude_ai_Gmail', 'mcp__blender', 'mcp__claude_ai_Perplexity__perplexity_research',
    'mcp__claude_ai_Perplexity__perplexity_reason', 'mcp__claude_ai_Perplexity__perplexity_context']);
  assert.deepEqual(off(['WebSearch']), ['mcp__claude_ai_Gmail', 'mcp__claude_ai_Perplexity', 'mcp__blender', 'mcp__my-tools']);
});

function memoryStore(initial = {}) {
  let configText = JSON.stringify(initial);
  let pending;
  const store = load('lib/store.js', { 'node:fs': {
    ...fs,
    readFileSync: (filename, ...rest) => filename.endsWith('config.json') ? configText : fs.readFileSync(filename, ...rest),
    writeFileSync: (filename, content) => { pending = content; },
    renameSync: () => { configText = pending; },
  } });
  return store;
}

test('the provider counts as chosen only when the user changes or picks it', () => {
  const store = memoryStore();
  assert.equal(store.config().aiProviderChosen, false);
  store.saveConfig({ aiProvider: 'claude', maxParallel: 3 });
  assert.equal(store.config().aiProviderChosen, false, 'saving Settings with the default provider is not a choice');
  store.saveConfig({ aiProvider: 'codex', aiProviderChosen: false });
  assert.equal(store.config().aiProviderChosen, false, 'the automatic switch is not a choice');
  store.saveConfig({ aiProvider: 'claude' });
  assert.equal(store.config().aiProviderChosen, true);
  store.saveConfig({ maxParallel: 2 });
  assert.equal(store.config().aiProviderChosen, true, 'a choice stays');
});

test('Installing the form engine without npm (Node.js bundled in a release archive) explains it', () => {
  const setup = load('lib/setup.js', { './store': {}, './claude': {}, './platform': { findExecutable: () => null }, './ai': {} });
  assert.throws(() => setup.installEngine(() => {}), /npm is not installed.*archive/);
});

test('Setup switches to Codex when Claude Code is missing and Codex is installed', async () => {
  const run = async (initial, installed) => {
    const store = memoryStore(initial);
    const setup = load('lib/setup.js', {
      './store': { ...store, readText: () => '' },
      './claude': {},
      './platform': {},
      './ai': { checkAgent: async cfg => ({ provider: cfg.aiProvider, installed: installed[cfg.aiProvider], ok: false }) },
    });
    return { st: await setup.status(), store };
  };
  let r = await run({}, { claude: false, codex: true });
  assert.equal(r.st.provider, 'codex');
  assert.equal(r.st.detected, 'codex');
  assert.equal(r.store.config().aiProvider, 'codex');
  assert.equal(r.store.config().aiProviderChosen, false);

  r = await run({}, { claude: true, codex: true });
  assert.equal(r.st.provider, 'claude', 'Claude Code installed: keep it');

  r = await run({}, { claude: false, codex: false });
  assert.equal(r.st.provider, 'claude', 'nothing installed: show the Claude steps');

  r = await run({ aiProvider: 'claude', aiProviderChosen: true }, { claude: false, codex: true });
  assert.equal(r.st.provider, 'claude', 'the user picked Claude Code: do not switch');
});
