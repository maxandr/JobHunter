// Downloads a job posting's text on this computer before Claude sees it.
// Many job sites (Workable, Lever, Greenhouse...) render with JavaScript, so a plain page fetch from Claude
// sometimes gets an empty shell. Here we try the sites' public JSON/Markdown endpoints first, then the HTML.
'use strict';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const MAX = 30000;
const { checkCancelled, withStop } = require('./task');

async function get(url, accept) {
  checkCancelled();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept || '*/*' }, redirect: 'follow', signal: withStop(ctrl.signal) });
    if (!r.ok) return null;
    return await r.text();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function decode(s) {
  return s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

// Webflow sites (e.g. workwithindies) keep conditional blocks in the HTML and hide them with CSS —
// every posting there carries a hidden "This position has been closed." Drop such elements with their contents.
function dropHidden(html) {
  const open = /<(\w+)[^>]*\bclass\s*=\s*["'][^"']*\bw-condition-invisible\b[^"']*["'][^>]*>/gi;
  let out = html, m;
  while ((m = open.exec(out))) {
    const tag = m[1].toLowerCase();
    const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
    re.lastIndex = m.index + m[0].length;
    let depth = 1, t, end = m.index + m[0].length;  // no closing tag (<img>, <br>): drop just the tag
    while (depth && (t = re.exec(out))) {
      if (t[1]) depth--; else if (!t[0].endsWith('/>')) depth++;
      if (!depth) end = re.lastIndex;
    }
    out = out.slice(0, m.index) + out.slice(end);
    open.lastIndex = m.index;
  }
  return out;
}

function htmlToText(html) {
  return decode(dropHidden(String(html || ''))
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h\d|\/tr)\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

const enough = s => s && s.replace(/\s+/g, ' ').length > 400;

// schema.org JobPosting inside the HTML (most job boards include it for Google Jobs).
function jsonLd(html) {
  const out = [];
  for (const m of String(html).matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      // Some sites (Webflow) put raw line breaks and bad escapes ("\_") inside JSON strings, which JSON.parse rejects.
      const data = JSON.parse(m[1].trim().replace(/[\u0000-\u001f]+/g, ' ')
        .replace(/\\(.)/g, (s, c) => '"\\/bfnrtu'.includes(c) ? s : '\\\\' + c),
        (_, v) => v === 'null' ? undefined : v);  // empty Webflow fields come out as the string "null"
      const items = [].concat(data['@graph'] || data);
      for (const it of items) {
        if (!it || !/JobPosting/i.test(String(it['@type']))) continue;
        const loc = [].concat(it.jobLocation || []).map(l => {
          const a = (l && l.address) || {};
          return [a.addressLocality, a.addressRegion, a.addressCountry && (a.addressCountry.name || a.addressCountry)].filter(Boolean).join(', ');
        }).filter(Boolean).join('; ');
        const req = [].concat(it.applicantLocationRequirements || []).map(r => r && (r.name || r)).filter(Boolean).join(', ');
        out.push([
          'Title: ' + (it.title || ''),
          'Company: ' + ((it.hiringOrganization && it.hiringOrganization.name) || ''),
          loc && 'Location: ' + loc,
          it.jobLocationType && 'Location type: ' + it.jobLocationType,
          req && 'Applicant location requirements: ' + req,
          it.employmentType && 'Employment type: ' + [].concat(it.employmentType).join(', '),
          it.datePosted && 'Posted: ' + it.datePosted,
          it.validThrough && 'Valid through: ' + it.validThrough,
          '',
          htmlToText(it.description || ''),
        ].filter(x => x !== false && x !== undefined && x !== null).join('\n'));
      }
    } catch (_) { /* not valid JSON */ }
  }
  return out.join('\n\n');
}

function workableText(j) {
  const loc = j.location || {};
  const locs = [].concat(j.locations || []).map(l => [l.city, l.region, l.country].filter(Boolean).join(', ')).filter(Boolean);
  return [
    'Title: ' + (j.title || ''),
    'Location: ' + ([loc.city, loc.region, loc.country].filter(Boolean).join(', ') || locs.join('; ')),
    locs.length > 1 ? 'All locations: ' + locs.join('; ') : '',
    j.workplace && 'Workplace: ' + j.workplace,
    j.remote != null && 'Remote: ' + j.remote,
    j.type && 'Employment type: ' + j.type,
    j.published && 'Published: ' + j.published,
    '',
    htmlToText(j.description || ''),
    j.requirements ? '\nRequirements:\n' + htmlToText(j.requirements) : '',
    j.benefits ? '\nBenefits:\n' + htmlToText(j.benefits) : '',
  ].filter(Boolean).join('\n');
}

async function tryWorkable(u) {
  const m = u.pathname.match(/^\/([^/]+)\/(?:j|jobs\/view)\/([A-Z0-9]+)/i);
  if (!/(^|\.)workable\.com$/i.test(u.hostname) || !m) return null;
  const [, acc, code] = m;
  const api = await get(`https://apply.workable.com/api/v2/accounts/${acc}/jobs/${code}`, 'application/json');
  if (api) {
    try { const t = workableText(JSON.parse(api)); if (enough(t)) return t; } catch (_) { /* fall through */ }
  }
  const md = await get(`https://apply.workable.com/${acc}/jobs/view/${code}.md`, 'text/markdown, text/plain');
  if (enough(md) && !/^\s*</.test(md)) return md;
  return null;
}

async function tryLever(u) {
  const m = u.pathname.match(/^\/([^/]+)\/([0-9a-f-]{36})/i);
  if (!/(^|\.)lever\.co$/i.test(u.hostname) || !m) return null;
  const api = await get(`https://api.lever.co/v0/postings/${m[1]}/${m[2]}`, 'application/json');
  if (!api) return null;
  try {
    const j = JSON.parse(api);
    const c = j.categories || {};
    return [
      'Title: ' + j.text, 'Location: ' + (c.location || ''), (c.allLocations || []).length ? 'All locations: ' + c.allLocations.join('; ') : '',
      'Workplace: ' + (j.workplaceType || ''), 'Commitment: ' + (c.commitment || ''), '',
      j.descriptionPlain || htmlToText(j.description),
      ...(j.lists || []).map(l => '\n' + l.text + '\n' + htmlToText(l.content)),
      j.additionalPlain || '',
    ].filter(Boolean).join('\n');
  } catch (_) { return null; }
}

async function tryGreenhouse(u) {
  const m = u.pathname.match(/^\/([^/]+)\/jobs\/(\d+)/);
  if (!/greenhouse\.io$/i.test(u.hostname) || !m) return null;
  const api = await get(`https://boards-api.greenhouse.io/v1/boards/${m[1]}/jobs/${m[2]}`, 'application/json');
  if (!api) return null;
  try {
    const j = JSON.parse(api);
    return ['Title: ' + j.title, 'Location: ' + ((j.location && j.location.name) || ''), '', htmlToText(decode(j.content || ''))].join('\n');
  } catch (_) { return null; }
}

// The employer's own posting behind a job board's copy. Hitmarker keeps it in its apply button's Sprig variables
// ("sprig:variables[url]":"<64-hex signature>https:\/\/jobs.ea.com\/..."); other boards: none.
function originalLink(html, pageUrl) {
  const m = String(html || '').match(/sprig:variables\[url\](?:&quot;|")\s*:\s*(?:&quot;|")[0-9a-f]{64}(https?:[^"&\s]+)/i);
  if (!m) return '';
  const url = m[1].replace(/\\\//g, '/');
  try {
    if (new URL(url).hostname.replace(/^www\./, '') === new URL(pageUrl).hostname.replace(/^www\./, '')) return '';
  } catch (_) { return ''; }
  return url;
}

// "Work Model: Hybrid"-style fields of a careers page, label and value on one line or on two.
const MODE_LABEL = /^(work ?model|workplace(?: type)?|work(?:ing)? (?:type|arrangement|style|setup)|location type|remote (?:status|type|option))\s*:?\s*(.*)$/i;
const MODE_VALUE = /^(?:fully |100% )?(?:remote|hybrid|on-?site|in[- ]office|office[- ]based|in[- ]person|flexible)\b.{0,40}$/i;
function workModeLines(text) {
  const lines = String(text || '').split('\n').map(l => l.replace(/^-\s*/, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const out = [];
  lines.forEach((l, i) => {
    const m = l.match(MODE_LABEL);
    if (!m) return;
    const value = m[2] || lines[i + 1] || '';
    const line = `${m[1]}: ${value}`;
    if (MODE_VALUE.test(value) && !out.includes(line)) out.push(line);
  });
  return out.slice(0, 3);
}

// Job boards' copies often drop the employer's work-model field (Hitmarker: EA's "Work Model: Hybrid").
// Returns one line with that field from the employer's own posting, or '' (no link, page not readable, no such field).
async function originalWorkMode(html, pageUrl) {
  const url = originalLink(html, pageUrl);
  if (!url) return '';
  const page = await get(url, 'text/html');
  if (!page) return '';
  const lines = workModeLines(htmlToText(page));
  const type = (jsonLd(page).match(/^Location type: .+$/m) || [])[0];
  if (type) lines.unshift(type);
  return lines.length ? `On the employer's own posting (${url}): ${lines.join('; ')}` : '';
}

/** Returns the posting text, or '' if nothing useful could be downloaded. */
async function fetchPosting(url) {
  let u;
  try { u = new URL(url); } catch (_) { return ''; }
  for (const fn of [tryWorkable, tryLever, tryGreenhouse]) {
    const t = await fn(u);
    if (enough(t)) return t.slice(0, MAX);
  }
  const html = await get(url, 'text/html');
  if (!html) return '';
  const mode = await originalWorkMode(html, url);
  const withMode = t => (mode ? mode + '\n\n' + t : t).slice(0, MAX);
  const ld = jsonLd(html);
  if (enough(ld)) return withMode(ld);
  const text = htmlToText(html);
  return enough(text) ? withMode(text) : '';
}

module.exports = { fetchPosting, htmlToText, jsonLd, decode, originalWorkMode, workModeLines };
