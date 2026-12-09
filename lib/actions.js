// The three things the app asks Claude to do: search, analyze one posting, tailor CV + cover letter.
'use strict';

const store = require('./store');
const { runAgent, getAgent } = require('./ai');
const { perplexityStatus } = require('./claude');
const { checkCancelled } = require('./task');
const { cvPages, cvFill } = require('./pdf');
const { fetchPosting } = require('./fetch-posting');
const { collectLinks } = require('./source-links');
const { collectBoard, findOnBoards, boardsIn, ATS_NAMES } = require('./ats-boards');
const { collectLinkedIn, builtInSearches, jobId } = require('./linkedin');
const { ensureIndex, collectIndex } = require('./company-index');
const { resumeQuery, rankByResume } = require('./rank');
const ats = require('./ats');

const JOB_ITEM = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    company: { type: 'string' },
    url: { type: 'string' },
    location: { type: 'string', description: 'Where the role is based / which countries can apply' },
    remote: { type: 'string', description: 'e.g. "Fully remote, worldwide", "Remote LATAM", "Hybrid". Only what the posting actually says; "Unconfirmed" if you could not read it' },
    location_evidence: { type: 'string', description: 'EXACT quote from the posting about location / remote / who can apply, copied word for word. Empty if you did not see such text.' },
    work_mode: { type: 'string', enum: ['remote', 'hybrid', 'onsite', 'unknown'], description: 'Work format the posting states; unknown if it does not say' },
    can_apply_from: { type: 'string', enum: ['yes', 'no', 'unknown'], description: 'Can the candidate do this job from where they live (see LOCATION RULES)? no only when location_evidence excludes it or a hybrid/on-site office is outside it' },
    salary: { type: 'string', description: 'Pay range the posting states, converted to the candidate\'s currency (see SALARY), with period; if the posting uses another currency add the original in parentheses. Empty if the posting gives no numbers' },
    salary_estimate: {
      type: 'object',
      description: 'Only when salary is empty: what the candidate can realistically expect for this role, from salary data on the web',
      properties: {
        range: { type: 'string', description: 'Always in the candidate\'s currency (see SALARY), per year or per hour' },
        basis: { type: 'string', description: 'One short sentence: which level / role / company type / candidate-location assumptions and what data it is based on' },
        sources: { type: 'array', items: { type: 'string' }, description: 'URLs of the salary data used (max 3)' },
      },
      required: ['range', 'basis'],
    },
    posted: { type: 'string', description: 'Posting date if known (YYYY-MM-DD), else empty' },
    source: { type: 'string', description: 'Job board or site name' },
    language: { type: 'string', description: 'Team working language: en, ru, other' },
    summary: { type: 'string', description: '1-2 sentences: what the role is' },
    requirements: {
      type: 'array',
      description: 'Every concrete requirement / nice-to-have from the posting (max 15), checked against the resume and profile',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The requirement, short, in the posting\'s words' },
          importance: { type: 'string', enum: ['required', 'nice'] },
          in_resume: { type: 'boolean', description: 'true only if the resume or profile clearly shows it' },
          evidence: { type: 'string', description: 'If in_resume: which resume fact shows it (short). If not: empty' },
        },
        required: ['text', 'importance', 'in_resume'],
      },
    },
    fit_breakdown: {
      type: 'array',
      description: 'Score by the fixed rubric: exactly 5 items with keys stack(35), seniority(25), domain(15), location(15), preferences(10)',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string', enum: ['stack', 'seniority', 'domain', 'location', 'preferences'] },
          points: { type: 'number', description: 'Points given, from 0 to the max for this key' },
          note: { type: 'string', description: 'Short reason for THESE points: what matched and what was missing' },
        },
        required: ['key', 'points', 'note'],
      },
    },
    fit_score: { type: 'number', description: '0-100, equals the sum of fit_breakdown points' },
    fit_reason: { type: 'string', description: 'One short sentence why' },
  },
  required: ['title', 'company', 'url', 'summary', 'work_mode', 'can_apply_from', 'fit_breakdown', 'fit_score', 'fit_reason'],
};

// Search leaves the salary estimate to "Analyze": a web lookup per posting made search slow and costly.
const { salary_estimate: _estimate, ...SEARCH_ITEM_PROPS } = JOB_ITEM.properties;
const SEARCH_ITEM = { ...JOB_ITEM, properties: SEARCH_ITEM_PROPS };

const SEARCH_SCHEMA = {
  type: 'object',
  properties: {
    jobs: { type: 'array', items: SEARCH_ITEM },
    notes: { type: 'string', description: 'Short note on what was searched / any problems' },
  },
  required: ['jobs'],
};

// One posting checked on its own ("Analyze", "Refresh"): with the salary estimate.
const ANALYZE_SCHEMA = { ...SEARCH_SCHEMA, properties: { ...SEARCH_SCHEMA.properties, jobs: { type: 'array', items: JOB_ITEM } } };

const TAILOR_SCHEMA = {
  type: 'object',
  properties: {
    cv_markdown: { type: 'string', description: 'Full tailored resume in Markdown' },
    cover_letter: { type: 'string', description: 'Cover letter, plain text, ready to paste' },
    keywords: { type: 'array', items: { type: 'string' }, description: 'ATS keywords from the posting now covered in the CV' },
    missing: { type: 'array', items: { type: 'string' }, description: 'Requirements the candidate does not clearly meet' },
    changes: { type: 'string', description: 'Short summary of what was changed vs the base resume' },
    questions: { type: 'array', items: { type: 'string' }, description: 'Facts to ask the candidate that would strengthen this CV if true' },
    conditional_used: { type: 'array', items: { type: 'string' }, description: 'The "When:" text of each conditional resume block used in the CV (empty if none)' },
    job_keywords: {
      type: 'object',
      description: 'Terms an ATS would search for, taken from the posting (not from the resume), written exactly as the posting writes them',
      properties: {
        role: { type: 'string', description: 'The posting\'s job title, as written' },
        required_skills: { type: 'array', items: { type: 'string' }, description: 'Must-have technologies, tools, engines, languages, methods' },
        preferred_skills: { type: 'array', items: { type: 'string' }, description: 'Nice-to-have technologies, tools, methods' },
        keywords: { type: 'array', items: { type: 'string' }, description: 'Other domain terms (genres, platforms, systems), 1-3 words each' },
      },
      required: ['role', 'required_skills', 'preferred_skills', 'keywords'],
    },
  },
  required: ['cv_markdown', 'cover_letter', 'changes', 'job_keywords'],
};

// Second Generate pass: works in posting keywords the base resume supports and fixes unsupported claims.
const FIX_SCHEMA = {
  type: 'object',
  properties: {
    cv_markdown: { type: 'string', description: 'The full corrected resume in Markdown' },
    changes: { type: 'string', description: 'One short sentence on what this pass changed' },
  },
  required: ['cv_markdown'],
};

const LETTER_SCHEMA = {
  type: 'object',
  properties: { cover_letter: { type: 'string', description: 'Cover letter, plain text, ready to paste' } },
  required: ['cover_letter'],
};

const PERSON = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    title: { type: 'string', description: 'Current job title at the company, as their profile shows it' },
    linkedin: { type: 'string', description: 'linkedin.com/in/... profile URL, empty if not found' },
    url: { type: 'string', description: 'Other public page where you found them (team page, X, GitHub, talk), empty if none' },
    why: { type: 'string', description: 'One short sentence: why this person (e.g. "posted this role on LinkedIn", "lead of the team this role is in")' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'], description: 'How sure you are they currently work there in this role' },
    location: { type: 'string', description: 'Where they work / are based (city, country) as their profile or the page shows it, empty if not seen' },
    location_match: {
      type: 'string', enum: ['job_location', 'same_country', 'other', 'unknown'],
      description: 'job_location = same city / office as the job; same_country = same country, other city; other = elsewhere; unknown = not seen',
    },
    message: { type: 'string', description: 'Ready-to-send LinkedIn connection note from the candidate, max 300 characters' },
  },
  required: ['name', 'title', 'why', 'confidence', 'location', 'location_match', 'message'],
};

const PEOPLE_SCHEMA = {
  type: 'object',
  properties: {
    hiring: { type: 'array', items: PERSON, description: 'Recruiters / talent acquisition / hiring managers for THIS role (max 3), best first' },
    referral_program: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['yes', 'no', 'unknown'] },
        details: { type: 'string', description: 'What is known: bonus, who can refer, how it works. Empty if unknown' },
        sources: { type: 'array', items: { type: 'string' }, description: 'URLs that show it (max 3)' },
      },
      required: ['status', 'details'],
    },
    referrers: { type: 'array', items: PERSON, description: 'Exactly 3 employees who could refer the candidate, best first' },
    notes: { type: 'string', description: 'Short note: what was searched, anything to watch out for' },
  },
  required: ['hiring', 'referral_program', 'referrers'],
};

// Language rule for a prompt from the Settings tab ("languages"): "auto" keeps the given auto text.
function langRule(lang, what, autoText) {
  if (!lang || lang === 'auto') return autoText;
  return `ALWAYS write ${what} in ${lang}, even if the posting, the form or the base resume is in another language.`;
}

// Perplexity connector from the claude.ai account Claude Code is logged into — no API key needed.
const PERPLEXITY_TOOLS = ['mcp__claude_ai_Perplexity__perplexity_search', 'mcp__claude_ai_Perplexity__perplexity_ask'];

// On in Settings and not known to be missing from the account (checkPerplexity runs at start and on "Test Claude").
const usePerplexity = config => getAgent(config).capabilities.perplexity && config.perplexity && perplexityStatus().found !== false;

function webTools(config) {
  return ['web', ...(usePerplexity(config) ? PERPLEXITY_TOOLS : []), ...(config.extraAllowedTools || [])];
}

// Extra prompt lines telling Claude how to use Perplexity; empty when it is turned off or missing.
function perplexityHint(config, action) {
  if (!usePerplexity(config)) return '';
  if (action === 'search') {
    return `
PERPLEXITY (use it together with WebSearch, it often finds fresh postings WebSearch misses):
- perplexity_search: run several targeted queries (different role titles, technologies, boards, "remote", queries in each
  language the candidate works in) with a recency filter of a month or less, and collect posting URLs from the results.
- perplexity_ask: quick questions like "which companies are hiring remote <target role> right now" or
  "is <posting URL> still open" — use the cited URLs as leads.
- Perplexity answers are leads, not proof: still open each posting with WebFetch before including it, and take all
  posting facts (location, dates, requirements) from the posting page itself.
- If a Perplexity tool fails or is unavailable, just continue with WebSearch/WebFetch.
`;
  }
  return `
If WebFetch cannot read the posting (blocked, empty, login wall), use perplexity_search / perplexity_ask to find the same
posting text elsewhere (other boards, company career page). Never fill in details Perplexity only guesses.
If a Perplexity tool fails or is unavailable, just continue with WebSearch/WebFetch.
`;
}

// Prompt block for the sites and Telegram channels added on the "Sources" tab; empty when there are none.
// links: { [source id]: { links, filtered } } collected beforehand by lib/source-links.js.
function sourcesBlock(list, only, links = {}) {
  if (!list.length) return '';
  const lines = list.map(s => {
    const where = s.kind === 'telegram' ? 'Telegram ' + s.name + ' — read ' + s.url
      : s.kind === 'company' ? `${s.name} — company job board on ${ATS_NAMES[s.ats]} (every new open posting matching the candidate's words is below; do not open the board)`
        : s.kind === 'linkedin' ? `LinkedIn job search ${s.name} (the newest results are below; do not open LinkedIn — WebFetch cannot read it, use the text given; url = the given linkedin.com/jobs/view link)`
          : s.url;
    const head = `- ${where}${s.note ? ' (' + s.note + ')' : ''}`;
    const l = links[s.id];
    if (!l || (!l.links.length && !l.cards.length)) return head;
    const cards = l.cards.map(c => `  <posting url="${c.url}">\n${c.text}\n  </posting>`).join('\n');
    return `${head}${l.cards.length ? `
  Postings already downloaded from this site (start of each page, from the site's structured data — "Posted" there is
  the real publication date, trust it; "Location"/"Location type: TELECOMMUTE" are from the site too; a posting with no
  "Posted" line is the page's own text — take the date from that text if it shows one):
${cards}` : ''}${l.links.length ? `
  More posting links from this site (not downloaded; ${l.filtered ? 'matching the candidate\'s keywords' : 'newest'}):
${l.links.map(u => '    ' + u).join('\n')}` : ''}`;
  });
  return `
CANDIDATE'S OWN SOURCES (${only ? 'search ONLY these — do not use other boards or general web search' : 'check EVERY one of these first, then the rest'}):
${lines.join('\n')}
- Downloaded postings: judge them from the text given; open the URL with WebFetch only when the location / who can
  apply is unclear from that text. Take posted from the "Posted" line. The site may also show a location that is
  just the office (e.g. "Location: PL" with "Location type: TELECOMMUTE") — apply the LOCATION RULES as usual.
- Plain links: judge each by its slug (title, company), open the promising ones with WebFetch and check them like any
  posting. Skip obvious non-fits (art, QA, marketing, hardware...) without opening. If the page shows no date, set
  posted empty (do NOT drop the posting only because the date is unknown).
- Sites without collected links: open the page with WebFetch, follow links to individual postings; if the page needs
  JavaScript or search parameters, try WebSearch with "site:<domain> <role keywords>".
- Telegram channels: the t.me/s/<channel> page is the public web preview with the latest posts. Read the posts, keep
  only job postings. A post that links to a full posting (company site, board) — open that link and use it as url.
  Otherwise use the post link https://t.me/<channel>/<post number> as url and the post text as the posting.
  Use the post date as posted. source = the channel name (e.g. "@channel").
`;
}

// "Where you work from" fields from the Profile tab. An empty country falls back to what the profile text says.
function candidateFacts() {
  const c = store.candidate();
  return {
    place: c.livesIn || "the candidate's country (from the profile)",
    timezone: c.timezone,
    currency: c.currency || 'USD',
    workModes: c.workModes,
    hideRegionLocked: c.hideRegionLocked,
  };
}

const MODE_NAMES = { remote: 'remote', hybrid: 'hybrid', onsite: 'on-site' };
const WORK_MODE_KEYS = Object.keys(MODE_NAMES);

// The candidate's work formats as search rules: which formats to take and what to do with remote roles open
// only to other countries.
function workModeRules({ place, workModes, hideRegionLocked }) {
  const remote = workModes.includes('remote');
  const office = workModes.filter(m => m !== 'remote');
  const lines = [`- The candidate takes only these work formats: ${workModes.map(m => MODE_NAMES[m]).join(', ')}. Skip the others.`];
  if (office.length) {
    lines.push(`- ${office.map(m => MODE_NAMES[m]).join(' and ')} roles fit only with the office in ${place}. Skip roles that need relocation.`);
  } else {
    lines.push('- Skip roles that are on-site, hybrid or need relocation.');
  }
  if (remote && hideRegionLocked) {
    lines.push(`- Skip remote roles whose posting text limits who can apply to countries or regions that do not include
  ${place} (e.g. "US only", "must reside in Canada"). Keep remote roles that do not say (location not confirmed).`);
  } else if (remote) {
    lines.push(`- Remote roles in ANY country are welcome. Include every fully remote role even when the posting limits who can apply
  (a country, a region, a time zone) or does not say — never skip it for that: quote the limit in location_evidence and
  score location by the rubric.`);
  }
  return lines.join('\n');
}

// estimate = false (search): salary_estimate is left out; the "Analyze" step fills it for one posting.
function salaryRules({ place, currency }, estimate = true) {
  if (!estimate) {
    return `
SALARY:
- salary: only the pay range the posting itself states, with its period, in ${currency} (convert other currencies at
  the current rate and keep the original in parentheses). No numbers in the posting = empty. Do not estimate pay.
`;
  }
  return `
SALARY:
- salary: only the pay range the posting itself states, with its period. Always give it in ${currency}: if the posting
  uses another currency, convert it at the current exchange rate, round to a sensible step, and keep the original in
  parentheses, e.g. "${currency} 86,000–108,000 / year (posting: XXX 80,000–100,000)". Note if the posting gives net vs
  gross. No numbers in the posting ("competitive", "negotiable", "DOE") = empty.
- salary_estimate: fill it ONLY when salary is empty. Look up current salary data for this kind of role with WebSearch
  (Glassdoor, Levels.fyi, Payscale, Built In, industry salary surveys for the candidate's field, regional salary stats
  for the company's country, other postings from the same company or similar companies that do show pay). Estimate what THIS candidate can expect:
  the role's level (do not lift a junior/mid role to senior pay), the company's size and country, and that the candidate
  works from ${place} (remote / contract terms as the profile says). Give a realistic range in ${currency} (convert from
  local-currency data at the current rate), per year for salaried roles or per hour for contract roles, a one-sentence
  basis, and the source URLs.
  Similar roles in one search may share the same lookup. Never present the estimate as the posting's own figure.
`;
}

// Scoring, requirements check, salary and location rules — the same for search and for a single posting.
function scoringRules(c, { estimate = true } = {}) {
  return `SCORING RUBRIC (fit_breakdown; fit_score = sum of points):
- stack (max 35): how well the technologies the posting asks for (languages, engines, frameworks, tools) match the
  resume and profile. Nice-to-haves only add; missing nice-to-haves cost little.
- seniority (max 25): can the candidate do this role level, judging by the resume (years, titles, scope)? Roles AT OR
  BELOW the candidate's level get full 25 — the candidate is fine with them, never treat them as "underselling".
  Lower only if the role needs MORE than the candidate has (e.g. more years, director/principal scope, management the
  candidate never did). Never lower any other category because the role is below the candidate's level either.
- domain (max 15): is the type of work among the target roles in the profile? Any role inside those targets gets full
  15. Lower only for work outside them (another industry, or a main stack the profile does not target).
- location (max 15): 15 if working from ${c.place} is allowed OR not confirmed either way (a hybrid or on-site role
  with the office in ${c.place} is allowed); lower only with location_evidence that excludes ${c.place} (then 0).
- preferences (max 10): fit with the profile (language, contract/employee, things the candidate wants or avoids).
  Use only facts stated in the posting — no guessing (e.g. do not assume an employee contract or a country from the
  office city). Unknown = no deduction. Do not deduct again for anything already scored in stack, seniority, domain
  or location (role scope, level, type of work, location).
Every note must name concrete facts from the posting and the resume, not generic phrases.

REQUIREMENTS CHECK (requirements): list every concrete skill/experience requirement and nice-to-have from the posting
(skip generic soft skills like "team player"). in_resume = true only if the resume or profile clearly shows it, with
the fact in evidence. Related-but-different experience (a similar tool or library, not the one asked for) is
in_resume = false, and say what related experience exists in evidence prefixed with "Related: ".
${salaryRules(c, estimate)}
LOCATION RULES (important):
- Only state a location restriction (e.g. "Poland only", "US residents only") if the posting text you actually read says so.
  Copy that text word for word into location_evidence.
- Never infer a restriction from the company's country, office city, the language of the title, or where the job is
  cross-posted. If the posting does not state it (or you could not open the page), set remote to "Unconfirmed",
  leave location_evidence empty, and do NOT lower fit_score for location — say "location not confirmed" in fit_reason.
- Lower fit_score for location only when location_evidence clearly excludes someone living in ${c.place}.
- A line "On the employer's own posting (...): Work Model: Hybrid" (or similar) was read on the employer's own page
  for this job: it is stated by the posting. Use it for work_mode / remote and quote it in location_evidence.
- work_mode: remote, hybrid or onsite as the posting states it; unknown if it does not say.
- can_apply_from: yes if the posting allows working from ${c.place} (or a hybrid/on-site office is in ${c.place});
  no only when location_evidence clearly excludes ${c.place} or the office is outside it; unknown otherwise.`;
}

function context() {
  const resume = store.readText(store.FILES.resume).trim();
  const ownProfile = store.readText(store.FILES.profile).trim();
  const extras = store.readText(store.FILES.extras).trim();
  if (!resume) throw new Error('Resume is empty. Open the "Resume" tab and paste your CV first.');
  // profile: with the conditional resume lines, as facts for scoring and answers; Generate uses ownProfile + extras.
  return { resume, profile: store.withExtras(ownProfile), ownProfile, extras };
}

// Postings per Claude run in a search, and how many of the downloaded ones (closest to the resume first) are checked.
const SEARCH_BATCH = 40;
const MAX_SEARCH_CARDS = 160;

// Runs the async jobs at most n at a time; results in the same order.
async function inParallel(jobs, n) {
  const out = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      checkCancelled();
      const i = next++;
      out[i] = await jobs[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, worker));
  return out;
}

// Downloaded postings for one search batch.
function batchBlock(items) {
  return '\nPOSTINGS:\n' + items.map(({ source, card }) =>
    `<posting url="${card.url}" source="${card.source || (source.kind === 'linkedin' ? 'LinkedIn' : source.name)}">\n${card.text}\n</posting>`).join('\n') + '\n';
}

// Rules shared by the batch runs and the web run of a search.
function searchRules({ maxAge, cutoff, exclude, facts }) {
  return `- Skip anything marked closed, archived, expired, "вакансия в архиве".
${maxAge ? `- Only include postings published within the last ${maxAge} days (on or after ${cutoff}). Skip older ones.
` : ''}- Always fill posted as YYYY-MM-DD. Convert relative dates ("3 weeks ago", "2 дня назад") using today's date.
  Leave it empty only if the posting shows no date at all.
${workModeRules(facts)}
- The profile's "Not interested in" list holds the candidate's reasons for skipping earlier jobs. Skip postings
  those reasons clearly apply to.
${exclude.length ? `- The candidate does NOT want roles whose title mentions any of: ${exclude.join(', ')}. Skip them.
` : ''}- Do not return duplicates.
- url must be the direct posting URL, not a search results page, whenever possible.
- Do not invent postings. If nothing fits, return an empty list.`;
}

// maxAgeDays: only postings published within this many days (0 = any age); defaults to 30.
// sourcesOnly: look only at the sites / Telegram channels from the "Sources" tab (and the built-in LinkedIn searches).
async function search({ onLog, maxAgeDays, sourcesOnly = false } = {}) {
  const config = store.config();
  const { resume, profile } = context();
  const filter = store.sourceFilter();
  const cand = store.candidate();
  const linkedInAuto = config.linkedin ? builtInSearches(cand.livesIn, filter.include, cand.workModes.includes('remote')) : [];
  // The shared index of company boards (lib/company-index.js) is a built-in source like LinkedIn: not listed on the Sources tab.
  const indexSource = config.companyIndex ? [{ id: 'company-index', kind: 'index', name: 'Company boards' }] : [];
  let mySources = store.sources().filter(s => s.enabled).concat(linkedInAuto, indexSource);
  if (sourcesOnly && !mySources.length) throw new Error('No sources turned on. Add companies, sites or Telegram channels on the "Extra sources" tab.');
  const today = store.localDay();
  const maxAge = maxAgeDays != null ? maxAgeDays : 30;
  // Claude is only told about jobs that could still turn up: posted (or, with no date, found) within maxAge days.
  // Older ones fail the age rule anyway, and duplicates are dropped by URL afterwards (store.addJobs).
  const knownSince = maxAge ? store.localDay(Date.now() - maxAge * 86400000) : '';
  const known = store.jobs()
    .filter(j => j.url && (!knownSince || (j.posted || String(j.foundAt || '').slice(0, 10)) >= knownSince))
    .map(j => j.url).slice(-300);
  const knownUrls = new Set(store.jobs().map(j => store.normalizeUrl(j.url)));
  // Company boards and LinkedIn list more postings than go to Claude: the ones closest to the resume go first.
  const query = resumeQuery(resume, profile, filter.include);
  // "developer", "engineer" alone let in any developer posting: the collectors match on the specific words.
  const lookFor = store.strongWords(filter.include);
  const links = {};
  for (const s of mySources.filter(x => x.kind === 'site')) {
    checkCancelled();
    if (onLog) onLog(`Collecting posting links from ${s.name}…`);
    try {
      const r = await collectLinks(s, { maxAgeDays: maxAge, include: lookFor, exclude: filter.exclude, onLog });
      r.links = r.links.filter(u => !knownUrls.has(store.normalizeUrl(u)));
      r.cards = r.cards.filter(c => !knownUrls.has(store.normalizeUrl(c.url)));
      links[s.id] = r;
    } catch (e) { if (onLog) onLog(`${s.name}: could not collect links (${e.message})`); }
  }
  for (const s of mySources.filter(x => x.kind === 'company')) {
    checkCancelled();
    if (onLog) onLog(`Reading open postings of ${s.name} (${ATS_NAMES[s.ats]})…`);
    try {
      const r = await collectBoard(s, { maxAgeDays: maxAge, include: lookFor, exclude: filter.exclude,
        known: u => knownUrls.has(store.normalizeUrl(u)), query, onLog });
      links[s.id] = r;
      if (r.name && r.name !== s.name) { store.updateSource(s.id, { name: r.name }); s.name = r.name; }
    } catch (e) { if (onLog) onLog(`${s.name}: could not read the board (${e.message})`); }
  }
  // The index covers every other board; the ones added by hand above are read whole, so they are left out here.
  if (indexSource.length) {
    checkCancelled();
    try {
      const index = await ensureIndex({ onLog });
      if (index) {
        const skip = new Set(mySources.filter(x => x.kind === 'company').map(x => `${x.ats}:${String(x.slug).toLowerCase()}`));
        links['company-index'] = await collectIndex({ index, maxAgeDays: maxAge, include: lookFor, exclude: filter.exclude,
          known: u => knownUrls.has(store.normalizeUrl(u)), query, skip, onLog });
      }
    } catch (e) {
      checkCancelled();
      if (onLog) onLog(`Company boards index: skipped (${e.message})`);
    }
  }
  // LinkedIn links of the same posting differ (pl.linkedin.com/jobs/view/<slug>-<id>), so known ones are matched by id.
  // Searches overlap (a posting in your country is also a worldwide one): each takes only what the earlier ones did not.
  const knownLinkedIn = new Set(store.jobs().map(j => jobId(j.url)).filter(Boolean));
  for (const s of mySources.filter(x => x.kind === 'linkedin')) {
    checkCancelled();
    if (onLog) onLog(`Reading LinkedIn search ${s.name}…`);
    try {
      const r = await collectLinkedIn(s, { maxAgeDays: maxAge, include: lookFor, exclude: filter.exclude,
        known: u => knownLinkedIn.has(jobId(u)), readable: resume + '\n' + profile, query, onLog });
      for (const c of r.cards) knownLinkedIn.add(jobId(c.url));
      links[s.id] = r;
    } catch (e) { if (onLog) onLog(`LinkedIn ${s.name}: could not read the search (${e.message})`); }
  }
  const cutoff = store.localDay(Date.now() - maxAge * 86400000);
  const facts = candidateFacts();
  const head = `Today is ${today}. You are a job-search assistant for one candidate.

CANDIDATE PROFILE AND PREFERENCES:
${profile || '(none given)'}

CANDIDATE RESUME:
${resume}
`;
  const rules = searchRules({ maxAge, cutoff, exclude: filter.exclude, facts });
  const started = Date.now();
  let costUsd = 0;
  const notes = [];
  const run = async (prompt, tools, label) => {
    try {
      const r = await runAgent({ prompt, schema: SEARCH_SCHEMA, action: 'search', tools, config, cwd: store.WORK,
        timeoutMs: config.searchTimeoutMinutes * 60 * 1000, onLog });
      costUsd += r.costUsd || 0;
      const data = r.data || {};
      if (data.notes) notes.push(data.notes);
      const jobs = Array.isArray(data) ? data : (data.jobs || []);
      if (onLog) onLog(`${label}: ${jobs.length} fitting posting(s)`);
      return jobs;
    } catch (e) {
      checkCancelled();
      if (onLog) onLog(`${label} failed: ${e.message}`);
      return null;
    }
  };

  // Every downloaded posting (company boards, LinkedIn, sites) is checked in batches, each by its own Claude run.
  // One run with all of them plus a web search skimmed hundreds of postings and returned a handful.
  const items = [];
  for (const s of mySources) {
    for (const card of (links[s.id] && links[s.id].cards) || []) {
      items.push({ source: s, card, title: (card.text.match(/^Title: (.*)$/m) || [])[1] || '', body: card.text });
    }
  }
  rankByResume(items, query);
  const kept = items.slice(0, MAX_SEARCH_CARDS);
  if (items.length > kept.length && onLog) {
    onLog(`${items.length} postings downloaded — the ${kept.length} closest to your resume go to Claude`);
  }
  const batches = [];
  for (let i = 0; i < kept.length; i += SEARCH_BATCH) batches.push(kept.slice(i, i + SEARCH_BATCH));

  // The web run: general web search, Telegram channels, sites with nothing downloaded and their plain links.
  const webSources = mySources.filter(s => s.kind === 'telegram'
    || (s.kind === 'site' && !(links[s.id] && links[s.id].cards.length && !links[s.id].links.length)));
  const webLinks = {};
  for (const s of webSources) if (links[s.id]) webLinks[s.id] = { ...links[s.id], cards: [] };
  const runWeb = !sourcesOnly || webSources.length > 0;
  if (!batches.length && !runWeb) {
    if (onLog) onLog('No new postings in your sources — Claude was not run');
    return { added: 0, found: 0, tooOld: 0, notes: 'nothing new in your sources', costUsd: 0, durationMs: 0 };
  }

  const batchTools = getAgent(config).id === 'codex' ? ['web'] : ['WebFetch'];
  const tasks = batches.map((b, i) => () => {
    if (onLog) onLog(`Checking postings ${i + 1}/${batches.length} (${b.length})…`);
    return run(`${head}
TASK:
Below are ${b.length} job postings already downloaded from the candidate's sources. Check EVERY one of them and return
EVERY posting that fits the candidate's target roles — there is no limit on how many; do not pick only the best few.
- Judge each from the text given. Open its url with WebFetch only when the text is cut off before saying whether the
  role is remote or still open. Do not open linkedin.com links — use the text given.
- A "Posted" line is the real publication date from the site, trust it. Without one, take the date from the text.
- url = the url of the <posting>; source = the name in its source attribute.
${batchBlock(b)}
RULES:
${rules}

${scoringRules(facts, { estimate: false })}`, batchTools, `Postings ${i + 1}/${batches.length}`);
  });
  if (runWeb) {
    tasks.push(() => {
      if (onLog) onLog('Searching the web…');
      return run(`${head}
TASK:
${sourcesOnly ? `Find currently OPEN job postings that fit this candidate in the sources listed below.
` : `Search the web for currently OPEN job postings that fit this candidate. Cast a wide net: general web search,
remote job boards (e.g. We Work Remotely, Wellfound, Arc.dev, RemoteOK, Lemon.io), boards for the candidate's
industry and region (any the profile names, plus others you know that fit the target roles, languages and location),
company career pages (Greenhouse, Lever, Workable,
Breezy, BambooHR)${linkedInAuto.length ? '. LinkedIn is already searched — do not search it again'
    : ' and best-effort LinkedIn (e.g. search "site:linkedin.com/jobs ...")'}.
Postings already downloaded from the candidate's sources are checked separately — this run is for everything else.
${perplexityHint(config, 'search')}`}${sourcesBlock(webSources, sourcesOnly, webLinks)}
RULES:
${rules}
- Return at most ${config.maxJobsPerSearch} best matches, sorted by fit_score descending.
- Open the posting page with WebFetch when possible to check it is still open and where it can be done from.

${scoringRules(facts, { estimate: false })}

ALREADY KNOWN (skip these):
${known.length ? known.join('\n') : '(none yet)'}`, webTools(config), 'Web search');
    });
  }
  const results = await inParallel(tasks, Math.max(1, config.maxParallel || 1));
  checkCancelled();
  if (results.every(r => r === null)) throw new Error('Every Claude run of this search failed — see the log');

  // The same posting can come from two sources (a company board and LinkedIn): keep the first.
  const seen = new Set();
  const all = results.flat().filter(j => {
    if (!j || !j.title) return false;
    const key = store.normalizeUrl(j.url) || ((j.company || '') + '|' + j.title).toLowerCase();
    return !seen.has(key) && seen.add(key);
  });
  // Claude does not always follow the age rule — drop postings with a known date older than the limit.
  const fresh = maxAge ? all.filter(j => !(store.postedAgeDays(j.posted) > maxAge)) : all;
  const tooOld = all.length - fresh.length;
  if (tooOld && onLog) onLog(`Skipped ${tooOld} posting(s) older than ${maxAge} days`);
  // Same for the "hide words" filter from the Sources tab.
  const unhidden = fresh.filter(j => !store.hasWord(j.title, filter.exclude));
  if (fresh.length > unhidden.length && onLog) onLog(`Hid ${fresh.length - unhidden.length} posting(s) by your filter words`);
  // And the work format: Claude does not always skip formats the candidate does not take or regions closed to them.
  const fitsFormat = j => {
    const mode = j.work_mode;
    if (WORK_MODE_KEYS.includes(mode) && !facts.workModes.includes(mode)) return false;
    if (j.can_apply_from !== 'no') return true;
    if (mode === 'hybrid' || mode === 'onsite') return false;
    return !(facts.hideRegionLocked && String(j.location_evidence || '').trim());
  };
  const list = unhidden.filter(fitsFormat);
  if (unhidden.length > list.length && onLog) {
    onLog(`Hid ${unhidden.length - list.length} posting(s) not matching your work format / limited to other countries`);
  }
  list.sort((a, b) => (b.fit_score || 0) - (a.fit_score || 0));
  const added = store.addJobs(list, 'search');
  return { added: added.length, found: list.length, tooOld, notes: notes.join(' · '), costUsd, durationMs: Date.now() - started };
}

async function analyze(input, { onLog, refreshId, savedText = '' } = {}) {
  const config = store.config();
  const { resume, profile } = context();
  const isUrl = /^https?:\/\//i.test(input.trim());
  // Download the page here first: job sites often render with JavaScript and Claude's own fetch then sees an empty page.
  let pageText = isUrl ? await fetchPosting(input.trim()) : '';
  if (isUrl && !pageText && savedText) {
    pageText = savedText;
    if (onLog) onLog('Could not download the page again — using the posting text saved earlier');
  } else if (onLog) onLog(isUrl ? (pageText ? `Downloaded posting text (${pageText.length} chars)` : 'Could not download the page, Claude will try') : 'Using pasted text');
  const postingBlock = !isUrl
    ? 'JOB POSTING TEXT:\n' + input.trim()
    : pageText
      ? `JOB POSTING URL: ${input.trim()}\n\nPOSTING TEXT (already downloaded from that URL — use it; open the URL only if something important is missing):\n${pageText}`
      : `JOB POSTING URL (open it with WebFetch; if blocked or empty, search the web for the same posting elsewhere):\n${input.trim()}\n${perplexityHint(config, 'analyze')}`;
  const today = store.localDay();
  const prompt = `Today is ${today}. You help one candidate evaluate a job posting.

CANDIDATE PROFILE AND PREFERENCES:
${profile || '(none given)'}

CANDIDATE RESUME:
${resume}

${postingBlock}

Extract the posting details and rate the candidate's fit. Return a JSON object with a "jobs" array containing exactly
one item. If the posting is clearly closed, say so in fit_reason and give fit_score 0.
${scoringRules(candidateFacts())}
posted: the publication date as YYYY-MM-DD; convert relative dates ("3 weeks ago") using today's date; empty if not shown.
If you cannot read the posting at all (page blocked and not found elsewhere), return {"jobs": []} — do not guess.`;

  const runOnce = async () => {
    const { data } = await runAgent({
      prompt,
      schema: ANALYZE_SCHEMA,
      action: 'analyze',
      // Web tools also for pasted text: the salary estimate needs a web lookup.
      tools: webTools(config),
      config,
      cwd: store.WORK,
      timeoutMs: 6 * 60 * 1000,
      onLog,
    });
    return (Array.isArray(data) ? data : data.jobs || [])[0];
  };
  let item;
  try { item = await runOnce(); } catch (e) { if (onLog) onLog('First attempt failed: ' + e.message); }
  if (!item) {
    // Pages sometimes fail to load on the first try — one automatic retry before giving up.
    if (onLog) onLog('Retrying once…');
    item = await runOnce();
  }
  if (!item) throw new Error('Could not open this posting. Copy the posting text from the page and paste it instead of the link.');
  if (isUrl && !item.url) item.url = input.trim();
  item.posting_text = pageText || (isUrl ? '' : input.trim());
  if (refreshId) {
    const job = store.refreshJob(refreshId, item);
    if (!job) throw new Error('Job not found');
    return { refreshed: true, job };
  }
  const added = store.addJobs([item], 'manual');
  if (!added.length) throw new Error('This posting is already in your list');
  return { added: 1, job: added[0] };
}

// lang: one-off language for this CV + cover letter (from the Generate box); empty = the Settings tab values.
// ATS numbers for the docs view: base resume vs tailored CV, plus what the code checks flagged.
function atsReport(cv, resume, profile, jobKeywords) {
  if (!jobKeywords || !jobKeywords.role && !(jobKeywords.required_skills || []).length) return {};
  const source = resume + '\n\n' + profile;
  return {
    ats: { base: ats.score(resume, jobKeywords, source), cv: ats.score(cv, jobKeywords, source) },
    warnings: ats.factCheck(source, cv, jobKeywords),
    writing: ats.writingIssues(cv),
  };
}

// Writing rules for resume bullets, shared by Generate and its second pass (ats.writingIssues checks the same).
const BULLET_RULES = `Each bullet: action verb, what was built, how or with what, result. One idea, at most ~35 words.
  No "I" / "my". No em dashes or double hyphens: use a comma or a new sentence. No stock phrases ("spearheaded",
  "leveraged", "utilized", "orchestrated", "cutting-edge", "results-driven"). Never open a bullet with
  "Responsible for", "Helped with", "Worked on", "Involved in".`;

// The CV must read as the candidate's own edit, not as AI output. Shared by Generate, its second pass and the
// 2-page fit, so every step follows it.
const NATURAL_RULES = `The result must read as if the candidate edited the resume by hand, not as AI output:
  - Facts that come only from the profile (including answers to questions) go where they happened: a bullet
    under the job or project they belong to, or a Skills entry. Don't stack them at the top. At most one of them
    in the summary, and never as its first sentence.
  - Don't move everything relevant to the front. The summary's first sentence stays the base resume's first
    sentence; inside a job, move up only the 1-2 bullets that matter most, the rest keep the base order.
  - Keep the base resume's voice: its sentence length, its plain wording, its punctuation. No added flourishes
    ("that drive them", "seamless", "end-to-end", "at scale", "passionate"), no lists of three for rhythm, no
    sentence that only restates the posting's needs. If a new sentence sounds more polished than the ones around
    it, make it plainer.
  - The summary never repeats a bullet: no summary sentence copies or nearly copies a line from Work Experience.
    A summary sentence about a job says it shorter and in other words than that job's bullet.
  - A keyword is never worked in as an extra item of a list ("implementing, debugging and stabilizing"): if it
    doesn't fit the sentence plainly, leave it out.
  - Not every section has to lead with a posting keyword; leave lines that already work as they are.`;

// Where a keyword may go, shared by Generate and its second pass: a term only lands where it belongs.
const PLACEMENT_RULES = `Put each term only where it belongs. A Skills line holds only items of its own category
  (a tool in Tools, a framework or engine in its own line, a language in Languages). Methodologies holds only
  process frameworks (Agile, Scrum, Kanban, Waterfall, TDD and the like). Work practices and activities are not
  Skills entries: code review, prototyping, mentoring, documentation, debugging, SDK integration, pair programming,
  testing, refactoring and the like go only into a bullet where that work really happened, or nowhere.
  Never put experience, titles, product names, company names, project types or qualifiers ("enterprise", "shipped",
  "5+ years", "large-scale") into a Skills line. Such terms go into the summary or a bullet whose work they
  truthfully describe, or nowhere.
  When the posting names an umbrella term and the resume shows a specific case of it, write both in the normal
  form of that line (e.g. "Agile (Scrum, Kanban)" in Methodologies when the resume lists Scrum and Kanban).
  Never add an entry just to carry a keyword.`;

function fixPrompt(cv, resume, profile, add, bad, title, weak = [], thin = []) {
  return `You are correcting a resume that was tailored to a job posting. Change as little as possible.
${title ? `
TITLE LINE: the line under the name doesn't name the role. Start it with "${title}" (add "Senior" or another level
only if the base resume shows it), then " | " and the candidate's specialization from the current line.
` : ''}
${add.length ? `KEYWORDS TO WORK IN (the posting asks for them and the base resume or profile shows the candidate has them):
${add.map(k => '- ' + k).join('\n')}
Put each one where the base resume supports it. A technology, tool, engine system or language goes into the Skills
line of its category. A practice or activity (code review, prototyping, documentation, mentoring and the like) goes
only into an existing bullet whose work it truthfully describes, never into Skills. Change at most 2 existing
bullets or the summary. Adding nothing is fine. In a changed line keep every number, name and tool it already has and add
nothing except the keyword. Don't add new bullets. If a keyword fits no place, leave it out.
${PLACEMENT_RULES}
` : ''}${bad.length ? `
UNSUPPORTED CLAIMS (not found in the base resume or profile):
${bad.map(b => `- ${b.kind === 'number' ? 'number' : 'skill'} "${b.value}" in: ${b.line}`).join('\n')}
Fix each one: use the number or wording the base resume actually has, or drop the claim. If the base resume or
profile does support it in other words, keep it.
` : ''}${weak.length ? `
WEAK BULLETS TO REWRITE (problem | text):
${weak.map(w => `- ${w.kind} | ${w.line}`).join('\n')}
Rewrite only these lines. Every number, name, product, tool and skill of the line must stay; add no new ones.
Never invent a metric: if the line has no number, state the outcome or scope it already implies.
` : ''}${thin.length ? `
RECENT JOBS CUT TOO SHORT (job | bullets now → at least):
${thin.map(j => `- ${j.head} | ${j.have} → ${j.need}`).join('\n')}
Bring back that job's bullets from the base resume, the most relevant to the posting first, worded as in the base
resume (shortened is fine), until it has at least that many. To keep the length, drop the same number of bullets
elsewhere, in this order: pet projects, sub-project prototypes, the oldest or least relevant jobs.
` : ''}
Rules: never invent employers, titles, dates, projects, technologies, numbers or achievements. Keep the exact
Markdown layout, section order, header, links and language of the current CV. Every line you were not asked to
fix stays exactly as it is in the current CV: don't bring back the base resume's title line, wording or bullet
order, and don't drop bullets except as asked above. In every line you change:
${BULLET_RULES}
${NATURAL_RULES}

CANDIDATE PROFILE (also a source of truth):
${profile || '(none)'}

BASE RESUME (source of truth):
${resume}

CURRENT TAILORED CV (return it in full, with only the fixes above):
${cv}`;
}

// The second pass may only add keywords and reword lines: a number of the first version that it wasn't asked
// to fix must survive, and it must not leave more unsupported claims than it got.
// It also must not lose the role in the title line or posting keywords the first version had.
function fixLostFacts(before, after, bad, source, jobKeywords) {
  const drop = new Set(bad.filter(b => b.kind === 'number').map(b => b.value));
  const kept = ats.numbers(after);
  const lost = [...ats.numbers(before)].filter(n => !drop.has(n) && !kept.has(n));
  const badKw = new Set(bad.filter(b => b.kind === 'keyword').map(b => b.value));
  const has = new Set(ats.coveredKeywords(after, jobKeywords));
  const lostKw = ats.coveredKeywords(before, jobKeywords).filter(k => !badKw.has(k) && !has.has(k));
  return lost.length > 0 || lostKw.length > 0 || ats.factCheck(source, after, jobKeywords).length > bad.length;
}

const wordCount = s => String(s || '').split(/\s+/).filter(Boolean).length;

// How the base resume fills pages in the app's layout: { fill: 2.5 pages, perPage: words per full page }.
async function baseLayout(resume) {
  const fill = await cvFill(resume);
  return { fill, perPage: Math.round(wordCount(resume) / fill) };
}

// The CV may take up to 2 pages, and when the base resume is longer than that, it should fill them.
const FULL_FROM = 1.85;   // pages: below this a CV made from a longer base resume gets content back
const FULL_AIM = 1.93;    // pages aimed at when adding or cutting

// "Always fit on 2 pages" (Settings): makes the real PDF; while it has more pages asks Claude to cut, and when the
// base resume is longer than 2 pages but the CV leaves much of page 2 empty, asks Claude to bring content back.
async function fitTwoPages(cv, { resume, profile, jobKeywords, config, onLog, base, letter = '' }) {
  const log = m => onLog && onLog(m);
  const fillUp = base && base.fill > 2;
  let fits = null;          // last version known to fit on 2 pages
  let added = false;
  for (let attempt = 1; attempt <= 4; attempt++) {
    let pages, fill;
    try {
      pages = await cvPages(cv);
      fill = fillUp ? await cvFill(cv) : 0;
    } catch (err) { log('Could not count CV pages: ' + err.message); return fits || cv; }
    const words = wordCount(cv);
    if (pages <= 2) {
      fits = cv;
      if (!fillUp || added || fill >= FULL_FROM || attempt === 4) {
        log(`CV fits on ${pages} page(s)` + (fillUp ? ` (${fill.toFixed(1)} pages filled)` : ''));
        return cv;
      }
    } else if (attempt === 4) {
      if (fits) { log(`CV went over 2 pages again; keeping the version that fits`); return fits; }
      log(`CV is still ${pages} pages after shortening; trim it by hand`);
      return cv;
    }
    const grow = pages <= 2;
    // Words per page from this CV's own fill when it was measured, else from its page count.
    const target = fill ? Math.round(words * FULL_AIM / fill) : Math.round(words * 2 / pages * 0.92);
    if (grow) {
      added = true;
      log(`CV fills only ${fill.toFixed(1)} of 2 pages (${words} words): adding content from the base resume, to ~${target} words`);
    } else {
      log(`CV is ${pages} pages (${words} words): shortening to ~${target} words`);
    }
    const shared = `Keep: every employer, title and date, every [text](url) link, these posting keywords where present
(${poolList(jobKeywords)}), and all numbers in the bullets you keep. Keep every bullet that directly shows a
requirement of the posting (e.g. a mobile port for a mobile role), even in an old job.${letter ? `
Keep the bullets behind every fact the cover letter below mentions: the letter and the CV must not disagree.
COVER LETTER (for reference only, don't change it):
${letter}
` : ''}
Same Markdown layout, section order and language. Facts only from the base resume and the profile: never invent
employers, titles, dates, projects, technologies, numbers or achievements.
${NATURAL_RULES}

BASE RESUME (source of truth, for reference only):
${resume}

CANDIDATE PROFILE (for reference only):
${profile || '(none)'}
`;
    const prompt = grow
      ? `This tailored resume leaves much of its second A4 page empty, while the base resume has more to say. Fill the
2 pages: it is ${words} words now; bring it to about ${target} words (not more: it must still fit on 2 pages).

How to add, in this order: bring back bullets from the base resume that the tailored version dropped, the most
relevant to the posting first (recent or relevant jobs up to 5-6 bullets, old or unrelated ones 2-3); restore detail
that was shortened away (numbers, scope, tools) in the bullets that stay; bring back skill entries and sections that
help this job. Prefer what the posting's keywords point to. Rewrite what you bring back in the same style as the
rest (tight, starting with a strong verb), keep the wording of what is already there.
${shared}
RESUME TO EXTEND (return it in full):
${cv}`
      : `Shorten this tailored resume so its PDF fits on 2 A4 pages. It is ${pages} pages and ${words} words now;
bring it to about ${target} words.

How to cut, in this order: pet projects and sub-project prototypes first (shorten to one line or drop), then
bullets of the oldest or least relevant jobs (down to 1-2 each), then the rest. The two most recent jobs keep at
least 3 bullets each (all of them if they have fewer); keep bullets about working with other teams when the
posting asks for that. Then merge overlapping bullets, shorten long bullets, shorten skill lines, drop sections that don't help this job (e.g. a long list of shipped titles can become one line:
"[Title A](url), [Title B](url)" — every item keeps its link).
Never touch the summary: leave it word for word. Change nothing else: keep the wording of what stays. Add nothing new.
${shared}
RESUME TO SHORTEN (return it in full):
${cv}`;
    try {
      const { data } = await runAgent({
        prompt,
        schema: FIX_SCHEMA,
        action: 'tailor',
        config,
        cwd: store.WORK,
        timeoutMs: 5 * 60 * 1000,
        onLog,
      });
      if (!data.cv_markdown) return fits || cv;
      const next = ats.keepJobOrder(ats.cleanPhrases(data.cv_markdown), resume);
      const source = resume + '\n\n' + (profile || '');
      if (grow && ats.factCheck(source, next, jobKeywords).length > ats.factCheck(source, cv, jobKeywords).length) {
        log('Added content had an unsupported claim; keeping the shorter CV');
        return cv;
      }
      cv = next;
    } catch (err) {
      log((grow ? 'Adding content failed, keeping the shorter CV: ' : 'Shortening failed, keeping the longer CV: ') + err.message);
      return fits || cv;
    }
  }
  return fits || cv;
}

const atsTermList = kw => [kw.role && 'Role: ' + kw.role,
  (kw.required_skills || []).length && 'Must-have: ' + kw.required_skills.join(', '),
  (kw.preferred_skills || []).length && 'Nice-to-have: ' + kw.preferred_skills.join(', '),
  (kw.keywords || []).length && 'Other terms: ' + kw.keywords.join(', ')].filter(Boolean).join('\n');

const poolList = kw => [...(kw.required_skills || []), ...(kw.preferred_skills || []), ...(kw.keywords || [])].join(', ') || 'none';

// The letter carries no links (the resume has them): drops URLs and the "Name:" left in front of one.
function noLinks(text) {
  return String(text || '')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|www\.)[^)]*\)/g, '$1')
    .replace(/(^|[.!?]\s+)[^\n.:!?]{1,60}:[ \t]*(?:https?:\/\/|www\.)\S+/gm, '$1')
    .replace(/[ \t]*\(?(?:https?:\/\/|www\.)[^\s)]+\)?/g, '')
    .replace(/[ \t]+([.,;])/g, '$1')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Rules for the cover letter, shared by Generate (CV + letter) and the letter-only Regenerate.
// max: the longest letter in characters; short limits get a 1-2 sentence note, longer ones a few paragraphs.
function letterRules(job, letterLang, max) {
  const short = max < 500;
  const paras = max < 900 ? '2 short paragraphs' : max < 1600 ? '3 short paragraphs' : '3-4 short paragraphs';
  const matches = max < 900 ? 'ONE strongest match' : max < 1600 ? '1-2 strongest matches' : '2-3 strongest matches';
  return `- AT MOST ${max} CHARACTERS IN TOTAL, counting spaces, line breaks, the greeting, the sign-off and the name
  (about ${Math.round(max / 6.5)} words at most). Write it to this size from the start: a complete, natural message,
  not a longer letter cut down, no sentence that breaks off. Shorter is fine when there is nothing more worth saying.
  Plain text, no bullet lists, no links or URLs of any kind (the resume carries them). Count the characters before
  answering; if it is over, rewrite it shorter.
  ${langRule(letterLang, 'the cover letter', "Write it in the posting's language (English if the language is unclear).")}
  Facts only from the resume and profile: never invent employers, projects, numbers or achievements. No clichés or
  generic praise ("innovative company", "perfect candidate"). Naming one detail of the posting in your own words is
  fine; quoting or restating the posting is not.
- Tone: a peer stating facts, not someone trying to please. No flattery or compliments to the company, its product
  or team ("I admire", "impressive", "inspiring", "I love what you're building", "dream job"), no eagerness or
  gratitude ("thrilled", "excited", "passionate", "honored", "thank you for considering"), no superlatives about the
  candidate. Say what the candidate did and how it fits the work; let that carry the interest.
- Plan silently first: from the posting's location, pick the sign-off conventions (US / UK:
  "Sincerely" or "Kind regards", AU / NZ: "Kind regards"; the local equivalent in other languages; neutral if the
  region is unclear). From the employer type, pick the tone: plain and direct for small companies, startups and tech,
  measured for large corporations. Pick the ${matches}: relevance beats impressiveness.
- Layout: greeting line, ${short ? '1-2 sentences' : paras + ' of prose'}, sign-off line with the candidate's name.
${String(job.company || '').trim() && !/^(unknown|n\/a|none|-+)$/i.test(String(job.company).trim())
  ? `- Greeting: "Hello ${String(job.company).trim()}," (the company name as it is commonly written, without "Inc", "Ltd", "GmbH" etc.)
  or its equivalent in the letter's language. No person's names, not "Dear Hiring Manager".`
  : `- Greeting: the posting has NO company name, so the greeting is just "Hello," (or its equivalent in the letter's
  language). Add nothing after "Hello": no company, no team, no person, not "Hiring Manager", and never guess or
  invent a company name anywhere in the letter.`}
- Opening: a concrete fact from the resume that matters most for this posting, stated plainly. Never open with
  "I am writing to express my interest", "I'm applying for..." or any excitement.
- State facts and let the reader connect them to the job. No bridge sentences that stretch the candidate's work
  to cover what the posting asks for and the resume doesn't show ("so X is familiar to me", "so I know the side
  where A meets B", "which is exactly what your team needs"). No sentences that sum the candidate up in the
  abstract ("tools for designers are what I've done most"). Each sentence says one thing the candidate did.${short ? ' Add one achievement and its number from the resume.' : `
- Body: the most relevant achievements, what was built and its result, with the resume's numbers, described in the
  posting's terms where the resume truly supports them. Don't retell the whole resume.${max >= 1200 ? `
- Why this company: at most one plain sentence linking a specific product, project or challenge named in the
  posting to the candidate's own experience; a fact, not praise. Skip it if there is nothing concrete.` : ''}`}
- Use only facts the tailored resume also shows (when writing it together with the CV: facts from cv_markdown), so
  the letter and the CV never disagree.
- Closing: ${short ? 'if it fits, a few words that they are open to a call' : "one short, matter-of-fact sentence that they're open to a call; it may name the area of the team's work their experience fits, but never claim they can take on a specific tool or system the posting names and the resume doesn't show"};
  no "I hope", no "would love to". Then a short sign-off with the name (e.g. "Kind regards, <name>", or the local equivalent).
- Sound like a person writing a quick note, not AI and not a resume retold in prose:
  - Paragraphs don't share a template: never start two paragraphs (or two sentences in a row) the same way, like
    "At X I...", "At Y I...". Vary the order: sometimes the work first, sometimes the company, sometimes the result.
  - Plain sentences of mixed length, some short. Contractions are fine (I've, I'm, didn't). No polished
    flourishes, no lists of three for rhythm, no dashes used as asides, no sentence that crams several features
    into one list.
  - Don't copy bullet wording from the CV: tell the same fact the way you'd say it to a colleague, with fewer
    details and fewer feature names.
  - Leave things out. Two facts told plainly beat five packed in.
  A fact the candidate added recently (profile answers) is not automatically the opening; open with whatever
  truly matches the posting best.
- NEVER mention gaps, missing requirements, weaknesses or what the candidate hasn't done ("to be direct about
  gaps", "my experience is limited to..."). The "missing" list is for the report only.
- NEVER mention salary, rate, contract type, start date, notice period, visas, references, time zones, working
  hours, or promise to send anything.`;
}

async function tailor(jobId, { onLog, extra = '', lang = '' } = {}) {
  const config = store.config();
  const cvLang = lang || config.languages.cv;
  const letterLang = lang || config.languages.letter;
  // profile here is the candidate's own text; the conditional lines (extras) go in only when the posting asks for them.
  const ctx = context();
  const { resume, extras } = ctx;
  let profile = ctx.ownProfile;
  const job = store.jobs().find(j => j.id === jobId);
  if (!job) throw new Error('Job not found');
  let postingText = job.postingText || '';
  if (!postingText && job.url) {
    postingText = await fetchPosting(job.url);
    if (postingText) store.updateJob(jobId, { postingText });
  }
  const prevKw = (store.docs(jobId).meta || {}).jobKeywords;
  const savedKeywords = prevKw && (prevKw.role || (prevKw.required_skills || []).length) ? prevKw : null;
  // With "Always fit on 2 pages", the word budget comes from how the base resume fills this layout.
  let base = null;
  if (config.cvTwoPages) {
    try { base = await baseLayout(resume); } catch (err) { onLog && onLog('Could not measure the base resume: ' + err.message); }
  }
  const twoPages = !base ? 'It MUST fit on 2 A4 pages: about 550 words in total at most (a 2-page PDF of this layout holds ~600).'
    : base.fill > 2
      ? `It MUST fit on 2 A4 pages and should fill them: about ${Math.round(base.perPage * FULL_AIM)} words in total
  (a full page of this layout holds ~${base.perPage} words; the base resume is ${wordCount(resume)} words on ${base.fill.toFixed(1)} pages),
  so drop only what helps this posting least.`
      : `It MUST fit on 2 A4 pages (a full page of this layout holds ~${base.perPage} words).`;

  const prompt = `You are an expert technical recruiter and resume writer.

CANDIDATE PROFILE AND PREFERENCES:
${profile || '(none given)'}

BASE RESUME (together with any facts the candidate states in the profile above, the only source of truth about the candidate):
${resume}
${extras ? `
CONDITIONAL RESUME LINES (true facts the candidate wants in a CV only for postings that ask for them; each block
starts with "When:", may have "Where:", then its lines):
${extras}
` : ''}
TARGET JOB:
Title: ${job.title}
Company: ${job.company}
URL: ${job.url}
Known summary: ${job.summary}
${postingText ? 'FULL POSTING TEXT:\n' + postingText : job.url ? 'Open the URL with WebFetch to read the full description (requirements, stack, responsibilities). If it fails, use the summary and a web search for the posting.' + perplexityHint(config, 'tailor') : ''}
${extra ? '\nEXTRA INSTRUCTIONS FROM THE CANDIDATE:\n' + extra + '\n' : ''}${savedKeywords ? `
ATS TERMS OF THIS POSTING (extracted before; when a term truthfully applies, spell it exactly like this):
${atsTermList(savedKeywords)}
` : ''}
TASK 1 — Tailored resume (cv_markdown):
- Facts: only what the base resume and profile say. Never invent employers, titles, dates, projects, technologies,
  numbers or achievements; you may rephrase, merge, reorder, shorten and drop. In what you keep, keep the numbers,
  the candidate's personal scope (solo developer, lead, team size) and qualifiers that limit scope (simplified,
  prototype, partial); never upgrade them to the posting's wording. The candidate's share of the work stays as the
  base resume puts it, in bullets and in the summary alike: "contributed to", "helped", "assisted", "integrated",
  "worked with" never become "built", "led", "owned", "architected" or "designed". The summary may claim what the
  base resume's summary or a bullet says, nothing more.
- Summary: keep the base resume's summary nearly word for word and at the same length. Don't shorten it or drop
  its claims; only reorder its sentences so the parts most relevant to this role come first, and swap in the
  posting's term for something the summary already says when it truthfully fits. One exception: pick the ONE
  sentence that helps this posting least and replace it with a new one, about the same length, that speaks to
  this role. The old sentence's claim goes away with it: don't move it into another sentence (it stays
  in its bullet if a bullet has it). The new sentence states only facts from the base resume and profile, as
  plainly as they are written there, with nothing added to connect or embellish them (e.g. bring up the most
  relevant project, skill or result a bullet shows). Put the rewritten sentence where it reads naturally, not first. All other sentences
  stay as they are.
- Content: bullets reordered so the most relevant come first. Jobs and
  education keep the base resume's order (newest first): reorder bullets inside a job, never the jobs; bring out a
  more relevant older job in the summary. Recent or relevant jobs 3-5 bullets (the two most recent jobs never
  fewer than 3), old or unrelated ones 2-3. When space is short, cut pet projects, sub-project prototypes and the
  oldest jobs first, never the most recent ones; drop
  bullets that don't help this posting (e.g. admin work for an engineering role). Keep the bullets that show the
  kind of teamwork the posting asks for (working with designers, product, QA, other engineers or other teams):
  never drop them when the posting names collaboration with other teams. Never drop a bullet that directly shows a
  must-have or nice-to-have of the posting (e.g. a mobile release for a mobile role, an SDK
  integration when the posting names SDKs), even in an old job: cut other bullets first. A long job keeps the
  bullet that shows the candidate's growth there (e.g. "Progressed from Junior to Team Lead"). Skills: only what helps this
  posting, ordered by relevance, at most ~7 lines.
${extras ? `- Conditional resume lines: use a block only when this posting itself asks for what its "When:" names (a
  requirement, a nice-to-have or a clear part of the job), not when the posting is only loosely related. A block
  that doesn't match must not show anywhere: not in a bullet, the summary, Skills or the cover letter. A matching
  block's lines go where its "Where:" says (without one, where they read most naturally), in the base resume's
  layout ("- " bullets, Skills entries), worded nearly as the candidate wrote them. They count as bullets that show
  a requirement of the posting. Put the "When:" text of every block you used into conditional_used (empty if none).
` : ''}- ${PLACEMENT_RULES}
- ${NATURAL_RULES}
- ${BULLET_RULES} Name the exact system or feature only when the base resume does.
- Title line under the name: start it with the role this posting hires for, in its general form: the role name
  without seniority, project, product, domain, location or contract tags (a posting called "Senior Backend Engineer
  - Payments (Remote)" or "Backend Engineer in fintech" gives "Backend Engineer"; add "Senior" only
  if the base resume shows that level).
  Then " | " and the candidate's specialization. Use the posting's role name, not a synonym or the candidate's old
  title, as long as the candidate's work fits that role.
- Use the posting's technology names (frameworks, tools, methods) where they truthfully apply, so ATS finds them,
  but not its wording: no phrases lifted from it, no strings of its requirements repeated back; the summary must
  not read like its checklist. A recruiter should not recognise their own text. The same for the profile: its
  notes become natural skill entries, never requirement-style wording ("X or comparable Y", "Strong understanding of Z").
- If the posting asks for work examples or a portfolio, make the most relevant project, portfolio or product link
  easy to see (mention it in the summary or move its section higher).
- KEEP THE EXACT LAYOUT AND MARKDOWN CONVENTIONS OF THE BASE RESUME — the app renders them into the candidate's
  document design, so any other syntax breaks the look:
    "# Name", then centered header lines ("*Target title | ...*", contact lines) before the first section;
    "## Section" for sections (same section names and order as the base resume unless dropping one helps);
    "### Job title | Dates" for each job (one " | " before the dates);
    "*Company. Remote*" (italic line) right after it; "> tagline" for the company description or a sub-project heading;
    "- " bullets; **bold** for skill category labels; [text](url) links.
  Contact details, employers, job titles, dates and links stay exactly as in the base resume (only the title line
  changes). No tables, no other heading levels, no HTML. ${config.cvTwoPages ? twoPages : 'No page limit: keep about the base resume\'s length, don\'t pad it and don\'t cut it to fit a page count.'}
- ${langRule(cvLang, 'the resume', "Write the resume in the posting's language (English if the posting is in English or the language is unclear).")}
  When the resume is in a language other than the base resume's, translate everything (section names too) but keep
  the markdown layout, names, employers, links and numbers as they are.
- Don't echo the posting's logistics anywhere in the resume: working hours, time zones, availability, "fluent
  English", visa / contract status, location. Location stays as in the base header, spoken languages only where the
  base resume lists them.

TASK 2 — Cover letter (cover_letter):
${letterRules(job, letterLang, config.letterMaxChars)}

Before answering, check: the CV summary is the base summary with at most one sentence replaced (its old claim not glued onto another
sentence), as long as it, with every claim backed by the base
summary or a bullet; no "contributed to" has become "built" or "led"; every Skills line holds only items of its
category; no sentence of the posting or the profile is
reused in the CV or the letter; the letter greets the company by name, opens with a detail of this posting and
has no gaps, logistics, flattery or eagerness. Fix anything that fails.

Also list ATS keywords now covered (keywords), important requirements not clearly met (missing), a short summary
of the changes (changes), and questions for the candidate (questions): facts not in the resume or profile that
would strengthen this CV if true (e.g. "Did project X also include Y the posting asks for?").
Finally list the posting's ATS terms (job_keywords), taken from the posting, not from the resume: the job title
as written but without location / region / contract tags ("[LATAM]", "(Remote)", "- Contract"), and the terms a
recruiter would type into an ATS search: technologies, frameworks, engines, languages, tools, platforms, domains, named
systems and methods (e.g. "C++", "React", "AWS", "multiplayer", "code review"). Each 1-3 words, spelled as in the
posting. No soft skills, no qualities or phrases ("teamwork", "attention to detail", "fast-paced"), no years of
experience.`;

  const { data } = await runAgent({
    prompt,
    schema: TAILOR_SCHEMA,
    action: 'tailor',
    tools: job.url && !postingText ? webTools(config) : [],
    config,
    cwd: store.WORK,
    timeoutMs: 10 * 60 * 1000,
    onLog,
  });
  if (!data.cv_markdown) throw new Error('Claude returned no resume');
  // Conditional lines this posting asked for: from here on they count as facts the later passes may keep.
  // Unused ones stay out of the later prompts, so no pass brings them back.
  const used = extras ? (data.conditional_used || []).map(w => String(w).trim()).filter(Boolean) : [];
  if (used.length) {
    onLog && onLog('Added conditional lines: ' + used.join('; '));
    profile = profile + `\n\nConditional resume lines used in this CV (only the blocks whose "When:" is one of: ${used.join('; ')}).
They answer a requirement of the posting: keep them.\n` + extras;
  }

  // Code checks (no Claude): buzzwords out, then look for posting keywords the CV skipped although the
  // base resume / profile has them, and for numbers or skills the base doesn't back up.
  // The posting's term list is kept from the first Generate, so scores of later re-generations compare.
  const jobKeywords = savedKeywords || data.job_keywords || {};
  // profile holds only the conditional lines this posting asked for: the checks then flag an unused one
  // that slipped in, and never suggest its keywords.
  const source = resume + '\n\n' + profile;
  let cv = ats.keepJobOrder(ats.cleanPhrases(data.cv_markdown), resume);
  let changes = data.changes || '';
  if (used.length) changes = (changes + ' Added conditional lines: ' + used.join('; ') + '.').trim();
  let passes = 1;
  const pre = ats.score(cv, jobKeywords, source);
  const add = pre.injectable;
  const bad = ats.factCheck(source, cv, jobKeywords);
  const title = pre.sub.title != null && pre.sub.title < 100 ? ats.coreTitle(jobKeywords.role) : '';
  const weak = ats.writingIssues(cv);
  const thin = ats.thinJobs(cv, resume);
  if (add.length || bad.length || title || weak.length || thin.length) {
    onLog && onLog(`Second pass: adding ${add.length} keyword(s), fixing ${bad.length} unsupported claim(s)${title ? ', putting the role in the title line' : ''}, rewriting ${weak.length} weak bullet(s)${thin.length ? `, restoring bullets of ${thin.length} recent job(s)` : ''}`);
    try {
      const fixed = await runAgent({
        prompt: fixPrompt(cv, resume, profile, add, bad, title, weak, thin),
        schema: FIX_SCHEMA,
        action: 'tailor',
        config,
        cwd: store.WORK,
        timeoutMs: 5 * 60 * 1000,
        onLog,
      });
      const next = fixed.data.cv_markdown && ats.keepJobOrder(ats.cleanPhrases(fixed.data.cv_markdown), resume);
      if (next && fixLostFacts(cv, next, bad, source, jobKeywords)) {
        onLog && onLog('Second pass lost a number, a posting keyword or the role title, or added an unsupported claim, keeping the first version');
      } else if (next) {
        cv = next;
        passes = 2;
        if (fixed.data.changes) changes = (changes + ' ' + fixed.data.changes).trim();
      }
    } catch (err) {
      onLog && onLog('Second pass failed, keeping the first version: ' + err.message);
    }
  }
  if (config.cvTwoPages) cv = await fitTwoPages(cv, { resume, profile, jobKeywords, config, onLog, base, letter: data.cover_letter || '' });
  const trimmed = ats.trimMethodologies(cv, resume);
  cv = trimmed.md;
  for (const r of trimmed.removed) onLog && onLog(`Removed "${r}" from Methodologies (not a methodology)`);
  for (const j of ats.thinJobs(cv, resume)) onLog && onLog(`Still short: ${j.head} has ${j.have} bullet(s), wanted ${j.need}`);

  store.saveDocs(jobId, {
    base: resume,
    cv,
    coverLetter: noLinks(ats.cleanText(data.cover_letter || '')),
    meta: {
      // Counted on the final CV: Claude's own list describes its first draft, before the later passes changed it.
      keywords: poolList(jobKeywords) !== 'none' || jobKeywords.role ? ats.coveredKeywords(cv, jobKeywords) : data.keywords || [],
      missing: data.missing || [],
      changes,
      questions: data.questions || [],
      jobKeywords,
      ...atsReport(cv, resume, profile, jobKeywords),
      conditionalUsed: used,
      passes,
      generatedAt: new Date().toISOString(),
    },
  });
  if (job.status === 'new') store.updateJob(jobId, { status: 'interested' });
  return { ok: true };
}

// Re-read the posting and re-score it against the current resume/profile. Keeps status, notes and CVs.
async function refreshJob(jobId, { onLog } = {}) {
  const job = store.jobs().find(j => j.id === jobId);
  if (!job) throw new Error('Job not found');
  const input = job.url || job.postingText;
  if (!input) throw new Error('This job has no link or saved posting text to refresh from');
  return analyze(input, { onLog, refreshId: jobId, savedText: job.postingText || '' });
}

// Who to write to about this job: the recruiter / hiring manager, the company's referral program,
// and 3 employees who could refer the candidate. Public professional info only.
async function findPeople(jobId, { onLog } = {}) {
  const config = store.config();
  const { resume, profile } = context();
  const cand = store.candidate();
  const job = store.jobs().find(j => j.id === jobId);
  if (!job) throw new Error('Job not found');
  const today = store.localDay();
  const posting = (job.postingText || '').slice(0, 6000);

  const prompt = `Today is ${today}. You help one candidate get noticed for a job: find the people to contact.

CANDIDATE PROFILE AND PREFERENCES:
${profile || '(none given)'}

CANDIDATE RESUME:
${resume}

TARGET JOB:
Title: ${job.title}
Company: ${job.company}
URL: ${job.url || '(none)'}
Location: ${[job.remote, job.location].filter(Boolean).join('; ') || 'unknown'}
Summary: ${job.summary}
${posting ? 'POSTING TEXT:\n' + posting : ''}

LOCATION — HIGH PRIORITY for both hiring and referrers:
- The job's location is: ${[job.location, job.remote].filter(Boolean).join('; ') || 'unknown'}. Work out the city / office / country
  the posting is tied to (for a "remote" posting listed in one city, that city's office is the hiring hub).
- Prefer people who work in that city / office, then in that country. For each person, find where they work
  (LinkedIn snippet location, profile, team page) and fill location and location_match. Add the location to the
  searches, e.g. "site:linkedin.com/in ${job.company} <city>" / "<country>".
- Big companies have many offices: an engineer in another country's office usually cannot help with this opening.
  Include people from elsewhere only if you found nobody in the job's city / country, and say so in why.
- Rank: job_location first, then same_country, then unknown, then other.

TASK 1 — hiring: who is hiring for THIS role (max 3, best first).
- First look in the posting itself: a named recruiter, hiring manager or "contact" person.
- Then LinkedIn, mainly through WebSearch: "site:linkedin.com/in ${job.company} recruiter", "... talent acquisition",
  "... technical recruiter", "site:linkedin.com/posts ${job.company} hiring <role keywords>" (a person who posted this
  opening is the best match), and the hiring manager (e.g. lead / head of the team the role is in,
  department director). LinkedIn pages often refuse WebFetch — take name and title from the search result snippets.
- Also usable: the company's team / about page, company blog, X/Twitter, conference talks, Glassdoor.
${usePerplexity(config) ? '- perplexity_search / perplexity_ask help find recruiters and leads of this company; use cited URLs.\n' : ''}- Prefer recruiters who cover the candidate's field and region; for a small company the founder,
  CTO or tech lead often hires directly — that counts.

TASK 2 — referral_program: does ${job.company} have an employee referral program? Search for it (careers page,
"${job.company} referral program", "${job.company} employee referral bonus", Glassdoor/Blind/Reddit mentions).
status "yes" only with a source that says so; big companies almost always have one internally, but without a
source say "unknown" and mention that in details. Give what is known about how it works.

TASK 3 — referrers: exactly 3 current employees the candidate could ask for a referral, best first. Pick people
who would understand the candidate's work and would plausibly refer them: people doing the same kind of work as the candidate (by the
resume and target roles), ideally with something in common with the candidate (same former employer, same
country or language as the candidate${cand.livesIn ? ' (' + cand.livesIn + ')' : ''}, same technologies, same product). Not recruiters (those go to hiring), not
C-level of a big company. Say in why what they have in common with the candidate. If you really cannot find 3, return fewer.

RULES:
- Only real people you actually found in search results or pages, currently at ${job.company} (or the company
  that owns this posting). Never invent names, titles or URLs. If a profile says they left, skip them.
- linkedin: the exact linkedin.com/in/... URL from the results. Empty if you did not see one.
- Public professional info only: name, title, profile links. No personal emails, phone numbers or home addresses.
- confidence: high = seen on their own profile / company page with current title; medium = search snippet;
  low = older or indirect mention.
- message: a short LinkedIn connection note in the candidate's voice (max 300 characters).
  ${langRule(config.languages.messages, 'every message', "Write it in the posting's language (English if unclear).")} Hiring people: the role, one strongest concrete fact from the resume, ask to connect /
  where to send the CV. Referrers: mention what you have in common, the role, ask if they'd be open to a short chat
  or a referral. No flattery, no salary, no invented facts. Sign with the candidate's first name.`;

  const { data } = await runAgent({
    prompt,
    schema: PEOPLE_SCHEMA,
    action: 'people',
    tools: webTools(config),
    config,
    cwd: store.WORK,
    timeoutMs: 10 * 60 * 1000,
    onLog,
  });
  const people = store.setPeople(jobId, data);
  if (!people) throw new Error('Job not found');
  return { hiring: people.hiring.length, referrers: people.referrers.length, referral: people.referralProgram.status };
}

const ORIGINAL_SCHEMA = {
  type: 'object',
  properties: {
    found: { type: 'boolean', description: 'true only if you saw the same opening on the company\'s own site or its hiring platform' },
    url: { type: 'string', description: 'Exact URL of that posting / its application page, as you saw it. Empty if not found' },
    source: { type: 'string', description: 'Where it is: the hiring platform name (Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Teamtailor, Personio, ...) or "Company site"' },
    needs_account: { type: 'string', enum: ['yes', 'no', 'unknown'], description: 'Does applying there require creating an account first (Workday, Taleo, iCIMS usually do)?' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'], description: 'high = same title, location and text; medium = same title and company, details differ; low = probably the same' },
    notes: { type: 'string', description: 'One short line: what you found or checked, e.g. "closed on the company site", "only on LinkedIn"' },
  },
  required: ['found', 'url', 'source', 'needs_account', 'confidence', 'notes'],
};
const AGGREGATORS = /linkedin\.|indeed\.|glassdoor\.|ziprecruiter\.|monster\.|hh\.ru|djinni\.|wellfound\.|angel\.co|simplyhired\.|jooble\.|talent\.com|builtin\.|remoteok\.|weworkremotely\.|remotive\.|otta\.|welcometothejungle\.|xing\.|stepstone\.|careerbuilder\.|dice\.com|workingnomads\.|himalayas\.|jobspresso\.|hitmarker\.|workwithindies\./i;

// "Find original": the same opening on the company's careers site / hiring platform, where you can apply
// without registering on a job board. First the free check of Greenhouse / Lever / Ashby / Workable boards, then Claude.
async function findOriginal(jobId, { onLog } = {}) {
  const config = store.config();
  const job = store.jobs().find(j => j.id === jobId);
  if (!job) throw new Error('Job not found');
  const save = data => ({ job: store.setOriginal(jobId, data), found: !!data.found, source: data.source || '' });

  if (job.url && boardsIn(job.url).length) {
    if (onLog) onLog('The posting link is already on the company\'s hiring platform');
    const ats = boardsIn(job.url)[0].ats;
    return save({ found: true, url: job.url, source: ATS_NAMES[ats] || ats, needs_account: 'no', confidence: 'high', notes: 'The posting link is already the original' });
  }
  // Job boards like Hirify hide the employer ("Hidden (AAA studio, via ...)") — no name to guess a board from.
  const hidden = !job.company || /\b(hidden|confidential|undisclosed|stealth|anonymous)\b|\bvia\b/i.test(job.company);
  if (!hidden && onLog) onLog('Checking the company\'s boards on Greenhouse, Lever, Ashby and Workable…');
  const hit = hidden ? null : await findOnBoards(job.company, job.title, { location: job.location, onLog });
  if (hit) {
    return save({ found: true, url: hit.url, source: hit.source, needs_account: 'no', confidence: hit.exact ? 'high' : 'medium',
      notes: `${hit.exact ? 'Same title' : 'Similar title — check it is the same role'} on the company's ${hit.source} board: “${hit.title}”` });
  }
  checkCancelled();

  const posting = (job.postingText || '').slice(0, 3000);
  const prompt = `Find the ORIGINAL of this job posting: the same opening on the hiring company's own careers site or on
its hiring platform (Greenhouse, Lever, Ashby, Workable, Workday, SmartRecruiters, Teamtailor, Personio, Recruitee,
BambooHR, JazzHR, Breezy, iCIMS, Taleo, ...). The candidate found it on a job board that wants a login to apply, so
a link to LinkedIn, Indeed, Glassdoor or any other job board / aggregator is NOT an answer.

JOB:
Title: ${job.title}
Company: ${job.company}
Location: ${[job.remote, job.location].filter(Boolean).join('; ') || 'unknown'}
Found at: ${job.url || '(no link)'}
${posting ? 'POSTING TEXT:\n' + posting : ''}

HOW:
- Find the company's careers page (WebSearch "${job.company} careers", "${job.company} jobs") and look for this title there.
- Search the platforms directly, e.g. "${job.title}" "${job.company}" site:boards.greenhouse.io OR site:jobs.lever.co
  OR site:jobs.ashbyhq.com OR site:apply.workable.com OR site:myworkdayjobs.com OR site:jobs.smartrecruiters.com.
- The job board page itself may link the company's apply page ("Apply on company website") — check it if you can read it.
${usePerplexity(config) ? '- perplexity_search can help find the careers page; use the URLs it cites.\n' : ''}- Open the page you found (WebFetch) and check: same role, same location (a company may post one role per office —
  pick the office that matches), and that it is still open. If only another office's posting exists, say so in notes.
- The employer may be hidden (e.g. "Hidden (AAA sports game studio, via <job board>)"). Then first work out who it is:
  search distinctive phrases from the posting text (product, team, tech, perks, office city) in quotes — the same text is
  usually on the employer's own posting. Only name an employer you confirmed by finding that matching posting.
- Recruiting agencies: if the post is by an agency and you cannot find the real employer's posting, return found=false.

RULES: Never invent or guess a URL — only one you actually saw. If you did not find it, found=false, url="".`;

  const { data } = await runAgent({
    prompt,
    schema: ORIGINAL_SCHEMA,
    action: 'analyze',
    tools: webTools(config),
    config,
    cwd: store.WORK,
    timeoutMs: 6 * 60 * 1000,
    onLog,
  });
  const url = String(data.url || '').trim();
  const ok = data.found && /^https?:\/\//i.test(url) && !AGGREGATORS.test(new URL(url).hostname);
  return save(ok ? { ...data, url } : { ...data, found: false, url: '', notes: data.notes || 'Not found on the company site' });
}

// "Regenerate" on the Cover letter tab: writes a new letter only; the CV, its score and notes stay as they are.
// extra: the candidate's notes for this letter (e.g. "don't mention where I live").
// maxChars: the length limit for this letter; 0 = the one from Settings.
async function rewriteLetter(jobId, { onLog, extra = '', lang = '', maxChars = 0 } = {}) {
  const config = store.config();
  const [lo, hi] = store.LETTER_CHARS;
  const max = maxChars ? Math.min(hi, Math.max(lo, Math.round(maxChars))) : config.letterMaxChars;
  const letterLang = lang || config.languages.letter;
  const { resume, profile } = context();
  const job = store.jobs().find(j => j.id === jobId);
  if (!job) throw new Error('Job not found');
  const docs = store.docs(jobId);
  let postingText = job.postingText || '';
  if (!postingText && job.url) {
    postingText = await fetchPosting(job.url);
    if (postingText) store.updateJob(jobId, { postingText });
  }
  const prompt = `You are an expert technical recruiter. Write a new cover letter for this candidate and job.

CANDIDATE PROFILE AND PREFERENCES:
${profile || '(none given)'}

BASE RESUME (together with the profile, the only source of truth about the candidate):
${resume}
${docs.cv ? '\nRESUME TAILORED FOR THIS JOB (shows what matters most for it):\n' + docs.cv + '\n' : ''}
TARGET JOB:
Title: ${job.title}
Company: ${job.company}
URL: ${job.url}
Known summary: ${job.summary}
${postingText ? 'FULL POSTING TEXT:\n' + postingText : job.url ? 'Open the URL with WebFetch to read the full description. If it fails, use the summary.' + perplexityHint(config, 'tailor') : ''}
${docs.coverLetter ? '\nPREVIOUS LETTER (write a new one; keep what was good, fix what the candidate asks):\n' + docs.coverLetter + '\n' : ''}${extra ? `
INSTRUCTIONS FROM THE CANDIDATE FOR THIS LETTER (follow them; they win over the rules below where they conflict,
except the length limit and the facts rule):
${extra}
` : ''}
COVER LETTER RULES (cover_letter):
${letterRules(job, letterLang, max)}

Before answering, check: no sentence of the posting or the profile is reused; the letter greets the company by name,
opens with a detail of this posting, has no gaps, logistics, flattery or eagerness${extra ? ', and follows the candidate\'s instructions' : ''}. Fix anything that fails.`;

  const { data } = await runAgent({
    prompt,
    schema: LETTER_SCHEMA,
    action: 'tailor',
    tools: job.url && !postingText ? webTools(config) : [],
    config,
    cwd: store.WORK,
    timeoutMs: 5 * 60 * 1000,
    onLog,
  });
  const letter = noLinks(ats.cleanText(data.cover_letter || ''));
  if (!letter) throw new Error('Claude returned no cover letter');
  store.saveDocs(jobId, { coverLetter: letter });
  return { chars: letter.length };
}

// An answer to one of the "Questions for you" after Generate: saved to the profile in English.
// Every answer goes through Claude: plain ASCII can still be Portuguese or Spanish, so the script can't tell.
// English comes back as it was typed.
async function answerQuestion(question, answer) {
  let text = String(answer || '').trim();
  if (!text) throw new Error('Empty answer');
  {
    const { data } = await runAgent({
      prompt: `The candidate's answer below may be in any language. If it is already in English, return it exactly as
typed. Otherwise translate it into plain, concise English for their job-search profile.
Keep every fact, number, name, tool and the candidate's share of the work exactly as stated ("helped" stays
"helped", "a little" stays "a little"); add nothing, don't polish it into resume language. Keep product, engine
and tool names as written. Return only the translation.

QUESTION (for context): ${question}
ANSWER: ${text}`,
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      action: 'resume',
      config: store.config(),
      cwd: store.WORK,
      timeoutMs: 2 * 60 * 1000,
    });
    text = String(data.text || '').trim();
    if (!text) throw new Error('Claude returned no translation');
  }
  return store.addProfileAnswer(question, text);
}

module.exports = { search, analyze, tailor, rewriteLetter, refreshJob, findPeople, findOriginal, atsReport, answerQuestion };
