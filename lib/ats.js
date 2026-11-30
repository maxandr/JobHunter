// ATS-style checks on a resume, all plain code (no Claude): score vs a posting's keywords, buzzword cleanup,
// and a fact check for numbers / skills the base resume doesn't have. Ported from Resume Matcher
// (github.com/srbhr/Resume-Matcher: services/ats.py, services/refiner.py, prompts/refinement.py), changed.
// Licensed under Apache-2.0, see THIRD_PARTY_LICENSES.
'use strict';

// Weights must sum to 1. A part that can't be scored (no title in the posting, < 2 dates) is left out
// and its weight is spread over the rest.
const WEIGHTS = { keyword: 0.40, skills: 0.20, title: 0.15, sections: 0.15, dates: 0.10 };

const SECTIONS = {
  summary: ['summary', 'objective', 'profile', 'about', 'о себе', 'профиль', 'резюме'],
  experience: ['experience', 'work history', 'employment', 'опыт'],
  education: ['education', 'academic', 'образование'],
  skills: ['skills', 'technologies', 'competencies', 'technical', 'навыки', 'технологии'],
};

// Words that read as AI-written, with a plain replacement. Words that are normal in engineering CVs
// (scalable, robust, stakeholder, deliverables) are left out on purpose.
const REPLACEMENTS = {
  spearheaded: 'led', spearheading: 'leading',
  orchestrated: 'coordinated', championed: 'advocated for', synergized: 'collaborated',
  leveraged: 'used', leveraging: 'using', revolutionized: 'transformed', pioneered: 'introduced',
  catalyzed: 'initiated', operationalized: 'implemented', envisioned: 'planned', effectuated: 'completed',
  endeavored: 'worked', utilized: 'used', utilizing: 'using', utilize: 'use', utilizes: 'uses',
  synergy: 'collaboration', synergies: 'collaborations', 'paradigm shift': 'change',
  'best-in-class': 'top-performing', 'world-class': 'high-quality', 'cutting-edge': 'modern',
  'bleeding-edge': 'modern', 'game-changer': 'innovation', impactful: 'effective', actionable: 'practical',
  'in order to': 'to', 'for the purpose of': 'to', 'with a view to': 'to',
  'on a daily basis': 'daily', 'on a regular basis': 'regularly', 'in a timely manner': 'promptly',
  'at this point in time': 'now', 'due to the fact that': 'because', 'in the event that': 'if',
  'in light of the fact that': 'since',
};
const WEAK_OPENERS = ['responsible for', 'helped with', 'helped to', 'helped', 'assisted with', 'assisted in',
  'assisted', 'involved in', 'participated in', 'worked on', 'tasked with', 'duties included', 'in charge of'];
const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];

const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const plain = s => String(s || '')
  .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`>]/g, '').replace(/\s+/g, ' ');

// Whole-word match that works for C++, C#, .NET, Node.js. Spelling variants count as the same term:
// "real-time" / "real time" / "realtime", "AnimGraph" / "anim graph", "state machine" / "state machines".
// public/ats-pdf.js keywordIn() has a copy of this.
const kwCache = new Map();
function keywordSource(kw) {
  const words = String(kw).trim().replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').split(/[\s-]+/).filter(Boolean);
  return words.map((w, i) => {
    // Last word in plain letters: singular and plural both match.
    if (i === words.length - 1 && /^\p{L}\p{Ll}{3,}$/u.test(w)) return escRe(w.toLowerCase().replace(/(?<!s)s$/, '')) + '(?:e?s)?';
    // Acronym: "LOD" also matches "LODs".
    if (i === words.length - 1 && /^\p{Lu}{2,}$/u.test(w)) return escRe(w.toLowerCase()) + 's?';
    return escRe(w.toLowerCase());
  }).join('[\\s-]*');
}
function keywordRe(kw) {
  let re = kwCache.get(kw);
  if (!re) {
    re = new RegExp(`(?<![\\p{L}\\p{N}+#])${keywordSource(kw)}(?![\\p{L}\\p{N}+#])`, 'u');
    kwCache.set(kw, re);
  }
  return re;
}
function keywordInText(kw, text) {
  return !!String(kw || '').trim() && keywordRe(kw).test(plain(text).toLowerCase());
}

// Splits our resume Markdown (see public/cv-render.js) into header, sections and dates.
function parseCv(md) {
  const lines = String(md || '').split(/\r?\n/);
  const header = [];
  const sections = [];
  const dates = [];
  let cur = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^##\s/.test(line) && !/^###/.test(line)) {
      cur = { name: plain(line.replace(/^##\s+/, '')).trim(), text: '' };
      sections.push(cur);
      continue;
    }
    if (!cur) { if (!/^#\s/.test(line)) header.push(line); continue; }
    const job = line.match(/^###\s+.*\|\s*([^|]+)$/);
    if (job) dates.push(job[1].trim());
    cur.text += line + '\n';
  }
  const headerText = header.join('\n');
  return {
    header: headerText,
    sections,
    dates,
    email: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.test(headerText),
    phone: /\+?\d[\d\s().-]{6,}\d/.test(headerText),
  };
}

function findSection(cv, kind) {
  return cv.sections.find(s => SECTIONS[kind].some(n => s.name.toLowerCase().includes(n)));
}

// Umbrella terms a posting asks for that the resume shows only through a specific case: "Agile" is backed by
// "Scrum" or "Kanban". Keys are lower case.
const UMBRELLA = {
  agile: ['scrum', 'kanban', 'sprint'],
  'version control': ['git', 'perforce', 'svn', 'mercurial', 'plastic scm'],
  'source control': ['git', 'perforce', 'svn', 'mercurial', 'plastic scm'],
  'game engine': ['unreal engine', 'unity', 'godot', 'proprietary engine'],
};

// The base resume / profile supports this keyword: it names it, or a specific case of an umbrella term.
function backedBy(kw, source) {
  if (keywordInText(kw, source)) return true;
  return (UMBRELLA[String(kw || '').trim().toLowerCase()] || []).some(k => keywordInText(k, source));
}

// Jobs under the Experience section(s) in order: { head: "### ...", dates, bullets }.
function jobBlocks(md) {
  const out = [];
  for (const part of String(md || '').split(/(?=^##\s)/m)) {
    const name = plain((part.match(/^##\s+([^\n]*)/) || [])[1] || '').toLowerCase();
    if (!SECTIONS.experience.some(n => name.includes(n))) continue;
    for (const block of part.split(/(?=^###\s)/m).filter(b => /^###\s/.test(b))) {
      const head = block.split(/\r?\n/)[0].trim();
      out.push({ head, dates: ((head.match(/\|\s*([^|]+)$/) || [])[1] || '').replace(/[–—-]/g, '-').replace(/\s+/g, ' ').trim().toLowerCase(),
        bullets: block.split(/\r?\n/).filter(l => /^\s*[-*•]\s/.test(l)).length });
    }
  }
  return out;
}

// The newest jobs must keep at least `min` bullets (or all the base resume has, when it has fewer).
// Returns [{ head, have, need }] for the ones the tailored CV cut below that.
function thinJobs(md, base, newest = 2, min = 3) {
  const cv = jobBlocks(md);
  return jobBlocks(base).slice(0, newest).map(b => {
    const mine = cv.find(j => j.dates === b.dates);
    const need = Math.min(min, b.bullets);
    return mine && mine.bullets < need ? { head: b.head, have: mine.bullets, need } : null;
  }).filter(Boolean);
}

function poolOf(jobKw) {
  const seen = new Set();
  const out = [];
  for (const k of [...(jobKw.required_skills || []), ...(jobKw.preferred_skills || []), ...(jobKw.keywords || [])]) {
    const key = String(k || '').trim().toLowerCase();
    if (key && !seen.has(key)) { seen.add(key); out.push(String(k).trim()); }
  }
  return out;
}

const STOP = new Set(['a', 'an', 'and', 'the', 'of', 'for', 'in', 'to', 'at', '&', '-', '/', '|']);
const titleTokens = s => new Set(plain(s).toLowerCase().split(/[^\p{L}\p{N}+#]+/u).filter(t => t && !STOP.has(t)));

// The role name a CV header should carry: "[EMEA] Senior Gameplay Programmer - Space Shooter (Remote)" →
// "Gameplay Programmer". Tags in brackets, the project after a dash, a second-language title after " / " and the
// seniority level are left out, so "Senior Gameplay Programmer" and "Gameplay Programmer" both match.
function coreTitle(role) {
  return String(role || '').replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim()
    .split(/\s+[-–—|:/]\s+|,\s|\s+(?:in|for|at|on|within)\s+(?!test\b)/i)[0]
    .replace(/^(?:(?:senior|sr\.?|junior|jr\.?|middle|mid[- ]level|lead|principal|staff)\s+)+/i, '').trim();
}

function titleScore(cv, role) {
  const title = coreTitle(role);
  if (!title) return null;
  if (keywordInText(title, cv.header)) return 100;
  const summary = findSection(cv, 'summary');
  if (summary && keywordInText(title, summary.text)) return 75;
  const want = titleTokens(title);
  if (!want.size) return 0;
  const have = titleTokens(cv.header);
  return Math.round([...want].filter(t => have.has(t)).length / want.size * 50);
}

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE_RE = new RegExp(
  '(?<iso>\\b(?:19|20)\\d{2}[-/]\\d{1,2}\\b)|(?<numeric>\\b\\d{1,2}[/.-](?:19|20)\\d{2}\\b)'
  + `|(?<name_year>\\b${MONTH}\\.?,?\\s+(?:19|20)\\d{2}\\b)|(?<name_short>\\b${MONTH}\\.?\\s+'\\d{2}\\b)`
  + '|(?<year>\\b(?:19|20)\\d{2}\\b)', 'gi');

function datesScore(cv) {
  const counts = {};
  for (const d of cv.dates) {
    for (const m of d.matchAll(DATE_RE)) {
      const style = Object.keys(m.groups).find(k => m.groups[k]);
      counts[style] = (counts[style] || 0) + 1;
    }
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return total < 2 ? null : Math.round(Math.max(...Object.values(counts)) / total * 100);
}

function sectionsScore(cv) {
  const found = Object.keys(SECTIONS).filter(k => findSection(cv, k)).length;
  return Math.round((found + (cv.email || cv.phone ? 1 : 0)) / (Object.keys(SECTIONS).length + 1) * 100);
}

// md: the resume; jobKw: { role, required_skills, preferred_skills, keywords } from the posting;
// source: base resume + profile, to tell which missing keywords the candidate could truthfully add.
function score(md, jobKw, source = '') {
  jobKw = jobKw || {};
  const cv = parseCv(md);
  const pool = poolOf(jobKw);
  const skills = poolOf({ required_skills: jobKw.required_skills, preferred_skills: jobKw.preferred_skills });
  const missing = pool.filter(k => !keywordInText(k, md));
  const ratio = (list, miss) => list.length ? Math.round((list.length - list.filter(k => miss.includes(k)).length) / list.length * 100) : null;
  const sub = {
    keyword: ratio(pool, missing),
    skills: ratio(skills, missing),
    title: titleScore(cv, jobKw.role),
    sections: sectionsScore(cv),
    dates: datesScore(cv),
  };
  const scored = Object.keys(sub).filter(k => sub[k] != null);
  const weight = scored.reduce((a, k) => a + WEIGHTS[k], 0);
  const overall = weight ? Math.round(scored.reduce((a, k) => a + sub[k] * WEIGHTS[k], 0) / weight) : 0;
  const injectable = source ? missing.filter(k => backedBy(k, source)) : [];
  return {
    overall, sub,
    missing: missing.filter(k => !injectable.includes(k)).slice(0, 15),
    injectable: injectable.slice(0, 15),
    tips: tips(sub, String(jobKw.role || '').trim(), missing, injectable),
  };
}

function tips(sub, role, missing, injectable) {
  const out = [];
  if (sub.title != null && sub.title < 100) {
    out.push(`Name the role, "${coreTitle(role)}", in the line under your name (your specialization can follow after "|"). Recruiters search by title, so a different title is easy to miss.`);
  }
  const rest = missing.filter(k => !injectable.includes(k));
  if ((sub.keyword ?? 100) < 60 && rest.length) out.push(`High-priority keywords you don't show: ${rest.slice(0, 5).join(', ')}. Add them to your profile if you have them.`);
  if (injectable.length) out.push(`In your base resume or profile but not in this CV: ${injectable.slice(0, 5).join(', ')}.`);
  if (sub.skills != null && sub.skills < 60) out.push('List more of the posting\'s tools and technologies in Skills (only ones you really used).');
  if (sub.sections < 100) out.push('Make sure the CV has contact details and Summary, Experience, Education and Skills sections.');
  if (sub.dates != null && sub.dates < 100) out.push('Write every date range in one format (e.g. "Jan 2020 – Mar 2023"). Mixed formats can make an ATS miscount your years.');
  if ((sub.keyword ?? 0) >= 80 && (sub.skills ?? 0) >= 80) out.push('Strong keyword match. Numbers and concrete results in the bullets are what helps now.');
  return out;
}

// Lines whose wording may be touched: bullets, taglines and paragraphs after the first section.
// Headings, the header block and italic company lines stay as they are.
function prose(md, fn) {
  let inBody = false;
  return String(md || '').split(/\r?\n/).map(line => {
    const t = line.trim();
    if (/^##\s/.test(t)) inBody = true;
    if (!inBody || !t || /^#/.test(t) || /^\*[^*].*\*$/.test(t)) return line;
    return fn(line);
  }).join('\n');
}

const PHRASE_RE = new RegExp(`(?<![\\p{L}-])(${Object.keys(REPLACEMENTS).sort((a, b) => b.length - a.length).map(escRe).join('|')})(?![\\p{L}-])`, 'giu');
const keepCase = (from, to) => /^[A-Z]/.test(from) ? to[0].toUpperCase() + to.slice(1) : to;

// Replaces buzzwords and em dashes in plain text (e.g. a cover letter); links keep their text and URL.
function cleanText(text) {
  return String(text || '').split(/(\[[^\]]*\]\([^)]*\))/).map((part, i) => i % 2 ? part : part
    .replace(PHRASE_RE, m => keepCase(m, REPLACEMENTS[m.toLowerCase()]))
    .replace(/[ \t]*—[ \t]*/g, ', ')
    .replace(/[ \t]+--[ \t]+|(?<=\w)--(?=\w)/g, ', ')
  ).join('');
}

// Same for a resume, touching only bullets and paragraphs, not headings or the header block.
const cleanPhrases = md => prose(md, cleanText);

// Puts jobs (### entries) back in the base resume's order, newest first; Claude sometimes moves the most relevant
// job to the top. Entries are matched by their dates; a section with an entry the base doesn't have is left alone.
function keepJobOrder(md, base) {
  const datesOf = line => ((line.match(/\|\s*([^|]+)$/) || [])[1] || '').replace(/[–—-]/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();
  const order = String(base || '').split(/\r?\n/).filter(l => /^###\s/.test(l.trim())).map(l => datesOf(l.trim()));
  // Split into sections; each section into its intro and ### blocks.
  const parts = String(md || '').split(/(?=^##\s)/m);
  return parts.map(part => {
    const blocks = part.split(/(?=^###\s)/m);
    const intro = /^###\s/.test(blocks[0]) ? '' : blocks.shift();
    if (blocks.length < 2) return part;
    const idx = blocks.map(b => order.indexOf(datesOf(b.split(/\r?\n/)[0].trim())));
    if (idx.some(i => i < 0) || idx.every((v, i) => !i || idx[i - 1] < v)) return part;
    // The last block may carry the section's trailing blank lines; keep each block ending in one newline.
    const body = blocks.map(b => b.replace(/\s*$/, '\n'));
    const tail = part.slice(part.replace(/\s*$/, '').length);
    const sorted = body.map((b, i) => [idx[i], b]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
    return intro + sorted.join('\n').replace(/\n$/, '') + tail;
  }).join('');
}

const numbersIn = text => new Set((plain(text).replace(/https?:\S+/g, '').match(/\d+(?:[.,]\d+)?/g) || []).map(n => n.replace(',', '.')));

// Things in the CV that the base resume + profile don't back up: new numbers and new posting keywords.
function factCheck(source, md, jobKw) {
  const known = numbersIn(source);
  const lower = String(source || '').toLowerCase();
  NUMBER_WORDS.forEach((w, i) => { if (new RegExp(`\\b${w}\\b`).test(lower)) known.add(String(i)); });
  const out = [];
  const seen = new Set();
  prose(md, line => {
    for (const n of numbersIn(line)) {
      if (!known.has(n) && !seen.has('n' + n)) { seen.add('n' + n); out.push({ kind: 'number', value: n, line: plain(line).trim() }); }
    }
    return line;
  });
  for (const k of poolOf(jobKw || {})) {
    if (keywordInText(k, md) && !backedBy(k, source)) {
      const line = String(md).split(/\r?\n/).find(l => keywordInText(k, l)) || '';
      out.push({ kind: 'keyword', value: k, line: plain(line).trim() });
    }
  }
  return out;
}

// The posting's terms (role first) that the final CV really shows, for the "ATS keywords covered" list.
function coveredKeywords(md, jobKw) {
  jobKw = jobKw || {};
  const role = coreTitle(jobKw.role);
  return [...(role && keywordInText(role, md) ? [role] : []), ...poolOf(jobKw).filter(k => keywordInText(k, md))];
}

// Style notes for the report: weak openers, first person, very long bullets.
function writingIssues(md) {
  const out = [];
  const weak = new RegExp(`^(?:${WEAK_OPENERS.map(escRe).join('|')})\\b`, 'i');
  prose(md, line => {
    const t = line.trim();
    if (!/^[-*•]\s/.test(t)) return line;
    const text = plain(t.replace(/^[-*•]\s+/, '')).trim();
    if (weak.test(text)) out.push({ kind: 'weak opener', line: text });
    else if (/\b(?:I|my|me)\b/.test(text)) out.push({ kind: 'first person', line: text });
    else if (text.split(/\s+/).length > 35) out.push({ kind: 'long bullet', line: text });
    return line;
  });
  return out;
}

// Claude keeps filing practices ("code review", "prototyping", "mentoring") under Methodologies to carry a posting
// keyword. That line holds only process frameworks: an item the base resume's line doesn't have and that names no
// known methodology is removed. Returns { md, removed }.
const METHODOLOGIES = /\b(?:agile|scrum|kanban|waterfall|lean|xp|extreme programming|safe|tdd|bdd|ddd|ci\/cd|devops|scrumban)\b/i;
const METHOD_LINE = /^(\s*[-*•]\s*\*\*\s*Methodolog(?:y|ies)\s*\*\*\s*:\s*)(.*?)(\.?)\s*$/i;

function splitItems(text) {
  const out = [];
  let depth = 0, cur = '';
  for (const ch of text) {
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && !depth) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

function trimMethodologies(md, base) {
  const norm = s => s.toLowerCase().replace(/[^a-z0-9/+#]+/g, ' ').trim();
  const baseLine = String(base || '').split(/\r?\n/).map(l => l.match(METHOD_LINE)).find(Boolean);
  const known = new Set(baseLine ? splitItems(baseLine[2]).map(norm) : []);
  const removed = [];
  const out = String(md || '').split(/(\r?\n)/).map(line => {
    const m = line.match(METHOD_LINE);
    if (!m) return line;
    const items = splitItems(m[2]);
    const keep = items.filter(i => known.has(norm(i)) || METHODOLOGIES.test(i));
    if (keep.length === items.length || !keep.length) return line;
    removed.push(...items.filter(i => !keep.includes(i)));
    return m[1] + keep.join(', ') + m[3];
  }).join('');
  return { md: out, removed };
}

module.exports = { score, coreTitle, cleanText, cleanPhrases, keepJobOrder, factCheck, writingIssues, keywordInText,
  parseCv, numbers: numbersIn, thinJobs, coveredKeywords, trimMethodologies };
