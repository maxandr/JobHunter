// Company job boards on hiring platforms (Greenhouse, Lever, Ashby, Workable), read on this computer before Claude runs.
// These platforms publish every open posting of a company as public JSON, so the whole list costs no Claude tokens:
// the code filters it by your words and age, and Claude only scores what is left.
'use strict';

const { htmlToText, decode } = require('./fetch-posting');
const { hasWord, localDay, postedAgeDays } = require('./store');
const { checkCancelled, withStop } = require('./task');
const { rankByResume, lookForMatch, closeEnough } = require('./rank');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const MAX_CARDS = 30;     // postings per company sent to Claude (big companies list hundreds)
const CARD_CHARS = 1500;  // how much of each posting Claude gets

const ATS_NAMES = { greenhouse: 'Greenhouse', lever: 'Lever', ashby: 'Ashby', workable: 'Workable' };

// Big boards are slow: Lever takes ~1 minute to send 300 postings.
async function getJson(url, timeoutMs = 90000) {
  checkCancelled();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, redirect: 'follow', signal: withStop(ctrl.signal) });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function getHtml(url) {
  checkCancelled();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html' }, redirect: 'follow', signal: withStop(ctrl.signal) });
    return r.ok ? await r.text() : '';
  } catch (_) {
    return '';
  } finally {
    clearTimeout(t);
  }
}

// Board links as they appear in the address bar or embedded in a company's careers page.
const BOARD_RES = [
  [/(?:boards|job-boards)(\.eu)?\.greenhouse\.io\/(?:embed\/job_board(?:\/js)?\?for=)?([a-z0-9_-]+)/i, 'greenhouse'],
  [/boards-api(\.eu)?\.greenhouse\.io\/v1\/boards\/([a-z0-9_-]+)/i, 'greenhouse'],
  [/jobs(\.eu)?\.lever\.co\/([a-z0-9_.-]+)/i, 'lever'],
  [/api(\.eu)?\.lever\.co\/v0\/postings\/([a-z0-9_.-]+)/i, 'lever'],
  [/jobs\.ashbyhq\.com\/()([a-z0-9_.%-]+)/i, 'ashby'],
  [/apply\.workable\.com\/()([a-z0-9_-]+)/i, 'workable'],
];
const NOT_SLUGS = /^(embed|api|v0|v1|jobs|j|search|static|assets|careers)$/i;

function boardsIn(text) {
  const out = new Map();
  for (const [re, ats] of BOARD_RES) {
    for (const m of String(text || '').matchAll(new RegExp(re.source, 'gi'))) {
      let slug;
      try { slug = decodeURIComponent(m[2]).replace(/\.$/, ''); } catch (_) { continue; }
      if (slug && !NOT_SLUGS.test(slug)) out.set(`${ats}:${slug.toLowerCase()}`, { ats, slug, eu: !!m[1] });
    }
  }
  return [...out.values()];
}

// A board from the link itself, or else from the careers page it opens (many companies embed one of these boards).
// A page that links several boards is a job aggregator, not one company's careers page — then it stays a plain site.
async function findBoard(url) {
  const direct = boardsIn(url);
  if (direct.length) return direct[0];
  const found = boardsIn(await getHtml(url));
  return found.length === 1 ? found[0] : null;
}

const day = s => localDay(typeof s === 'number' ? s : String(s || '').trim());

// One posting as { url, title, location, posted, extra, body }. Shared by the whole-board readers below and by the
// company index (lib/company-index.js), which loads single postings.
const greenhousePosting = p => ({
  url: p.absolute_url,
  title: p.title || '',
  location: (p.location && p.location.name) || '',
  posted: day(p.first_published || p.updated_at),
  body: htmlToText(decode(p.content || '')),
});

const leverPosting = p => {
  const c = p.categories || {};
  return {
    url: p.hostedUrl,
    title: p.text || '',
    location: [c.location, ...(c.allLocations || []).filter(l => l !== c.location)].filter(Boolean).join('; '),
    posted: day(p.createdAt),
    extra: [p.workplaceType && 'Workplace: ' + p.workplaceType, c.commitment && 'Commitment: ' + c.commitment],
    body: [p.descriptionPlain || htmlToText(p.description), ...(p.lists || []).map(l => l.text + '\n' + htmlToText(l.content))].join('\n'),
  };
};

const ashbyPosting = p => ({
  url: p.jobUrl,
  title: p.title || '',
  location: [p.location, ...(p.secondaryLocations || []).map(l => l.location)].filter(Boolean).join('; '),
  posted: day(p.publishedAt),
  extra: [
    p.workplaceType && 'Workplace: ' + p.workplaceType,
    p.isRemote && 'Remote: yes',
    p.employmentType && 'Employment type: ' + p.employmentType,
    p.compensation && p.compensation.compensationTierSummary && 'Compensation: ' + p.compensation.compensationTierSummary,
  ],
  body: p.descriptionPlain || htmlToText(p.descriptionHtml),
});

// Every board comes back as { name, postings: [{ url, title, location, posted, text }] }, or null if it could not be read.
async function greenhouse({ slug, eu }) {
  const base = `https://boards-api${eu ? '.eu' : ''}.greenhouse.io/v1/boards/${encodeURIComponent(slug)}`;
  const j = await getJson(base + '/jobs?content=true');
  if (!j || !Array.isArray(j.jobs)) return null;
  return {
    name: (j.jobs[0] && j.jobs[0].company_name) || '',
    postings: j.jobs.map(greenhousePosting),
  };
}

async function lever({ slug, eu }) {
  const list = await getJson(`https://api${eu ? '.eu' : ''}.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`);
  if (!Array.isArray(list)) return null;
  return { name: '', postings: list.map(leverPosting) };
}

async function ashby({ slug }) {
  const j = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`);
  if (!j || !Array.isArray(j.jobs)) return null;
  return { name: '', postings: j.jobs.filter(p => p.isListed !== false).map(ashbyPosting) };
}

async function workable({ slug }) {
  const j = await getJson(`https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(slug)}?details=true`);
  if (!j || !Array.isArray(j.jobs)) return null;
  return {
    name: j.name || '',
    postings: j.jobs.map(p => ({
      url: p.url || p.shortlink,
      title: p.title || '',
      location: ((p.locations || []).filter(l => !l.hidden).map(l => [l.city, l.region, l.country].filter(Boolean).join(', '))
        .filter(Boolean).join('; ')) || [p.city, p.state, p.country].filter(Boolean).join(', '),
      posted: day(p.published_on || p.created_at),
      extra: [p.telecommuting && 'Remote: yes', p.employment_type && 'Employment type: ' + p.employment_type],
      body: htmlToText(p.description || ''),
    })),
  };
}

const READERS = { greenhouse, lever, ashby, workable };

function card(p, company) {
  const text = [
    'Title: ' + p.title,
    company && 'Company: ' + company,
    p.location && 'Location: ' + p.location,
    ...(p.extra || []),
    p.posted && 'Posted: ' + p.posted,
    '',
    String(p.body || '').trim(),
  ].filter(x => x || x === '').join('\n');
  return { url: p.url, posted: p.posted, text: text.length > CARD_CHARS ? text.slice(0, CARD_CHARS) + '…' : text };
}

// Same result shape as source-links' collectLinks: cards = downloaded postings, links = none (the board lists them all).
// A posting needs no "hide" word in the title, and a "look for" word in the title — or BODY_HITS of them in the text
// and a resume score as good as a typical title match (rank.closeEnough).
// Title matches go first, then text matches; each group best-for-the-resume first (query: rank.resumeQuery).
// known: normalized URLs to skip.
async function collectBoard(source, { maxAgeDays, include = [], exclude = [], known = () => false, query = null, onLog } = {}) {
  const read = READERS[source.ats];
  const board = read && await read({ slug: source.slug, eu: source.eu });
  const label = source.name || source.slug;
  if (!board) {
    if (onLog) onLog(`${label}: could not read the ${ATS_NAMES[source.ats] || source.ats} board — check the link on the Extra sources tab`);
    return { links: [], cards: [], filtered: false, failed: true };
  }
  const all = board.postings.filter(p => p.url && p.title);
  let tooOld = 0, hidden = 0, seen = 0;
  const byTitle = [], textOnly = [];
  for (const p of all) {
    if (known(p.url)) { seen++; continue; }
    if (maxAgeDays && postedAgeDays(p.posted) > maxAgeDays) { tooOld++; continue; }
    const match = hasWord(p.title, exclude) ? '' : lookForMatch(p.title, p.body, include);
    if (!match) { hidden++; continue; }
    (match === 'title' ? byTitle : textOnly).push(p);
  }
  const byText = closeEnough(byTitle, textOnly, query);
  hidden += textOnly.length - byText.length;
  for (const list of [byTitle, byText]) {
    list.sort((a, b) => (b.posted || '').localeCompare(a.posted || ''));
    rankByResume(list, query);
  }
  const kept = byTitle.concat(byText);
  const cards = kept.slice(0, MAX_CARDS).map(p => card(p, board.name || label));
  const fromText = Math.max(0, cards.length - byTitle.length);
  if (onLog) onLog(`${label}: ${all.length} open posting(s), ${cards.length} new for Claude`
    + `${fromText ? ` (${fromText} by words in the posting text, not the title)` : ''}`
    + `${hidden ? `, ${hidden} not matching your filter words` : ''}${tooOld ? `, ${tooOld} older than ${maxAgeDays} days` : ''}`
    + `${seen ? `, ${seen} already in your list` : ''}${kept.length > cards.length ? `, ${kept.length - cards.length} more left out (limit ${MAX_CARDS})` : ''}`);
  return { links: [], cards, filtered: include.length > 0, name: board.name };
}

// "Find original": the same posting on the company's own Greenhouse / Lever / Ashby / Workable board, guessed from the
// company name (most boards use it as the slug). Plain HTTP, no Claude tokens. Returns { url, source, title } or null.
const COMPANY_TAIL = /\b(inc|llc|ltd|limited|gmbh|ag|sa|sas|bv|oy|ab|as|plc|corp|corporation|co|company|group|studios?|games|entertainment|technologies|labs?)\b\.?/gi;
function companySlugs(company) {
  const base = String(company || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ');
  const words = s => s.replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  const full = words(base), short = words(base.replace(COMPANY_TAIL, ' '));
  const out = [];
  // Not the first word alone: "acme" could be another company's board with the same job title.
  for (const w of [full, short]) if (w.length) out.push(w.join(''), w.join('-'));
  return [...new Set(out)].filter(s => s.length >= 3).slice(0, 4);
}
const titleWords = t => String(t || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9+#]+/g, ' ').trim().split(' ').filter(Boolean);
// 1 = same title, 0 = nothing in common. Word overlap both ways, so "Senior Unity Developer" ≈ "Unity Developer (Senior)".
function titleScore(a, b) {
  const x = new Set(titleWords(a)), y = new Set(titleWords(b));
  if (!x.size || !y.size) return 0;
  let common = 0;
  for (const w of x) if (y.has(w)) common++;
  return Math.min(common / x.size, common / y.size);
}
async function findOnBoards(company, title, { location = '', onLog } = {}) {
  const loc = titleWords(location);
  for (const slug of companySlugs(company)) {
    for (const [ats, read] of Object.entries(READERS)) {
      const board = await read({ slug });
      if (!board || !board.postings.length) continue;
      const scored = board.postings.filter(p => p.url && p.title)
        .map(p => ({ p, s: titleScore(title, p.title) + (loc.some(w => w.length > 2 && titleWords(p.location).includes(w)) ? 0.05 : 0) }))
        .filter(x => x.s >= 0.8).sort((a, b) => b.s - a.s);
      if (onLog) onLog(`${ATS_NAMES[ats]} board “${slug}”: ${board.postings.length} open posting(s), ${scored.length ? 'found a match' : 'no matching title'}`);
      if (scored.length) return { url: scored[0].p.url, source: ATS_NAMES[ats], title: scored[0].p.title, exact: titleScore(title, scored[0].p.title) === 1 };
    }
  }
  return null;
}

const POSTINGS = { greenhouse: greenhousePosting, lever: leverPosting, ashby: ashbyPosting };

module.exports = { findBoard, collectBoard, findOnBoards, boardsIn, ATS_NAMES, card, getJson, POSTINGS };
