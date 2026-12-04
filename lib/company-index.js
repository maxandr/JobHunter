// A shared index of ~10,000 company job boards (Greenhouse, Lever, Ashby): titles, places and links of their open postings.
// It is built once a day on GitHub (index/build.js) and downloaded here as one gzip file, so the search can look through
// thousands of companies without visiting each board. Only titles are in the index: the postings that match your words
// are loaded one by one afterwards, so Claude still gets the full text, and the work costs no Claude tokens.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const store = require('./store');
const { checkCancelled, withStop, taskSignal } = require('./task');
const { rankByResume, lookForMatch } = require('./rank');
const { ATS_NAMES, card, POSTINGS } = require('./ats-boards');

const INDEX_URL = 'https://github.com/maxandr/JobHunter/releases/download/company-index/index.json.gz';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const CHECK_EVERY_MS = 12 * 3600 * 1000;  // the index changes once a day: no need to ask more often
const DOWNLOAD_TIMEOUT_MS = 120000;
const STALE_DAYS = 3;                     // older than this: the daily build is probably broken
const MAX_INDEX_CARDS = 60;               // postings loaded and sent on to Claude
const PER_COMPANY = 5, PER_TITLE = 2;     // so one big company (or one title in 20 cities) does not fill the list
const LOAD_POOL = 6;                      // postings loaded at once
const REFILL_ROUNDS = 2;                  // extra candidates tried when some postings turn out closed
const RETRY_PAUSE_MS = 2000, RETRY_PAUSE_MAX_MS = 10000;  // wait before the one retry after a temporary error

const KNOWN_ATS = ['greenhouse', 'lever', 'ashby'];

// The index of this process, by file and its modification time: parsing 10+ MB of gzip JSON takes a second.
let cached = null;

function parseIndex(buf) {
  const raw = buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf;
  const j = JSON.parse(raw.toString('utf8'));
  if (!j || !Array.isArray(j.companies) || !Array.isArray(j.jobs)) throw new Error('not a company index');
  return j;
}

function loadFile(file, onLog) {
  try {
    const st = fs.statSync(file);
    const key = `${file}|${st.mtimeMs}|${st.size}`;
    if (cached && cached.key === key) return cached.index;
    const index = parseIndex(fs.readFileSync(file));
    cached = { key, index };
    return index;
  } catch (e) {
    if (onLog) onLog(`Company boards index: could not read ${path.basename(file)} (${e.message})`);
    return null;
  }
}

function writeFileAtomic(file, data) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

// The index from the web (kept in data/ and re-checked at most every 12 hours) or from a local file (testing).
// Never throws except on Stop; null = no index available, the search goes on without it.
async function ensureIndex({ onLog, url, dir = store.DATA, now = Date.now() } = {}) {
  const log = m => { if (onLog) onLog(m); };
  const src = url || process.env.MYJOBSDESK_INDEX_URL || store.config().companyIndexUrl || INDEX_URL;
  if (!/^https?:\/\//i.test(src)) return loadFile(path.resolve(src), onLog);

  const file = path.join(dir, 'company-index.json.gz');
  const metaFile = path.join(dir, 'company-index.meta.json');
  const have = fs.existsSync(file);
  const meta = have ? store.readJson(metaFile, {}) || {} : {};
  const age = now - Date.parse(meta.checkedAt);
  if (have && age >= 0 && age < CHECK_EVERY_MS) return loadFile(file, onLog);

  checkCancelled();
  const headers = { 'User-Agent': UA, Accept: 'application/gzip, application/octet-stream, */*' };
  if (have && meta.etag) headers['If-None-Match'] = meta.etag;
  if (have && meta.lastModified) headers['If-Modified-Since'] = meta.lastModified;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    log(have ? 'Company boards index: checking for a newer one…' : 'Company boards index: downloading it (once, then a daily check)…');
    const r = await fetch(src, { headers, redirect: 'follow', signal: withStop(ctrl.signal) });
    const checkedAt = new Date(now).toISOString();
    fs.mkdirSync(dir, { recursive: true });
    if (r.status === 304 && have) {
      store.writeJson(metaFile, { ...meta, checkedAt });
      return loadFile(file, onLog);
    }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    const index = parseIndex(buf);  // a broken download must not replace a good copy
    writeFileAtomic(file, buf);
    store.writeJson(metaFile, { etag: r.headers.get('etag') || '', lastModified: r.headers.get('last-modified') || '', checkedAt });
    const st = fs.statSync(file);
    cached = { key: `${file}|${st.mtimeMs}|${st.size}`, index };
    return index;
  } catch (e) {
    checkCancelled();
    const why = ctrl.signal.aborted ? `no answer in ${DOWNLOAD_TIMEOUT_MS / 1000} s` : e.message;
    log(`Company boards index: could not download it (${why})${have ? ' — using the copy from before' : ''}`);
    return have ? loadFile(file, onLog) : null;
  } finally {
    clearTimeout(timer);
  }
}

// One GET for a single posting or board. Result: { json }, null (404: the posting is closed), or
// { temporary: true, retryAfterMs } for everything that may pass (429, 5xx, timeout, network, unreadable answer):
// a busy server must not look like a closed posting.
async function getJsonStatus(url, timeoutMs) {
  checkCancelled();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, redirect: 'follow', signal: withStop(ctrl.signal) });
    if (r.status === 404) return null;
    if (!r.ok) {
      const wait = Number(r.headers.get('retry-after'));
      return { temporary: true, retryAfterMs: Number.isFinite(wait) && wait > 0 ? wait * 1000 : undefined };
    }
    return { json: await r.json() };
  } catch (_) {
    checkCancelled();
    return { temporary: true };
  } finally {
    clearTimeout(t);
  }
}

// The full text of one indexed posting as { title, location, posted, extra, body } from its platform's own API;
// null = closed now (404, or gone from a board that loaded fine); { temporary: true } = could not tell, try again.
// ctx.ashby caches Ashby boards for the run (Ashby has no call for a single posting); a board that failed is not cached.
async function fetchPosting(c, ctx) {
  const slug = encodeURIComponent(c.slug), id = encodeURIComponent(c.id);
  if (c.ats === 'greenhouse' || c.ats === 'lever') {
    const gh = c.ats === 'greenhouse';
    const r = await getJsonStatus(gh ? `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${id}` : `https://api.lever.co/v0/postings/${slug}/${id}`, 30000);
    if (!r || r.temporary) return r;
    const ok = r.json && (gh ? r.json.title : r.json.text);
    return ok ? POSTINGS[c.ats](r.json) : { temporary: true };
  }
  if (c.ats === 'ashby') {
    if (!ctx.ashby.has(c.slug)) {
      ctx.ashby.set(c.slug, getJsonStatus(`https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`, 60000)
        .then(r => {
          if (r && r.json) {
            if (Array.isArray(r.json.jobs)) return new Map(r.json.jobs.filter(p => p.isListed !== false).map(p => [String(p.id), p]));
            r = { temporary: true };
          }
          if (r) ctx.ashby.delete(c.slug);  // a failed board is asked for again, not remembered as empty
          return r;
        }));
    }
    const board = await ctx.ashby.get(c.slug);
    if (!(board instanceof Map)) return board;  // null: no such board any more; or a temporary error
    const p = board.get(String(c.id));
    return p ? POSTINGS.ashby(p) : null;
  }
  return null;
}

// A pause that ends at once on Stop.
function pause(ms) {
  return new Promise(resolve => {
    const s = taskSignal();
    const done = () => { clearTimeout(timer); if (s) s.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    if (s) { if (s.aborted) done(); else s.addEventListener('abort', done); }
  }).then(checkCancelled);
}

// Runs fn over the list, at most n at a time; results in the same order.
async function pool(list, n, fn) {
  const out = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      checkCancelled();
      const i = next++;
      out[i] = await fn(list[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, worker));
  return out;
}

// Same result shape as ats-boards' collectBoard: cards = postings with their full text, links = none.
// index: from ensureIndex. A posting needs a "look for" word in the title and no "hide" word (rank.lookForMatch, the same
// rule as the boards); with no "look for" words the index is not used at all — it would be all 200,000 postings.
// known: normalized-URL test to skip. skip: Set of "ats:slug" (lowercase), the boards added by hand — collectBoard reads those.
// fetchBody(candidate, ctx): replaceable loader of the posting text (tests run without a network). It returns the posting,
// null (closed: the card is dropped) or { temporary: true, retryAfterMs } / throws (could not tell: one retry, and then
// the card is built from the index data alone, so Claude opens the posting itself).
async function collectIndex({ index, maxAgeDays, include = [], exclude = [], known = () => false, query = null, skip = new Set(),
  onLog, fetchBody = fetchPosting, maxCards = MAX_INDEX_CARDS, retryPauseMs = RETRY_PAUSE_MS } = {}) {
  const log = m => { if (onLog) onLog(m); };
  if (!index) return { links: [], cards: [], filtered: false, failed: true };
  if (!include.length) {
    log("Company boards index: add 'Look for' words on the Extra sources tab to search company boards");
    return { links: [], cards: [], filtered: false };
  }

  const companies = index.companies;
  // Companies the user added as a source are read whole by collectBoard.
  const skipped = companies.map(c => skip.has(`${c[0]}:${String(c[1]).toLowerCase()}`));
  const found = [];
  let seen = 0;
  for (const j of index.jobs) {
    const [ci, id, title, location, posted, remote, url] = j;
    const co = companies[ci];
    if (!co || skipped[ci] || !url || !title || !KNOWN_ATS.includes(co[0])) continue;
    if (maxAgeDays && store.postedAgeDays(posted) > maxAgeDays) continue;
    if (lookForMatch(title, '', include) !== 'title' || store.hasWord(title, exclude)) continue;
    if (known(url)) { seen++; continue; }
    // body = what the resume is also compared to besides the title: where and at which company
    found.push({ ats: co[0], slug: co[1], company: co[2] || co[1], ci, id, title, location: location || '', posted: posted || '',
      remote, url, body: `${co[2] || co[1]} ${location || ''}` });
  }
  const built = String(index.builtAt || '').slice(0, 10);
  const ageDays = store.postedAgeDays(built);
  if (ageDays != null && ageDays > STALE_DAYS) log(`Company boards index is ${ageDays} days old — the daily build on GitHub may have stopped`);

  // Newest first, so ties in the resume score go to the fresh posting (rankByResume keeps the order of equals).
  found.sort((a, b) => b.posted.localeCompare(a.posted));
  rankByResume(found, query);
  const perCompany = new Map(), perTitle = new Map();
  const ranked = found.filter(c => {
    const t = `${c.ci}|${c.title.toLowerCase()}`;
    if ((perCompany.get(c.ci) || 0) >= PER_COMPANY || (perTitle.get(t) || 0) >= PER_TITLE) return false;
    perCompany.set(c.ci, (perCompany.get(c.ci) || 0) + 1);
    perTitle.set(t, (perTitle.get(t) || 0) + 1);
    return true;
  });

  // Closed postings are dropped; the next best ones take their place (a few rounds at most).
  const ctx = { ashby: new Map() };
  const cards = [];
  let cursor = 0, closed = 0, noText = 0;
  const load = async c => {
    let r;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { r = await fetchBody(c, ctx); } catch (e) { checkCancelled(); r = { temporary: true }; }
      if (!r || !r.temporary) return r;
      if (!attempt) await pause(Math.min(r.retryAfterMs > 0 ? r.retryAfterMs : retryPauseMs, RETRY_PAUSE_MAX_MS));
    }
    return { body: '' };
  };
  for (let round = 0; round <= REFILL_ROUNDS && cards.length < maxCards && cursor < ranked.length; round++) {
    const batch = ranked.slice(cursor, cursor + maxCards - cards.length);
    cursor += batch.length;
    const texts = await pool(batch, LOAD_POOL, load);
    batch.forEach((c, i) => {
      const t = texts[i];
      if (!t) { closed++; return; }
      if (!t.body) noText++;
      const extra = [...new Set([...(t.extra || []), c.remote === 1 && 'Remote: yes'].filter(Boolean))];
      const made = card({ url: c.url, title: c.title, location: c.location, posted: c.posted || t.posted, extra,
        body: t.body || '(The description could not be loaded now — open the url to read it.)' }, c.company);
      cards.push({ ...made, source: ATS_NAMES[c.ats] });
    });
  }

  const firms = new Set(found.map(c => c.ci)).size;
  log(`Company boards index${built ? ` (built ${built})` : ''}: ${found.length} posting(s) from ${firms} companies match your words, `
    + `${cards.length} new for Claude`
    + `${noText ? `, ${noText} without full text — Claude will open them` : ''}${closed ? `, ${closed} no longer open` : ''}${seen ? `, ${seen} already in your list` : ''}`
    + `${ranked.length > cursor ? `, ${ranked.length - cursor} more left out (limit ${maxCards})` : ''}`);
  return { links: [], cards, filtered: true };
}

module.exports = { ensureIndex, collectIndex, fetchPosting, MAX_INDEX_CARDS, INDEX_URL };
