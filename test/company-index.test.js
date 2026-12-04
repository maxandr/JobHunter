'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const store = require('../lib/store');
const { ensureIndex, collectIndex, fetchPosting } = require('../lib/company-index');

const ago = n => store.localDay(Date.now() - n * 86400000);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mjd-index-'));

// Synthetic companies and postings, [companyIdx, id, title, location, posted, remote, url].
function fakeIndex(extra = []) {
  const companies = [['greenhouse', 'acme', 'Acme Games'], ['lever', 'Beta', 'Beta Studio'], ['ashby', 'gamma', 'Gamma Labs']];
  const job = (ci, id, title, posted = ago(1), remote = 0, loc = 'Berlin') =>
    [ci, String(id), title, loc, posted, remote, `https://example.com/${ci}/${id}`];
  return {
    version: 1, builtAt: new Date().toISOString(), boards: { total: 3, ok: 3, failed: 0, skippedDead: 0 }, companies,
    jobs: [
      job(0, 1, 'Unity Developer'),
      job(0, 2, 'Senior Unity Developer'),
      job(0, 3, 'Accountant'),
      job(1, 4, 'Gameplay Programmer', ago(2), 1),
      job(1, 5, 'Unity Artist', ago(90)),
      job(1, 6, 'Unity Tools Engineer', ''),
      job(2, 7, 'Game Designer'),
      ...extra,
    ],
  };
}

const ok = async c => ({ body: 'Full text of ' + c.title });
const titles = r => r.cards.map(c => c.text.match(/^Title: (.*)$/m)[1]).sort();

test('collectIndex keeps postings with a Look for word in the title, minus hidden words and old ones', async () => {
  const r = await collectIndex({ index: fakeIndex(), maxAgeDays: 30, include: ['unity', 'game'], exclude: ['senior'], fetchBody: ok });
  assert.deepEqual(titles(r), ['Game Designer', 'Gameplay Programmer', 'Unity Developer', 'Unity Tools Engineer']);
  assert.equal(r.filtered, true);
  assert.deepEqual(r.links, []);
});

test('collectIndex without Look for words does not use the index', async () => {
  const logs = [];
  const r = await collectIndex({ index: fakeIndex(), include: [], fetchBody: ok, onLog: m => logs.push(m) });
  assert.deepEqual(r.cards, []);
  assert.match(logs.join('\n'), /Look for/);
});

test('collectIndex skips known URLs and boards added by hand', async () => {
  const known = new Set(['https://example.com/0/1']);
  const r = await collectIndex({ index: fakeIndex(), maxAgeDays: 30, include: ['unity', 'game'], known: u => known.has(u),
    skip: new Set(['lever:beta', 'ashby:gamma']), fetchBody: ok });
  assert.deepEqual(titles(r), ['Senior Unity Developer']);
});

test('collectIndex card has the board format, the platform as source and Remote: yes', async () => {
  const r = await collectIndex({ index: fakeIndex(), maxAgeDays: 30, include: ['gameplay'], fetchBody: ok });
  assert.equal(r.cards.length, 1);
  const c = r.cards[0];
  assert.equal(c.source, 'Lever');
  assert.equal(c.url, 'https://example.com/1/4');
  assert.equal(c.posted, ago(2));
  assert.match(c.text, /^Title: Gameplay Programmer\nCompany: Beta Studio\nLocation: Berlin\nRemote: yes\nPosted: \d{4}-\d\d-\d\d\n\nFull text of Gameplay Programmer$/);
});

test('collectIndex limits one title to 2 and one company to 5', async () => {
  const many = [];
  for (let i = 0; i < 4; i++) many.push([2, 'c' + i, 'Unity Developer', 'City ' + i, ago(1), 0, `https://example.com/c/${i}`]);
  for (let i = 0; i < 8; i++) many.push([2, 'd' + i, 'Unity Role ' + i, 'Rome', ago(1), 0, `https://example.com/d/${i}`]);
  const r = await collectIndex({ index: fakeIndex(many), maxAgeDays: 30, include: ['unity'], skip: new Set(['greenhouse:acme', 'lever:beta']), fetchBody: ok });
  assert.equal(r.cards.length, 5);
  assert.ok(titles(r).filter(t => t === 'Unity Developer').length <= 2);
  assert.ok(r.cards.every(c => /Gamma Labs/.test(c.text)));
});

test('collectIndex stops at the card limit and drops closed postings, taking the next ones instead', async () => {
  const jobs = [];
  for (let i = 0; i < 10; i++) jobs.push([0, 'x' + i, 'Unity Dev ' + i, '', ago(1), 0, `https://example.com/x/${i}`]);
  const index = { ...fakeIndex(), companies: Array.from({ length: 10 }, (_, i) => ['greenhouse', 's' + i, 'Co ' + i]),
    jobs: jobs.map((j, i) => [i, ...j.slice(1)]) };
  const closed = new Set(['x0', 'x1']);
  const r = await collectIndex({ index, maxAgeDays: 30, include: ['unity'], maxCards: 4,
    fetchBody: async c => (closed.has(c.id) ? null : { body: 'text' }) });
  assert.equal(r.cards.length, 4);
  assert.ok(r.cards.every(c => !/Unity Dev [01]\n/.test(c.text)));
});

test('collectIndex keeps a posting whose text failed to load for a temporary reason, drops a closed one', async () => {
  const logs = [];
  const calls = {};
  const fetchBody = async c => {
    calls[c.id] = (calls[c.id] || 0) + 1;
    if (c.id === '1') return null;                                       // closed (404)
    if (c.id === '4') return { temporary: true, retryAfterMs: 1 };       // 429 / 5xx / timeout
    if (c.id === '6') throw new Error('socket hang up');                 // network error
    if (c.id === '7' && calls[c.id] === 1) return { temporary: true };   // works on the retry
    return { body: 'Full text of ' + c.title };
  };
  const r = await collectIndex({ index: fakeIndex(), maxAgeDays: 30, include: ['unity', 'game'], exclude: ['senior'],
    fetchBody, retryPauseMs: 1, onLog: m => logs.push(m) });
  assert.deepEqual(titles(r), ['Game Designer', 'Gameplay Programmer', 'Unity Tools Engineer']);
  assert.equal(calls['1'], 1, 'a closed posting is not retried');
  assert.equal(calls['4'], 2);
  assert.equal(calls['6'], 2);
  assert.equal(calls['7'], 2);
  const bare = r.cards.find(c => /Gameplay Programmer/.test(c.text));
  assert.match(bare.text, /^Title: Gameplay Programmer\nCompany: Beta Studio\nLocation: Berlin\nRemote: yes\nPosted: /);
  assert.equal(bare.url, 'https://example.com/1/4');
  assert.equal(bare.source, 'Lever');
  const log = logs.join('\n');
  assert.match(log, /2 without full text — Claude will open them, 1 no longer open/);
});

test('collectIndex puts the posting closer to the resume first', async () => {
  const index = { ...fakeIndex(), companies: [['greenhouse', 'a', 'Co A'], ['greenhouse', 'b', 'Co B']],
    jobs: [[0, '1', 'Unity Developer', '', ago(1), 0, 'https://example.com/1'], [1, '2', 'Unity Rendering Engineer', '', ago(1), 0, 'https://example.com/2']] };
  const query = new Map([['rendering', 5], ['unity', 1]]);
  const r = await collectIndex({ index, maxAgeDays: 30, include: ['unity'], query, fetchBody: ok });
  assert.match(r.cards[0].text, /Rendering/);
});

test('ensureIndex reads a local gzip file and a plain JSON file', async () => {
  const dir = tmp();
  const gz = path.join(dir, 'index.json.gz'), plain = path.join(dir, 'index.json');
  fs.writeFileSync(gz, zlib.gzipSync(JSON.stringify(fakeIndex())));
  fs.writeFileSync(plain, JSON.stringify(fakeIndex()));
  assert.equal((await ensureIndex({ url: gz })).jobs.length, 7);
  assert.equal((await ensureIndex({ url: plain })).companies.length, 3);
  assert.equal(await ensureIndex({ url: path.join(dir, 'missing.gz') }), null);
});

test('ensureIndex downloads once, checks again after 12 hours with ETag, and falls back to the old copy', async () => {
  const body = zlib.gzipSync(JSON.stringify(fakeIndex()));
  const seen = [];
  let broken = false;
  const server = http.createServer((req, res) => {
    seen.push(req.headers['if-none-match'] || '');
    if (broken) { res.writeHead(500); return res.end(); }
    if (req.headers['if-none-match'] === '"v1"') { res.writeHead(304); return res.end(); }
    res.writeHead(200, { ETag: '"v1"', 'Last-Modified': 'Thu, 01 Jan 2026 00:00:00 GMT' });
    res.end(body);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/index.json.gz`;
    const dir = tmp();
    const t0 = Date.now();
    const logs = [];
    assert.equal((await ensureIndex({ url, dir, now: t0 })).jobs.length, 7);
    assert.ok(fs.existsSync(path.join(dir, 'company-index.json.gz')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'company-index.meta.json'), 'utf8')).etag, '"v1"');
    await ensureIndex({ url, dir, now: t0 + 3600000 });
    assert.equal(seen.length, 1, 'no request within 12 hours');
    await ensureIndex({ url, dir, now: t0 + 13 * 3600000 });
    assert.deepEqual(seen, ['', '"v1"'], 'second request is conditional');
    broken = true;
    const index = await ensureIndex({ url, dir, now: t0 + 26 * 3600000, onLog: m => logs.push(m) });
    assert.equal(index.jobs.length, 7, 'the old copy is used when the download fails');
    assert.match(logs.join('\n'), /copy from before/);
    assert.equal(await ensureIndex({ url, dir: tmp(), now: t0 }), null, 'nothing to fall back to');
  } finally {
    server.close();
  }
});

test('fetchPosting: only 404 or a missing id on a loaded Ashby board means closed; busy servers are temporary', async () => {
  const real = globalThis.fetch;
  const answers = [];
  globalThis.fetch = async () => answers.shift();
  const res = (status, body, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: new Map(Object.entries(headers)), json: async () => body });
  try {
    const gh = { ats: 'greenhouse', slug: 'acme', id: '1' };
    answers.push(res(404));
    assert.equal(await fetchPosting(gh, { ashby: new Map() }), null);
    answers.push(res(429, {}, { 'retry-after': '3' }));
    assert.deepEqual(await fetchPosting(gh, { ashby: new Map() }), { temporary: true, retryAfterMs: 3000 });
    answers.push(res(503));
    assert.equal((await fetchPosting({ ...gh, ats: 'lever' }, { ashby: new Map() })).temporary, true);
    answers.push(res(200, { title: 'Unity Developer', content: '&lt;p&gt;Hello&lt;/p&gt;', absolute_url: 'https://x' }));
    assert.match((await fetchPosting(gh, { ashby: new Map() })).body, /Hello/);

    // A failed Ashby board is not remembered as empty; the next call asks again.
    const ctx = { ashby: new Map() }, ab = { ats: 'ashby', slug: 'gamma', id: 'u1' };
    answers.push(res(500));
    assert.equal((await fetchPosting(ab, ctx)).temporary, true);
    assert.equal(ctx.ashby.size, 0);
    answers.push(res(200, { jobs: [{ id: 'u1', title: 'Game Designer', jobUrl: 'https://y', descriptionPlain: 'Text' }] }));
    assert.equal((await fetchPosting(ab, ctx)).body, 'Text');
    assert.equal(await fetchPosting({ ...ab, id: 'gone' }, ctx), null, 'missing from a board that loaded');
  } finally {
    globalThis.fetch = real;
  }
});
