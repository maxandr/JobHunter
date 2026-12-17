// Optional form-filling engine on playwright-core (installed by `npm install`). It drives the same browser window as
// lib/apply.js but understands what the built-in DevTools code cannot: custom dropdowns, forms inside cross-origin
// iframes and multi-step forms (Workday and the like). Without the package lib/apply.js works on its own.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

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

// ---------- opening a hidden application form ----------
// Many ATS (Recruitee, Personio, Teamtailor, Workable, Lever, Ashby...) keep the form in the DOM behind an "Apply" tab or
// button. Only clicks that cannot send anything are allowed, and the target must stay on the same site or a known ATS.
const OPEN_FORM = /^(apply( now| (for|to) (this |the )?(job|position|role|vacancy))?|application|i'?m interested|bewerben|jetzt bewerben|откликнуться|подать заявку)$/i;
const OPEN_FORM_BAD = /\bwith\b|linkedin|indeed|google|xing|\bseek\b|sign in|log in|apply later|\bsave\b|submit|send/i;

// Can this element be clicked to reveal the form without risking to send it? Input comes from scanOpeners().
function isOpenFormCandidate({ text, tag, type, role, inForm, formHasInputs, href } = {}) {
  // Edge punctuation and arrows ("Apply ->") are dropped before matching.
  const t = norm(String(text || '').replace(/[’‘]/g, "'")).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}']+$/gu, '');
  if (!t || t.length > 40 || OPEN_FORM_BAD.test(t) || !OPEN_FORM.test(t)) return false;
  tag = String(tag || '').toLowerCase();
  type = String(type || '').toLowerCase();
  role = String(role || '').toLowerCase();
  if (role !== 'tab' && tag !== 'a' && tag !== 'button') return false;
  if (type === 'submit' || type === 'reset') return false;
  if (href && !/^(https?:|#)/i.test(href)) return false; // mailto:, tel:, javascript:
  // A <button> without type inside a form is a submit button; harmless only while the form has no inputs.
  if (tag === 'button' && inForm && type !== 'button' && formHasInputs !== false) return false;
  return true;
}

const ATS_HOST = /(^|\.)(recruitee\.com|personio\.(de|com)|teamtailor\.com|workable\.com|smartrecruiters\.com|lever\.co|ashbyhq\.com|greenhouse\.io|myworkdayjobs\.com|bamboohr\.com|breezy\.hr|jobvite\.com|icims\.com|join\.com|comeet\.com|pinpointhq\.com|rippling\.com|recruiterbox\.com|applytojob\.com)$/i;
const hostOf = u => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch (_) { return ''; } };
// Google Forms: companies without an ATS often take applications there (forms.gle is its short link).
const isGoogleForm = u => { try { const x = new URL(u); return /^forms\.gle$/i.test(x.hostname) || /^docs\.google\.com$/i.test(x.hostname) && /^\/forms\//.test(x.pathname); } catch (_) { return false; } };
// example.co.uk keeps three labels, example.com two.
const siteOf = h => {
  const l = h.split('.');
  return l.length > 2 && /^(co|com|org|net|gov|ac)$/.test(l[l.length - 2]) && l[l.length - 1].length === 2 ? l.slice(-3).join('.') : l.slice(-2).join('.');
};

// Is host the employer's own site? A job board's Apply often leads there (WorkinGames → acmegamedesign.com/careers/).
const compact = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');
function employerSite(host, company) {
  const name = compact(String(company || '').replace(/\b(inc|llc|ltd|limited|gmbh|corp|corporation|plc|oy|ab)\b\.?/gi, ''));
  const label = compact(siteOf(host).split('.')[0]);
  if (name.length < 3 || label.length < 3) return false;
  return label === name || Math.min(label.length, name.length) >= 5 && (label.includes(name) || name.includes(label));
}

// Host a link leads to when that is neither the same site (as any of baseUrls), the employer's site nor a known ATS;
// '' when it is fine to follow.
function foreignHost(href, baseUrls, company = '') {
  if (!/^https?:/i.test(href || '')) return '';
  const h = hostOf(href);
  if (!h || ATS_HOST.test(h) || isGoogleForm(href) || employerSite(h, company)) return '';
  return (baseUrls || []).some(b => { const bh = hostOf(b); return bh && siteOf(bh) === siteOf(h); }) ? '' : h;
}

// From the scanned elements (the caller adds frameUrl) the one to click: { item } (tabs first, then links, then
// buttons), { away: host } when only links to other sites are left, or null. job ({ company, title }) lets a job
// board's link to the employer's site through and picks among hidden links.
function pickOpener(items, pageUrl, job = {}) {
  let best = null, away = '';
  const hidden = [];
  for (const item of items) {
    if (!isOpenFormCandidate(item)) continue;
    const host = foreignHost(item.href, [pageUrl, item.frameUrl], job.company);
    if (item.hidden) { if (!host) hidden.push(item); continue; }
    if (host) { away = away || host; continue; }
    const rank = item.role === 'tab' ? 0 : item.tag === 'a' && item.href ? 1 : 2;
    if (!best || rank < best.rank) best = { item, rank };
  }
  if (best) return { item: best.item };
  // A careers page that lists many jobs keeps each Apply in the job's closed card or dialog (Acme Game Design). Such a
  // link is followed when every hidden Apply leads to the same place, or when only one sits next to this job's title.
  const one = list => new Set(list.map(i => i.href.split('#')[0])).size === 1 ? list[0] : null;
  const title = norm(job.title);
  const pick = hidden.length && (one(hidden) || title && one(hidden.filter(i => norm(i.context).includes(title))));
  if (pick) return { item: pick };
  return away ? { away } : null;
}

// Company and title of the job, to tell its own Apply link; {} when the job store is not at hand.
function jobOf(jobId) {
  try { return require('./store').jobs().find(j => j.id === jobId) || {}; } catch (_) { return {}; }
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
// Visible links, buttons and tabs with a short text; isOpenFormCandidate decides which of them may be clicked.
// Hidden Apply links come too (hidden: true), with the text of the job block around them (context).
function scanOpeners() {
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
  const shown = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
  const typed = i => !['hidden', 'submit', 'button', 'image', 'reset'].includes((i.type || '').toLowerCase());
  const out = [];
  [...document.querySelectorAll('a, button, [role=tab]')].forEach((el, i) => {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return;
    if (!shown(el)) {
      const text = clean(el.textContent);
      if (el.tagName !== 'A' || !/^https?:/i.test(el.href || '') || !text || text.length > 40 || !/apply|application|bewerb|отклик|заявк/i.test(text)) return;
      // The widest block around the link that holds no other link with the same text: the job's card or dialog.
      let context = '';
      for (let p = el.parentElement, d = 0; p && d < 10; p = p.parentElement, d++) {
        if ([...p.querySelectorAll('a')].filter(a => clean(a.textContent) === text).length > 1) break;
        context = p.textContent;
      }
      out.push({ i, text, tag: 'a', role: el.getAttribute('role') || '', type: '', href: el.href, hidden: true, context: clean(context).slice(0, 3000) });
      return;
    }
    const text = clean(el.innerText || el.getAttribute('aria-label'));
    if (!text || text.length > 60) return;
    const form = el.closest('form');
    out.push({
      i, text, tag: el.tagName.toLowerCase(), role: el.getAttribute('role') || '', type: el.tagName === 'BUTTON' ? el.getAttribute('type') || '' : '',
      inForm: !!form, formHasInputs: !!form && [...form.querySelectorAll('input, textarea, select')].some(typed),
      href: el.tagName === 'A' && typeof el.href === 'string' ? el.href : '',
    });
  });
  return out;
}
// Marks the element scanOpeners listed under index i (same order) so that Playwright can click it.
function tagOpener(i) {
  document.querySelectorAll('[data-jh-open]').forEach(e => e.removeAttribute('data-jh-open'));
  const el = document.querySelectorAll('a, button, [role=tab]')[i];
  if (!el) return false;
  el.setAttribute('data-jh-open', '1');
  return true;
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

const nonFile = fields => fields.filter(f => f.field.kind !== 'file').length;

// Opens the application form hidden behind an "Apply" tab/button/link: one click at most. Returns { fields } with the
// new fields when the form appeared, otherwise { left } with what to tell the user.
async function openApplicationForm(page, onLog, visibleBefore, hops = 0, job = {}) {
  const failed = { left: 'Could not open the application form; open it and press Fill again' };
  const items = [];
  for (const [fi, frame] of frames(page).entries()) {
    try { for (const it of await frame.evaluate(scanOpeners)) items.push({ ...it, fi, frameUrl: frame.url() }); } catch (_) { /* frame gone */ }
  }
  const chosen = pickOpener(items, page.url(), job);
  if (!chosen) return { left: 'Could not find the application form on the page; open it and press Fill again' };
  if (chosen.away) return { away: true, left: `The Apply button leads to ${chosen.away}; open it and press Fill again` };
  const { item } = chosen;
  onLog(`Opening the application form: "${item.text}"`);
  // A link to another page is opened in this tab: with target=_blank a click would put the form in a new tab,
  // where filling never looks (and the relay shows Playwright only this one).
  const sameDoc = u => String(u).split('#')[0] === page.url().split('#')[0];
  // A hidden link (in a closed job card) cannot be clicked: its address is opened instead.
  if (item.tag === 'a' && /^https?:/i.test(item.href) && !sameDoc(item.href) && (item.fi === 0 || item.hidden)) return goToForm(page, item.href, onLog, failed, hops, job);
  // A button may open the form in a new tab (LinkedIn's "Apply" for a job on the company site): that tab's address is
  // opened here instead, for the same reason as above.
  let popup = null;
  const onPopup = p => { popup = popup || p; };
  page.context().on('page', onPopup);
  try {
    const frame = frames(page)[item.fi];
    if (!await frame.evaluate(tagOpener, item.i)) return failed;
    const loc = frame.locator('[data-jh-open="1"]').first();
    try { await loc.click({ timeout: T }); } catch (_) { await loc.evaluate(e => e.click()); }
    const t0 = Date.now();
    while (Date.now() - t0 < 5000) {
      await sleep(500);
      if (popup) {
        // The new tab starts at about:blank, and job boards send it through their own redirect first.
        for (let i = 0; i < 20 && !/^https?:/i.test(popup.url()); i++) await sleep(250);
        await popup.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        const url = popup.url();
        await popup.close().catch(() => {});
        if (!/^https?:/i.test(url)) return failed;
        onLog('The Apply button opened a new tab; opening it here');
        return goToForm(page, url, onLog, failed, hops, job);
      }
      const c = await collect(page, 0);
      if (nonFile(c.fresh) > visibleBefore) { onLog('Opened the application form'); return { fields: c.fresh }; }
    }
  } catch (_) {
    return failed;
  } finally {
    page.context().off('page', onPopup);
  }
  // Job boards answer a guest's Apply with a sign-in window (LinkedIn: "Join or sign in to find your next job").
  if (await page.evaluate(signInShown).catch(() => false)) {
    return { left: `${hostOf(page.url()) || 'The site'} wants you signed in before you apply: sign in in this browser window (the login is kept) and press Fill again` };
  }
  return { left: 'The application form did not open; open it and press Fill again' };
}

// A visible dialog asking to sign in or join (page script).
function signInShown() {
  return [...document.querySelectorAll('[role=dialog], [aria-modal=true], dialog[open]')]
    .some(d => d.getBoundingClientRect().width > 0 && /\b(sign in|log in|join now|join to apply)\b|войдите|войти/i.test(d.innerText || ''));
}

// Opens url in this tab and looks for the application form there.
async function goToForm(page, url, onLog, failed, hops, job = {}) {
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  } catch (_) { return failed; }
  onLog('Page: ' + page.url());
  await waitForForm(page);
  const c = await collect(page, 0);
  // A job board's Apply may land on the employer's posting page, where the form sits behind one more "Apply" /
  // "Application" (Workable after LinkedIn). A lone field there (cookie banner, language picker) is not the form.
  if (nonFile(c.fresh) < 2 && !isGoogleForm(page.url()) && hops < 1) {
    const here = page.url();
    const r = await openApplicationForm(page, onLog, nonFile(c.fresh), hops + 1, job);
    if (r.fields || page.url() !== here) return r;  // moved on: the fields found before are gone
  }
  if (nonFile(c.fresh)) {
    onLog('Opened the application form');
    // Google Forms takes files only through its own Drive picker, which cannot be filled from outside.
    const addFile = isGoogleForm(page.url()) && await page.evaluate(() => /\bAdd file\b/i.test(document.body.innerText)).catch(() => false);
    return { fields: c.fresh, note: addFile ? 'Attach your CV / cover letter yourself with the form\'s "Add file" button' : '' };
  }
  // Google Forms shows a sign-in page instead of the form when it collects files or e-mails.
  if (/accounts\.google\.com/i.test(page.url()) || isGoogleForm(page.url())) return { left: 'The Google Form wants you signed in to Google: sign in in this tab and press Fill again' };
  return { left: 'Opened the application page, but found no form fields there; press Fill again once the form shows' };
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

// Phone widgets (react-phone-number-input) fill the box with the country code ("+49") and switch the country when a
// number with another code is typed. Such a code is not an answer, so it may be typed over.
const digitsOf = s => String(s || '').replace(/\D/g, '');
function isPhonePrefix(current, prefix) {
  const p = digitsOf(prefix);
  return !!p && /^\+?\d{1,4}$/.test(String(current).replace(/\s+/g, '')) && digitsOf(current) === p;
}
// The number without its country code when it starts with the prefix's code; otherwise null.
function nationalPart(text, prefix) {
  const p = digitsOf(prefix), t = String(text).trim();
  if (!p || !t.startsWith('+') || !digitsOf(t).startsWith(p)) return null;
  const rest = t.slice(1).replace(/^\D*/, '').slice(p.length).trim();
  return digitsOf(rest) ? rest : null;
}

async function fillPhoneOverCode(loc, text, prefix, before, mark) {
  const typed = async s => {
    await loc.click({ timeout: T });
    await loc.selectText({ timeout: T }); // typing replaces the code instead of landing after it
    await loc.pressSequentially(s, { delay: 20, timeout: 60000 });
    await loc.blur().catch(() => {});
    const got = digitsOf(await loc.inputValue());
    return got.length > 0 && got.endsWith(digitsOf(s));
  };
  let ok = await typed(text);
  const rest = nationalPart(text, prefix);
  if (!ok && rest) ok = await typed(rest); // the widget mangled the full number: the country is already right
  if (!ok) {
    await loc.fill(before, { timeout: T }).catch(() => {}); // leave the field as the site had it
    return 'failed';
  }
  await mark();
  return 'filled';
}

// Fills one field. Returns 'filled', 'uploaded', 'skipped' (already has a value / nothing to do) or 'failed'.
// bytes: send file contents rather than paths. Through the extension (relay) the browser takes paths only while
// the extension may read local files, so the contents go in from the page instead.
async function fillOne(frame, field, value, files, bytes = false) {
  const loc = pick(frame, field.id).first();
  const mark = () => loc.evaluate(markEl).catch(() => {});
  if (field.kind === 'file') {
    const file = files[value];
    if (!file) return 'skipped';
    await loc.setInputFiles(bytes ? { name: path.basename(file), mimeType: 'application/pdf', buffer: fs.readFileSync(file) } : file, { timeout: T });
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
  const before = await loc.inputValue({ timeout: T });
  const codeOnly = !!before && isPhonePrefix(before, field.prefix); // the site's own "+49", not an entry
  if (before && !codeOnly) return 'skipped'; // never overwrite what is already there
  const text = String(value);
  if (codeOnly) return fillPhoneOverCode(loc, text, field.prefix, before, mark);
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
 * relay: cdpUrl is the browser relay (lib/relay.js) that shows Playwright just the one tab in your own browser.
 */
async function fillFormPw(jobId, { onLog = () => {}, cvHtml = '', useJobTab = true, submit = false, tabId = '', cdpUrl, answerFields, relay = false } = {}) {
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
    // The form may sit behind an "Apply" tab or button: with fewer than 2 visible fields, try to open it (once).
    if (nonFile(fields) < 2) {
      const r = await openApplicationForm(page, onLog, nonFile(fields), 0, jobOf(jobId));
      if (r.fields) { fields = r.fields; if (r.note) left.push(r.note); }
      // A form with one field is probably complete, so a failed attempt is worth a note only when it matters.
      else if (!nonFile(fields) || r.away) left.push(r.left);
    }
    // No form (a sign-in window, an Apply that did not open): say why, and do not ask Claude about nothing.
    // Only file inputs (found even when hidden): attaching the CV to a form nobody can see helps nobody.
    if (!nonFile(fields) && (fields.length || left.length)) {
      onLog(fields.length ? 'No visible form fields; nothing was filled' : left[left.length - 1]);
      return { filled: 0, uploaded: 0, total: 0, left: [...new Set(left)] };
    }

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
          try { res = await fillOne(f.frame, f.field, a.value, files, relay); } catch (e) { why = ': ' + String(e.message).split('\n')[0]; }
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
    // For a browser attached over CDP this only disconnects; your window stays open. Through the relay it also
    // makes the extension detach the debugger.
    await browser.close().catch(() => {});
  }
}

module.exports = { available, pickEngine, fillFormPw, pickOption, pickSelectOption, isNextButton, hasStepIndicator, isOpenFormCandidate, foreignHost, pickOpener, employerSite, isPhonePrefix, nationalPart };
