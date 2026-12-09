'use strict';
document.head.insertAdjacentHTML('beforeend', `<style>${window.CV_CSS}</style>`);

const STATUSES = [
  ['new', 'New'], ['interested', 'Interested'], ['applied', 'Applied'], ['interview', 'Interview'],
  ['offer', 'Offer'], ['rejected', 'Rejected'], ['skip', 'Skipped'],
];
const S = { jobs: [], tasks: [], hasResume: false, sel: null, filter: 'active', sort: 'fit', docTab: 'cv', editing: false, age: '30' };
S.searchAge = '30';
S.find = ''; // text in the job search box
S.adding = new Set(); // ids of "Add" tasks whose job should open as soon as it lands
S.fresh = null; // the just-added job, highlighted in the list for a few seconds
S.closedTasks = new Set(); // finished tasks closed with ✕ in the task bar
S.openTasks = new Set(); // task-bar rows whose note was clicked open in full
try {
  const a = localStorage.getItem('ageFilter'); if (a !== null) S.age = a;
  S.closedTasks = new Set(JSON.parse(localStorage.getItem('closedTasks') || '[]'));
  const sa = localStorage.getItem('searchAge'); if (sa !== null && sa !== '0') S.searchAge = sa; // "Any date" was removed
} catch (_) { /* storage blocked */ }
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}

// ---------- tiny markdown → html (headings, bullets, bold, italics, links) ----------
function md(src) {
  const inline = t => esc(t)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const out = []; let list = false;
  for (const raw of String(src || '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    const h = line.match(/^(#{1,3})\s+(.*)/);
    const li = line.match(/^\s*[-*•]\s+(.*)/);
    if (!li && list) { out.push('</ul>'); list = false; }
    if (h) out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`);
    else if (li) { if (!list) { out.push('<ul>'); list = true; } out.push(`<li>${inline(li[1])}</li>`); }
    else if (/^---+$/.test(line)) out.push('<hr>');
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push('</ul>');
  return out.join('\n');
}

// Days since a "YYYY-MM-DD" posting date; null when unknown. Same logic as store.postedAgeDays.
function ageDays(posted) {
  const m = String(posted || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const now = new Date();
  return Number.isNaN(t) ? null : Math.round((Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - t) / 86400000);
}
const ageText = d => d == null ? 'no date' : d <= 0 ? 'today' : d + 'd ago';
const tooOld = j => S.age !== '' && ageDays(j.posted) > +S.age;

const fitClass = n => n == null ? 'lo' : n >= 75 ? 'hi' : n >= 50 ? 'mid' : 'lo';
const statusLabel = s => (STATUSES.find(x => x[0] === s) || [s, s])[1];

// ---------- state ----------
async function refresh() {
  try {
    const st = await api('/api/state');
    const prevTasks = S.tasks;
    Object.assign(S, st);
    const added = openAdded();
    renderTasks();
    renderList();
    // re-render detail if a task for the selected job just finished
    const finished = st.tasks.find(t => t.jobId === S.sel && t.status !== 'running' && t.status !== 'queued'
      && prevTasks.some(p => p.id === t.id && (p.status === 'running' || p.status === 'queued')));
    // A run failed because the Claude login expired: bring the Setup tab back with its "Log in" step.
    if (st.tasks.some(t => t.status === 'failed' && /login has expired/.test(t.error || '')
      && prevTasks.some(p => p.id === t.id && p.status !== 'failed'))) {
      $('#setupTab').classList.remove('hidden');
      $('#setupTab').classList.add('needs');
    }
    // The open job is gone (deleted, or another server with its own data took the port): drop the stale card.
    const gone = S.sel && !S.jobs.some(j => j.id === S.sel);
    if (gone) S.sel = null;
    if (added || finished || gone || !$('#detail .dHead')) renderDetail();
    else updateTailorButton();
  } catch (e) {
    $('#taskBar').classList.remove('hidden');
    $('#taskBar').innerHTML = `<div class="task failed"><span class="st">Offline</span><span>Server is not running. Start it with start.bat (Windows) or start.sh (macOS, Linux).</span></div>`;
  }
  const busy = S.tasks.some(t => t.status === 'running' || t.status === 'queued');
  clearTimeout(refresh.t);
  refresh.t = setTimeout(refresh, busy ? 2500 : 15000);
}

function fmtDuration(ms) {
  const sec = Math.round(ms / 1000);
  return sec < 60 ? sec + 's' : Math.floor(sec / 60) + 'm ' + String(sec % 60).padStart(2, '0') + 's';
}
function fmtTokens(n) {
  return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n);
}

function renderTasks() {
  const bar = $('#taskBar');
  // Finished tasks stay until closed with ✕, so the search result and its notes can be read later.
  const recent = S.tasks.filter(t => t.status === 'running' || t.status === 'queued' || !S.closedTasks.has(t.id));
  bar.classList.toggle('hidden', !recent.length);
  bar.innerHTML = recent.slice(0, 4).map(t => {
    let info = '';
    if (t.status === 'running') info = `<span class="muted">${Math.round((Date.now() - t.startedAt) / 1000)}s — searches can take several minutes</span>`;
    if (t.status === 'done' && t.kind === 'resume') {
      const parts = [t.result.updated ? 'resume updated from the PDF' : '',
        t.result.profileDrafted ? 'profile drafted — check it on the “Resume & profile” tab' : ''].filter(Boolean);
      info = `<span class="muted">${parts.join(', ') || esc(t.result.reason || 'no changes')}</span>`;
    }
    if (t.status === 'done' && t.kind === 'people') info = `<span class="muted">hiring ${t.result.hiring}, referrers ${t.result.referrers}, referral program: ${esc(t.result.referral)}</span>`;
    if (t.status === 'done' && t.kind === 'answer') info = `<span class="muted">${esc(t.result)}</span>`;
    if (t.status === 'done' && t.kind === 'original') info = `<span class="muted">${t.result.found ? 'found on ' + esc(t.result.source || 'company site') : 'not found'}</span>`;
    if (t.status === 'done' && t.kind === 'refresh') info = `<span class="muted">fit now ${t.result.job.fitScore ?? '–'}</span>`;
    if (t.status === 'done' && t.kind === 'search') info = `<span class="muted">found ${t.result.found}, new ${t.result.added}${t.result.tooOld ? ', skipped ' + t.result.tooOld + ' too old' : ''}${t.result.notes ? ' — ' + esc(t.result.notes) : ''}</span>`;
    if (t.status === 'done' && t.kind === 'apply') {
      const r = { ...t.result, ...(S.fillReports[t.id] || {}) };
      info = r.filled == null ? '<span class="muted">answers ready, filling the page…</span>'
        : `<span class="muted">${r.filled}/${r.total} fields${r.uploaded ? `, ${r.uploaded} file(s)` : ''} — check and submit${r.left.length ? '. Left for you: ' + esc(r.left.join('; ')) : ''}`
          + `${r.relayNote ? '. Filled by the extension, Playwright engine not used: ' + esc(r.relayNote) : ''}</span>`;
    }
    if (t.status === 'failed') info =`<span>${esc(t.error)}</span>`;
    const st = t.status === 'running' ? '<span class="spinner"></span>Working' : t.status === 'queued' ? 'Queued'
      : t.status === 'done' ? 'Done' : t.status === 'cancelled' ? 'Stopped' : 'Failed';
    const agent = t.status === 'running' && t.agent
      ? `<span class="taskModel" title="${esc(t.agent.name)}">${esc(t.agent.model || t.agent.name + ' · CLI default')}</span>` : '';
    const stop = t.status === 'running' || t.status === 'queued' ? `<button class="ghost taskStop" data-task="${t.id}">Stop</button>`
      : `<button class="ghost taskClose" data-task="${t.id}" title="Close">✕</button>`;
    // How long it ran and how many tokens it used, once it has finished (cost in the tooltip).
    const stats = t.startedAt && t.finishedAt
      ? `<span class="taskStats" title="${t.costUsd ? '$' + t.costUsd.toFixed(2) : ''}">${fmtDuration(t.finishedAt - t.startedAt)}${t.tokens ? ' · ' + fmtTokens(t.tokens) + ' tokens' : ''}</span>` : '';
    const infoCls = info ? (S.openTasks.has(t.id) ? 'open' : 'clamp') : '';
    const linked = t.jobId && S.jobs.some(j => j.id === t.jobId);
    const label = linked
      ? `<span class="taskLabel taskJob" data-job="${esc(t.jobId)}" title="Open this job — ${esc(t.label)}">${esc(t.label)}</span>`
      : `<span class="taskLabel" title="${esc(t.label)}">${esc(t.label)}</span>`;
    return `<div class="task ${t.status}" title="${esc(t.log.join('\n'))}"><span class="st">${st}</span>${agent}${label}<div class="taskInfo ${infoCls}" data-task="${t.id}">${info}</div>${stats}${stop}</div>`;
  }).join('');
  $('#searchBtn').disabled = S.tasks.some(t => t.kind === 'search' && (t.status === 'running' || t.status === 'queued'));
}

// Every word of the search box must appear somewhere in the job's title, company, place, notes…
function matchesFind(j) {
  const words = S.find.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [j.title, j.company, j.location, j.remote, j.summary, j.notes, j.source, j.salary]
    .filter(Boolean).join(' ').toLowerCase();
  return words.every(w => hay.includes(w));
}

function filtered() {
  let list = S.jobs.slice();
  if (S.filter === 'active') list = list.filter(j => !['rejected', 'skip'].includes(j.status));
  else if (S.filter === 'starred') list = list.filter(j => j.starred);
  else if (S.filter !== 'all') list = list.filter(j => j.status === S.filter);
  // While searching, old postings stay findable — the "Posted" filter applies only to browsing.
  if (S.find.trim()) list = list.filter(j => matchesFind(j) || j.id === S.fresh);
  else list = list.filter(j => !tooOld(j) || j.id === S.fresh);
  const by = {
    fit: (a, b) => (b.fitScore ?? -1) - (a.fitScore ?? -1),
    new: (a, b) => b.foundAt.localeCompare(a.foundAt),
    company: (a, b) => a.company.localeCompare(b.company),
  }[S.sort];
  return list.sort(by);
}

// A job pasted via "Add" opens by itself once its analyze task finishes, and its row is highlighted.
function openAdded() {
  let opened = null;
  for (const id of S.adding) {
    const t = S.tasks.find(x => x.id === id);
    if (t && (t.status === 'running' || t.status === 'queued')) continue;
    S.adding.delete(id);
    const job = t && t.status === 'done' && t.result && t.result.job;
    if (job && S.jobs.some(j => j.id === job.id)) opened = job.id;
  }
  if (!opened) return false;
  S.sel = opened; S.editing = false; S.docTab = 'cv';
  if (!['active', 'all', 'new'].includes(S.filter)) S.filter = 'active';
  S.fresh = opened;
  clearTimeout(openAdded.t);
  openAdded.t = setTimeout(() => { S.fresh = null; renderList(); }, 8000);
  requestAnimationFrame(() => {
    const row = $(`#jobList .jobRow[data-id="${opened}"]`);
    if (row) { row.classList.add('pulse'); row.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
  });
  return true;
}

function renderFilters() {
  const counts = S.jobs.reduce((m, j) => (m[j.status] = (m[j.status] || 0) + 1, m), {});
  counts.starred = S.jobs.filter(j => j.starred).length;
  const opts = [['active', 'Active'], ...(counts.starred || S.filter === 'starred' ? [['starred', '★']] : []),
    ...STATUSES.filter(([k]) => counts[k]), ['all', 'All']];
  $('#statusFilters').innerHTML = opts.map(([k, l]) =>
    `<button class="chip ${S.filter === k ? 'on' : ''}" data-f="${k}">${l}${counts[k] ? ` <span class="mono">${counts[k]}</span>` : ''}</button>`).join('');
}

function renderList() {
  renderFilters();
  const list = filtered();
  const el = $('#jobList');
  if (!list.length) {
    const hidden = S.find.trim() ? 0 : S.jobs.filter(tooOld).length;
    const none = S.find.trim() ? `Nothing matches “${esc(S.find.trim())}”${S.filter === 'all' ? '.' : ' here — try the “All” filter.'}` : 'Nothing in this filter.';
    el.innerHTML = `<div class="listEmpty">${S.jobs.length ? none + (hidden ? ` ${hidden} older posting(s) hidden — change the “Posted” filter.` : '') :
      S.hasResume ? 'No jobs yet. Press “Find new jobs” or paste a link above.' : 'Start with the “Resume &amp; profile” tab.'}</div>`;
    return;
  }
  el.innerHTML = list.map(j => `
    <div class="jobRow ${j.id === S.sel ? 'sel' : ''} ${j.id === S.fresh ? 'fresh' : ''}" data-id="${j.id}">
      <div class="t">${esc(j.title)}</div>
      <div class="fit ${fitClass(j.fitScore)}${j.fitScore >= 85 ? ' top' : ''}">${j.fitScore ?? '–'}</div>
      <button class="star ${j.starred ? 'on' : ''}" data-id="${j.id}" title="${j.starred ? 'Remove from favorites' : 'Add to favorites'}"
        aria-label="${j.starred ? 'Remove from favorites' : 'Add to favorites'}" aria-pressed="${!!j.starred}">${j.starred ? '★' : '☆'}</button>
      <div class="c">${esc(j.company)}${j.remote ? ' · ' + esc(j.remote) : ''}</div>
      <div class="badges">
        ${j.id === S.fresh ? '<span class="badge new">just added</span>' : ''}
        ${statusBadge(j)}
        <span class="badge ${ageDays(j.posted) == null ? 'warn' : 'num'}" title="${esc(j.posted ? 'Posted ' + j.posted : 'Posting date unknown')}">${ageText(ageDays(j.posted))}</span>
        ${salaryBadge(j)}
        ${j.hasDocs ? '<span class="badge">CV ready</span>' : ''}
        ${j.source ? `<span class="badge">${esc(j.source.length > 22 ? j.source.slice(0, 21) + "…" : j.source)}</span>` : ''}
      </div>
    </div>`).join('');
}

// Colored status tag; an Applied tag carries its date, e.g. "Applied Oct 25"
function statusBadge(j) {
  if (j.status === 'new') return '<span class="badge new">new</span>';
  const on = j.status === 'applied' && j.appliedAt ? new Date(j.appliedAt) : null;
  const when = on && !isNaN(on) ? ' ' + on.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '';
  const tip = when ? ` title="Applied ${esc(j.appliedAt.slice(0, 10))}"` : '';
  return `<span class="badge st-${esc(j.status)}"${tip}>${statusLabel(j.status)}${when}</span>`;
}

// ---------- salary: the posting's own range, or Claude's market estimate when the posting has no figure ----------
const statedSalary = j => /\d/.test(j.salary || '');

// Short form of a pay range: "$140,000 to $200,000 per year" → "$140k–$200k/yr"
const shortPay = s => String(s || '').replace(/(\d+),000\b/g, '$1k')
  .replace(/([\dk])\s*(?:to|-|–|—)\s*(?=[$€£¥₹]|\d)/gi, '$1–')
  .replace(/\s*(?:per|\/|a)\s*(?:year|yr|annum)\b.*$/i, '/yr')
  .replace(/\s*(?:per|\/|an)\s*(?:hour|hr)\b.*$/i, '/h');

function salaryBadge(j) {
  const s = statedSalary(j) ? j.salary : j.salaryEstimate ? '≈ ' + j.salaryEstimate.range : '';
  if (!s) return '';
  const tip = statedSalary(j) ? 'Pay range from the posting' : 'Estimate from market data — the posting gives no figure';
  const short = shortPay(s);
  return `<span class="badge num ${statedSalary(j) ? 'pay' : ''}" title="${esc(tip + ': ' + s)}">${esc(short.length > 22 ? short.slice(0, 21) + '…' : short)}</span>`;
}

// The strip under the job title: Pay, Location, Posted, Source. Each cell: label, big value, a small line under it.
function factsHtml(j) {
  const cell = (label, value, sub, tip = '') => `<div class="dFact"${tip ? ` title="${esc(tip)}"` : ''}>
    <dt class="cap">${label}</dt><dd class="dFactVal">${value}</dd>${sub ? `<dd class="dFactSub">${sub}</dd>` : ''}</div>`;
  const e = j.salaryEstimate;
  const srcLinks = e ? e.sources.map((u, i) => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(hostOf(u) || 'source ' + (i + 1))}</a>`).join(', ') : '';
  const said = j.salary && !statedSalary(j) ? `Posting says: “${j.salary}”` : '';
  const pay = statedSalary(j)
    ? cell('Pay · posted', esc(shortPay(j.salary)), e ? `market <span class="mono">≈ ${esc(shortPay(e.range))}</span>` : 'from the posting', j.salary)
    : e ? cell('Pay · <span class="badge warn">estimate</span>', '≈ ' + esc(shortPay(e.range)), srcLinks ? 'data: ' + srcLinks : 'market estimate',
      [e.range, e.basis, said].filter(Boolean).join('\n'))
    : cell('Pay', '—', said ? esc(said) : 'not stated · ↻ Refresh for an estimate');
  const d = ageDays(j.posted);
  const when = d == null ? 'Unknown' : d <= 0 ? 'Today' : d === 1 ? '1 day ago' : d + ' days ago';
  const m = String(j.posted || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  const date = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '';
  return pay
    + cell('Location', esc(j.remote || '—'), esc(j.location || ''), [j.remote, j.location].filter(Boolean).join(' · '))
    + cell('Posted', when, date ? `<span class="mono">${esc(date)}</span>` : 'check the posting', j.posted ? 'Posted ' + j.posted : 'Posting date unknown')
    + cell('Source', esc(j.source || '—'), `found <span class="mono">${esc(j.foundAt.slice(0, 10))}</span>`, j.source || '');
}

function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } }

// ---------- detail ----------
function updateTailorButton() {
  const b = $('#detail .dTailor');
  if (!b) return;
  const busy = S.tasks.some(t => t.jobId === S.sel && t.kind !== 'people' && t.kind !== 'original' && (t.status === 'running' || t.status === 'queued'));
  const job = S.jobs.find(j => j.id === S.sel);
  const pb = $('#detail .dPeople');
  if (pb) {
    const st = (S.tasks.find(t => t.jobId === S.sel && t.kind === 'people' && (t.status === 'running' || t.status === 'queued')) || {}).status;
    pb.disabled = !!st;
    pb.innerHTML = st === 'running' ? '<span class="spinner"></span>Searching…' : st === 'queued' ? 'Queued…'
      : job && job.people ? '↻ Search again' : 'Find HR &amp; referrals';
  }
  b.disabled = busy;
  b.textContent = busy ? 'Working…' : job && job.hasDocs ? 'Regenerate' : 'Generate';
  const cu = $('#detail .cvUsed');
  if (cu && job) {
    cu.classList.toggle('base', !job.hasDocs);
    cu.innerHTML = job.hasDocs
      ? '<b>Uploads:</b> the tailored CV and cover letter of this job (the block below).'
      : '<b>No tailored CV for this job yet</b> — “Open &amp; fill form” uploads your <b>base resume</b> PDF '
        + '(Resume &amp; profile tab) and no cover letter. Press Generate below for a tailored one; “Try to auto apply” makes it itself.';
  }
  const lb = $('#detail .dLetterRegen');
  if (lb) {
    const writing = S.tasks.some(t => t.jobId === S.sel && t.kind === 'letter' && (t.status === 'running' || t.status === 'queued'));
    lb.disabled = busy;
    lb.innerHTML = writing ? '<span class="spinner"></span>Writing…' : 'Regenerate letter';
  }
  const o = $('#detail .dOriginal');
  if (o) {
    const st = (S.tasks.find(t => t.jobId === S.sel && t.kind === 'original' && (t.status === 'running' || t.status === 'queued')) || {}).status;
    o.disabled = !!st;
    o.innerHTML = st === 'running' ? '<span class="spinner"></span>Searching…' : st === 'queued' ? 'Queued…' : '⌕ Find original';
  }
  const r = $('#detail .dRefresh');
  if (r) {
    const refreshing = S.tasks.some(t => t.jobId === S.sel && t.kind === 'refresh' && (t.status === 'running' || t.status === 'queued'));
    r.disabled = busy;
    r.innerHTML = refreshing ? '<span class="spinner"></span>Refreshing…' : '↻ Refresh';
  }
  const filling = S.tasks.some(t => t.jobId === S.sel && t.kind === 'apply' && (t.status === 'running' || t.status === 'queued'));
  const auto = S.autoApply && S.autoApply.jobId === S.sel ? S.autoApply.step : '';
  const a = $('#detail .dApply'), f = $('#detail .dAutoApply');
  if (a) { a.disabled = filling || !!auto; a.innerHTML = filling && !auto ? '<span class="spinner"></span>Filling…' : 'Open &amp; fill form'; }
  if (f) { f.disabled = busy || !!auto; f.innerHTML = auto ? `<span class="spinner"></span>${auto}` : 'Try to auto apply'; }
}

// Which browser this page is open in, so the form opens in the same one (Brave hides its name from the user agent).
async function browserKind() {
  try { if (navigator.brave && await navigator.brave.isBrave()) return 'brave'; } catch (_) { /* not Brave */ }
  const ua = navigator.userAgent;
  const brands = ((navigator.userAgentData && navigator.userAgentData.brands) || []).map(b => b.brand).join(' ');
  if (/Edg\//.test(ua) || /Microsoft Edge/.test(brands)) return 'edge';
  if (/OPR\/|Opera/.test(ua + brands)) return 'opera';
  if (/YaBrowser|Yandex/.test(ua + brands)) return 'yandex';
  if (/Vivaldi/.test(ua + brands)) return 'vivaldi';
  if (/Firefox\//.test(ua)) return 'firefox';
  if (/Chrome\//.test(ua)) return 'chrome';
  // Safari's user agent has "Safari/" but no "Chrome/" (Chromium browsers name both).
  if (/Safari\//.test(ua) && !/Chromium|CriOS|FxiOS|EdgiOS/.test(ua)) return 'safari';
  return '';
}

// Starts form filling. The tailored CV is rendered here (same look as the .pdf button) and uploaded as the resume file.
async function applyJob(job, open, submit = false) {
  // Auto apply may get here after you switched to another job while the CV was being made.
  const url = S.sel === job.id ? $('#detail .dApplyUrl').value.trim() : job.applyUrl || '';
  if (url !== (job.applyUrl || '')) {
    await api(`/api/jobs/${job.id}`, { method: 'PATCH', body: { applyUrl: url } });
    job.applyUrl = url;
  }
  let html = '';
  if (job.hasDocs) {
    const d = await api(`/api/jobs/${job.id}/docs`);
    if (d.cv) html = cvPage(d.cv).html;
  }
  const kind = await browserKind();
  if (hasExtension()) {
    // A reloaded extension can leave this page talking to nobody; better to say so than to wait forever.
    try { await ext('ping', {}, 3000); } catch (_) {
      throw new Error(`The browser extension stopped responding. Open ${extensionsPage(kind)}, press ↻ on “MyJobsDesk form filler”, then reload this page.`);
    }
    return applyWithExtension(job, open, url, html, submit, kind);
  }
  // Firefox cannot be driven from outside: there forms are filled only by the extension.
  if (kind === 'safari') throw new Error('Safari is not supported: open MyJobsDesk in Chrome, Edge, Brave or Firefox to fill forms.');
  if (kind === 'firefox') {
    showExtensionStep();
    throw new Error('Firefox fills forms only through the MyJobsDesk extension, and it is not loaded (Firefox removes it on every restart). '
      + 'The Setup tab is open now: follow the 4 steps under “Browser extension”, then press Apply again.');
  }
  // Without the extension the form opens in a separate window without your logins, so ask first.
  if (!confirm(`The browser extension is not connected, so the form would open in a separate window without your logins.\n\n`
    + `To fill in this browser: open ${extensionsPage(kind)}, press ↻ on “MyJobsDesk form filler” (or install it: Setup tab → Browser extension), then reload this page.\n\n`
    + 'Open in a separate window anyway?')) return null;
  const task = await api(`/api/jobs/${job.id}/apply`, { method: 'POST', body: { open, url, html, submit, browser: kind } });
  refresh();
  return task;
}

// "Try to auto apply": makes the tailored CV first if there is none, then opens the application page and fills it.
// Throws with the reason when any step fails.
async function autoApply(job) {
  const step = s => { S.autoApply = { jobId: job.id, step: s }; updateTailorButton(); };
  try {
    if (!job.hasDocs) {
      step('Making CV…');
      const task = await api(`/api/jobs/${job.id}/tailor`, { method: 'POST', body: { extra: $('#detail .dExtra').value, lang: $('#detail .dLang').value } });
      refresh();
      const done = await waitTask(task.id);
      if (!done || done.status === 'cancelled') return;
      if (done.status !== 'done') throw new Error('Could not make the CV: ' + (done.error || 'unknown error'));
      job.hasDocs = true;
    }
    step('Filling…');
    let report;
    if (hasExtension()) {
      report = await applyJob(job, true, true);
    } else {
      const task = await applyJob(job, true, true);
      if (!task) return;
      const done = await waitTask(task.id);
      if (!done || done.status === 'cancelled') return;
      if (done.status !== 'done') throw new Error(done.error || 'Filling failed');
      report = done.result;
    }
    if (report && report.filled === 0) throw new Error('The page opened, but no field could be filled. Fill the form yourself.');
    const s = report && report.submit;
    if (!s) throw new Error('The form was filled, but Send was not pressed.');
    if (!s.clicked) {
      throw new Error(s.invalid && s.invalid.length ? 'Not sent — these fields are still empty or wrong: ' + s.invalid.join('; ')
        : 'Not sent — ' + (s.reason || 'could not press Send.'));
    }
    if (!s.check || !(s.check.success || !s.check.stillForm)) {
      const errs = s.check && s.check.errors.length ? ' The page says: ' + s.check.errors.join('; ') : '';
      throw new Error(`Pressed “${s.button}”, but the page did not confirm the application was sent.${errs} Check the page.`);
    }
    const j = await api(`/api/jobs/${job.id}`, { method: 'PATCH', body: { status: 'applied' } });
    // Show Applied in the list and the open card before the message: no apply task finishes here,
    // so refresh() would not redraw the card on its own.
    const cur = S.jobs.find(x => x.id === job.id);
    if (cur) Object.assign(cur, j);
    renderList();
    if (S.sel === job.id) renderDetail();
    // Let the browser paint the new status before alert() blocks the page.
    await new Promise(r => requestAnimationFrame(() => setTimeout(r)));
    alert(`Sent: ${job.company} — ${job.title}. Status set to Applied.`);
  } finally {
    S.autoApply = null;
    updateTailorButton();
    refresh();
  }
}

// ---------- browser extension (folder "extension"): fills forms in this browser, with your own logins ----------
const hasExtension = () => !!document.documentElement.dataset.jhExtension;
const EXT_PAGES = { brave: 'brave://extensions', edge: 'edge://extensions', opera: 'opera://extensions', yandex: 'browser://extensions', vivaldi: 'vivaldi://extensions', firefox: 'about:debugging#/runtime/this-firefox' };
const extensionsPage = kind => EXT_PAGES[kind] || 'chrome://extensions';

// Opens the Setup tab and scrolls to the browser extension step.
async function showExtensionStep() {
  $('#setupTab').classList.remove('hidden'); $('#setupTab').click();
  await loadSetup();
  const step = [...document.querySelectorAll('#setupSteps > li')].find(li => /Browser extension/.test(li.querySelector('h3')?.textContent || ''));
  if (step) step.scrollIntoView({ block: 'center' });
}

function extHintText() {
  if (!hasExtension() && /Firefox\//.test(navigator.userAgent)) return 'Extension not loaded: in Firefox forms are filled only through it, '
    + 'and Firefox removes it on every restart. Load it again from Setup → Browser extension.';
  if (!hasExtension()) return 'Extension not connected: the form would open in a separate window without your logins. '
    + 'Install it from Setup → Browser extension, or press ↻ on it in the browser’s extensions page and reload this page.';
  const loaded = document.documentElement.dataset.jhExtension;
  if (S.extensionVersion && loaded !== S.extensionVersion) {
    return `Fills in this browser, but the extension is out of date (${loaded}, the folder has ${S.extensionVersion}): press ↻ on it in the browser’s extensions page.`;
  }
  return 'Fills in this browser (extension connected).';
}

// The extension can connect after the page has loaded (it injects itself into open app tabs when it starts).
window.addEventListener('jh-extension', () => renderExtHint());
function renderExtHint() {
  const h = $('#detail .extHint');
  if (!h) return;
  h.textContent = extHintText() + ' ';
  const loaded = document.documentElement.dataset.jhExtension;
  if (!loaded || (S.extensionVersion && loaded !== S.extensionVersion)) {
    h.insertAdjacentHTML('beforeend', `<button class="extSetup ghost small">${loaded ? 'Update extension…' : 'Install extension…'}</button>`);
  }
}

// timeoutMs: give up when no answer comes (an orphaned bridge never answers); 0 waits as long as the command takes.
function ext(cmd, args = {}, timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    const id = Math.random().toString(36).slice(2);
    const timer = timeoutMs && setTimeout(() => { window.removeEventListener('message', on); reject(new Error('No answer from the extension')); }, timeoutMs);
    const on = e => {
      if (e.source !== window || !e.data || e.data.jh !== 'res' || e.data.id !== id) return;
      window.removeEventListener('message', on);
      clearTimeout(timer);
      if (e.data.error) reject(new Error(e.data.error)); else resolve(e.data);
    };
    window.addEventListener('message', on);
    window.postMessage({ jh: 'req', id, cmd, args }, location.origin);
  });
}

async function waitTask(id) {
  for (;;) {
    await new Promise(r => setTimeout(r, 1500));
    const t = (await api('/api/state')).tasks.find(x => x.id === id);
    if (!t || !['queued', 'running'].includes(t.status)) return t;
  }
}

async function pdfBase64(jobId, name) {
  const r = await fetch(`/api/jobs/${jobId}/file?name=${encodeURIComponent(name)}`);
  if (!r.ok) throw new Error('Could not get ' + name);
  const bytes = new Uint8Array(await r.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

S.fillReports = {};
async function applyWithExtension(job, open, url, html, submit, browser = '') {
  let tab;
  if (open) {
    const target = url || job.applyUrl || job.url;
    if (!target) throw new Error('This job has no link to open');
    tab = await ext('open', { url: target });
  } else {
    tab = await ext('lastTab');
  }
  // Prototype ("extensionEngine": "playwright" in config.json): the Playwright engine fills this tab through the extension.
  let relayNote = '';
  if (browser !== 'firefox') {
    const s = await api('/api/settings').catch(() => null);
    if (s && s.config.extensionEngine === 'playwright' && s.formEngine && s.formEngine.installed) {
      const report = await applyWithRelay(job, tab, html, submit);
      if (!report || !report.fallback) return report;
      relayNote = report.fallback;
    }
  }
  const { fields } = await ext('collect', { tabId: tab.tabId });
  if (!fields.length) throw new Error('No form fields on this page. If the form is on another page, paste its link into “Application form link” and try again.');
  const task = await api(`/api/jobs/${job.id}/answers`, { method: 'POST', body: { fields, html, submit } });
  refresh();
  const done = await waitTask(task.id);
  if (!done || done.status === 'cancelled') return;
  if (done.status !== 'done') throw new Error(done.error || 'Filling failed');
  const r = done.result;
  const kind = new Map(fields.map(f => [f.id, f.kind]));
  const files = [];
  for (const a of r.answers) {
    if (kind.get(a.id) === 'file' && r.files[a.value]) files.push({ id: a.id, name: r.files[a.value], type: 'application/pdf', b64: await pdfBase64(job.id, r.files[a.value]) });
  }
  S.fillReports[task.id] = { ...await ext('fill', { tabId: tab.tabId, answers: r.answers.filter(a => kind.get(a.id) !== 'file'), files }), relayNote };
  renderTasks();
  const report = { ...r, ...S.fillReports[task.id] };
  if (submit && report.filled) report.submit = await ext('submit', { tabId: tab.tabId });
  return report;
}

// The extension attaches chrome.debugger to the tab and the server's Playwright drives it (lib/relay.js).
// Returns { fallback: reason } when this page can't be attached (chrome:// pages, DevTools open): the extension's own
// filling takes over and the reason shows in the fill report.
async function applyWithRelay(job, tab, html, submit) {
  const { id, extUrl } = await api('/api/relay', { method: 'POST', body: {} });
  try {
    await ext('attach', { tabId: tab.tabId, relayUrl: extUrl });
  } catch (err) {
    console.warn('Playwright engine unavailable on this page, filling with the extension: ' + err.message);
    return { fallback: err.message };
  }
  const task = await api(`/api/jobs/${job.id}/apply`, { method: 'POST', body: { relay: id, html, submit } });
  refresh();
  const done = await waitTask(task.id);
  if (!done || done.status === 'cancelled') return;
  if (done.status !== 'done') throw new Error(done.error || 'Filling failed');
  return done.result;
}

async function renderDetail() {
  const pane = $('#detail');
  const job = S.jobs.find(j => j.id === S.sel);
  if (!job) {
    pane.innerHTML = `<div class="empty">Select a job on the left.<br><span class="muted">New here? Fill in “Resume &amp; profile” first, then press “Find new jobs”.</span></div>`;
    return;
  }
  // Don't wipe what you're typing when a background task finishes.
  const keepNotesFocus = document.activeElement && ['dNotes', 'dSkipReason'].some(c => document.activeElement.classList.contains(c));
  if (keepNotesFocus) return;
  pane.innerHTML = '';
  pane.append($('#detailTpl').content.cloneNode(true));
  $('.dTitle', pane).textContent = job.title;
  $('.dCompany', pane).textContent = job.company;
  $('.dStatusTag', pane).innerHTML = statusBadge(job);
  // The big fit number, with its parts as small tags next to it ("skills 30/35").
  const FIT_TAG = { stack: 'skills', seniority: 'exp', domain: 'domain', location: 'loc', preferences: 'prefs' };
  const fitTags = (job.fitBreakdown || []).map(b =>
    `<span class="tagw" title="${esc(b.label)}">${FIT_TAG[b.key] || esc(b.key)} ${b.points}/${b.max}</span>`).join('');
  $('.fitBig', pane).innerHTML = `<span class="fit ${fitClass(job.fitScore)}">${job.fitScore ?? '–'}</span>` +
    (fitTags ? `<span class="fitTags" aria-label="Fit breakdown">${fitTags}</span>` : '<small>fit</small>');
  $('.dFacts', pane).innerHTML = factsHtml(job);
  // What the strip has no cell for.
  $('.dMeta', pane).innerHTML = [job.language && 'Language: ' + job.language,
    job.refreshedAt && `Refreshed <span class="mono">${esc(job.refreshedAt.slice(0, 10))}</span>`,
    job.appliedAt && `Applied <span class="mono">${esc(job.appliedAt.slice(0, 10))}</span> (${ageText(ageDays(job.appliedAt))})`]
    .filter(Boolean).map(x => `<span class="dMetaItem">${x.startsWith('Language') ? esc(x) : x}</span>`).join('');
  $('.dSummary', pane).textContent = job.summary;
  $('.dReason', pane).textContent = job.fitReason;
  const ev = document.createElement('p');
  ev.className = 'dEvidence';
  ev.innerHTML = job.locationEvidence
    ? `<span class="muted">From the posting:</span> “${esc(job.locationEvidence)}”`
    : `<span class="badge warn">Location not confirmed</span> <span class="muted">Check the posting before applying.</span>`;
  $('.dReason', pane).after(ev);
  if (job.fitBreakdown) {
    const bd = document.createElement('div');
    bd.className = 'breakdown';
    bd.innerHTML = job.fitBreakdown.map(b => {
      const pct = b.max ? Math.round(b.points / b.max * 100) : 0;
      return `<div class="bdRow">
        <div class="bdHead"><span>${esc(b.label)}</span><span class="bdPts ${fitClass(pct)}">${b.points} / ${b.max}</span></div>
        <div class="bdBar"><span class="${fitClass(pct)}" style="width:${pct}%;--p:${pct}"></span></div>
        <div class="bdNote muted">${esc(b.note)}</div></div>`;
    }).join('');
    $('[data-coll="apply"]', pane).after(collSection('fit', 'Fit breakdown', bd));
  }
  if (job.requirements && job.requirements.length) {
    const reqs = job.requirements;
    const have = reqs.filter(r => r.inResume);
    const miss = reqs.filter(r => !r.inResume).sort((a, b) => (a.importance === 'required' ? 0 : 1) - (b.importance === 'required' ? 0 : 1));
    const added = new Set(S.addedSkills || []);
    const kind = r => r.importance === 'required'
      ? '<span class="reqKind required">required</span>' : '<span class="reqKind">nice to have</span>';
    // One column: Missing, then Covered; the switch in the header shows one of them.
    const rq = document.createElement('div');
    rq.className = 'reqBox reqCols show-' + (S.reqView || 'all');
    rq.innerHTML = `<div class="reqCol reqColMiss"><div class="reqHead">Missing in your resume · <span class="mono">${miss.length}</span></div>
      ${miss.map(r => `<div class="req miss ${r.importance}">
          <span class="reqIcon" aria-label="${r.importance === 'required' ? 'required, missing' : 'missing'}">${r.importance === 'required' ? '!' : '—'}</span>
          <div class="reqText"><div>${esc(r.text)}</div>${r.evidence ? `<div class="reqEv">${esc(r.evidence)}</div>` : ''}</div>
          ${kind(r)}
          ${added.has(r.text) ? '<span class="muted reqDone">added to profile ✓</span>'
            : `<button class="ghost reqAdd" data-skill="${esc(r.text)}" title="Adds it to your profile so Claude can use it in CVs and scoring">I have this</button>`}
        </div>`).join('') || '<p class="muted reqNone">Nothing missing.</p>'}</div>
      <div class="reqCol reqColHave"><div class="reqHead">Covered by your resume · <span class="mono">${have.length}</span></div>
      ${have.map(r => `<div class="req have"><span class="reqIcon" aria-label="covered">✓</span>
          <div class="reqText"><div>${esc(r.text)}</div>${r.evidence ? `<div class="reqEv">${esc(r.evidence)}</div>` : ''}</div>
          ${kind(r)}</div>`).join('') || '<p class="muted reqNone">None of them yet.</p>'}</div>`;
    const count = imp => {
      const all = reqs.filter(r => (r.importance === 'required') === (imp === 'required'));
      return all.length ? `<span class="mono">${all.filter(r => r.inResume).length}/${all.length}</span>` : '';
    };
    const req = count('required'), nice = count('nice');
    const view = S.reqView || 'all';
    const seg = (v, label, n) => `<button class="chip ${view === v ? 'on' : ''}" data-reqview="${v}">${label} <span class="mono">${n}</span></button>`;
    $('[data-coll="apply"]', pane).before(collSection('reqs', 'Requirements', rq,
      `${req ? `<span class="tagw" title="Required: covered by your resume / all">required ${req}</span>` : ''}
       ${nice ? `<span class="tagw dim" title="Nice to have: covered by your resume / all">nice to have ${nice}</span>` : ''}
       <span class="reqSwitch" role="group" aria-label="Show">${seg('all', 'All', reqs.length)}${seg('miss', 'Missing', miss.length)}${seg('have', 'Covered', have.length)}</span>`));
  }
  const sel = $('.dStatus', pane);
  sel.innerHTML = STATUSES.map(([k, l]) => `<option value="${k}" ${k === job.status ? 'selected' : ''}>${l}</option>`).join('');
  renderSkip(pane, job);
  const link = $('.dLink', pane);
  if (job.url) link.href = job.url; else link.remove();
  $('.dNotes', pane).value = job.notes || '';
  $('.dApplyUrl', pane).value = job.applyUrl || '';
  renderOriginal(pane, job);
  renderExtHint();
  renderPeople(job);
  applyCollapsed(pane, job);
  updateTailorButton();
  await renderDocs(job);
}

// What "Find original" found, under the Apply link field.
function renderOriginal(pane, job) {
  const box = $('.dOriginalInfo', pane);
  const o = job.original;
  box.classList.toggle('hidden', !o);
  if (!o) return;
  const acct = o.needsAccount === 'no' ? ' · no account needed' : o.needsAccount === 'yes' ? ' · needs an account there' : '';
  const used = o.found && job.applyUrl === o.url ? ' — set as the application link' : o.found ? ' — not used: your own link above stays' : '';
  box.innerHTML = o.found
    ? `<b>Original:</b> <a href="${esc(o.url)}" target="_blank" rel="noopener">${esc(o.source || hostOf(o.url))} ↗</a>${acct}${o.confidence !== 'high' ? ` · ${esc(o.confidence)} confidence` : ''}${used}${o.notes ? '<br>' + esc(o.notes) : ''}`
    : `<b>Original not found.</b> ${esc(o.notes)}`;
}

// ---------- Skipped: ask why once; the reason goes to the profile ----------
function renderSkip(pane, job) {
  $('.skipBox', pane).classList.toggle('hidden', job.status !== 'skip' || !!job.skipReason);
  const done = $('.skipDone', pane);
  done.classList.toggle('hidden', !job.skipReason);
  done.textContent = job.skipReason ? `Skipped: ${job.skipReason} (added to your profile)` : '';
}

async function saveSkipReason(pane) {
  const input = $('.dSkipReason', pane);
  const reason = input.value.trim();
  if (!reason) return;
  const j = await api(`/api/jobs/${S.sel}`, { method: 'PATCH', body: { skipReason: reason } });
  const job = S.jobs.find(x => x.id === S.sel);
  if (job) { job.skipReason = j.skipReason; renderSkip(pane, job); }
}

// ---------- collapsible blocks in the job view; which ones are folded is remembered for every job ----------
S.collapsed = new Set();
try { S.collapsed = new Set(JSON.parse(localStorage.getItem('collapsed') || '[]')); } catch (_) { /* storage blocked */ }

function setCollapsed(key, on) {
  if (on) S.collapsed.add(key); else S.collapsed.delete(key);
  try { localStorage.setItem('collapsed', JSON.stringify([...S.collapsed])); } catch (_) { /* storage blocked */ }
}

// Same markup as the blocks in index.html: <section data-coll> with a .cHead header, then the block itself.
// extra: HTML shown in the header after the hint (stays visible when folded).
function collSection(key, title, body, extra = '') {
  const sec = document.createElement('section');
  sec.dataset.coll = key;
  sec.innerHTML = `<div class="cHead"><span class="cArrow">▾</span>${esc(title)}<span class="cHint"></span>${extra}</div>`;
  sec.append(body);
  return sec;
}

// The hint stays visible in the header, so a folded block still shows the gist.
function collapseHint(key, job) {
  if (key === 'fit') return job.fitScore != null ? job.fitScore + ' / 100' : '';
  if (key === 'notes') return (job.notes || '').replace(/\s+/g, ' ').slice(0, 80);
  if (key === 'about') return (job.summary || '').replace(/\s+/g, ' ').slice(0, 100);
  if (key === 'apply') return job.applyUrl ? hostOf(job.applyUrl) : '';
  if (key === 'people' && job.people) {
    const p = job.people;
    return `${p.hiring.length} hiring · ${p.referrers.length} referrers · referral program: ${p.referralProgram.status}`;
  }
  if (key === 'docs') return job.hasDocs ? 'CV ready' : '';
  return '';
}

function applyCollapsed(pane, job) {
  pane.querySelectorAll('[data-coll]').forEach(box => {
    const key = box.dataset.coll;
    box.classList.toggle('collapsed', S.collapsed.has(key));
    const hint = box.querySelector(':scope > .cHead .cHint');
    if (hint) hint.textContent = collapseHint(key, job);
  });
}

// ---------- people: recruiter / hiring manager, referral program, 3 possible referrers ----------
const LOC_LABEL = {
  job_location: ['loc-job', 'job location', 'Works in the city / office of this job'],
  same_country: ['loc-country', 'same country', "Works in the job's country, another city"],
  other: ['loc-other', 'other location', 'Works elsewhere — may not be able to help with this opening'],
};
function locBadge(p) {
  const l = LOC_LABEL[p.locationMatch];
  return l ? `<span class="badge ${l[0]}" title="${l[2]}">${l[1]}</span>` : '';
}

function personHtml(p, i, group) {
  const links = [p.linkedin && `<a href="${esc(p.linkedin)}" target="_blank" rel="noopener">LinkedIn ↗</a>`,
    p.url && `<a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(hostOf(p.url) || 'page')} ↗</a>`].filter(Boolean).join(' · ');
  return `<div class="person">
    <div class="pHead"><strong>${esc(p.name)}</strong>
      <span class="badge conf-${p.confidence}" title="How sure Claude is they currently work there in this role">${p.confidence}</span>
      ${locBadge(p)}</div>
    <div class="muted pTitle">${esc(p.title)}${p.location ? ' · ' + esc(p.location) : ''}</div>
    ${p.why ? `<div class="pWhy">${esc(p.why)}</div>` : ''}
    ${links ? `<div class="pLinks">${links}</div>` : ''}
    ${p.message ? `<div class="pMsg"><div class="pMsgText">${esc(p.message)}</div>
      <button class="ghost pCopy" data-group="${group}" data-i="${i}" title="Copy the connection note">Copy message</button></div>` : ''}
  </div>`;
}

function renderPeople(job) {
  const body = $('#detail .peopleBody');
  if (!body) return;
  const p = job.people;
  if (!p) {
    body.innerHTML = `<p class="muted">Claude looks for the recruiter or hiring manager for this role (mostly on LinkedIn),
      checks whether ${esc(job.company || 'the company')} has a referral program and picks 3 employees you could ask for a referral,
      with a ready connection note for each. Takes 2–5 minutes.</p>`;
    return;
  }
  const rp = p.referralProgram;
  const rpLabel = { yes: 'Has a referral program', no: 'No referral program found', unknown: 'Referral program: unknown' }[rp.status];
  const rpSrc = rp.sources.map((u, i) => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(hostOf(u) || 'source ' + (i + 1))}</a>`).join(', ');
  const group = (title, list, key, empty) => `<div class="reqHead">${title}</div>
    ${list.length ? `<div class="people">${list.map((x, i) => personHtml(x, i, key)).join('')}</div>` : `<p class="muted">${empty}</p>`}`;
  body.innerHTML = `
    ${group('Hiring for this role', p.hiring, 'hiring', 'Nobody found. Try the company page on LinkedIn → People → search “recruiter”.')}
    <div class="refProg ref-${rp.status}"><strong>${rpLabel}</strong>
      ${rp.details ? `<div class="muted salNote">${esc(rp.details)}</div>` : ''}
      ${rpSrc ? `<div class="muted salNote">Sources: ${rpSrc}</div>` : ''}</div>
    ${group('Could refer you', p.referrers, 'referrers', 'Nobody found.')}
    <p class="muted salNote">${p.notes ? esc(p.notes) + ' · ' : ''}Found ${esc(p.foundAt.slice(0, 10))}. Check each profile before writing — Claude can be wrong about who still works there.</p>`;
}

async function renderDocs(job) {
  const body = $('#detail .docsBody');
  if (!body) return;
  if (!job.hasDocs) {
    body.innerHTML = `<p class="muted">Press “Generate” to get a resume tailored to this posting and a cover letter. Takes 1–3 minutes.</p>`;
    return;
  }
  const d = await api(`/api/jobs/${job.id}/docs`);
  S.docs = d;
  const tab = S.docTab;
  const text = tab === 'cv' ? d.cv : d.coverLetter;
  const meta = d.meta || {};
  const diff = renderDiff(d.base, d.cv);
  // ATS score and what changed vs the base CV, in the block's header, so they show when the block is folded too.
  // "invented" = what the fact check found in the CV but not in the resume or profile (lib/ats.js factCheck).
  const docsHead = $('#detail [data-coll="docs"] > .cHead');
  if (docsHead) {
    docsHead.querySelectorAll('.atsTag, .docStats').forEach(x => x.remove());
    const n = v => `<span class="mono">${v}</span>`;
    const stats = [`${n(diff.stats.changed)} rewritten`, `${n(diff.stats.added)} added`,
      meta.ats && `${n((meta.warnings || []).length)} invented`].filter(Boolean).join(' · ');
    docsHead.querySelector('.cHint').insertAdjacentHTML('afterend',
      (meta.ats ? `<span class="tagw atsTag ${atsTone(meta.ats.cv.overall)}" title="ATS score of the tailored CV">ATS ${meta.ats.cv.overall}</span>` : '')
      + `<span class="docStats" title="Compared with your base resume; “invented” = numbers or skills not in your resume or profile (see the ATS score tab)">${stats}</span>`);
  }
  let content;
  if (tab === 'diff') {
    const { html, stats } = diff;
    content = `<div class="dfSummary">
        <span class="df-legend df-mod">~ rewritten ${stats.changed}</span>
        <span class="df-legend df-add">+ added ${stats.added}</span>
        <span class="df-legend df-del">− removed ${stats.removed}</span>
        <span class="df-legend df-move">↕ moved ${stats.moved}</span>
        <span class="muted">unchanged ${stats.same}</span>
        <span class="dfToggle">
          <button class="chip ${S.diffView !== 'inline' ? 'on' : ''}" data-dview="side">Side by side</button>
          <button class="chip ${S.diffView === 'inline' ? 'on' : ''}" data-dview="inline">Inline</button>
          <label><input type="checkbox" id="dfOnly" ${S.diffOnly ? 'checked' : ''}> only changes</label>
        </span>
      </div>
      ${meta.changes ? `<p class="muted dfWhy">${esc(meta.changes)}</p>` : ''}
      <div class="${S.diffOnly ? 'dfOnly' : ''}">${S.diffView === 'inline' ? html : renderSideBySide(d.base, d.cv)}</div>`;
  } else if (tab === 'info') {
    content = `${atsBlock(meta)}<div class="metaList">
      <p><strong>What changed:</strong> ${esc(meta.changes || '—')}</p>
      <p><strong>ATS keywords covered:</strong><br>${(meta.keywords || []).map(k => `<span class="badge kw">${esc(k)}</span>`).join('') || '—'}</p>
      <p><strong>Requirements not clearly met:</strong><br>${(meta.missing || []).map(k => `<span class="badge kw">${esc(k)}</span>`).join('') || '—'}</p>
      <p><strong>Questions for you (answers go into the profile):</strong>${(meta.questions || []).length ? '' : ' —'}</p>
      ${(meta.questions || []).map((q, i) => {
        const done = (S.answered || {})[q];
        return `<div class="qItem"><div class="qText">${esc(q)}</div>${done
          ? `<div class="muted reqDone">added to profile ✓ ${esc(done)}</div>`
          : (S.answering || {})[q] ? '<div class="muted reqDone"><span class="spinner"></span>Saving…</div>'
          : `<div class="qRow"><textarea class="qAnswer" data-qi="${i}" rows="2" placeholder="Your answer, in any language (it is saved in English). Leave empty if it doesn't apply.">${esc((S.answerDraft || {})[q] || '')}</textarea>
             <button class="qSave" data-qi="${i}">Add to profile</button></div>`}</div>`;
      }).join('')}
      <p class="muted">Generated ${esc((meta.generatedAt || '').replace('T', ' ').slice(0, 16))}</p></div>`;
  } else if (S.editing) {
    content = `<textarea class="docEdit">${esc(text)}</textarea>`;
  } else {
    content = tab === 'cv' ? `<div class="cvPaper">${renderCv(text)}</div>` : `
      <div class="letterRegen">
        <textarea class="dLetterExtra" rows="2" placeholder="Extra instructions for this letter, e.g. don't mention where I live">${esc(S.letterExtra || '')}</textarea>
        <label class="letterMax" title="Longest letter in characters (default from Settings)">Max chars
          <input class="dLetterMax" type="number" min="150" max="5000" step="50" value="${S.letterMax || d.letterMaxChars || 1200}"></label>
        <button class="dLetterRegen" title="Writes a new cover letter only; the CV stays as it is">Regenerate letter</button>
      </div>
      <div class="letter">${esc(text)}</div>
      <p class="muted letterCount">${text.length} characters</p>`;
  }
  body.innerHTML = `
    <div class="docTabs">
      <button class="chip ${tab === 'cv' ? 'on' : ''}" data-doc="cv">CV</button>
      <button class="chip ${tab === 'letter' ? 'on' : ''}" data-doc="letter">Cover letter</button>
      <button class="chip ${tab === 'diff' ? 'on' : ''}" data-doc="diff">Changes vs base CV</button>
      <button class="chip ${tab === 'info' ? 'on' : ''}" data-doc="info">ATS score${meta.ats ? ` <span class="atsMini ${atsTone(meta.ats.cv.overall)}">${meta.ats.cv.overall}</span>` : ''}</button>
      <span class="sp"></span>
      ${tab !== 'info' && tab !== 'diff' ? `
        <button data-act="edit">${S.editing ? 'Save' : 'Edit'}</button>
        <button data-act="copy">Copy</button>
        ${tab === 'cv' ? '<button data-act="pdf">.pdf</button><button data-act="atscheck" title="Makes the PDF and shows what an ATS (applicant tracking system) reads from it">ATS check</button><button data-act="download">.md</button><button data-act="print">Print</button>'
          : '<button data-act="pdf">.pdf</button><button data-act="download">.txt</button>'}` : ''}
    </div>${content}`;
  // Instructions typed for the letter survive re-renders (task finished, tab switched) during this session.
  const le = body.querySelector('.dLetterExtra');
  if (le) le.addEventListener('input', () => { S.letterExtra = le.value; });
  const lm = body.querySelector('.dLetterMax');
  if (lm) lm.addEventListener('input', () => { S.letterMax = +lm.value || 0; });
  updateTailorButton();
}

const atsTone = n => n >= 75 ? 'good' : n >= 50 ? 'mid' : 'low';
const ATS_PARTS = [['keyword', 'Posting keywords', 40], ['skills', 'Required & preferred skills', 20],
  ['title', 'Job title in the header', 15], ['sections', 'Sections & contacts', 15], ['dates', 'Date format', 10]];

// ATS score (computed by code, see lib/ats.js): base resume → tailored CV, parts, missing keywords, flags.
function atsBlock(meta) {
  if (!meta.ats) return '<p class="muted">Re-generate this CV to get the ATS score.</p>';
  const { base, cv } = meta.ats;
  const bar = (k, label, w) => {
    const v = cv.sub[k];
    const was = base.sub[k];
    return `<div class="atsRow"><span>${label} <span class="muted small">${w}%</span></span>
      ${v == null ? '<span class="muted small">n/a</span>' : `<span class="atsBar"><i class="${atsTone(v)}" style="width:${v}%"></i></span>
      <span class="small">${was != null && was !== v ? `<span class="muted">${was} → </span>` : ''}${v}</span>`}</div>`;
  };
  const kws = list => list.map(k => `<span class="badge kw">${esc(k)}</span>`).join('');
  const missing = cv.missing.map(k => S.addedSkills?.includes(k) ? `<span class="badge kw">${esc(k)} ✓</span>`
    : `<span class="badge kw">${esc(k)} <button class="ghost reqAdd" data-skill="${esc(k)}" title="Adds it to your profile so Claude can use it in CVs">I have this</button></span>`).join('');
  return `<div class="atsBox">
    <div class="atsHead"><span class="atsBig ${atsTone(cv.overall)}">${cv.overall}</span>
      <span>ATS match for this posting<br><span class="muted small">base resume ${base.overall} → tailored CV ${cv.overall}${meta.passes === 2 ? ' · checked and fixed in a second pass' : ''}</span></span></div>
    ${ATS_PARTS.map(p => bar(...p)).join('')}
    ${meta.warnings?.length ? `<p class="atsWarn"><strong>Not in your base resume or profile — check these:</strong></p><ul class="atsList">${meta.warnings
      .map(w => `<li><strong>${w.kind === 'number' ? 'number' : 'skill'} “${esc(w.value)}”</strong> <span class="muted">${esc(w.line)}</span></li>`).join('')}</ul>` : ''}
    ${cv.missing.length ? `<p><strong>Posting keywords the CV doesn't show:</strong><br>${missing}</p>` : ''}
    ${cv.injectable.length ? `<p><strong>You have these but the CV doesn't show them:</strong><br>${kws(cv.injectable)}</p>` : ''}
    ${cv.tips.length ? `<ul class="atsList">${cv.tips.map(t => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
    ${meta.writing?.length ? `<p><strong>Style notes:</strong></p><ul class="atsList">${meta.writing
      .map(w => `<li><strong>${esc(w.kind)}:</strong> <span class="muted">${esc(w.line)}</span></li>`).join('')}</ul>` : ''}
  </div>`;
}

function download(name, text) {
  const a = document.createElement('a');
  const type = name.endsWith('.txt') ? 'text/plain' : 'text/markdown';
  // BOM so Notepad/Word open non-ASCII text (e.g. Cyrillic) as UTF-8.
  a.href = URL.createObjectURL(new Blob([String.fromCharCode(0xFEFF) + text], { type: type + ';charset=utf-8' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// Full standalone CV page, used for printing and for the PDF download (built in cv-render.js).
const cvPage = text => window.cvPage(text);

// The file is named after the name at the top of the CV.
const letterPage = text => window.letterPage(text, (String(S.docs?.cv || '').match(/^#\s+(.+)$/m) || [, ''])[1].replace(/[*_]/g, ''));

// page: { title, html } from cvPage or letterPage.
async function downloadPdf({ title, html }, btn) {
  btn.disabled = true; btn.textContent = 'Making PDF…';
  try {
    const r = await fetch('/api/pdf', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ html }) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await r.blob());
    a.download = title.replace(/[\\/:*?"<>|]+/g, '_') + '.pdf';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  } catch (err) { alert('PDF export failed: ' + err.message); }
  btn.disabled = false; btn.textContent = '.pdf';
}

// Shows the ATS check of a PDF (public/ats-pdf.js) under the document tabs.
async function showAtsPdf(data, name) {
  const kw = S.docs?.meta?.jobKeywords || {};
  const keywords = [...(kw.required_skills || []), ...(kw.preferred_skills || []), ...(kw.keywords || [])];
  const r = await atsPdf.check(data, { keywords, markdown: S.docs?.cv || '' });
  const body = $('#detail .docsBody');
  if (!body) return;
  body.querySelector('.atsPdf')?.remove();
  body.querySelector('.docTabs').insertAdjacentHTML('afterend', atsPdf.render(r, name));
}

function printCv(text) {
  const { title, html } = cvPage(text);
  const w = window.open('', '_blank');
  w.document.write(html);
  w.document.close();
  // Chrome names the saved PDF after the page title; set it again after write() so it is never empty.
  w.document.title = title;
  w.focus();
  setTimeout(() => w.print(), 300);
}

// ---------- events ----------
document.addEventListener('click', e => {
  const mk = e.target.closest('.sx-mk');
  if (!mk) return;
  e.preventDefault();
  const row = document.getElementById('sx' + mk.dataset.row);
  const sc = mk.closest('.sx').querySelector('.sx-scroll');
  if (row && sc) sc.scrollTo({ top: row.offsetTop - sc.clientHeight / 3, behavior: 'smooth' });
});

document.addEventListener('click', e => {
  if (e.target.closest('button, a, input, textarea, select')) return;
  const head = e.target.closest('[data-coll] > .cHead');
  if (!head) return;
  const box = head.parentElement;
  setCollapsed(box.dataset.coll, box.classList.toggle('collapsed'));
});

document.addEventListener('click', async e => {
  // A task's name opens the job it worked on (search and resume tasks have none).
  const tj = e.target.closest('.taskJob');
  if (tj) {
    const id = tj.dataset.job;
    if (!S.jobs.some(j => j.id === id)) return;
    $('.tab[data-view="jobs"]').click();
    S.sel = id; S.editing = false;
    // Make sure the row is visible even if the current filter would hide it.
    if (!filtered().some(j => j.id === id)) { S.filter = 'all'; S.find = ''; $('#findInput').value = ''; S.fresh = id; }
    renderList(); renderDetail();
    requestAnimationFrame(() => {
      const row = $(`#jobList .jobRow[data-id="${id}"]`);
      if (row) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    return;
  }
  const info = e.target.closest('.taskInfo.clamp, .taskInfo.open');
  if (info && !e.target.closest('a, button')) {
    const id = info.dataset.task;
    if (S.openTasks.has(id)) S.openTasks.delete(id); else S.openTasks.add(id);
    renderTasks();
    return;
  }
  if (e.target.closest('.brand')) {
    e.preventDefault();
    $('.tab[data-view="jobs"]').click();
    return;
  }
  const t = e.target.closest('button, .jobRow');
  if (!t) return;
  const job = S.jobs.find(j => j.id === S.sel);

  if (t.classList.contains('taskStop')) {
    t.disabled = true; t.textContent = 'Stopping…';
    try { await api(`/api/tasks/${t.dataset.task}/cancel`, { method: 'POST' }); } catch (err) { alert(err.message); }
    refresh();
  } else if (t.classList.contains('taskClose')) {
    S.closedTasks.add(t.dataset.task);
    // Only ids the server still has are worth keeping (it holds the last 50 tasks, new ids after a restart).
    S.closedTasks = new Set([...S.closedTasks].filter(id => S.tasks.some(x => x.id === id)));
    try { localStorage.setItem('closedTasks', JSON.stringify([...S.closedTasks])); } catch (_) { /* storage blocked */ }
    renderTasks();
  } else if (t.classList.contains('tab')) {
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b === t));
    $('#viewJobs').classList.toggle('hidden', t.dataset.view !== 'jobs');
    $('#viewResume').classList.toggle('hidden', t.dataset.view !== 'resume');
    $('#viewSources').classList.toggle('hidden', t.dataset.view !== 'sources');
    $('#viewSettings').classList.toggle('hidden', t.dataset.view !== 'settings');
    $('#viewSetup').classList.toggle('hidden', t.dataset.view !== 'setup');
    $('#viewFaq').classList.toggle('hidden', t.dataset.view !== 'faq');
    $('#viewAbout').classList.toggle('hidden', t.dataset.view !== 'about');
    if (t.dataset.view === 'setup') loadSetup();
    if (t.dataset.view === 'resume') loadTexts();
    if (t.dataset.view === 'sources') loadSources();
    if (t.dataset.view === 'settings') loadSettings();
  } else if (t.classList.contains('star')) {
    const j = S.jobs.find(x => x.id === t.dataset.id);
    if (!j) return;
    j.starred = !j.starred; renderList();
    try { await api(`/api/jobs/${j.id}`, { method: 'PATCH', body: { starred: j.starred } }); }
    catch (err) { j.starred = !j.starred; renderList(); alert(err.message); }
  } else if (t.classList.contains('setPreset')) {
    applyPreset(t.dataset.preset);
  } else if (t.id === 'saveSettings') {
    saveSettings(collectSettings());
  } else if (t.id === 'saveRaw') {
    let obj;
    try { obj = JSON.parse($('#rawConfig').value); } catch (err) { return setMsg('Not valid JSON: ' + err.message, true); }
    saveSettings(obj);
  } else if (t.id === 'resetSettings') {
    fillSettings(SET.cfg); setMsg('');
  } else if (t.id === 'testClaude') {
    t.disabled = true; $('#testClaudeMsg').textContent = 'Checking AI installation and login…';
    try {
      const r = await api('/api/settings/test-ai', { method: 'POST', body: collectSettings() });
      $('#testClaudeMsg').textContent = r.ok ? `Installed and signed in: ${r.version}. Model access is checked when a task runs.` : `Failed (${r.cmd}): ${r.error}`;
      if (r.perplexity) renderPerplexity(r.perplexity);
      $('#testClaudeMsg').className = r.ok ? 'okText' : 'errText';
    } catch (err) { $('#testClaudeMsg').textContent = err.message; $('#testClaudeMsg').className = 'errText'; }
    t.disabled = false;
  } else if (t.id === 'openSetup') {
    $('#setupTab').classList.remove('hidden'); $('#setupTab').click();
  } else if (t.dataset.setupProvider) {
    try {
      await api('/api/settings', { method: 'PUT', body: { aiProvider: t.dataset.setupProvider, aiProviderChosen: true } });
      setupMsg('');
      loadSetup();
    } catch (err) { setupMsg(err.message, true); }
  } else if (t.id === 'setupExt' || t.id === 'setupExtPage') {
    try { setupMsg(await openExtensionSetup(t.id === 'setupExt')); } catch (err) { setupMsg(err.message, true); }
  } else if (t.classList.contains('extSetup')) {
    showExtensionStep();
  } else if (t.dataset.copyText) {
    try { await navigator.clipboard.writeText(t.dataset.copyText); } catch (_) { return setupMsg('Could not copy: select the text and copy it yourself.', true); }
    const label = t.textContent; t.textContent = 'Copied'; setTimeout(() => t.textContent = label, 1200);
  } else if (t.id === 'setupCheck') {
    loadSetup();
  } else if (t.id === 'setupInstall') {
    t.disabled = true;
    try { await api('/api/setup/install-claude', { method: 'POST' }); await refresh(); loadSetup(); }
    catch (err) { setupMsg(err.message, true); t.disabled = false; }
  } else if (t.id === 'setupEngine') {
    t.disabled = true;
    try { await installEngine(); loadSetup(); }
    catch (err) { setupMsg(err.message, true); t.disabled = false; }
  } else if (t.id === 'settingsEngine') {
    t.disabled = true; t.textContent = 'Installing…';
    let failure = '';
    try {
      await installEngine();
      while (engineTask(true)) { await new Promise(r => setTimeout(r, 2000)); await refresh(); }
      const last = engineTask(false);
      if (last && last.status === 'failed') failure = last.error;
    } catch (err) { failure = err.message; }
    await loadSettings();
    if (failure) setMsg(failure, true);
  } else if (t.id === 'setupLogin') {
    try {
      const r = await api('/api/setup/login', { method: 'POST' });
      if (!r.ok) return setupMsg(r.error, true);
      SETUP.loginAt = Date.now();
      setupMsg('A window opened: sign in to claude.ai through the link it shows, then come back here.');
      loadSetup();
    } catch (err) { setupMsg(err.message, true); }
  } else if (t.id === 'setupResume') {
    const v = $('#setupResumeInput').value.trim().replace(/^"|"$/g, '');
    if (!v) return setupMsg('Paste a Google Doc / Drive link or the path to your resume PDF.', true);
    const body = /^https?:\/\//i.test(v) ? { resumeDrive: v, resumePdfPath: '' } : { resumePdfPath: v };
    t.disabled = true;
    try {
      await api('/api/settings', { method: 'PUT', body });
      await api('/api/resume/sync', { method: 'POST' });
      setupMsg('Reading your resume, takes a minute or two.');
      await refresh(); loadSetup();
    } catch (err) { setupMsg(err.message, true); t.disabled = false; }
  } else if (t.id === 'saveFilter') {
    const f = await api('/api/sources/filter', { method: 'PUT',
      body: { include: $('#filterInclude').value, exclude: $('#filterExclude').value } });
    $('#filterInclude').value = f.include.join(', ');
    $('#filterExclude').value = f.exclude.join(', ');
    $('#filterMsg').textContent = 'Saved ' + new Date().toLocaleTimeString();
  } else if (t.classList.contains('srcDel')) {
    await api(`/api/sources/${t.dataset.id}`, { method: 'DELETE' }); loadSources();
  } else if (t.id === 'searchSourcesBtn') {
    if (!S.hasResume) return alert('Fill in your resume first (Resume & profile tab).');
    try { await api('/api/search', { method: 'POST', body: { maxAgeDays: +S.searchAge, sourcesOnly: true } }); }
    catch (err) { return alert(err.message); }
    refresh();
  } else if (t.classList.contains('jobRow')) {
    S.sel = t.dataset.id; S.editing = false; S.docTab = 'cv';
    renderList(); renderDetail();
  } else if (t.dataset.reqview) {
    // Requirements: All / Missing / Covered. Only classes change, nothing is re-rendered.
    S.reqView = t.dataset.reqview;
    const sec = t.closest('[data-coll="reqs"]');
    sec.querySelectorAll('[data-reqview]').forEach(b => b.classList.toggle('on', b === t));
    const cols = sec.querySelector('.reqCols');
    cols.classList.remove('show-all', 'show-miss', 'show-have');
    cols.classList.add('show-' + S.reqView);
  } else if (t.dataset.f) {
    S.filter = t.dataset.f; S.preFindFilter = null; renderList();
  } else if (t.id === 'searchBtn') {
    if (!S.hasResume) return alert('Fill in your resume first (Resume & profile tab).');
    await api('/api/search', { method: 'POST', body: { maxAgeDays: +S.searchAge } }); refresh();
  } else if (t.classList.contains('dTailor')) {
    if (job.hasDocs && !confirm('Regenerate? Your edits to the current CV and letter will be replaced.')) return;
    try {
      await api(`/api/jobs/${job.id}/tailor`, { method: 'POST', body: { extra: $('#detail .dExtra').value, lang: $('#detail .dLang').value } });
      S.docTab = 'cv'; S.editing = false; refresh();
    } catch (err) { alert(err.message); }
  } else if (t.classList.contains('dLetterRegen')) {
    S.letterExtra = $('#detail .dLetterExtra').value;
    S.letterMax = +$('#detail .dLetterMax').value || 0;
    if (S.letterMax && (S.letterMax < 150 || S.letterMax > 5000)) return alert('Max characters: from 150 to 5000.');
    try {
      await api(`/api/jobs/${job.id}/letter`, { method: 'POST', body: { extra: S.letterExtra, lang: $('#detail .dLang').value, maxChars: S.letterMax } });
      refresh();
    } catch (err) { alert(err.message); }
  } else if (t.classList.contains('dApply')) {
    t.disabled = true;
    try { await applyJob(job, true); } catch (err) { alert(err.message); }
    updateTailorButton();
  } else if (t.classList.contains('dAutoApply')) {
    try { await autoApply(job); } catch (err) { alert('Auto apply failed: ' + err.message); }
  } else if (t.classList.contains('dPeople')) {
    try {
      await api(`/api/jobs/${job.id}/people`, { method: 'POST' });
      refresh();
    } catch (err) { alert(err.message); }
  } else if (t.classList.contains('pCopy')) {
    const p = job.people && job.people[t.dataset.group][+t.dataset.i];
    if (!p) return;
    await navigator.clipboard.writeText(p.message);
    t.textContent = 'Copied'; setTimeout(() => t.textContent = 'Copy message', 1200);
  } else if (t.classList.contains('dOriginal')) {
    try {
      await api(`/api/jobs/${job.id}/original`, { method: 'POST' });
      refresh();
    } catch (err) { alert(err.message); }
  } else if (t.classList.contains('dRefresh')) {
    try {
      await api(`/api/jobs/${job.id}/refresh`, { method: 'POST' });
      refresh();
    } catch (err) { alert(err.message); }
  } else if (t.classList.contains('dDelete')) {
    if (!confirm(`Delete “${job.title}” and its documents?`)) return;
    await api(`/api/jobs/${job.id}`, { method: 'DELETE' });
    S.sel = null; refresh(); renderDetail();
  } else if (t.classList.contains('dSkipSave')) {
    await saveSkipReason($('#detail'));
  } else if (t.classList.contains('reqAdd')) {
    await api('/api/profile/skill', { method: 'POST', body: { text: t.dataset.skill } });
    (S.addedSkills = S.addedSkills || []).push(t.dataset.skill);
    t.outerHTML = '<span class="muted reqDone">added to profile ✓</span>';
  } else if (t.classList.contains('qSave')) {
    const q = ((S.docs && S.docs.meta && S.docs.meta.questions) || [])[+t.dataset.qi];
    const box = t.parentElement.querySelector('.qAnswer');
    const answer = box.value.trim();
    if (!q || !answer) return;
    t.disabled = box.disabled = true;
    t.textContent = 'Saving…';
    (S.answering = S.answering || {})[q] = true;
    (S.answerDraft = S.answerDraft || {})[q] = answer; // back in the box if saving fails
    try {
      const task = await api('/api/profile/answer', { method: 'POST', body: { question: q, answer, jobId: job.id } });
      refresh(); // shows the task ("Working") at the top
      const done = await waitTask(task.id);
      if (!done || done.status !== 'done') throw new Error(done && done.error || 'the task was cancelled');
      (S.answered = S.answered || {})[q] = done.result;
      delete S.answering[q];
      delete S.answerDraft[q];
      if (S.docTab === 'info') renderDocs(job);
    } catch (err) {
      delete S.answering[q];
      if (S.docTab === 'info') renderDocs(job);
      alert('Could not save the answer: ' + err.message);
    }
  } else if (t.dataset.dview) {
    S.diffView = t.dataset.dview; renderDocs(job);
  } else if (t.dataset.doc) {
    S.docTab = t.dataset.doc; S.editing = false; renderDocs(job);
  } else if (t.dataset.act) {
    const key = S.docTab === 'cv' ? 'cv' : 'coverLetter';
    const text = S.docs[key];
    if (t.dataset.act === 'copy') {
      await navigator.clipboard.writeText(text); t.textContent = 'Copied'; setTimeout(() => t.textContent = 'Copy', 1200);
    } else if (t.dataset.act === 'download') {
      const base = `${job.company}-${job.title}`.replace(/[^\w\-]+/g, '_').slice(0, 60);
      download(S.docTab === 'cv' ? `CV_${base}.md` : `CoverLetter_${base}.txt`, text);
    } else if (t.dataset.act === 'print') {
      printCv(text);
    } else if (t.dataset.act === 'pdf') {
      await downloadPdf(S.docTab === 'cv' ? cvPage(text) : letterPage(text), t);
    } else if (t.dataset.act === 'atscheck') {
      t.disabled = true; t.textContent = 'Checking…';
      try {
        const r = await fetch('/api/pdf', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ html: cvPage(text).html }) });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
        await showAtsPdf(await r.arrayBuffer(), 'the tailored CV PDF');
      } catch (err) { alert('ATS check failed: ' + err.message); }
      t.disabled = false; t.textContent = 'ATS check';
    } else if (t.dataset.act === 'atsclose') {
      t.closest('.atsPdf').remove();
    } else if (t.dataset.act === 'edit') {
      if (S.editing) {
        const val = $('#detail .docEdit').value;
        await api(`/api/jobs/${job.id}/docs`, { method: 'PUT', body: { [key]: val } });
      }
      S.editing = !S.editing; renderDocs(job);
    }
  } else if (t.classList.contains('pickResume')) {
    $('#resumeFile').value = '';
    $('#resumeFile').click();
  } else if (t.id === 'syncResume' || t.id === 'syncResumeSet') {
    // In Settings the link / PDF path may be unsaved yet: save first so the sync uses it.
    if (t.id === 'syncResumeSet') await saveSettings(collectSettings());
    await api('/api/resume/sync', { method: 'POST' });
    reloadTextsAfterResumeTasks();
  } else if (t.id === 'restartBtn') {
    const busy = S.tasks.some(x => x.status === 'running' || x.status === 'queued');
    if (!confirm(busy ? 'A task is running or queued — restarting will stop it. Restart anyway?' : 'Restart the server?')) return;
    try { await api('/api/restart', { method: 'POST' }); } catch (err) { return alert(err.message); }
    t.disabled = true; t.textContent = 'Restarting…';
    // Wait for the old server to go down, then reload once the new one answers.
    const started = Date.now();
    setTimeout(function wait() {
      fetch('/api/state', { cache: 'no-store' }).then(r => r.ok && location.reload(), () => {})
        .finally(() => { if (Date.now() - started < 60000) setTimeout(wait, 1000); });
    }, 1500);
  } else if (t.id === 'saveTexts') {
    const candidate = { livesIn: $('#candLivesIn').value, timezone: $('#candTimezone').value, currency: $('#candCurrency').value,
      workModes: [['remote', '#candRemote'], ['hybrid', '#candHybrid'], ['onsite', '#candOnsite']].filter(([, id]) => $(id).checked).map(([m]) => m),
      hideRegionLocked: $('#candHideLocked').checked };
    let r;
    try {
      r = await api('/api/texts', { method: 'PUT', body: { resume: $('#resumeText').value, profile: $('#profileText').value, extras: $('#extrasText').value, candidate } });
    } catch (err) { $('#saveMsg').textContent = ''; return alert(err.message); }
    $('#saveMsg').textContent = 'Saved ' + new Date().toLocaleTimeString() + (r.profileDraft ? ' — drafting the profile from the resume…' : '');
    if (r.profileDraft) reloadTextsAfterResumeTasks(); else refresh();
  }
});

document.addEventListener('change', async e => {
  if (e.target.dataset.act === 'atsfile') {
    const file = e.target.files[0];
    if (!file) return;
    try { await showAtsPdf(await file.arrayBuffer(), file.name); } catch (err) { alert('ATS check failed: ' + err.message); }
    return;
  }
  if (e.target.id === 'dfOnly') {
    S.diffOnly = e.target.checked;
    const box = e.target.closest('.docsBody').querySelector('.df, .sx');
    if (box) box.parentElement.classList.toggle('dfOnly', S.diffOnly);
    return;
  }
  if (e.target.classList.contains('dStatus')) {
    const j = await api(`/api/jobs/${S.sel}`, { method: 'PATCH', body: { status: e.target.value } });
    const job = S.jobs.find(x => x.id === S.sel);
    if (job) {
      Object.assign(job, j); renderSkip($('#detail'), job);
      const tag = $('#detail .dStatusTag'); if (tag) tag.innerHTML = statusBadge(job);
    }
    if (j.status === 'skip' && !j.skipReason) $('#detail .dSkipReason').focus();
    refresh();
  } else if (e.target.id === 'searchAge') {
    S.searchAge = e.target.value;
    try { localStorage.setItem('searchAge', S.searchAge); } catch (_) { /* storage blocked */ }
  } else if (e.target.id === 'ageSel') {
    S.age = e.target.value;
    try { localStorage.setItem('ageFilter', S.age); } catch (_) { /* storage blocked */ }
    renderList();
  } else if (e.target.id === 'sortSel') {
    S.sort = e.target.value; renderList();
  } else if (e.target.classList.contains('srcOn')) {
    await api(`/api/sources/${e.target.dataset.id}`, { method: 'PATCH', body: { enabled: e.target.checked } });
    e.target.closest('.srcRow').classList.toggle('off', !e.target.checked);
    syncSrcAll();
  } else if (e.target.id === 'srcAll') {
    const on = e.target.checked;
    await Promise.all([...document.querySelectorAll('.srcOn')].filter(c => c.checked !== on)
      .map(c => api(`/api/sources/${c.dataset.id}`, { method: 'PATCH', body: { enabled: on } })));
    loadSources();
  }
});

// Typing in the search box looks through all jobs; clearing it brings back the filter used before.
function setFind(text) {
  if (text.trim() && !S.find.trim()) { S.preFindFilter = S.filter; S.filter = 'all'; }
  else if (!text.trim() && S.find.trim() && S.preFindFilter) { S.filter = S.preFindFilter; S.preFindFilter = null; }
  S.find = text;
  renderList();
}
$('#findInput').addEventListener('input', e => setFind(e.target.value));

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && e.target.id === 'findInput') { e.target.value = ''; setFind(''); }
  if (e.key === 'Enter' && e.target.classList.contains('dSkipReason')) saveSkipReason($('#detail'));
});

document.addEventListener('focusout', async e => {
  if (e.target.classList.contains('dNotes')) {
    await api(`/api/jobs/${S.sel}`, { method: 'PATCH', body: { notes: e.target.value } });
    const j = S.jobs.find(x => x.id === S.sel); if (j) j.notes = e.target.value;
    const hint = $('#detail [data-coll="notes"] .cHint'); if (hint && j) hint.textContent = collapseHint('notes', j);
  } else if (e.target.classList.contains('srcNote')) {
    await api(`/api/sources/${e.target.dataset.id}`, { method: 'PATCH', body: { note: e.target.value } });
  } else if (e.target.classList.contains('dApplyUrl')) {
    const j = S.jobs.find(x => x.id === S.sel);
    const url = e.target.value.trim();
    if (!j || url === (j.applyUrl || '')) return;
    await api(`/api/jobs/${S.sel}`, { method: 'PATCH', body: { applyUrl: url } });
    j.applyUrl = url;
  }
});

$('#addForm').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('#addInput').value.trim();
  if (!input) return;
  if (!S.hasResume) return alert('Fill in your resume first (Resume & profile tab).');
  try {
    const t = await api('/api/jobs', { method: 'POST', body: { input } });
    S.adding.add(t.id); $('#addInput').value = ''; refresh();
  }
  catch (err) { alert(err.message); }
});

$('#sourceForm').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('#sourceInput').value.trim();
  if (!input) return;
  try {
    await api('/api/sources', { method: 'POST', body: { input, note: $('#sourceNote').value } });
    $('#sourceInput').value = ''; $('#sourceNote').value = '';
    loadSources();
  } catch (err) { alert(err.message); }
});

async function loadSources() {
  const [list, f] = await Promise.all([api('/api/sources'), api('/api/sources/filter')]);
  $('#filterInclude').value = f.include.join(', ');
  $('#filterExclude').value = f.exclude.join(', ');
  $('#filterMsg').textContent = '';
  $('#srcAllRow').classList.toggle('hidden', !list.length);
  $('#sourceList').innerHTML = list.length ? list.map(s => `
    <div class="srcRow ${s.enabled ? '' : 'off'}">
      <input type="checkbox" class="srcOn" data-id="${esc(s.id)}" ${s.enabled ? 'checked' : ''} title="Use in search">
      <span class="badge">${s.kind === 'telegram' ? 'Telegram' : s.kind === 'company' ? 'Company · ' + esc(ATS_LABEL[s.ats] || s.ats) : s.kind === 'linkedin' ? 'LinkedIn search' : 'Site'}</span>
      <a class="srcName" href="${esc(s.url)}" target="_blank" rel="noopener" title="${esc(s.url)}">${esc(s.kind === 'site' ? s.url : s.name)}</a>
      <input class="srcNote" data-id="${esc(s.id)}" value="${esc(s.note)}" placeholder="Note for Claude…" autocomplete="off">
      <button class="ghost srcDel" data-id="${esc(s.id)}" title="Remove">✕</button>
    </div>`).join('') : '<div class="empty muted">No sources yet. Add a company, a LinkedIn search, a job site or a Telegram channel above.</div>';
  syncSrcAll();
}
// The "all" box is ticked when every source is on, half-ticked when some are.
function syncSrcAll() {
  const boxes = [...document.querySelectorAll('.srcOn')];
  const on = boxes.filter(c => c.checked).length;
  $('#srcAll').checked = !!boxes.length && on === boxes.length;
  $('#srcAll').indeterminate = on > 0 && on < boxes.length;
  $('#searchSourcesBtn').disabled = !on;
}
const ATS_LABEL = { greenhouse: 'Greenhouse', lever: 'Lever', ashby: 'Ashby', workable: 'Workable' };

// ---------- Settings tab ----------
const ACTION_INFO = {
  search: ['Find new jobs', 'Long web search — the heaviest action'],
  analyze: ['Read a job / Refresh', 'Pasted links and ↻ Refresh, with salary estimate'],
  tailor: ['CV + cover letter', 'Writing quality matters most here'],
  people: ['HR & referrals', 'LinkedIn and web lookups'],
  apply: ['Fill application forms', 'Short answers to form fields'],
  resume: ['Resume from PDF', 'Copies the PDF text into Markdown'],
};
const MODEL_OPTS = [['', 'CLI default'], ['haiku', 'Haiku — fast, light'], ['sonnet', 'Sonnet — balanced'], ['opus', 'Opus — smartest']];
const MODEL_EXACT = [['claude-fable-5-1', 'Fable 5.1'], ['claude-opus-5-5', 'Opus 5.5'], ['claude-sonnet-5-5', 'Sonnet 5.5'], ['claude-haiku-5-5', 'Haiku 5.5']];
// Verified against the local Codex catalog and official model docs (2026-11-09).
const CODEX_MODELS = [
  ['', 'CLI default'],
  ['gpt-6.1-sol', 'GPT-6.1 Sol — balanced, recommended'],
  ['gpt-6-astra', 'GPT-6 Astra — complex tasks'],
  ['gpt-6.1-terra', 'GPT-6.1 Terra — fast, efficient'],
  ['gpt-6-luna', 'GPT-6 Luna — light, routine tasks'],
];
const CODEX_PREVIOUS_MODELS = [
  ['gpt-6-sol', 'GPT-6 Sol'],
  ['gpt-5.6-sol', 'GPT-5.6 Sol'],
  ['gpt-5.6-terra', 'GPT-5.6 Terra'],
  ['gpt-5.6-luna', 'GPT-5.6 Luna'],
];
const EFFORT_OPTS = [['', 'CLI default'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high'], ['max', 'Max']];
const PRESETS = {
  economy: { all: ['haiku', 'low'] },
  balanced: { all: ['sonnet', 'medium'], apply: ['sonnet', 'low'], resume: ['sonnet', 'low'] },
  quality: { all: ['opus', 'high'], analyze: ['sonnet', 'medium'], apply: ['sonnet', 'low'], resume: ['sonnet', 'low'] },
  max: { all: ['opus', 'max'], apply: ['opus', 'high'], resume: ['opus', 'high'] },
};
const LANGS = [['English', 'English'], ['Russian', 'Русский'], ['Portuguese', 'Português'], ['Spanish', 'Español'],
  ['German', 'Deutsch'], ['French', 'Français'], ['Italian', 'Italiano'], ['Polish', 'Polski'], ['Ukrainian', 'Українська'],
  ['Dutch', 'Nederlands'], ['Turkish', 'Türkçe'], ['Japanese', '日本語'], ['Korean', '한국어'], ['Chinese', '中文']];
// Fills every .langSel under root; data-default adds a first "use the settings" option (value '').
function fillLangSelects(root) {
  root.querySelectorAll('.langSel').forEach(sel => {
    sel.innerHTML = (sel.dataset.default ? `<option value="">${esc(sel.dataset.default)}</option>` : '')
      + '<option value="auto">Same as the posting</option>'
      + LANGS.map(([v, l]) => `<option value="${v}">${esc(l === v ? l : `${l} (${v})`)}</option>`).join('');
  });
}
fillLangSelects(document);
fillLangSelects($('#detailTpl').content);
const SET = { cfg: null, actions: [] };
const getPath = (o, p) => p.split('.').reduce((x, k) => x == null ? x : x[k], o);
function setPath(o, p, v) {
  const ks = p.split('.'); const last = ks.pop();
  ks.reduce((x, k) => (x[k] = x[k] || {}), o)[last] = v;
}
function setMsg(text, err) {
  $('#settingsMsg').textContent = text;
  $('#settingsMsg').className = err ? 'errText' : 'muted';
}

function renderModelTable(cfg) {
  const codex = cfg.aiProvider === 'codex';
  const models = codex ? cfg.codexModels : cfg.models;
  const efforts = codex ? cfg.codexEffort : cfg.effort;
  const modelOpts = codex ? CODEX_MODELS : MODEL_OPTS;
  const exactOpts = codex ? CODEX_PREVIOUS_MODELS : MODEL_EXACT;
  const effortOpts = codex ? [...EFFORT_OPTS, ['ultra', 'Ultra']] : EFFORT_OPTS;
  $('#modelTable').dataset.provider = cfg.aiProvider || 'claude';
  $('#codexNote').classList.toggle('hidden', !codex);
  $('#viewSettings .presets').classList.toggle('hidden', codex);
  $('#modelTable').nextElementSibling.classList.toggle('hidden', codex);
  $('#viewSettings [data-key="perplexity"]').disabled = codex;
  const opts = (list, v) => list.map(([k, l]) => `<option value="${esc(k)}" ${k === v ? 'selected' : ''}>${esc(l)}</option>`).join('');
  $('#modelTable').innerHTML = `<div class="mRow mHead"><span>Action</span><span>Model</span><span>Effort</span><span>Timeout, min</span></div>`
    + SET.actions.map(a => {
      const m = (models || {})[a] || ''; const custom = !modelOpts.concat(exactOpts).some(([v]) => v === m);
      const [label, hint] = ACTION_INFO[a] || [a, ''];
      const timeout = a === 'search'
        ? `<input type="number" min="2" max="120" data-key="searchTimeoutMinutes" value="${esc(cfg.searchTimeoutMinutes)}">`
        : `<input type="number" min="1" max="120" class="setTo" data-a="${a}" value="${esc(cfg.timeouts[a] ?? '')}">`;
      return `<div class="mRow">
        <span><b>${esc(label)}</b><small class="muted">${esc(hint)}</small></span>
        <span class="mModel"><select class="setModel" data-a="${a}">${opts(modelOpts, m)}
            <optgroup label="${codex ? 'Previous versions' : 'Exact versions'}">${opts(exactOpts, m)}</optgroup>
            <option value="__custom" ${custom ? 'selected' : ''}>Custom…</option></select>
          <input class="setModelCustom ${custom ? '' : 'hidden'}" data-a="${a}" value="${custom ? esc(m) : ''}" placeholder="model name" autocomplete="off"></span>
        <span><select class="setEffort" data-a="${a}">${opts(effortOpts.filter(([v]) => !(codex && /-luna$/.test(m) && v === 'ultra')), (efforts || {})[a] || '')}</select></span>
        <span>${timeout}</span>
      </div>`;
    }).join('');
}

function fillSettings(cfg) {
  SET.draft = JSON.parse(JSON.stringify(cfg));
  renderModelTable(cfg);
  document.querySelectorAll('#viewSettings [data-key]').forEach(el => {
    const v = getPath(cfg, el.dataset.key);
    if (el.type === 'checkbox') el.checked = !!v;
    else {
      // A value typed into config.json by hand that the list doesn't have.
      if (el.tagName === 'SELECT' && v && ![...el.options].some(o => o.value === v)) el.add(new Option(v, v));
      el.value = Array.isArray(v) ? v.join(', ') : (v ?? '');
    }
  });
  $('#rawConfig').value = JSON.stringify(cfg, null, 2);
}

function collectSettings() {
  const out = JSON.parse(JSON.stringify(SET.draft || SET.cfg));
  const codex = $('#modelTable').dataset.provider === 'codex';
  const modelsKey = codex ? 'codexModels' : 'models';
  const effortKey = codex ? 'codexEffort' : 'effort';
  out[modelsKey] ||= {}; out[effortKey] ||= {};
  document.querySelectorAll('#viewSettings [data-key]').forEach(el => {
    const v = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value.trim();
    setPath(out, el.dataset.key, v);
  });
  for (const a of SET.actions) {
    const sel = $(`.setModel[data-a="${a}"]`).value;
    out[modelsKey][a] = sel === '__custom' ? $(`.setModelCustom[data-a="${a}"]`).value.trim() : sel;
    out[effortKey][a] = $(`.setEffort[data-a="${a}"]`).value;
    const to = $(`.setTo[data-a="${a}"]`);
    if (to) out.timeouts[a] = Number(to.value);
  }
  return out;
}

function applyPreset(name) {
  const p = PRESETS[name];
  for (const a of SET.actions) {
    const [m, e] = p[a] || p.all;
    $(`.setModel[data-a="${a}"]`).value = m;
    $(`.setModelCustom[data-a="${a}"]`).classList.add('hidden');
    $(`.setEffort[data-a="${a}"]`).value = e;
  }
  setMsg(`Preset “${name}” applied — press Save settings to keep it.`);
}

async function saveSettings(obj) {
  try {
    const r = await api('/api/settings', { method: 'PUT', body: obj });
    SET.cfg = r.config;
    fillSettings(r.config);
    renderAutoNext(r.nextAutoSearchAt);
    setMsg('Saved ' + new Date().toLocaleTimeString() + (r.restart ? ' — the new port works after ↻ Restart' : ''));
  } catch (err) { setMsg(err.message, true); }
}

// found: true / false, or null while the app hasn't checked yet.
function renderPerplexity(p) {
  $('#perplexityNote').textContent = !p || p.found == null ? ''
    : p.found ? 'Perplexity is connected in your claude.ai account.'
    : 'Perplexity is not connected in your claude.ai account, so Claude searches without it. '
      + 'To add it: claude.ai → Settings → Connectors → Perplexity, then press “Test Claude” below.';
}

function renderAutoNext(at) {
  if (!at) { $('#autoNext').textContent = 'Auto search is off.'; return; }
  const min = Math.round((at - Date.now()) / 60000);
  $('#autoNext').textContent = min <= 1 ? 'Next auto search: within a minute.'
    : `Next auto search in ${min >= 60 ? Math.floor(min / 60) + ' h ' : ''}${min % 60} min (${new Date(at).toLocaleString()}).`;
}

async function loadUsage() {
  const u = await api('/api/usage?days=' + $('#usageDays').value);
  const rows = u.rows.sort((a, b) => b.costUsd - a.costUsd);
  if (!rows.length) { $('#usageTable').innerHTML = '<p class="muted">No AI runs in this period yet.</p>'; return; }
  const sum = rows.reduce((t, r) => ({ runs: t.runs + r.runs, failed: t.failed + r.failed, costUsd: t.costUsd + r.costUsd }), { runs: 0, failed: 0, costUsd: 0 });
  const money = n => '$' + n.toFixed(2);
  $('#usageTable').innerHTML = `<table class="usage"><thead><tr><th>Action</th><th>Runs</th><th>Failed</th><th>Avg time</th><th>API value</th><th>Models</th></tr></thead><tbody>
    ${rows.map(r => `<tr><td>${esc((ACTION_INFO[r.action] || [r.action])[0])}</td><td>${r.runs}</td><td>${r.failed || ''}</td>
      <td>${r.avgSec >= 60 ? Math.floor(r.avgSec / 60) + 'm ' + (r.avgSec % 60) + 's' : r.avgSec + 's'}</td><td>${money(r.costUsd)}</td>
      <td class="muted">${Object.entries(r.models).map(([m, n]) => `${esc(m)} ×${n}`).join(', ')}</td></tr>`).join('')}
    </tbody><tfoot><tr><td>Total</td><td>${sum.runs}</td><td>${sum.failed || ''}</td><td></td><td>${money(sum.costUsd)}</td><td></td></tr></tfoot></table>`;
}

// Settings, Browsers: is the Playwright form-filling engine connected (same install task as the Setup tab).
async function installEngine() { await api('/api/setup/install-engine', { method: 'POST' }); await refresh(); }
function renderEngineStatus(fe) {
  const box = $('#engineStatus');
  if (!fe) { box.innerHTML = ''; return; }
  let state;
  if (fe.active === 'playwright') state = '<span class="okBadge">✓ Playwright connected</span>';
  else if (fe.installed && fe.forced) state = '<span>Playwright installed, turned off ("applyEngine": "cdp" in config.json)</span>';
  else state = `<span>Built-in (Playwright not installed)</span> <button id="settingsEngine" class="small" ${engineTask(true) ? 'disabled' : ''}>Install</button>`;
  box.innerHTML = `<div class="engineRow"><span class="muted small">Form filling engine:</span> ${state}</div>
    <div class="muted small">Used in the separate form-filling window; the browser extension fills forms its own way.</div>`;
}

async function loadSettings() {
  try {
    const s = await api('/api/settings');
    SET.cfg = s.config; SET.actions = s.actions;
    fillSettings(s.config);
    renderAutoNext(s.nextAutoSearchAt);
    renderPerplexity(s.perplexity);
    $('#browserList').innerHTML = s.browsers.map(b =>
      `<span class="badge ${b.path ? 'okBadge' : ''}" title="${esc(b.path || 'not found')}">${esc(b.name)}${b.path ? ' ✓' : ' —'}</span>`).join('')
      + `<span class="muted small">PDF: ${esc(s.pdfBrowser || 'no Chrome / Edge found')}</span>`;
    renderEngineStatus(s.formEngine);
    setMsg(s.supervised ? '' : 'Tip: start the app with start.bat (Windows) or start.sh (macOS, Linux) so “↻ Restart” works.');
  } catch (err) { setMsg(err.message, true); }
  loadUsage().catch(() => {});
}

document.addEventListener('input', e => {
  if (!e.target.closest('#viewSettings') || e.target.id === 'rawConfig') return;
  if (e.target.id === 'aiProvider') {
    const draft = collectSettings();
    fillSettings(draft);
    $('#testClaudeMsg').textContent = '';
  }
  if (e.target.classList.contains('setModel')) {
    $(`.setModelCustom[data-a="${e.target.dataset.a}"]`).classList.toggle('hidden', e.target.value !== '__custom');
  }
  if ($('#modelTable').dataset.provider === 'codex' && (e.target.classList.contains('setModel') || e.target.classList.contains('setModelCustom'))) {
    const a = e.target.dataset.a;
    const sel = $(`.setModel[data-a="${a}"]`);
    const model = sel.value === '__custom' ? $(`.setModelCustom[data-a="${a}"]`).value.trim() : sel.value;
    const effort = $(`.setEffort[data-a="${a}"]`);
    const ultra = [...effort.options].find(o => o.value === 'ultra');
    if (/-luna$/.test(model)) {
      if (effort.value === 'ultra') effort.value = 'max';
      ultra?.remove();
    } else if (!ultra) effort.add(new Option('Ultra', 'ultra'));
  }
  if (e.target.id === 'usageDays') return loadUsage();
  setMsg('Unsaved changes');
});

// ---------- Setup tab: Claude Code installed and logged in, resume in ----------
const SETUP = { loginAt: 0 };
function setupMsg(text, err) { $('#setupMsg').textContent = text; $('#setupMsg').className = err ? 'errText' : 'muted'; }
const busyTask = kind => S.tasks.find(x => x.kind === kind && (x.status === 'running' || x.status === 'queued'));

async function loadSetup() {
  clearTimeout(loadSetup.t);
  if (SETUP.kind === undefined) SETUP.kind = await browserKind();
  if (SETUP.kind === 'firefox' && !SETUP.root) {
    try { SETUP.root = (await api('/api/root')).root; } catch (_) { /* the steps then name the folder instead */ }
  }
  let st;
  try { st = await api('/api/setup'); } catch (err) { return setupMsg(err.message, true); }
  showSetupTab(st);
  if (st.detected) SETUP.detected = st.detected;
  renderSetupProvider(st);
  if (st.provider === 'codex') {
    $('#setupSteps').innerHTML = `<li class="${st.agent.ok ? 'ok' : ''}"><h3>OpenAI Codex</h3>
      <p>${st.agent.ok ? esc(st.agent.version) : esc(st.agent.error || 'Codex is not ready')}</p>
      <p>Install: <code>npm install -g @openai/codex</code>. Sign in from a terminal: <code>codex login</code>, then press Check again.</p></li>
      <li class="${st.resume ? 'ok' : ''}"><h3>Resume</h3><p>${st.resume ? 'Resume is ready.' : 'Add your resume in Resume &amp; profile, or import a PDF in Settings → Resume.'}</p></li>`
      + extStep() + engineStep(st.formEngine);
    setupMsg(st.done ? 'Ready to use Codex.' : 'Complete the steps above, then check again.');
    return;
  }
  const installing = S.tasks.find(x => x.kind === 'setup' && !isEngineTask(x) && (x.status === 'running' || x.status === 'queued')), reading = busyTask('resume');
  const lastInstall = S.tasks.find(x => x.kind === 'setup' && !isEngineTask(x));
  const step = (ok, title, body) => `<li class="${ok ? 'ok' : ''}"><h3>${title}</h3>${body}</li>`;
  const claudeBody = st.agent.installed ? `<p class="muted">${esc(st.agent.version)} · ${esc(st.agent.cmd)}</p>`
    : installing ? '<p><span class="spinner"></span>Installing… (a minute or two)</p>'
    : `<p class="muted">Not found${st.agent.error ? ': ' + esc(st.agent.error) : ''}</p>
      ${lastInstall && lastInstall.status === 'failed' ? `<p class="errText">${esc(lastInstall.error)}</p>` : ''}
      <p class="setupAct"><button id="setupInstall" class="primary">Install Claude Code</button>
      <span class="muted small">Runs the official installer from claude.ai. Installed somewhere else? Set its path in Settings → Claude Code.</span></p>`;
  const authBody = !st.agent.installed ? '<p class="muted">After step 1.</p>'
    : st.agent.loggedIn ? `<p class="muted">${esc(st.agent.email)}${st.agent.subscriptionType ? ' · ' + esc(st.agent.subscriptionType) : ''}</p>`
    : `<p class="${st.agent.expired ? 'errText' : 'muted'}">${st.agent.expired
        ? 'Your login has expired. Log in again.' : 'Needs a Claude Pro or Max subscription.'}</p>
      <p class="setupAct"><button id="setupLogin" class="primary">Log in</button>
      <span class="muted small">Opens a window with a sign-in link</span></p>`;
  const ready = st.agent.installed && st.agent.loggedIn;
  const resumeBody = st.resume
    ? `<p class="muted">${st.resumeSource ? 'From ' + esc(st.resumeSource) + '. ' : ''}${st.profile ? 'Check the drafted profile on the “Resume &amp; profile” tab.' : ''}</p>`
    : reading ? '<p><span class="spinner"></span>Reading your resume…</p>'
    : `<p class="muted">A Google Doc / Drive link shared as “Anyone with the link”, or a PDF on this computer.
      Or paste the text on the “Resume &amp; profile” tab.</p>
      <div class="applyRow"><input id="setupResumeInput" placeholder="https://docs.google.com/document/d/…  or  C:\\Users\\you\\resume.pdf" autocomplete="off" value="${esc(st.resumeSource)}">
      <button id="setupResume" class="primary" ${ready ? '' : 'disabled title="After steps 1 and 2"'}>Import</button>
      <button class="pickResume" ${ready ? '' : 'disabled title="After steps 1 and 2"'}>Choose PDF…</button></div>`;
  $('#setupSteps').innerHTML = step(st.agent.installed, 'Install Claude Code', claudeBody)
    + step(st.agent.loggedIn, 'Log in to your Claude account', authBody)
    + step(st.resume, 'Add your resume', resumeBody)
    + extStep() + engineStep(st.formEngine);
  if (st.done) setupMsg('All set. Go to Jobs and press “Find new jobs”.');
  else if ($('#setupMsg').textContent.startsWith('All set')) setupMsg('');
  // Keep checking while something is in progress and the tab is open.
  const waiting = installing || reading || engineTask(true) || (st.agent.installed && !st.agent.loggedIn && Date.now() - SETUP.loginAt < 5 * 60000);
  if (waiting && !$('#viewSetup').classList.contains('hidden')) loadSetup.t = setTimeout(async () => { await refresh(); loadSetup(); }, 4000);
}
// The engine install is a 'setup' task too; its label says "engine", so it stays apart from the Claude Code install.
const isEngineTask = t => /engine/i.test(t.label || '');
const engineTask = running => S.tasks.find(x => x.kind === 'setup' && isEngineTask(x)
  && (!running || x.status === 'running' || x.status === 'queued'));
// Optional step after the extension: Playwright engine for the separate form-filling window.
function engineStep(fe) {
  if (!fe) return '';
  const head = '<h3>Form filling engine <span class="muted small">(optional)</span></h3>';
  const note = '<p class="muted small">Used when a form opens in the separate window. The extension fills forms its own way.</p>';
  if (fe.active === 'playwright') {
    return `<li class="ok">${head}<p class="muted">Playwright engine installed. In the separate form-filling window it handles custom dropdowns, forms inside iframes and multi-step forms (Workday and others).</p>${note}</li>`;
  }
  if (fe.installed && fe.forced) {
    return `<li>${head}<p class="muted">Installed, but turned off: "applyEngine": "cdp" in config.json.</p>${note}</li>`;
  }
  if (!fe.nodeOk) {
    return `<li>${head}<p class="muted">Needs Node.js 20 or newer (you have ${esc(fe.node)}). Update Node from <a href="https://nodejs.org" target="_blank" rel="noopener">nodejs.org</a> and restart the app; the engine then installs by itself.</p>${note}</li>`;
  }
  const busy = engineTask(true), last = engineTask(false);
  const log = busy && busy.log && busy.log.length ? ` ${esc(String(busy.log[busy.log.length - 1]).slice(0, 160))}` : '';
  const failed = !busy && last && last.status === 'failed' ? `<p class="errText">${esc(last.error)}</p>` : '';
  return `<li>${head}<p class="muted">Better form filling: custom dropdowns, forms inside iframes, multi-step forms. Usually installs by itself when the app starts; about 8 MB, no browser download.</p>
    ${failed}<p class="setupAct"><button id="setupEngine" class="primary" ${busy ? 'disabled' : ''}>Install</button>
    ${busy ? `<span class="muted small"><span class="spinner"></span>Installing…${log}</span>` : ''}</p>${note}</li>`;
}
// Last Setup step, optional: the browser extension that fills forms in this browser with your logins.
// A browser does not let a program install it, so the button opens its extensions page and the folder, and copies the path.
function extStep() {
  const loaded = document.documentElement.dataset.jhExtension;
  const old = loaded && S.extensionVersion && loaded !== S.extensionVersion;
  const head = '<h3>Browser extension <span class="muted small">(optional)</span></h3>';
  if (SETUP.kind === 'safari') {
    return `<li>${head}<p class="muted">Form filling works in Chrome, Edge, Brave, Opera, Yandex, Vivaldi and Firefox, not in Safari.</p></li>`;
  }
  const page = `<code>${extensionsPage(SETUP.kind)}</code>`;
  // Firefox loads an unsigned extension only as a temporary add-on, from its manifest.json, until the browser restarts.
  // A page cannot open about:debugging or a file dialog, so each step gets a copy button for what to paste.
  if (SETUP.kind === 'firefox' && !loaded) {
    const manifest = firefoxManifestPath();
    return `<li>${head}<p>In Firefox, forms are filled only through this extension. Load it once per Firefox start:</p>
    <ol class="extSteps">
      <li><button class="small" data-copy-text="${esc(EXT_PAGES.firefox)}">Copy address</button>
        open a new tab (Ctrl+T, ⌘T on a Mac), paste it in the address bar and press Enter.</li>
      <li>On that page, under <b>Temporary Extensions</b>, press <b>Load Temporary Add-on…</b></li>
      <li>${manifest ? `<button class="small" data-copy-text="${esc(manifest)}">Copy file path</button>
        in the window that opens, paste it into <b>File name</b> (on a Mac: ⌘⇧G, then ⌘V) and press <b>Open</b>.
        <br><code>${esc(manifest)}</code>` : 'In the window that opens, pick <code>manifest.json</code> in the <code>extension</code> folder of MyJobsDesk and press <b>Open</b>.'}</li>
      <li>Come back to this tab: this step turns green by itself.</li>
    </ol>
    <p class="muted small">Firefox removes a temporary add-on when it closes, so repeat these steps after each restart.</p></li>`;
  }
  if (old && SETUP.kind === 'firefox') {
    return `<li>${head}<p class="errText">Out of date: Firefox has ${esc(loaded)}, the folder has ${esc(S.extensionVersion)}.</p>
      <p class="muted">Open <code>${esc(EXT_PAGES.firefox)}</code>, press <b>Reload</b> on “MyJobsDesk form filler”, then come back.</p></li>`;
  }
  if (old) {
    return `<li>${head}<p class="errText">Out of date: the browser has ${esc(loaded)}, the folder has ${esc(S.extensionVersion)}.</p>
      <p class="setupAct"><button id="setupExtPage" class="primary">Open extensions page</button>
      <span class="muted small">Press ↻ on “MyJobsDesk form filler” there, then come back.</span></p></li>`;
  }
  if (loaded) return `<li class="ok">${head}<p class="muted">Connected (${esc(loaded)}). Forms are filled in this browser, with your logins.</p></li>`;
  return `<li>${head}<p class="muted">Fills application forms right here, with your logins. Without it the form opens in a separate window where you are not signed in.</p>
    <p class="setupAct"><button id="setupExt" class="primary">Install extension</button>
    <span class="muted small">Opens ${page} and the extension folder, and copies the folder path</span></p>
    <ol class="extSteps">
      <li>On ${page}, turn on <b>Developer mode</b> (a switch at the top right, or bottom left in Edge).</li>
      <li>Press <b>Load unpacked</b>, paste the path with Ctrl+V (⌘⇧G then ⌘V on a Mac) and press <b>Select Folder</b>.
        Or drag the <code>extension</code> folder onto the extensions page.</li>
      <li>Come back here: this step turns green by itself.</li>
    </ol>
    ${SETUP.extFolder ? `<p class="muted small">Folder: <code>${esc(SETUP.extFolder)}</code></p>` : ''}</li>`;
}
// Full path of extension/manifest.json, for Firefox's file dialog ('' until loadSetup has the app folder).
function firefoxManifestPath() {
  if (!SETUP.root) return '';
  const sep = SETUP.root.includes('\\') ? '\\' : '/';
  return SETUP.root.replace(/[\\/]+$/, '') + sep + 'extension' + sep + 'manifest.json';
}
async function openExtensionSetup(folder = true) {
  const r = await api('/api/setup/extension', { method: 'POST', body: { browser: SETUP.kind, folder } });
  SETUP.extFolder = r.folder;
  let copied = false;
  if (folder) { try { await navigator.clipboard.writeText(r.folder); copied = true; } catch (_) { /* no clipboard access */ } }
  loadSetup();
  return (r.pageOpened ? `${r.page} opened in a new tab.` : `Open ${r.page} in this browser (type it in the address bar).`)
    + (copied ? ' The folder path is copied.' : '');
}
// The extension connects to open app pages on its own, so the step turns green without a reload.
window.addEventListener('jh-extension', () => { if (!$('#viewSetup').classList.contains('hidden')) loadSetup(); });

// Claude Code / OpenAI Codex switch above the steps; the steps below follow the choice.
function renderSetupProvider(st) {
  const b = (id, name) => `<button class="${st.provider === id ? 'primary' : ''}" data-setup-provider="${id}" aria-pressed="${st.provider === id}">${name}</button>`;
  const note = SETUP.detected === st.provider && !st.providerChosen
    ? 'Claude Code is not installed, but Codex is, so MyJobsDesk uses Codex. Pick Claude Code to switch.' : '';
  $('#setupProvider').innerHTML = `<span class="muted">AI provider:</span>${b('claude', 'Claude Code')}${b('codex', 'OpenAI Codex')}`
    + (note ? `<span class="muted small">${note}</span>` : '');
}
function showSetupTab(st) {
  if (!st.done) $('#setupTab').classList.remove('hidden');
  $('#setupTab').classList.toggle('needs', !st.done);
}
// On start: if something is missing, open the Setup tab.
(async () => {
  try {
    const st = await api('/api/setup');
    showSetupTab(st);
    if (!st.done) $('#setupTab').click();
  } catch (_) { /* server offline: refresh() shows it */ }
})();

// "Choose PDF…": the browser can't tell the file's path, so the file itself goes to the server (data/resume.pdf).
$('#resumeFile').addEventListener('change', async e => {
  const file = e.target.files[0];
  if (!file) return;
  const inSetup = !$('#viewSetup').classList.contains('hidden');
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    const r = await api('/api/resume/upload', { method: 'POST', body: { name: file.name, data: btoa(bin) } });
    $('#viewSettings [data-key="resumePdfPath"]').value = r.resumePdfPath;
    if (SET.cfg) SET.cfg.resumePdfPath = r.resumePdfPath;
    if (inSetup) { setupMsg('Reading your resume, takes a minute or two.'); await refresh(); loadSetup(); }
    else reloadTextsAfterResumeTasks();
  } catch (err) {
    if (inSetup) setupMsg(err.message, true); else alert(err.message);
  }
});

// Resume update / profile draft run as "resume" tasks: show the new texts once they finish.
function reloadTextsAfterResumeTasks() {
  refresh();
  const wait = setInterval(async () => {
    const busy = S.tasks.some(x => x.kind === 'resume' && (x.status === 'running' || x.status === 'queued'));
    if (!busy) { clearInterval(wait); loadTexts(); }
  }, 3000);
}

async function loadTexts() {
  const t = await api('/api/texts');
  $('#resumeText').value = t.resume;
  $('#profileText').value = t.profile;
  $('#extrasText').value = t.extras || '';
  $('#candLivesIn').value = t.candidate.livesIn;
  $('#candTimezone').value = t.candidate.timezone;
  $('#candCurrency').value = t.candidate.currency;
  const modes = t.candidate.workModes || ['remote'];
  $('#candRemote').checked = modes.includes('remote');
  $('#candHybrid').checked = modes.includes('hybrid');
  $('#candOnsite').checked = modes.includes('onsite');
  $('#candHideLocked').checked = t.candidate.hideRegionLocked !== false;
}

// Drag the list pane's right edge to resize it; the width is remembered. Double-click resets it.
(function listSplitter() {
  const view = $('#viewJobs'), grip = $('#listGrip');
  const setW = w => view.style.setProperty('--listW', Math.round(Math.min(Math.max(w, 260), innerWidth - 360)) + 'px');
  try { const w = +localStorage.getItem('listWidth'); if (w) setW(w); } catch (_) { /* storage blocked */ }
  grip.addEventListener('pointerdown', e => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');
    const left = view.getBoundingClientRect().left;
    const move = ev => setW(ev.clientX - left);
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', () => {
      grip.removeEventListener('pointermove', move);
      document.body.classList.remove('resizing');
      try { localStorage.setItem('listWidth', parseInt(view.style.getPropertyValue('--listW'))); } catch (_) { /* storage blocked */ }
    }, { once: true });
  });
  grip.addEventListener('dblclick', () => {
    view.style.removeProperty('--listW');
    try { localStorage.removeItem('listWidth'); } catch (_) { /* storage blocked */ }
  });
})();

// Theme button in the header: system → light → dark. The choice is applied before the page paints (inline script in index.html).
(function themeToggle() {
  const btn = $('#themeBtn'), root = document.documentElement;
  const THEMES = { '': ['◐', 'Theme: system'], light: ['☀', 'Theme: light'], dark: ['☾', 'Theme: dark'] };
  const show = () => {
    const [icon, label] = THEMES[root.dataset.theme || ''];
    btn.textContent = icon; btn.title = label + ' (click to switch)'; btn.setAttribute('aria-label', label);
  };
  btn.addEventListener('click', () => {
    const next = { '': 'light', light: 'dark', dark: '' }[root.dataset.theme || ''];
    if (next) root.dataset.theme = next; else delete root.dataset.theme;
    try { next ? localStorage.setItem('theme', next) : localStorage.removeItem('theme'); } catch (_) { /* storage blocked */ }
    show();
  });
  show();
})();

$('#ageSel').value = S.age;
$('#searchAge').value = S.searchAge;
refresh();
