'use strict';
// Manual check of the Playwright form-filling engine in a real browser (no AI calls, no real sites):
// node test/apply-pw-smoke.js        (SMOKE_HEADED=1 shows the window)
// Serves a 2-step form (text, tel, select, radio, custom combobox, file, an email field in a cross-origin iframe),
// fills it with canned answers and checks the values, that step 2 got only its own fields, and that Submit stays
// untouched without `submit` and is pressed with it.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { findBrowser } = require('../lib/pdf');
const engine = require('../lib/apply-pw');

if (!engine.available()) {
  console.log('playwright-core is not installed (npm install): nothing to check');
  process.exit(0);
}
const pw = require('playwright-core');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const serve = (handler) => new Promise(resolve => {
  const s = http.createServer(handler).listen(0, () => resolve({ s, port: s.address().port }));
});

// One-page form: its "Continue" button may well be the final send, so it must stay untouched without submit.
const SINGLE = `<!doctype html><meta charset="utf-8"><title>Single</title>
<form onsubmit="return false"><label for="nm">Name</label> <input id="nm" name="name">
<button type="submit" onclick="window.continued = true">Continue</button></form>`;

// Recruitee-like: the form is in the DOM but hidden behind the "Apply" tab. Next to the tab sit things that must stay
// untouched: "Apply with LinkedIn" and a submit button inside a form.
const TABS = `<!doctype html><meta charset="utf-8"><title>Job</title>
<style>[hidden]{display:none!important}</style>
<form id="side" onsubmit="return false"><input type="hidden" name="job" value="1"><button type="submit" onclick="window.sentSide = true">Apply</button></form>
<button type="button" onclick="window.linkedin = true">Apply with LinkedIn</button>
<div role="tablist"><div role="tab" id="t1">Description</div><div role="tab" id="t2" onclick="document.getElementById('app').hidden = false">Apply</div></div>
<div id="app" hidden><form id="f" onsubmit="return false">
  <p><label for="nm">Full name</label> <input id="nm" name="candidate.name"></p>
  <p><label for="em">Email</label> <input id="em" name="candidate.email" type="email"></p>
  <p><label for="cv">Resume</label> <input id="cv" name="candidate.cv" type="file"></p>
  <button type="submit" onclick="window.sentForm = true">Send</button>
</form></div>`;

// Only a hidden file input and an "Apply" link to another site: nothing may be attached, the link must not be followed.
const AWAY = `<!doctype html><meta charset="utf-8"><title>Away</title>
<a href="https://www.linkedin.com/jobs/view/1" onclick="window.followed = true">Apply</a>
<div hidden><input type="file" name="cv"></div>`;

const FRAME = `<!doctype html><meta charset="utf-8"><body>
<label for="em">Email</label><input id="em" name="email" type="email" required></body>`;

const page = frameUrl => `<!doctype html><meta charset="utf-8"><title>Apply</title>
<style>body{font:14px sans-serif;margin:20px} [hidden]{display:none!important} #lb div{border:1px solid #ccc;padding:2px 6px;cursor:pointer}</style>
<form id="f" onsubmit="return false">
<p id="ind">Step 1 of 2</p>
<div id="s1">
  <p><label for="fn">First name</label> <input id="fn" name="first" required></p>
  <p><label for="ph">Phone</label> <input id="ph" name="phone" type="tel"></p>
  <p><label for="mb">Mobile</label> <input id="mb" name="mobile" type="tel" value="+49"></p>
  <p><label for="co">Country</label> <select id="co" name="country"><option value="">Select...</option><option value="us">United States</option><option value="de">Germany</option></select></p>
  <fieldset><legend>Willing to relocate?</legend>
    <label><input type="radio" name="reloc" value="yes"> Yes</label> <label><input type="radio" name="reloc" value="no"> No</label></fieldset>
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
  // Phone mask: reacts only to typing, keeps digits and a leading plus.
  for (const t of document.querySelectorAll('[type=tel]')) t.addEventListener('input', e => { e.target.value = e.target.value.replace(/(?!^\\+)\\D/g, ''); });
  document.getElementById('next').onclick = () => { document.getElementById('s1').hidden = true; document.getElementById('s2').hidden = false; document.getElementById('ind').textContent = 'Step 2 of 2'; };
  document.getElementById('send').onclick = () => { window.submitted = true; };
</script>`;

const ANSWERS = {
  'First name': 'Alex', Phone: '+15551234567', Mobile: '+55 11 91234-5678', Country: 'United States', 'Willing to relocate?': 'Yes',
  City: 'Berlin', Name: 'Alex', 'Full name': 'Alex', Resume: 'resume', Email: 'alex@example.com', 'Cover note': 'Hello there',
};

async function run() {
  const a = await serve((req, res) => { res.setHeader('content-type', 'text/html'); res.end(req.url === '/single' ? SINGLE : req.url === '/tabs' ? TABS : req.url === '/away' ? AWAY : page(`http://localhost:${b.port}/frame`)); });
  const b = await serve((req, res) => { res.setHeader('content-type', 'text/html'); res.end(FRAME); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-hunter-pw-'));
  const resume = path.join(dir, 'resume.pdf');
  fs.writeFileSync(resume, '%PDF-1.4 test');
  const port = await freePort();
  const cdpUrl = `http://127.0.0.1:${port}`;
  const url = `http://127.0.0.1:${a.port}/`;
  const child = spawn(findBrowser(), [
    `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(dir, 'profile')}`, '--no-first-run', '--no-default-browser-check',
    ...(process.env.SMOKE_HEADED ? [] : ['--headless=new']), url,
  ], { stdio: 'ignore' });
  const json = async (p, method = 'GET') => (await fetch(cdpUrl + p, { method })).json();
  const tabs = async () => (await json('/json/list')).filter(t => t.type === 'page' && t.url.startsWith(url));
  try {
    for (let i = 0; i < 60 && !(await tabs().catch(() => [])).length; i++) await sleep(250);
    const tab1 = (await tabs())[0];
    assert.ok(tab1, 'browser did not open the page');

    const calls = [];
    const answerFields = async (jobId, fields, opts) => {
      calls.push({ labels: fields.map(f => f.label), prefixes: Object.fromEntries(fields.filter(f => f.prefix).map(f => [f.label, f.prefix])), kinds: fields.map(f => f.kind), files: { ...opts.files }, submit: opts.submit });
      return {
        answers: fields.filter(f => f.label in ANSWERS).map(f => ({ id: f.id, value: ANSWERS[f.label] })),
        left: ['Salary expectations'], total: fields.length, files: { resume },
      };
    };
    const logs = [];
    const onLog = m => { logs.push(m); console.log('  log:', m); };

    // 1) without submit
    const r = await engine.fillFormPw('job1', { onLog, tabId: tab1.id, cdpUrl, answerFields });
    console.log('  result:', JSON.stringify(r));
    assert.equal(r.submit, undefined, 'must not submit without submit=true');
    assert.equal(calls.length, 2, 'two steps expected');
    assert.deepEqual(calls[1].labels, ['Cover note'], 'step 2 must ask only about its new fields');
    assert.equal(calls[1].files.resume, resume, 'files from step 1 must be reused');
    assert.ok(calls[0].kinds.includes('combobox'), 'combobox not detected');
    assert.equal(calls[0].prefixes.Mobile, '+49', 'a phone box holding only a country code must come with "prefix"');
    assert.ok(logs.some(l => /^Step 2: found 1 new fields/.test(l)), 'step log missing');
    assert.equal(r.uploaded, 1);
    assert.equal(r.filled, 9 - 1, 'filled count');
    assert.ok(r.left.includes('Salary expectations'));

    // The user's browser must still be there, and the values must be in the page.
    assert.ok((await json('/json/version')).Browser, 'browser was closed by close()');
    const browser = await pw.chromium.connectOverCDP(cdpUrl);
    const p = browser.contexts().flatMap(c => c.pages()).find(x => x.url() === url);
    const v = await p.evaluate(() => ({
      first: fn.value, phone: ph.value, mobile: mb.value, country: co.value, reloc: document.querySelector('[name=reloc]:checked')?.value,
      city: city.value, files: cv.files.length, note: note.value, submitted: window.submitted, s2: !s2.hidden,
    }));
    const email = await p.frames().find(f => f.url().includes('/frame')).evaluate(() => em.value);
    console.log('  page:', JSON.stringify({ ...v, email }));
    assert.deepEqual(v, { first: 'Alex', phone: '+15551234567', mobile: '+5511912345678', country: 'us', reloc: 'yes', city: 'Berlin', files: 1, note: 'Hello there', submitted: false, s2: true });
    assert.equal(email, 'alex@example.com');
    assert.equal(await p.evaluate(() => !!document.getElementById('jh-banner')), true, 'banner missing');
    await browser.close(); // disconnects only

    // 2) with submit: the last step is sent
    const tab2 = await json('/json/new?' + encodeURI(url), 'PUT');
    calls.length = 0;
    const r2 = await engine.fillFormPw('job2', { onLog, tabId: tab2.id, cdpUrl, answerFields, submit: true });
    console.log('  result:', JSON.stringify(r2));
    assert.ok(r2.submit && r2.submit.clicked, 'submit must be pressed with submit=true');
    assert.ok((await json('/json/version')).Browser, 'browser was closed by close()');
    const browser2 = await pw.chromium.connectOverCDP(cdpUrl);
    const sent = [];
    for (const x of browser2.contexts().flatMap(c => c.pages())) sent.push(await x.evaluate(() => window.submitted).catch(() => null));
    assert.ok(sent.filter(Boolean).length === 1, 'exactly one page should be submitted: ' + sent);
    await browser2.close();
    // 3) a one-page form with a lone "Continue" button: not pressed, without submit
    const tab3 = await json('/json/new?' + encodeURI(url + 'single'), 'PUT');
    calls.length = 0;
    await sleep(500);
    const r3 = await engine.fillFormPw('job3', { onLog, tabId: tab3.id, cdpUrl, answerFields });
    console.log('  result:', JSON.stringify(r3));
    assert.equal(calls.length, 1, 'a one-page form is a single step');
    assert.equal(r3.filled, 1);
    const browser3 = await pw.chromium.connectOverCDP(cdpUrl);
    const p3 = browser3.contexts().flatMap(c => c.pages()).find(x => x.url() === url + 'single');
    assert.deepEqual(await p3.evaluate(() => ({ name: nm.value, continued: !!window.continued })), { name: 'Alex', continued: false });
    await browser3.close();
    // 4) the form is hidden behind the "Apply" tab: open it, fill it, press nothing else
    const tab4 = await json('/json/new?' + encodeURI(url + 'tabs'), 'PUT');
    calls.length = 0;
    logs.length = 0;
    await sleep(500);
    const r4 = await engine.fillFormPw('job4', { onLog, tabId: tab4.id, cdpUrl, answerFields });
    console.log('  result:', JSON.stringify(r4));
    assert.equal(calls.length, 1);
    assert.ok(calls[0].labels.includes('Full name') && calls[0].labels.includes('Email'), 'the hidden form fields were not collected: ' + calls[0].labels);
    assert.ok(logs.includes('Opened the application form'), 'open log missing');
    assert.equal(r4.filled, 2);
    assert.equal(r4.uploaded, 1);
    const browser4 = await pw.chromium.connectOverCDP(cdpUrl);
    const p4 = browser4.contexts().flatMap(c => c.pages()).find(x => x.url() === url + 'tabs');
    assert.deepEqual(await p4.evaluate(() => ({ name: nm.value, email: em.value, files: cv.files.length, open: !app.hidden,
      linkedin: !!window.linkedin, sentSide: !!window.sentSide, sentForm: !!window.sentForm })),
    { name: 'Alex', email: 'alex@example.com', files: 1, open: true, linkedin: false, sentSide: false, sentForm: false });
    await browser4.close();

    // 5) only a hidden file input and an Apply link to another site: nothing is attached, the link is not followed
    const tab5 = await json('/json/new?' + encodeURI(url + 'away'), 'PUT');
    calls.length = 0;
    await sleep(500);
    const r5 = await engine.fillFormPw('job5', { onLog, tabId: tab5.id, cdpUrl, answerFields });
    console.log('  result:', JSON.stringify(r5));
    assert.equal(calls.length, 0, 'the AI must not be asked about a form nobody can see');
    assert.deepEqual(r5, { filled: 0, uploaded: 0, total: 0, left: ['The Apply button leads to linkedin.com; open it and press Fill again'] });
    const browser5 = await pw.chromium.connectOverCDP(cdpUrl);
    const p5 = browser5.contexts().flatMap(c => c.pages()).find(x => x.url() === url + 'away');
    assert.ok(p5, 'the page must stay where it was');
    assert.equal(await p5.evaluate(() => !!window.followed), false);
    await browser5.close();
    console.log('OK');
  } finally {
    try {
      const br = await pw.chromium.connectOverCDP(cdpUrl);
      await (await br.newBrowserCDPSession()).send('Browser.close').catch(() => {});
    } catch (_) { /* already closed */ }
    await sleep(500);
    child.kill();
    a.s.close(); b.s.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}

run().then(() => process.exit(0), e => { console.error('FAILED:', e); process.exit(1); });
