'use strict';
// Manual check of the browser relay (lib/relay.js + the extension's chrome.debugger bridge) in a real browser,
// no AI calls, no real sites:  node test/relay-smoke.js
// SMOKE_HEADED=1 shows the window, SMOKE_BROWSER=<exe> picks the browser, SMOKE_RUNS=<n> repeats the fill,
// SMOKE_IDLE=<s> waits that long between attaching and filling (an AI call: the relay must outlive the worker's idle stop).
// Starts Edge/Chrome/Brave with a temporary profile and the extension from extension/ and WITHOUT a debugging port,
// as you run it: everything goes through a fake app page (the extension's bridge talks to it) that this script drives.
// Through the extension it opens a 2-step form (cross-origin iframe, combobox, file), attaches the relay and runs
// fillFormPw with canned answers; then attaches again to read the values (which also proves the first relay detached
// the debugger). Also checks that a closed tab ends the relay with a clear reason and that a web page can't connect.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { findBrowser } = require('../lib/pdf');
const { installedPath } = require('../lib/apply');
const relay = require('../lib/relay');
const engine = require('../lib/apply-pw');

if (!engine.available()) {
  console.log('playwright-core is not installed (npm install): nothing to check');
  process.exit(0);
}
const pw = require('playwright-core');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const EXT = path.join(__dirname, '..', 'extension');

const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const serve = (handler) => new Promise(resolve => {
  const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve({ s, port: s.address().port }));
});

// Same 2-step form as test/apply-pw-smoke.js, with the email field in a cross-origin iframe.
const FRAME = `<!doctype html><meta charset="utf-8"><body>
<label for="em">Email</label><input id="em" name="email" type="email" required></body>`;
const FORM = frameUrl => `<!doctype html><meta charset="utf-8"><title>Apply</title>
<style>body{font:14px sans-serif;margin:20px} [hidden]{display:none!important} #lb div{border:1px solid #ccc;padding:2px 6px;cursor:pointer}</style>
<form id="f" onsubmit="return false">
<p id="ind">Step 1 of 2</p>
<div id="s1">
  <p><label for="fn">First name</label> <input id="fn" name="first" required></p>
  <p><label for="co">Country</label> <select id="co" name="country"><option value="">Select...</option><option value="us">United States</option><option value="de">Germany</option></select></p>
  <p><label for="city">City</label> <input id="city" name="city" role="combobox" aria-autocomplete="list" aria-controls="lb" autocomplete="off">
    <span id="lb" role="listbox" hidden></span></p>
  <p><label for="cv">Resume</label> <input id="cv" name="cv" type="file"></p>
  <iframe src="${frameUrl}" width="400" height="60"></iframe>
  <p><button type="button" id="next">Next</button></p>
</div>
<div id="s2" hidden>
  <p><label for="note">Cover note</label><br><textarea id="note" name="note" rows="3" cols="40"></textarea></p>
  <button type="submit" id="send">Submit application</button>
</div>
</form>
<script>
  window.submitted = false;
  const city = document.getElementById('city'), lb = document.getElementById('lb');
  const places = ['Berlin', 'Bern', 'Munich', 'Hamburg'];
  city.addEventListener('input', () => {
    const q = city.value.trim().toLowerCase();
    const hits = q ? places.filter(p => p.toLowerCase().includes(q)) : [];
    lb.hidden = !hits.length;
    lb.innerHTML = '';
    for (const p of hits) {
      const o = document.createElement('div'); o.setAttribute('role', 'option'); o.textContent = p;
      o.onclick = () => { city.value = p; lb.hidden = true; lb.innerHTML = ''; };
      lb.appendChild(o);
    }
  });
  document.getElementById('next').onclick = () => { document.getElementById('s1').hidden = true; document.getElementById('s2').hidden = false; document.getElementById('ind').textContent = 'Step 2 of 2'; };
  document.getElementById('send').onclick = () => { window.submitted = true; };
</script>`;

// The app page as far as the extension cares (<meta name="job-hunter"> lets its bridge in). It asks this script
// what to do next over /step and runs it: an extension command, or opening a WebSocket from the page.
const APP = `<!doctype html><meta charset="utf-8"><meta name="job-hunter" content="1"><title>App</title><body>app
<script>
function ext(cmd, args = {}) {
  return new Promise((resolve, reject) => {
    const id = Math.random().toString(36).slice(2);
    const on = e => {
      if (e.source !== window || !e.data || e.data.jh !== 'res' || e.data.id !== id) return;
      window.removeEventListener('message', on);
      if (e.data.error) reject(new Error(e.data.error)); else resolve(e.data);
    };
    window.addEventListener('message', on);
    window.postMessage({ jh: 'req', id, cmd, args }, location.origin);
  });
}
const step = async body => (await fetch('/step', { method: 'POST', body: JSON.stringify(body) })).json();
(async () => {
  while (!document.documentElement.dataset.jhExtension) await new Promise(r => setTimeout(r, 100));
  let cmd = await step({ result: { version: document.documentElement.dataset.jhExtension } });
  while (cmd && cmd.cmd) {
    let result;
    try {
      result = cmd.cmd === 'ws'
        ? await new Promise(r => { const ws = new WebSocket(cmd.args.url); ws.onopen = () => { ws.close(); r('open'); }; ws.onerror = () => r('refused'); })
        : await ext(cmd.cmd, cmd.args);
    } catch (e) { result = { error: e.message }; }
    cmd = await step({ result });
  }
})();
</script>`;

const ANSWERS = { 'First name': 'Alex', Country: 'United States', City: 'Berlin', Resume: 'resume', Email: 'alex@example.com', 'Cover note': 'Hello there' };

function pickBrowser() {
  if (process.env.SMOKE_BROWSER) return process.env.SMOKE_BROWSER;
  return installedPath('edge') || installedPath('chrome') || installedPath('brave') || findBrowser();
}

// Runs commands on the app page: each /step request carries the last result and waits for the next command.
function pageDriver() {
  let reply = null, got = null;
  const waiting = [];
  const handler = (req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      reply = res;
      const { result } = JSON.parse(body || '{}');
      if (got) { const g = got; got = null; g(result); } else waiting.push(result);
    });
  };
  const next = () => new Promise(r => { if (waiting.length) r(waiting.shift()); else got = r; });
  const call = async (cmd, args = {}) => {
    const res = reply;
    reply = null;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ cmd, args }));
    const r = await next();
    if (r && r.error) throw new Error(`${cmd}: ${r.error}`);
    return r;
  };
  return { handler, ready: next, call, stop: () => reply && reply.end('{}') };
}

// SMOKE_TRACE=1: print the DevTools traffic of the relay (commands with their session, events, errors).
function trace(r) {
  const t0 = Date.now();
  const at = () => String(Date.now() - t0).padStart(6);
  const toExt = r.relay.toExtension;
  r.relay.toExtension = (method, params, sessionId, done) => {
    console.log(at(), '>', method, sessionId ? sessionId.slice(0, 6) : 'tab');
    toExt(method, params, sessionId, (e, res) => {
      if (e) console.log(at(), 'ERR', method, sessionId || 'tab', e.message);
      done(e, res);
    });
  };
  const fromExt = r.relay.fromExtension.bind(r.relay);
  r.relay.fromExtension = (method, params, sessionId) => {
    if (!/^(Network|Page.lifecycleEvent|Runtime.consoleAPICalled|Log.)/.test(method)) console.log(at(), '<', method, sessionId ? sessionId.slice(0, 6) : 'tab', JSON.stringify(params).slice(0, 140));
    fromExt(method, params, sessionId);
  };
}

async function run() {
  const b = await serve((req, res) => { res.setHeader('content-type', 'text/html'); res.end(FRAME); });
  const a = await serve((req, res) => { res.setHeader('content-type', 'text/html'); res.end(FORM(`http://localhost:${b.port}/frame`)); });
  const page = pageDriver();
  const appPort = await freePort();
  const app = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/step') return page.handler(req, res);
    res.setHeader('content-type', 'text/html');
    res.end(APP);
  });
  app.on('upgrade', (req, socket, head) => { if (!relay.handleUpgrade(req, socket, head, appPort)) socket.destroy(); });
  await new Promise(r => app.listen(appPort, '127.0.0.1', r));

  const dir = fs.mkdtempSync(path.join(process.env.SMOKE_DIR || os.tmpdir(), 'job-hunter-relay-'));
  const resume = path.join(dir, 'resume.pdf');
  fs.writeFileSync(resume, '%PDF-1.4 test');
  const exe = pickBrowser();
  console.log('  browser:', exe);
  const child = spawn(exe, [
    `--user-data-dir=${path.join(dir, 'profile')}`, '--no-first-run', '--no-default-browser-check',
    `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
    // Chrome 137+ ignores --load-extension unless this is switched off.
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    ...(process.env.SMOKE_HEADED ? [] : ['--headless=new']), `http://127.0.0.1:${appPort}/`,
  ], { stdio: 'ignore' });

  // Attaches the relay to a tab through the extension and connects Playwright to it.
  const attach = async tabId => {
    const r = relay.create(appPort);
    if (process.env.SMOKE_TRACE) trace(r);
    await page.call('attach', { tabId, relayUrl: r.extUrl });
    await r.waitExtension(15000);
    return r;
  };
  const formUrl = `http://127.0.0.1:${a.port}/`;
  try {
    const hello = await Promise.race([page.ready(), sleep(30000).then(() => null)]);
    assert.ok(hello, 'the extension did not connect to the app page (does this browser accept --load-extension?)');
    console.log('  extension', hello.version);

    const runs = Math.max(1, Number(process.env.SMOKE_RUNS) || 1);
    let lastTab = null;
    for (let n = 0; n < runs; n++) {
      // 1) fill through the relay
      const tab = await page.call('open', { url: formUrl });
      lastTab = tab.tabId;
      const r = await attach(tab.tabId);
      if (!n && process.env.SMOKE_IDLE) { console.log(`  idle ${process.env.SMOKE_IDLE} s`); await sleep(Number(process.env.SMOKE_IDLE) * 1000); }
      const calls = [];
      const answerFields = async (jobId, fields, opts) => {
        calls.push({ labels: fields.map(f => f.label), kinds: fields.map(f => f.kind) });
        return { answers: fields.filter(f => f.label in ANSWERS).map(f => ({ id: f.id, value: ANSWERS[f.label] })), left: [], total: fields.length, files: { resume } };
      };
      const onLog = m => console.log('  log:', m);
      let res;
      try {
        res = await engine.fillFormPw('job1', { onLog, useJobTab: false, cdpUrl: r.cdpUrl, answerFields, relay: true });
      } finally {
        if (!n) console.log('  relay browser commands:', [...new Set(r.log)].join(', '));
        r.close();
      }
      console.log('  result:', JSON.stringify(res), 'child sessions:', r.relay.children.size);
      assert.equal(res.submit, undefined, 'must not submit without submit=true');
      assert.equal(calls.length, 2, 'two steps expected');
      assert.deepEqual(calls[1].labels, ['Cover note'], 'step 2 must ask only about its new fields');
      assert.ok(calls[0].kinds.includes('combobox'), 'combobox not detected');
      assert.ok(calls[0].labels.includes('Email'), 'iframe field not found through the relay');
      assert.ok(r.relay.children.size >= 1, 'no child session for the cross-origin iframe');
      assert.equal(res.uploaded, 1, 'file not attached');
      assert.equal(res.filled, 5, 'filled count');

      // 2) attach again (fails while the first relay still holds the debugger) and read what is in the page.
      // The extension attaches only a tab it handed out, so ask for it as "fill the page I'm on" does.
      await sleep(300);
      assert.match(await page.call('attach', { tabId: tab.tabId, relayUrl: relay.create(appPort).extUrl }).catch(e => e.message),
        /Open the form from the app first/, 'a handed-out tab is attached once');
      assert.equal((await page.call('lastTab')).tabId, tab.tabId);
      const check = await attach(tab.tabId);
      const br = await pw.chromium.connectOverCDP(check.cdpUrl);
      try {
        const p = br.contexts().flatMap(c => c.pages())[0];
        const v = await p.evaluate(() => ({ first: fn.value, country: co.value, city: city.value, files: cv.files.length,
          fileName: cv.files[0] && cv.files[0].name, note: note.value, submitted: window.submitted, s2: !s2.hidden }));
        const email = await p.frames().find(f => f.url().includes('/frame')).evaluate(() => em.value);
        console.log('  page:', JSON.stringify({ ...v, email }));
        assert.deepEqual(v, { first: 'Alex', country: 'us', city: 'Berlin', files: 1, fileName: 'resume.pdf', note: 'Hello there', submitted: false, s2: true });
        assert.equal(email, 'alex@example.com');
      } finally {
        await br.close();
        check.close();
      }
    }

    // 3) the tab is closed while the relay runs: the session ends with a clear reason, the extension lets go
    assert.equal((await page.call('lastTab')).tabId, lastTab);
    const r2 = await attach(lastTab);
    const br2 = await pw.chromium.connectOverCDP(r2.cdpUrl);
    const pages = br2.contexts().flatMap(c => c.pages());
    assert.equal(pages.length, 1, 'relay must show one page');
    await pages[0].close().catch(() => {});
    for (let i = 0; i < 20 && !r2.closed; i++) await sleep(250);
    console.log('  closed tab:', r2.closeReason);
    assert.equal(r2.closeReason, 'The tab with the form was closed');
    await br2.close().catch(() => {});

    // 4) the debugger was let go of after 3): a new tab attaches fine; a web page can't use the relay
    const tab3 = await page.call('open', { url: formUrl });
    (await attach(tab3.tabId)).close();
    const r3 = relay.create(appPort);
    assert.equal(await page.call('ws', { url: r3.extUrl }), 'refused', 'a web page must not connect to the relay');
    // 5) a relay on another port, or a tab the extension never handed out, is refused
    const tab5 = await page.call('open', { url: formUrl });
    const other = r3.extUrl.replace(`:${appPort}/`, `:${appPort + 1}/`);
    assert.match(await page.call('attach', { tabId: tab5.tabId, relayUrl: other }).catch(e => e.message), /Bad relay address/);
    assert.match(await page.call('attach', { tabId: tab5.tabId + 100000, relayUrl: r3.extUrl }).catch(e => e.message), /Open the form from the app first/);
    r3.close();
    console.log('OK');
  } finally {
    page.stop();
    await sleep(300);
    // No debugging port to ask the browser to quit: end its whole process tree.
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill();
    a.s.close(); b.s.close(); app.close();
    await sleep(700);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

run().then(() => process.exit(0), e => { console.error('FAILED:', e); process.exit(1); });
