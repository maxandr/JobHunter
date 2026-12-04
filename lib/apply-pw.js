// Optional form-filling engine on playwright-core (installed by `npm install`). It drives the same browser window as
// lib/apply.js but understands what the built-in DevTools code cannot: custom dropdowns, forms inside cross-origin
// iframes and multi-step forms (Workday and the like). Without the package lib/apply.js works on its own.
'use strict';

let pw = null;
// Lazy: the package can appear while the app runs (installed from the Setup tab), so a miss is retried on the next call.
function load() {
  if (!pw) { try { pw = require('playwright-core'); } catch (_) { pw = null; } }
  return pw;
}

// Same page scripts the browser extension uses.
const { collectFields, fillFields, submitForm, submitCheck } = require('../extension/form-scripts');

const available = () => !!load();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();

const MAX_STEPS = 6;
const T = 5000; // one action on one field; a stuck field must not hold up the rest

// 'playwright' when the package is there and the user did not pin the built-in engine.
function pickEngine(config, isAvailable = available()) {
  return isAvailable && (config || {}).applyEngine !== 'cdp' ? 'playwright' : 'cdp';
}

// Index of the option that best matches value (exact, then starts with, then contains), or -1.
function pickOption(options, value) {
  const v = norm(value);
  const o = options.map(norm);
  let i = v ? o.indexOf(v) : -1;
  if (i < 0 && v.length > 1) i = o.findIndex(x => x.startsWith(v));
  if (i < 0 && v.length > 1) i = o.findIndex(x => x.includes(v));
  return i;
}

// Same rule as fillFields for a native <select>: text, then value, then text containing the answer.
function pickSelectOption(options, value) {
  const v = norm(value);
  let i = options.findIndex(o => norm(o.text) === v);
  if (i < 0) i = options.findIndex(o => norm(o.value) === v);
  if (i < 0 && v.length > 1) i = options.findIndex(o => norm(o.text).includes(v));
  return i;
}

// A button that moves to the next step of a form, never the one that sends the application.
function isNextButton(text) {
  const t = norm(text);
  // "Continue with Google", "Continue as guest" and the like are sign-in buttons, not steps.
  const bad = /submit|send|apply|отправ|подать|linkedin|indeed|google|apple|facebook|github|sign in|sign up|log in|\bwith\b|as guest|войти|через|регистр/i;
  return /^(next|continue|save (and|&) continue|proceed|далее|продолжить|следующ)/i.test(t) && !bad.test(t);
}

// Does the page look like a multi-step form? snapshot comes from stepSnapshot(). A lone "Continue" button on a
// one-page form may be the final send, so without such a sign Next is never pressed.
function hasStepIndicator(s) {
  s = s || {};
  return /step\s*\d+\s*(of|\/)\s*\d+|шаг\s*\d+/i.test(s.text || '') || s.current > 0 || s.progressbars > 0 || s.stepItems >= 2;
}

// ---------- page scripts (run inside the page, must be self-contained) ----------
// Fields of the earlier steps stay in the page: remember them, so the next step only asks about new ones.
function markSeen() {
  document.querySelectorAll('[data-jh-id]').forEach(e => { e.dataset.jhSeen = '1'; });
}
function onlyUnseen(ids) {
  return ids.filter(id => { const e = document.querySelector(`[data-jh-id="${id}"]`); return e && !e.dataset.jhSeen; });
}
function markEl(el) {
  const t = /^(radio|checkbox)$/.test(el.type) ? el.labels && el.labels[0] || el : el.type === 'file' ? el.labels && el.labels[0] || el.parentElement || el : el;
  t.style.outline = '2px solid #e0a020';
  t.style.outlineOffset = '1px';
}
// What tells a multi-step form: "Step 2 of 5" text, aria-current=step, a progress bar, a list of steps.
function stepSnapshot() {
  let stepItems = 0;
  for (const el of document.querySelectorAll('[class*=step i], [class*=progress i], [id*=step i], [id*=progress i], [data-automation-id*=step i], [data-automation-id*=progress i], [data-testid*=step i]')) {
    stepItems = Math.max(stepItems, el.children.length);
  }
  return {
    text: (document.body ? document.body.innerText : '').slice(0, 30000),
    current: document.querySelectorAll('[aria-current=step]').length,
    progressbars: document.querySelectorAll('[role=progressbar]').length,
    stepItems,
  };
}
// Visible, enabled buttons around the filled fields, each tagged so it can be clicked from outside.
function tagButtons(prefix) {
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
  const shown = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
  document.querySelectorAll('[data-jh-btn]').forEach(b => b.removeAttribute('data-jh-btn'));
  const roots = [...new Set([...document.querySelectorAll('[data-jh-id]')].filter(shown).map(e => e.closest('form') || document))];
  if (!roots.length) return [];
  return [...document.querySelectorAll('button, input[type=submit], input[type=button], [role=button]')]
    .filter(b => !b.disabled && b.getAttribute('aria-disabled') !== 'true' && shown(b) && roots.some(r => r === document || r.contains(b)))
    .map((b, i) => {
      b.setAttribute('data-jh-btn', prefix + '-' + i);
      return { id: prefix + '-' + i, text: clean(b.innerText || b.value || b.getAttribute('aria-label')) };
    });
}
// Did the picked suggestion land in the widget (custom comboboxes keep the chosen text outside the input)?
function showsText(el, text) {
  let p = el, s = '';
  for (let i = 0; i < 3 && p.parentElement; i++) { p = p.parentElement; s += ' ' + p.innerText; }
  return s.replace(/\s+/g, ' ').toLowerCase().includes(String(text).replace(/\s+/g, ' ').trim().toLowerCase());
}

// ---------- the page ----------
const internal = /^(devtools|edge|chrome|brave|opera|vivaldi|browser|about):/i;

// The tab by its DevTools target id (what lib/apply.js remembers per job); otherwise the page you looked at last.
async function findPage(browser, tabId) {
  const pages = browser.contexts().flatMap(c => c.pages()).filter(p => !internal.test(p.url()));
  if (tabId) {
    for (const page of pages) {
      try {
        const s = await page.context().newCDPSession(page);
        const { targetInfo } = await s.send('Target.getTargetInfo');
        await s.detach().catch(() => {});
        if (targetInfo.targetId === tabId) return page;
      } catch (_) { /* page closed meanwhile */ }
    }
  }
  const visible = [];
  for (const page of pages) {
    if (await page.evaluate(() => document.visibilityState).catch(() => '') === 'visible') visible.push(page);
  }
  return visible[visible.length - 1] || pages[pages.length - 1] || null;
}

const frames = page => page.frames().filter(f => !f.isDetached());

async function waitForForm(page) {
  await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
  for (let i = 0; i < 20; i++) {
    let count = 0;
    for (const f of frames(page)) count += await f.evaluate(() => document.querySelectorAll('input,textarea,select').length).catch(() => 0);
    if (count > 0 || i >= 6) return; // the form may load late or sit in an iframe
    await sleep(500);
  }
}

// Fields of every frame of the page, each with the frame it lives in. From the second step on, `fresh` = fields not
// seen on earlier steps; `all` = everything visible now (tells "the same fields are still there" from "the page moved on").
async function collect(page, step) {
  const all = [];
  const fresh = [];
  for (const [i, frame] of frames(page).entries()) {
    try {
      const fields = await frame.evaluate(collectFields, `s${step}f${i}`);
      const keep = step ? new Set(await frame.evaluate(onlyUnseen, fields.map(f => f.id))) : null;
      for (const field of fields) {
        all.push({ field, frame });
        if (!keep || keep.has(field.id)) fresh.push({ field, frame });
      }
    } catch (_) { /* frame navigated away or is not scriptable */ }
  }
  return { all, fresh };
}

// ---------- filling ----------
const pick = (frame, id) => frame.locator(`[data-jh-id="${id}"]`);

// Radio/checkbox: tick the wanted options, never untick. Custom-styled inputs may hide the real element, so fall back.
async function tick(loc) {
  for (const how of [() => loc.check({ timeout: T }), () => loc.check({ timeout: T, force: true }), () => loc.evaluate(e => e.click())]) {
    try { await how(); } catch (_) { /* try the next way */ }
    if (await loc.isChecked().catch(() => false)) return true;
  }
  return false;
}

// Suggestions of this very field first (the list its aria-controls/aria-owns points to), any visible ones in the frame
// only as a fallback. Never Enter: inside a <form> it can send the application.
async function fillCombobox(frame, loc, value) {
  if (await loc.inputValue({ timeout: T })) return 'skipped';
  const ids = await loc.evaluate(el => (el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || '').split(/\s+/).filter(Boolean)).catch(() => []);
  await loc.click({ timeout: T });
  await loc.pressSequentially(value, { delay: 30 });
  const lists = [];
  if (ids.length) lists.push(frame.locator(ids.map(id => `[id="${id}"] [role="option"]:visible, [id="${id}"][role="option"]:visible`).join(', ')));
  lists.push(frame.locator('[role="option"]:visible'));
  let list = null, texts = [];
  for (const [n, l] of lists.entries()) {
    try {
      await l.first().waitFor({ state: 'visible', timeout: n < lists.length - 1 ? 3000 : ids.length ? 800 : 3000 });
      await sleep(350); // suggestions that load while typing replace the first ones
      texts = (await l.allInnerTexts()).map(t => t.replace(/\s+/g, ' ').trim());
      list = l;
      break;
    } catch (_) { /* no suggestions here */ }
  }
  const i = pickOption(texts, value);
  if (i < 0) {
    await loc.blur().catch(() => {});
    return 'failed';
  }
  await list.nth(i).click({ timeout: T });
  const ok = await loc.inputValue().then(Boolean, () => false) || await loc.evaluate(showsText, texts[i]).catch(() => false);
  return ok ? 'filled' : 'failed';
}

// Fills one field. Returns 'filled', 'uploaded', 'skipped' (already has a value / nothing to do) or 'failed'.
async function fillOne(frame, field, value, files) {
  const loc = pick(frame, field.id).first();
  const mark = () => loc.evaluate(markEl).catch(() => {});
  if (field.kind === 'file') {
    if (!files[value]) return 'skipped';
    await loc.setInputFiles(files[value], { timeout: T });
    await mark();
    return 'uploaded';
  }
  if (field.kind === 'select') {
    const opts = await loc.evaluate(el => [...el.options].map(o => ({ text: o.text, value: o.value })), undefined, { timeout: T });
    const i = pickSelectOption(opts, value);
    if (i < 0) return 'failed';
    await loc.selectOption({ index: i }, { timeout: T }).catch(() => loc.selectOption({ index: i }, { timeout: T, force: true }));
    await mark();
    return 'filled';
  }
  if (field.kind === 'radio' || field.kind === 'checkbox') {
    const all = pick(frame, field.id);
    const wanted = String(value).split('\n').map(norm).filter(Boolean);
    const single = field.kind === 'checkbox' && await all.count() === 1;
    let hit = false;
    for (let i = 0, n = await all.count(); i < n; i++) {
      const el = all.nth(i);
      const on = single ? ['true', 'yes'].includes(wanted[0]) : wanted.includes(norm(await el.getAttribute('data-jh-opt')));
      if (!on) continue;
      if (!await el.isChecked() && !await tick(el)) continue;
      await el.evaluate(markEl).catch(() => {});
      hit = true;
    }
    return hit ? 'filled' : 'failed';
  }
  if (field.kind === 'combobox') {
    const r = await fillCombobox(frame, loc, String(value));
    if (r === 'filled') await mark();
    return r;
  }
  // text / textarea
  if (await loc.inputValue({ timeout: T })) return 'skipped'; // never overwrite what is already there
  const text = String(value);
  // Masked or validated inputs (phone numbers) only react to real key presses.
  const keys = () => loc.pressSequentially(text, { delay: text.length > 200 ? 0 : 20, timeout: 60000 });
  if (field.type === 'tel') await keys();
  else {
    await loc.fill(text, { timeout: T });
    if (!await loc.inputValue()) await keys();
  }
  await loc.blur().catch(() => {});
  await mark();
  return await loc.inputValue() ? 'filled' : 'failed';
}

// ---------- sending ----------
// "Try to auto apply": presses Send in the frame with the filled form, then checks the page a few seconds later.
async function pressSend(page, onLog) {
  const clicks = [];
  for (const frame of frames(page)) {
    const r = await frame.evaluate(submitForm).catch(() => null);
    if (r && !r.skip) clicks.push(r);
    if (r && r.clicked) break;
  }
  const hit = clicks.find(r => r.clicked);
  if (!hit) {
    return { clicked: false, invalid: clicks.flatMap(r => r.invalid || []),
      reason: (clicks.find(r => r.reason) || {}).reason || (clicks.length ? '' : 'The filled form is gone from the page.') };
  }
  onLog(`Pressed "${hit.button}"`);
  await sleep(4000);
  await waitForForm(page);
  const checks = [];
  for (const frame of frames(page)) {
    const r = await frame.evaluate(submitCheck).catch(() => null);
    if (r) checks.push(r);
  }
  return { ...hit, check: { success: checks.some(c => c.success), stillForm: checks.some(c => c.stillForm), errors: checks.flatMap(c => c.errors) } };
}

// The button that goes to the next step, in the frames of the current fields, or null on the last step
// (also when the page shows no sign of several steps).
async function findNext(page, step, fields) {
  let multi = false;
  for (const frame of frames(page)) multi = multi || hasStepIndicator(await frame.evaluate(stepSnapshot).catch(() => null));
  if (!multi) return null;
  for (const frame of [...new Set(fields.map(f => f.frame))]) {
    try {
      const btns = await frame.evaluate(tagButtons, 'n' + step);
      const b = btns.find(x => isNextButton(x.text));
      if (b) return { frame, id: b.id, text: b.text };
    } catch (_) { /* frame gone */ }
  }
  return null;
}

async function clickNext(page, next) {
  const loc = next.frame.locator(`[data-jh-btn="${next.id}"]`).first();
  try { await loc.click({ timeout: T }); } catch (_) { await loc.evaluate(e => e.click()); }
  await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
}

// After "Next": wait for the new step's fields. { fresh } found them; { stuck } the same fields are still on the
// page (the step did not accept the answers); neither: the page has no fields (a review page, or still loading).
async function waitForStep(page, step) {
  const t0 = Date.now();
  let last = { all: [], fresh: [] };
  while (Date.now() - t0 < 10000) {
    await sleep(500);
    last = await collect(page, step);
    if (last.fresh.length) return { fresh: last.fresh };
    const waited = Date.now() - t0;
    if (last.all.length && waited >= 3000) return { stuck: true };
    if (!last.all.length && waited >= 4000) break;
  }
  return { stuck: last.all.length > 0 };
}

/**
 * Fills the application form through Playwright. Same job and result as apply.fillForm:
 * { filled, uploaded, total, left, submit? }. answerFields is apply.answerFields (asks the AI what to put in the fields).
 * Works on the tab opened for the job (tabId); steps through multi-step forms, but presses the final button only with submit.
 */
async function fillFormPw(jobId, { onLog = () => {}, cvHtml = '', useJobTab = true, submit = false, tabId = '', cdpUrl, answerFields } = {}) {
  if (!load()) throw new Error('Playwright is not installed');
  const browser = await pw.chromium.connectOverCDP(cdpUrl, { timeout: 15000 });
  try {
    const page = await findPage(browser, useJobTab ? tabId : '');
    if (!page) throw new Error('No open page in the form-filling browser');
    page.setDefaultTimeout(T);
    onLog('Page: ' + page.url());

    await waitForForm(page);
    let files = {}; // PDFs made on the first step are reused on the later ones
    const left = [];
    let filled = 0, uploaded = 0, total = 0, atEnd = false;
    let { fresh: fields } = await collect(page, 0);

    for (let step = 0; ; step++) {
      total += fields.length;
      // Fields that already have a value are not worth asking about on later steps.
      const ask = step ? fields.filter(f => !f.field.current) : fields;
      if (step) onLog(`Step ${step + 1}: found ${fields.length} new fields`);
      if (ask.length || !step) {
        const r = await answerFields(jobId, ask.map(f => f.field), { onLog, cvHtml, submit, files });
        files = { ...files, ...r.files };
        left.push(...r.left);
        const byId = new Map(ask.map(f => [f.field.id, f]));
        for (const a of r.answers) {
          const f = byId.get(a.id);
          if (!f || a.value == null || a.value === '') continue;
          let res = 'failed', why = '';
          try { res = await fillOne(f.frame, f.field, a.value, files); } catch (e) { why = ': ' + String(e.message).split('\n')[0]; }
          if (res === 'filled') filled++;
          else if (res === 'uploaded') uploaded++;
          else if (res === 'failed') { left.push('Could not fill: ' + (f.field.label || f.field.name || f.field.id).slice(0, 80)); if (why) onLog('Field skipped' + why); }
        }
      }
      const next = await findNext(page, step, fields);
      if (!next) { atEnd = true; break; }
      if (step + 1 >= MAX_STEPS) { onLog(`Stopped after ${MAX_STEPS} steps`); break; }
      onLog(`Step ${step + 1}: pressing "${next.text}"`);
      for (const f of frames(page)) await f.evaluate(markSeen).catch(() => {});
      try { await clickNext(page, next); } catch (_) { onLog(`Could not press "${next.text}"`); break; }
      const r = await waitForStep(page, step + 1);
      if (r.stuck) { onLog(`"${next.text}" did not open a new step, the page probably wants more answers`); break; }
      if (!r.fresh) { atEnd = true; break; }
      fields = r.fresh;
    }

    await page.bringToFront().catch(() => {});
    // The banner goes last: at the bottom right it would cover the Next buttons.
    await page.mainFrame().evaluate(`(${fillFields})([], true)`).catch(() => {}); // evaluate() takes one argument, so the call is spelled out
    onLog(`Filled ${filled} fields, attached ${uploaded} file(s)`);
    const out = { filled, uploaded, total, left: [...new Set(left)] };
    // Only the last step of the form may be sent; if the steps stopped early, you finish it yourself.
    if (submit && filled && atEnd) out.submit = await pressSend(page, onLog);
    return out;
  } finally {
    // For a browser attached over CDP this only disconnects; your window stays open.
    await browser.close().catch(() => {});
  }
}

module.exports = { available, pickEngine, fillFormPw, pickOption, pickSelectOption, isNextButton, hasStepIndicator };
