// Collects posting links from a job site added on the "Sources" tab, on this computer, before Claude runs.
// Many boards (e.g. Hitmarker) render the job list with JavaScript, so Claude's WebFetch sees an empty page.
// Their RSS feeds and sitemaps still list every posting, and the link slugs carry the job title — enough to pick candidates.
'use strict';

const zlib = require('node:zlib');
const { jsonLd, htmlToText, originalWorkMode } = require('./fetch-posting');
const { hasWord, hasWordStart, localDay, postedAgeDays, readJson, writeJson, DATA } = require('./store');
const path = require('node:path');
const { checkCancelled, withStop } = require('./task');
const { lookForMatch } = require('./rank');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const MAX_SITEMAPS = 8;
const MAX_FEEDS = 3;
const MAX_LINKS = 150;
const BLOCKED_LINKS = 20; // plain links passed on from a site that refused every page
const MAX_CARDS = 60;    // pages opened here to read real dates and locations (category pages count too)
const CARD_CHARS = 1200;  // how much of each posting Claude gets up front
const LIST_LINKS = 20;    // a page without posting data that links this many postings is a list; fewer — one posting
                          // ("more jobs at this studio" blocks are a handful, category pages link 70+)
const JOBISH = /job|vacanc|career|position|opening|role|posting|вакан/i;

const slug = u => { try { return decodeURIComponent(new URL(u).pathname); } catch (_) { return u; } };
const isoDay = s => localDay(String(s || '').trim());
const decodeXml = s => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').trim();

// Sites that answered "too many requests" (429): host -> time (ms) until which their pages are not opened.
// Kept on disk, so the next search does not knock again (hirify.me answers a burst with Retry-After of ~14 hours).
const BLOCKS_FILE = path.join(DATA, '.site-blocks.json');
const blockedUntil = host => Number(readJson(BLOCKS_FILE, {})[host] || 0);
function noteBlock(url, retryAfter) {
  let host;
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return; }
  const secs = Number(retryAfter) > 0 ? Number(retryAfter) : 3600;
  const list = readJson(BLOCKS_FILE, {});
  for (const h of Object.keys(list)) if (list[h] < Date.now()) delete list[h];
  list[host] = Date.now() + Math.min(secs, 2 * 86400) * 1000;
  writeJson(BLOCKS_FILE, list);
}

// Like fetch-posting's get(), but also unpacks .gz files (sitemap.xml.gz).
async function getDoc(url, accept) {
  checkCancelled();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept || '*/*' }, redirect: 'follow', signal: withStop(ctrl.signal) });
    if (r.status === 429) noteBlock(url, r.headers.get('retry-after'));
    if (!r.ok) return null;
    let buf = Buffer.from(await r.arrayBuffer());
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
    return buf.toString('utf8');
  } catch (_) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function sameSite(u, host) {
  try { return new URL(u).hostname.replace(/^www\./, '') === host; } catch (_) { return false; }
}

// <url><loc>…</loc><lastmod>…</lastmod></url> or <sitemap>… entries, in document order.
function parseSitemap(xml) {
  const entries = String(xml).split(/<(?:url|sitemap)>/i).slice(1).map(b => ({
    url: decodeXml((b.match(/<loc>([^<]+)/i) || [])[1] || ''),
    date: ((b.match(/<lastmod>\s*([^<]+)/i) || [])[1] || '').trim().slice(0, 10),
  })).filter(e => e.url);
  return { isIndex: /<sitemapindex/i.test(xml), entries };
}

async function sitemapLinks(origin, host, cutoff, onLog) {
  const robots = await getDoc(origin + '/robots.txt', 'text/plain');
  const roots = [...String(robots || '').matchAll(/^\s*sitemap:\s*(\S+)/gim)].map(m => m[1]);
  if (!roots.length) roots.push(origin + '/sitemap.xml');
  const queue = [...new Set(roots)];
  const out = [];
  let fetched = 0;
  while (queue.length && fetched < MAX_SITEMAPS) {
    const xml = await getDoc(queue.shift(), 'application/xml,text/xml,*/*');
    fetched++;
    if (!xml || !/<(urlset|sitemapindex)/i.test(xml)) continue;
    const { isIndex, entries } = parseSitemap(xml);
    if (isIndex) {
      // Only job sitemaps when the site splits them by type; skip parts not updated since the cutoff.
      // Judged by the file name: on mundogamerjobs every sitemap sits under /jobs/, the companies one too, and its
      // parts used up the file limit before the vacancies were reached. Job sitemaps go to the front of the queue.
      const fresh = entries.filter(e => !cutoff || !e.date || e.date >= cutoff);
      const file = e => e.url.split(/[?#]/)[0].split('/').pop();
      const notJobs = e => /compan|employer|categor|author/i.test(file(e));
      const byName = fresh.filter(e => JOBISH.test(file(e)) && !notJobs(e));
      const jobs = byName.length ? byName : fresh.filter(e => JOBISH.test(e.url) && !notJobs(e));
      if (jobs.length) queue.unshift(...jobs.map(e => e.url));
      else queue.push(...fresh.filter(e => !notJobs(e)).map(e => e.url));
    } else {
      out.push(...entries.filter(e => sameSite(e.url, host) && JOBISH.test(new URL(e.url).pathname)
        && (!cutoff || !e.date || e.date >= cutoff)));
    }
  }
  if (onLog && fetched) onLog(`${host}: read ${fetched} sitemap file(s), ${out.length} recent link(s)`);
  return out;
}

// RSS / Atom feeds linked from the page. Their dates are publication dates, unlike sitemap "lastmod".
async function feedLinks(html, base, host, cutoff, onLog) {
  const urls = new Set();
  for (const m of String(html || '').matchAll(/<link[^>]+>/gi)) {
    if (!/application\/(rss|atom)\+xml/i.test(m[0])) continue;
    const href = (m[0].match(/href\s*=\s*["']([^"']+)/i) || [])[1];
    if (href) urls.add(new URL(href, base).href);
  }
  for (const m of String(html || '').matchAll(/href\s*=\s*["']([^"'#]+\.(?:rss|atom)|[^"'#]*\/(?:feed|rss)(?:\.xml)?\/?)["']/gi)) {
    try { urls.add(new URL(m[1], base).href); } catch (_) { /* bad link */ }
  }
  const out = [];
  let read = 0;
  for (const u of [...urls].filter(x => sameSite(x, host)).slice(0, MAX_FEEDS)) {
    const xml = await getDoc(u, 'application/rss+xml,application/atom+xml,application/xml,*/*');
    if (!xml || !/<(rss|feed|rdf)/i.test(xml)) continue;
    read++;
    for (const b of xml.split(/<(?:item|entry)[\s>]/i).slice(1)) {
      const link = decodeXml((b.match(/<link>([^<]+)<\/link>/i) || [])[1] || (b.match(/<link[^>]+href\s*=\s*["']([^"']+)/i) || [])[1] || '');
      const date = isoDay(decodeXml((b.match(/<(?:pubDate|published|dc:date|updated)>([^<]+)/i) || [])[1] || ''));
      if (link && sameSite(link, host) && (!cutoff || !date || date >= cutoff)) out.push({ url: link.replace(/\/$/, ''), date });
    }
  }
  if (onLog && read) onLog(`${host}: read ${read} RSS feed(s), ${out.length} recent posting(s)`);
  return out;
}

function pageLinks(html, base, host) {
  const out = [];
  for (const m of String(html || '').matchAll(/href\s*=\s*["']([^"'#]+)["']/gi)) {
    let u;
    try { u = new URL(m[1], base); } catch (_) { continue; }
    if (!sameSite(u.href, host) || u.pathname.length < 8) continue;
    // A posting (or a category list) link: a jobs-like path with an id or a long slug.
    if (JOBISH.test(u.pathname) && /\d{3,}|[a-z]+-[a-z]+-[a-z]+/i.test(u.pathname)) out.push({ url: u.href.replace(/\/$/, ''), date: '' });
  }
  return out;
}

// Opens a page and reads its schema.org JobPosting (title, location, real publication date) — WebFetch drops
// that block, and sitemap dates are "last modified", not "posted". card is null when the page has no such data
// (then it is a category list or a site without structured data, and html is kept to look for posting links).
async function readPage(url) {
  const html = await getDoc(url, 'text/html') || '';
  let ld = jsonLd(html);
  if (!ld) return { url, html, card: null };
  const posted = (ld.match(/^Posted: (\d{4}-\d{2}-\d{2})/m) || [])[1] || '';
  const mode = await originalWorkMode(html, url);  // the board's copy may lack the employer's "Work Model: Hybrid"
  if (mode) ld = mode + '\n' + ld;
  return { url, html: '', card: { url, posted, text: ld.length > CARD_CHARS ? ld.slice(0, CARD_CHARS) + '…' : ld } };
}

// A posting page without structured data: its title and visible text (the <main> part when there is one, no menus).
// No "Posted" line — the date, if shown, is somewhere in the text.
function textCard(url, html) {
  const title = decodeXml((html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i)
    || html.match(/<title>([^<]+)/i) || [])[1] || '');
  const main = (html.match(/<main[\s\S]*?<\/main>/i) || html.match(/<article[\s\S]*?<\/article>/i) || [html])[0];
  const body = htmlToText(main).split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(l => l && l !== '-').join('\n');
  const text = `Title: ${title}\n\n${body}`;
  return { url, posted: '', text: text.length > CARD_CHARS ? text.slice(0, CARD_CHARS) + '…' : text };
}

async function readPages(urls, host) {
  const out = new Array(urls.length);
  let next = 0;
  const worker = async () => {
    while (next < urls.length) {
      checkCancelled();
      const i = next++;
      // The site said "too many requests": the rest stay plain links.
      if (host && blockedUntil(host) > Date.now()) { out[i] = { url: urls[i], html: '', card: null }; continue; }
      try { out[i] = await readPage(urls[i]); } catch (_) { out[i] = { url: urls[i], html: '', card: null }; }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return out;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// himalayas.app: its pages are behind Cloudflare, but it has a public job API (himalayas.app/jobs/api).
// Search returns 20 postings a page, by relevance (not date), so a few pages are read for each "Look for" word.
const HIMALAYAS_PAGES = 3;
async function himalayas({ maxAgeDays, include = [], exclude = [], onLog }) {
  const host = 'himalayas.app';
  const cutoff = maxAgeDays ? Date.now() / 1000 - maxAgeDays * 86400 : 0;
  const found = new Map();
  let requests = 0;
  for (const word of include.length ? include : ['']) {
    for (let page = 1; page <= HIMALAYAS_PAGES; page++) {
      checkCancelled();
      if (requests++) await sleep(400);
      let list;
      try { list = JSON.parse(await getDoc(`https://himalayas.app/jobs/api/search?q=${encodeURIComponent(word)}&page=${page}`, 'application/json') || '{}').jobs; } catch (_) { list = null; }
      if (!Array.isArray(list) || !list.length) break;
      for (const j of list) if (j && j.guid && !found.has(j.guid)) found.set(j.guid, j);
      if (list.length < 20) break;
    }
  }
  let tooOld = 0, hidden = 0;
  const cards = [];
  for (const j of found.values()) {
    if (cutoff && j.pubDate && j.pubDate < cutoff) { tooOld++; continue; }
    const body = htmlToText(j.description || j.excerpt || '');
    if (hasWord(j.title, exclude) || !lookForMatch(j.title, body, include)) { hidden++; continue; }
    const pay = j.minSalary || j.maxSalary ? `Salary: ${[j.minSalary, j.maxSalary].filter(Boolean).join('–')} ${j.currency || ''} / ${j.salaryPeriod || ''}` : '';
    const text = [
      'Title: ' + j.title,
      'Company: ' + (j.companyName || ''),
      'Location type: remote',
      'Who can apply (countries): ' + ((j.locationRestrictions || []).join(', ') || 'anywhere'),
      j.employmentType && 'Employment type: ' + j.employmentType,
      (j.seniority || []).length && 'Seniority: ' + j.seniority.join(', '),
      pay,
      j.pubDate && 'Posted: ' + localDay(j.pubDate * 1000),
      '',
      body,
    ].filter(x => x || x === '').join('\n');
    cards.push({ url: j.guid, posted: j.pubDate ? localDay(j.pubDate * 1000) : '', text: text.length > CARD_CHARS ? text.slice(0, CARD_CHARS) + '…' : text });
  }
  cards.sort((a, b) => b.posted.localeCompare(a.posted));
  if (onLog) onLog(`${host}: ${found.size} posting(s) from its job API, ${cards.length} for Claude`
    + `${tooOld ? `, ${tooOld} older than ${maxAgeDays} days skipped` : ''}${hidden ? `, ${hidden} not matching your filter` : ''}`);
  return { links: [], cards, filtered: include.length > 0 };
}
const SITE_APIS = { 'himalayas.app': himalayas };

// Returns posting cards (downloaded, newest first) and plain links (not downloaded), filtered by words in the link:
// links with an exclude word are dropped; of the rest, those with an include word are kept.
// When no link has an include word (e.g. links are just ids), the newest links are used.
async function collectLinks(source, { maxAgeDays, include = [], exclude = [], onLog } = {}) {
  let start;
  try { start = new URL(source.url); } catch (_) { return { links: [], cards: [], filtered: false }; }
  const host = start.hostname.replace(/^www\./, '');
  if (SITE_APIS[host]) return SITE_APIS[host]({ maxAgeDays, include, exclude, onLog });
  const cutoff = maxAgeDays ? localDay(Date.now() - maxAgeDays * 86400000) : '';
  const html = await getDoc(start.href, 'text/html');
  const all = [
    ...await feedLinks(html, start.href, host, cutoff, onLog),
    ...pageLinks(html, start.href, host),
    ...await sitemapLinks(start.origin, host, cutoff, onLog),
  ];
  const seen = new Set();
  const uniq = all.filter(e => !seen.has(e.url) && seen.add(e.url));
  uniq.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const allowed = uniq.filter(e => !hasWord(slug(e.url), exclude));
  const hits = include.length ? allowed.filter(e => hasWordStart(slug(e.url), include)) : [];
  const filtered = hits.length > 0;
  const picked = (filtered ? hits : allowed).slice(0, MAX_LINKS).map(e => e.url);
  if (onLog) onLog(`${host}: ${uniq.length} link(s) found, ${uniq.length - allowed.length} hidden by your filter, `
    + `${filtered ? hits.length + ' match your keywords' : 'no keyword matches'}`);

  // Read the first pages here: real date (drop the old ones), title and location for Claude.
  if (onLog) onLog(`${host}: reading ${Math.min(picked.length, MAX_CARDS)} page(s)…`);
  const waitUntil = blockedUntil(host);
  if (waitUntil > Date.now() && onLog) {
    onLog(`${host}: the site asked to wait (too many requests) until ${new Date(waitUntil).toLocaleString()} — its pages are not opened until then`);
  }
  let pages = await readPages(picked.slice(0, waitUntil > Date.now() ? 0 : MAX_CARDS), host);
  // Pages without posting data are either postings on a site without it (gamesjobsindex) — their text goes to Claude —
  // or category lists (e.g. ".../remote-game-jobs/unreal"): then read the postings they link to; those already belong
  // to a category matching your words, so only the "hide" words apply to them.
  const more = [];
  const taken = new Set(picked);
  const isList = p => !p.card && pageLinks(p.html, p.url, host).length >= LIST_LINKS;
  const textCards = list => { for (const p of list) if (!p.card && p.html && !isList(p)) p.card = textCard(p.url, p.html); };
  for (const p of pages) {
    if (!isList(p)) continue;
    for (const e of pageLinks(p.html, p.url, host)) {
      if (!taken.has(e.url) && !hasWord(slug(e.url), exclude)) { taken.add(e.url); more.push(e.url); }
    }
  }
  textCards(pages);
  const budget = Math.max(0, MAX_CARDS - pages.length);
  if (more.length && budget) {
    if (onLog) onLog(`${host}: reading ${Math.min(more.length, budget)} posting(s) from category pages…`);
    const extra = await readPages(more.slice(0, budget), host);
    textCards(extra);
    pages = pages.concat(extra);
  }

  const cards = [];
  const fromLists = new Set(more);
  let tooOld = 0, hidden = 0;
  for (const p of pages) {
    const c = p.card;
    if (!c) continue;
    const title = (c.text.match(/^Title: (.*)$/m) || [])[1];
    if (maxAgeDays && postedAgeDays(c.posted) > maxAgeDays) { tooOld++; continue; }
    if (hasWord(title, exclude)) { hidden++; continue; }
    // Category pages often also link every recent posting (sidebars, "latest jobs"): keep only those with your words
    // in the title or link, or enough of them in the text.
    if (fromLists.has(c.url) && !lookForMatch(title + ' ' + slug(c.url), c.text, include)) { hidden++; continue; }
    cards.push(c);
  }
  // Plain links: pages not read here, or read but not downloaded (blocked, timed out).
  // Links from category pages are left out: those lists carry no dates and often reach back years.
  const readUrls = new Set(pages.map(p => p.url));
  const lists = new Set(pages.filter(isList).map(p => p.url));
  const links = picked.filter(u => !lists.has(u) && !(readUrls.has(u) && pages.find(p => p.url === u).card));
  cards.sort((a, b) => b.posted.localeCompare(a.posted));
  // Not one page came back (the site blocks downloads, e.g. Cloudflare): Claude's WebFetch is usually blocked the
  // same way, so only a few links go to it instead of a long list it cannot open.
  const blockedSite = pages.length > 0 && !pages.some(p => p.card || p.html);
  const linkLimit = blockedSite ? BLOCKED_LINKS : MAX_LINKS;
  if (onLog) onLog(`${host}: ${cards.length} posting(s) with details for Claude${tooOld ? `, ${tooOld} older than ${maxAgeDays} days skipped` : ''}`
    + `${hidden ? `, ${hidden} hidden by your filter` : ''}${links.length ? `, ${Math.min(links.length, linkLimit)} more as plain links` : ''}`
    + `${blockedSite ? ' — the site blocks downloading its pages' : ''}${!uniq.length ? ' — no links found (the site may build its list with JavaScript; the web search covers it)' : ''}`);
  return { links: links.slice(0, linkLimit), cards, filtered, blocked: blockedSite };
}

module.exports = { collectLinks };
