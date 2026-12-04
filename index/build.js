// Daily crawler of company job boards (Greenhouse, Lever, Ashby) -> one compact gzip index of open postings.
// Texts are not stored: only title, location, date, remote flag and link. Runs in GitHub Actions, see index/README.md.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const UA = 'MyJobsDesk-index (+https://github.com/maxandr/JobHunter)';
const TIMEOUT_MS = 30000;
const MAX_AGE_DAYS = 60;
const DEAD_AFTER = 7;      // consecutive failures before a board is skipped
const RECHECK_EVERY = 7;   // days between re-checks of a skipped board
const DAY_MS = 86400000;

function parseArgs(argv) {
  const a = { boards: path.join(__dirname, 'boards.csv'), state: '', out: path.join(__dirname, 'out'), limit: 0, concurrency: 16 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--boards') a.boards = v, i++;
    else if (k === '--state') a.state = v, i++;
    else if (k === '--out') a.out = v, i++;
    else if (k === '--limit') a.limit = Math.max(0, parseInt(v, 10) || 0), i++;
    else if (k === '--concurrency') a.concurrency = Math.max(1, parseInt(v, 10) || 16), i++;
    else throw new Error('Unknown argument: ' + k);
  }
  return a;
}

// Minimal CSV reader: quoted fields, "" escapes, commas and line breaks inside quotes.
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function loadBoards(file) {
  const rows = parseCsv(fs.readFileSync(file, 'utf8'));
  const head = rows.shift().map(h => h.trim());
  const col = n => head.indexOf(n);
  const [iAts, iName, iSlug] = [col('ats_vendor'), col('company_name'), col('board_slug')];
  if (iAts < 0 || iName < 0 || iSlug < 0) throw new Error('boards.csv: expected columns ats_vendor, company_name, board_slug');
  const seen = new Map();
  for (const r of rows) {
    const ats = (r[iAts] || '').trim().toLowerCase(), slug = (r[iSlug] || '').trim();
    if (!READERS[ats] || !slug) continue;
    const key = `${ats}:${slug.toLowerCase()}`;
    if (!seen.has(key)) seen.set(key, { key, ats, slug, name: (r[iName] || '').trim() });
  }
  return [...seen.values()];
}

// ---- fetching ----

const sleep = ms => new Promise(r => setTimeout(r, ms));

class HttpError extends Error {
  constructor(status) { super('HTTP ' + status); this.status = status; }
}

async function fetchJsonOnce(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, redirect: 'follow', signal: ctrl.signal });
    if (!r.ok) throw new HttpError(r.status);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

// A board that may answer later: network error or timeout, 5xx, 429. A 404 (other 4xx) or an invalid answer is final.
const isTransient = e => e instanceof HttpError ? (e.status >= 500 || e.status === 429)
  : !(e instanceof SyntaxError) && e.message !== 'unexpected response';

// One retry on a transient error.
async function getJson(url) {
  try {
    return await fetchJsonOnce(url);
  } catch (e) {
    if (!isTransient(e)) throw e;
    await sleep(2000 + Math.random() * 3000);
    return await fetchJsonOnce(url);
  }
}

// ---- normalising ----

// UTC day "YYYY-MM-DD" from an ISO string or milliseconds; '' when unknown.
function day(v) {
  if (v === undefined || v === null || v === '') return '';
  const d = new Date(typeof v === 'number' || /^\d+$/.test(String(v)) ? Number(v) : String(v));
  return isNaN(d) ? '' : d.toISOString().slice(0, 10);
}

const joinLocations = list => [...new Set(list.map(l => String(l || '').trim()).filter(Boolean))].join('; ');
const remoteInText = s => /\bremote\b/i.test(s) ? 1 : null;

// Every reader returns { name, jobs: [{ id, title, location, posted, remote, url }] }.
async function greenhouse(slug) {
  const j = await getJson(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs`);
  if (!j || !Array.isArray(j.jobs)) throw new Error('unexpected response');
  return {
    name: (j.jobs[0] && j.jobs[0].company_name) || '',
    jobs: j.jobs.map(p => {
      const location = joinLocations([p.location && p.location.name]);
      return { id: p.id, title: p.title, location, posted: day(p.first_published || p.updated_at), remote: remoteInText(location), url: p.absolute_url };
    }),
  };
}

async function lever(slug) {
  const list = await getJson(`https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`);
  if (!Array.isArray(list)) throw new Error('unexpected response');
  return {
    name: '',
    jobs: list.map(p => {
      const c = p.categories || {};
      const location = joinLocations([c.location, ...(c.allLocations || [])]);
      const wt = String(p.workplaceType || '').toLowerCase();
      const remote = wt === 'remote' ? 1 : (wt === 'hybrid' || wt === 'on-site' || wt === 'onsite') ? 0 : remoteInText(location);
      return { id: p.id, title: p.text, location, posted: day(p.createdAt), remote, url: p.hostedUrl };
    }),
  };
}

async function ashby(slug) {
  const j = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`);
  if (!j || !Array.isArray(j.jobs)) throw new Error('unexpected response');
  return {
    name: '',
    jobs: j.jobs.filter(p => p.isListed !== false).map(p => {
      const location = joinLocations([p.location, ...(p.secondaryLocations || []).map(l => l && l.location)]);
      const wt = String(p.workplaceType || '').toLowerCase();
      const remote = (p.isRemote === true || wt === 'remote') ? 1 : (wt === 'hybrid' || wt === 'onsite' || wt === 'on-site') ? 0 : remoteInText(location);
      return { id: p.id, title: p.title, location, posted: day(p.publishedAt), remote, url: p.jobUrl };
    }),
  };
}

const READERS = { greenhouse, lever, ashby };

// ---- dead boards ----

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// A dead board is still checked once a week, on a day that depends on its slug, so revived boards come back
// and the re-checks are spread over the week.
function skipDead(entry, key, dayNo) {
  return !!entry && entry.fails >= DEAD_AFTER && (hash(key) + dayNo) % RECHECK_EVERY !== 0;
}

function readState(file) {
  if (!file) return {};
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch (_) {
    return {};
  }
}

// ---- main ----

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const started = Date.now();
  const today = new Date(started).toISOString().slice(0, 10);
  const dayNo = Math.floor(started / DAY_MS);
  const cutoff = new Date(started - MAX_AGE_DAYS * DAY_MS).toISOString().slice(0, 10);

  let boards = loadBoards(args.boards);
  if (args.limit && args.limit < boards.length) {
    // Evenly spread sample, so a small test run still touches every platform.
    const step = boards.length / args.limit;
    boards = Array.from({ length: args.limit }, (_, i) => boards[Math.floor(i * step)]);
  }
  const prev = readState(args.state);
  const state = {};
  const stats = { total: boards.length, ok: 0, failed: 0, skippedDead: 0 };
  const results = new Array(boards.length);

  let next = 0, done = 0;
  async function worker() {
    while (next < boards.length) {
      const i = next++;
      const b = boards[i];
      const old = prev[b.key];
      if (skipDead(old, b.key, dayNo)) {
        stats.skippedDead++;
        state[b.key] = old;
      } else {
        try {
          const r = await READERS[b.ats](b.slug);
          stats.ok++;
          state[b.key] = { fails: 0, lastOk: today };
          results[i] = r;
        } catch (e) {
          stats.failed++;
          // Only a dead board (404, invalid answer) counts toward being skipped; a busy server must not.
          const fails = ((old && old.fails) || 0) + (isTransient(e) ? 0 : 1);
          state[b.key] = { fails, lastOk: (old && old.lastOk) || '' };
        }
      }
      if (++done % 500 === 0) console.error(`  ${done}/${boards.length} boards`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(args.concurrency, boards.length) }, worker));

  const companies = [], jobs = [];
  boards.forEach((b, i) => {
    const r = results[i];
    if (!r) return;
    const rows = [];
    for (const p of r.jobs) {
      if (!p.url || !p.title || p.id === undefined || p.id === null) continue;
      if (p.posted && p.posted < cutoff) continue;
      rows.push([String(p.id), String(p.title).trim(), p.location, p.posted, p.remote, String(p.url)]);
    }
    if (!rows.length) return;
    companies.push([b.ats, b.slug, r.name || b.name]);
    const idx = companies.length - 1;
    for (const row of rows) jobs.push([idx, ...row]);
  });

  const index = { version: 1, builtAt: new Date().toISOString(), boards: stats, companies, jobs };
  fs.mkdirSync(args.out, { recursive: true });
  const gz = zlib.gzipSync(JSON.stringify(index), { level: 9 });
  fs.writeFileSync(path.join(args.out, 'index.json.gz'), gz);
  fs.writeFileSync(path.join(args.out, 'state.json'), JSON.stringify(state));

  const secs = ((Date.now() - started) / 1000).toFixed(0);
  console.log(`Boards: ${stats.total} total, ${stats.ok} ok, ${stats.failed} failed, ${stats.skippedDead} skipped (dead)`);
  console.log(`Companies with postings: ${companies.length}, postings: ${jobs.length}`);
  console.log(`index.json.gz: ${(gz.length / 1048576).toFixed(2)} MB, time: ${secs} s`);
}

main().catch(e => { console.error(e.message || e); process.exit(1); });
