'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const { acceptKey, encodeFrame, decodeFrame, FrameParser, acceptUpgrade, OP } = require('../lib/ws-server');
const relay = require('../lib/relay');

const MASK = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);

test('accept key from RFC 6455', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('frames: masked "Hello" from RFC 6455 decodes', () => {
  const buf = Buffer.from([0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58]);
  const { frame, used } = decodeFrame(buf, 1e6);
  assert.equal(used, buf.length);
  assert.deepEqual([frame.fin, frame.opcode, frame.masked, frame.payload.toString()], [true, OP.text, true, 'Hello']);
  assert.deepEqual(encodeFrame(OP.text, 'Hello', { mask: MASK }), buf);
  assert.deepEqual(encodeFrame(OP.text, 'Hello'), Buffer.from([0x81, 0x05, 0x48, 0x65, 0x6c, 0x6c, 0x6f]));
});

test('frames: 16-bit and 64-bit lengths', () => {
  for (const n of [125, 126, 65535, 65536, 300000]) {
    const data = crypto.randomBytes(n);
    const f = encodeFrame(OP.binary, data, { mask: MASK });
    assert.equal(f[1] & 0x7f, n < 126 ? n : n < 65536 ? 126 : 127);
    const { frame } = decodeFrame(f, 1e7);
    assert.ok(frame.payload.equals(data), 'length ' + n);
  }
  const big = encodeFrame(OP.text, 'x'.repeat(70000));
  assert.throws(() => decodeFrame(big, 65536), /too large/);
});

test('parser: frames split across chunks and several in one chunk', () => {
  const a = encodeFrame(OP.text, 'first', { mask: MASK });
  const b = encodeFrame(OP.text, 'y'.repeat(70000), { mask: MASK });
  const c = encodeFrame(OP.ping, '', { mask: MASK });
  const all = Buffer.concat([a, b, c]);
  const p = new FrameParser();
  const got = [];
  for (let i = 0; i < all.length; i += 1000) got.push(...p.push(all.subarray(i, i + 1000)));
  assert.deepEqual(got.map(f => [f.opcode, f.payload.length]), [[OP.text, 5], [OP.text, 70000], [OP.ping, 0]]);
  assert.deepEqual(new FrameParser().push(Buffer.concat([a, c])).map(f => f.opcode), [OP.text, OP.ping]);
});

// A raw client over a socket, so the server side is checked against frames built by hand.
async function rawPair(onUpgrade) {
  const server = http.createServer();
  server.on('upgrade', onUpgrade);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const sock = net.connect(port, '127.0.0.1');
  await new Promise(r => sock.once('connect', r));
  const key = crypto.randomBytes(16).toString('base64');
  sock.write(`GET /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  const parser = new FrameParser();
  const frames = [];
  let head = '';
  let waiters = [];
  sock.on('data', d => {
    if (!head.includes('\r\n\r\n')) {
      head += d.toString('latin1');
      const i = head.indexOf('\r\n\r\n');
      if (i < 0) return;
      d = Buffer.from(head.slice(i + 4), 'latin1');
      head = head.slice(0, i + 4);
    }
    frames.push(...parser.push(d));
    waiters = waiters.filter(w => !w());
  });
  const next = () => new Promise(resolve => {
    const w = () => frames.length ? (resolve(frames.shift()), true) : false;
    if (!w()) waiters.push(w);
  });
  return { server, sock, key, next, head: () => head };
}

test('server: handshake, fragmented message, ping, server send, close', async () => {
  const got = [];
  let conn;
  const c = await rawPair((req, socket, h) => {
    conn = acceptUpgrade(req, socket, h);
    conn.on('message', m => { got.push(m); conn.send('echo:' + m.length); });
  });
  c.sock.write(encodeFrame(OP.text, 'He', { fin: false, mask: MASK }));
  c.sock.write(encodeFrame(OP.ping, 'p', { mask: MASK })); // control frames may come between fragments
  c.sock.write(encodeFrame(OP.cont, 'llo', { mask: MASK }));
  const pong = await c.next();
  assert.match(c.head(), /^HTTP\/1\.1 101/);
  assert.ok(c.head().includes('Sec-WebSocket-Accept: ' + acceptKey(c.key)));
  assert.deepEqual([pong.opcode, pong.payload.toString(), pong.masked], [OP.pong, 'p', false]);
  const echo = await c.next();
  assert.equal(echo.payload.toString(), 'echo:5');
  assert.deepEqual(got, ['Hello']);
  const big = 'z'.repeat(200000);
  c.sock.write(encodeFrame(OP.text, big, { mask: MASK }));
  assert.equal((await c.next()).payload.toString(), 'echo:200000');
  const closed = new Promise(r => conn.on('close', r));
  const p = Buffer.alloc(2); p.writeUInt16BE(1000);
  c.sock.write(encodeFrame(OP.close, p, { mask: MASK }));
  const cl = await c.next();
  assert.equal(cl.opcode, OP.close);
  assert.equal((await closed).code, 1000);
  c.sock.destroy();
  c.server.close();
});

test('server: an unmasked client frame closes with 1002', async () => {
  let conn;
  const c = await rawPair((req, socket, h) => { conn = acceptUpgrade(req, socket, h); });
  c.sock.write(encodeFrame(OP.text, 'hi'));
  const cl = await c.next();
  assert.equal(cl.opcode, OP.close);
  assert.equal(cl.payload.readUInt16BE(0), 1002);
  assert.equal(conn.open, false);
  c.sock.destroy();
  c.server.close();
});

// ---------- CDP side of the relay ----------
function fakeRelay(ext = {}) {
  const toPw = [];
  const toExt = [];
  const r = new relay.CdpRelay({
    toPlaywright: m => toPw.push(m),
    toExtension: (method, params, sessionId, done) => {
      toExt.push({ method, params, sessionId });
      let r;
      try { r = ext[method] ? ext[method](params, sessionId) : { ok: method }; } catch (e) { return done(e); }
      done(null, r);
    },
  });
  r.setTarget({ targetId: 'T1', type: 'page', url: 'https://jobs.example.com/apply', title: 'Apply' });
  return { r, toPw, toExt };
}

test('relay: browser-level commands are answered locally', async () => {
  const { r, toPw, toExt } = fakeRelay();
  await r.fromPlaywright({ id: 1, method: 'Browser.getVersion' });
  assert.equal(toPw[0].id, 1);
  assert.equal(toPw[0].result.protocolVersion, '1.3');
  assert.match(toPw[0].result.product, /\//);
  await r.fromPlaywright({ id: 2, method: 'Browser.setDownloadBehavior', params: { behavior: 'default' } });
  assert.deepEqual(toPw[1], { id: 2, result: {} });
  await r.fromPlaywright({ id: 3, method: 'Target.getTargetInfo' });
  assert.equal(toPw[2].result.targetInfo.type, 'browser');
  await r.fromPlaywright({ id: 4, method: 'Target.createTarget', params: { url: 'about:blank' } });
  assert.match(toPw[3].error.message, /one tab/);
  assert.equal(toExt.length, 0, 'nothing of this goes to the browser');
});

test('relay: auto-attach shows the one tab before answering, once', async () => {
  const { r, toPw } = fakeRelay();
  await r.fromPlaywright({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } });
  await r.fromPlaywright({ id: 2, method: 'Target.setAutoAttach', params: { autoAttach: true, flatten: true } });
  assert.equal(toPw[0].method, 'Target.attachedToTarget');
  assert.equal(toPw[0].params.sessionId, relay.TAB_SESSION);
  assert.deepEqual([toPw[0].params.targetInfo.targetId, toPw[0].params.targetInfo.type, toPw[0].params.targetInfo.attached], ['T1', 'page', true]);
  assert.ok(toPw[0].params.targetInfo.browserContextId, 'Playwright needs a browser context id');
  assert.deepEqual(toPw.slice(1), [{ id: 1, result: {} }, { id: 2, result: {} }]);
});

test('relay: tab and child session commands go to the extension, events come back', async () => {
  const { r, toPw, toExt } = fakeRelay({ 'Runtime.evaluate': () => { throw new Error('Execution context was destroyed'); } });
  await r.fromPlaywright({ id: 5, sessionId: relay.TAB_SESSION, method: 'Page.enable' });
  await r.fromPlaywright({ id: 6, sessionId: relay.TAB_SESSION, method: 'Target.getTargetInfo' });
  await r.fromPlaywright({ id: 7, sessionId: 'CHILD1', method: 'DOM.enable', params: { x: 1 } });
  await r.fromPlaywright({ id: 8, sessionId: 'CHILD1', method: 'Runtime.evaluate', params: {} });
  assert.deepEqual(toExt, [
    { method: 'Page.enable', params: {}, sessionId: undefined },
    { method: 'DOM.enable', params: { x: 1 }, sessionId: 'CHILD1' },
    { method: 'Runtime.evaluate', params: {}, sessionId: 'CHILD1' },
  ]);
  assert.deepEqual(toPw[0], { id: 5, sessionId: relay.TAB_SESSION, result: { ok: 'Page.enable' } });
  assert.equal(toPw[1].result.targetInfo.targetId, 'T1');
  assert.deepEqual(toPw[2], { id: 7, sessionId: 'CHILD1', result: { ok: 'DOM.enable' } });
  assert.deepEqual(toPw[3], { id: 8, sessionId: 'CHILD1', error: { code: -32000, message: 'Execution context was destroyed' } });

  toPw.length = 0;
  r.fromExtension('Target.attachedToTarget', { sessionId: 'CHILD2', targetInfo: { type: 'iframe' } });
  r.fromExtension('Runtime.consoleAPICalled', { type: 'log' }, 'CHILD2');
  assert.deepEqual(toPw.map(m => [m.method, m.sessionId]), [['Target.attachedToTarget', relay.TAB_SESSION], ['Runtime.consoleAPICalled', 'CHILD2']]);
  assert.ok(r.children.has('CHILD2'));
  r.fromExtension('Target.detachedFromTarget', { sessionId: 'CHILD2' });
  assert.ok(!r.children.has('CHILD2'));
});

test('relay: an answer goes out before the events that came after it', () => {
  // Page.getFrameTree's answer and the iframe's first context arrive together: Playwright must see them in that order.
  const toPw = [];
  let answer = null;
  const r = new relay.CdpRelay({ toPlaywright: m => toPw.push(m), toExtension: (method, params, sessionId, done) => { answer = done; } });
  r.setTarget({ targetId: 'T1' });
  r.fromPlaywright({ id: 18, sessionId: 'CHILD1', method: 'Page.getFrameTree' });
  answer(null, { frameTree: {} });
  r.fromExtension('Runtime.executionContextCreated', { context: { id: 1 } }, 'CHILD1');
  assert.deepEqual(toPw.map(m => m.id || m.method), [18, 'Runtime.executionContextCreated']);
});

test('relay: closing the tab goes to the extension as Page.close', async () => {
  const { r, toPw, toExt } = fakeRelay();
  await r.fromPlaywright({ id: 1, method: 'Target.closeTarget', params: { targetId: 'T1' } });
  assert.deepEqual(toExt.map(c => c.method), ['Page.close']);
  assert.deepEqual(toPw[0], { id: 1, result: { success: true } });
});

test('relay: detach tells Playwright the tab is gone', async () => {
  const { r, toPw } = fakeRelay();
  await r.fromPlaywright({ id: 1, method: 'Target.setAutoAttach', params: {} });
  toPw.length = 0;
  r.detached();
  r.detached();
  assert.deepEqual(toPw, [{ method: 'Target.detachedFromTarget', params: { sessionId: relay.TAB_SESSION, targetId: 'T1' } }]);
});

// ---------- upgrade checks ----------
async function tryUpgrade(port, urlPath, headers) {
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

test('relay upgrade: token, Origin, Host and one use', async () => {
  const server = http.createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  server.on('upgrade', (req, socket, head) => { if (!relay.handleUpgrade(req, socket, head, port)) socket.destroy(); });
  const s = relay.create(port);
  try {
    const ext = new URL(s.extUrl).pathname;
    const cdp = new URL(s.cdpUrl).pathname;
    const extOrigin = 'chrome-extension://' + 'a'.repeat(32);
    assert.equal(await tryUpgrade(port, ext, { Origin: 'http://127.0.0.1:' + port }), 403, 'a web page must not connect');
    assert.equal(await tryUpgrade(port, ext, {}), 403, 'the extension end needs an extension Origin');
    assert.equal(await tryUpgrade(port, ext.replace(/[0-9a-f]{8}$/, '00000000'), { Origin: extOrigin }), 403, 'wrong token');
    assert.equal(await tryUpgrade(port, ext, { Origin: extOrigin, Host: 'evil.example:' + port }), 403, 'foreign Host');
    assert.equal(await tryUpgrade(port, cdp, { Origin: extOrigin }), 403, 'the Playwright end has no Origin');
    assert.equal(await tryUpgrade(port, ext, { Origin: extOrigin }), 101);
    assert.equal(await tryUpgrade(port, ext, { Origin: extOrigin }), 403, 'a token works once');
    assert.equal(relay.get(s.id), s);
    s.close('test');
    assert.equal(relay.get(s.id), null);
    await assert.rejects(s.waitExtension(100), /test/);
  } finally {
    s.close();
    server.close();
  }
});
