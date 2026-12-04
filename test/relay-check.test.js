'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { relayUrlOk, addGrant, takeGrant, GRANT_MS } = require('../extension/relay-check');
const relay = require('../lib/relay');

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const TOKEN = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const PATH = `/relay/${ID}/ext/${TOKEN}`;

test('relayUrlOk: only the app page\'s own host and port, ws:, the relay path', () => {
  assert.equal(relayUrlOk('ws://127.0.0.1:4317' + PATH, 'http://127.0.0.1:4317/'), true);
  assert.equal(relayUrlOk('ws://localhost:4317' + PATH, 'http://localhost:4317/#jobs'), true);
  assert.equal(relayUrlOk('ws://localhost:4317' + PATH, 'http://127.0.0.1:4317/'), false, 'other host');
  assert.equal(relayUrlOk('ws://127.0.0.1:9999' + PATH, 'http://127.0.0.1:4317/'), false, 'other port');
  assert.equal(relayUrlOk('wss://127.0.0.1:4317' + PATH, 'http://127.0.0.1:4317/'), false, 'wss');
  assert.equal(relayUrlOk('ws://127.0.0.1:4317/relay/x/ext/y', 'http://127.0.0.1:4317/'), false, 'not a relay path');
  assert.equal(relayUrlOk(`ws://127.0.0.1:4317/relay/${ID}/cdp/${TOKEN}`, 'http://127.0.0.1:4317/'), false, 'Playwright end');
  assert.equal(relayUrlOk('ws://127.0.0.1:4317' + PATH + '?x=1', 'http://127.0.0.1:4317/'), false, 'query');
  assert.equal(relayUrlOk('ws://evil.example:4317' + PATH, 'http://evil.example:4317/'), false, 'not local');
  assert.equal(relayUrlOk('ws://127.0.0.1:4317' + PATH, 'https://127.0.0.1:4317/'), false, 'app over https');
  assert.equal(relayUrlOk('not a url', 'http://127.0.0.1:4317/'), false);
  assert.equal(relayUrlOk(undefined, undefined), false);
});

test('grants: only the tab given to that app tab, once, for a few minutes', () => {
  const t0 = 1e9;
  let g = addGrant([], 1, 10, t0);
  g = addGrant(g, 2, 20, t0);
  assert.equal(takeGrant(g, 1, 20, t0).ok, false, 'tab of another app tab');
  assert.equal(takeGrant(g, 3, 10, t0).ok, false, 'unknown app tab');
  const r = takeGrant(g, 1, 10, t0 + 1000);
  assert.equal(r.ok, true);
  assert.equal(takeGrant(r.grants, 1, 10, t0 + 1000).ok, false, 'used up');
  assert.equal(takeGrant(g, 2, 20, t0 + GRANT_MS + 1).ok, false, 'expired');
  // Expired grants are dropped as new ones come; the same pair is kept once.
  assert.deepEqual(addGrant(addGrant(g, 1, 10, t0 + 5), 3, 30, t0 + GRANT_MS + 10).map(x => x.tab), [30]);
  assert.equal(addGrant(g, 1, 10, t0 + 5).filter(x => x.tab === 10).length, 1);
  assert.equal(takeGrant(undefined, 1, 10, t0).ok, false);
});

function tryUpgrade(port, urlPath, headers = {}) {
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'), ...headers } });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(101); });
    req.on('response', res => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve('error'));
    req.end();
  });
}

test('relay: extension address uses the app page\'s host; an early Playwright try keeps its token', async () => {
  const server = http.createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  server.on('upgrade', (req, socket, head) => { if (!relay.handleUpgrade(req, socket, head, port)) socket.destroy(); });
  const s = relay.create(port, `localhost:${port}`);
  try {
    assert.ok(s.extUrl.startsWith(`ws://localhost:${port}/relay/`));
    assert.ok(relayUrlOk(s.extUrl, `http://localhost:${port}/`));
    const cdp = new URL(s.cdpUrl).pathname;
    // Before the extension is in, Playwright is refused but may try again later with the same token.
    assert.equal(await tryUpgrade(port, cdp), 409);
    assert.equal(await tryUpgrade(port, cdp), 409);
  } finally {
    s.close();
    server.close();
  }
});
