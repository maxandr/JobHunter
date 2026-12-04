// Minimal WebSocket server (RFC 6455) for the browser relay (lib/relay.js): takes an upgrade from the app's own
// http server, so no extra port and no package are needed. Text and binary messages, fragmentation, ping/pong,
// close and 64-bit lengths; no extensions (permessage-deflate is simply not offered back).
'use strict';

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 64 * 1024 * 1024; // a CDP reply with a whole DOM can be large, but not this large
const OP = { cont: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa };

const acceptKey = key => crypto.createHash('sha1').update(String(key) + GUID).digest('base64');

/** One frame. Server frames go unmasked; `mask` (4 bytes) is for clients and tests. */
function encodeFrame(opcode, payload, { fin = true, mask = null } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  const len = data.length;
  const head = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const off = head + (mask ? 4 : 0);
  const buf = Buffer.alloc(off + len);
  buf[0] = (fin ? 0x80 : 0) | opcode;
  if (len < 126) buf[1] = len;
  else if (len < 65536) { buf[1] = 126; buf.writeUInt16BE(len, 2); }
  else { buf[1] = 127; buf.writeBigUInt64BE(BigInt(len), 2); }
  if (mask) {
    buf[1] |= 0x80;
    mask.copy(buf, head);
    for (let i = 0; i < len; i++) buf[off + i] = data[i] ^ mask[i & 3];
  } else {
    data.copy(buf, off);
  }
  return buf;
}

// One frame from the start of buf: { frame, used }, or { need } bytes when it is not all here yet.
function decodeFrame(buf, max) {
  if (buf.length < 2) return { need: 2 };
  const fin = !!(buf[0] & 0x80);
  const rsv = buf[0] & 0x70;
  const opcode = buf[0] & 0x0f;
  const masked = !!(buf[1] & 0x80);
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < 4) return { need: 4 };
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return { need: 10 };
    const big = buf.readBigUInt64BE(2);
    if (big > BigInt(max)) throw Object.assign(new Error('Message too large'), { code: 1009 });
    len = Number(big);
    off = 10;
  }
  if (len > max) throw Object.assign(new Error('Message too large'), { code: 1009 });
  if (rsv) throw Object.assign(new Error('Reserved bits set'), { code: 1002 });
  const start = off + (masked ? 4 : 0);
  if (buf.length < start + len) return { need: start + len };
  const payload = Buffer.from(buf.subarray(start, start + len));
  if (masked) {
    const mask = buf.subarray(off, off + 4);
    for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
  }
  return { frame: { fin, opcode, masked, payload }, used: start + len };
}

// Collects socket chunks into frames; a big frame is joined once, when all of it has arrived.
class FrameParser {
  constructor(max = MAX_MESSAGE) { this.max = max; this.parts = []; this.size = 0; this.need = 0; }
  push(chunk) {
    this.parts.push(chunk);
    this.size += chunk.length;
    const out = [];
    while (this.size && this.size >= this.need) {
      const buf = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.size);
      const r = decodeFrame(buf, this.max);
      if (r.need) { this.parts = [buf]; this.need = r.need; break; }
      out.push(r.frame);
      const rest = buf.subarray(r.used);
      this.parts = rest.length ? [rest] : [];
      this.size = rest.length;
      this.need = 0;
    }
    return out;
  }
}

/** A server-side connection. Events: 'message' (string, or Buffer for binary), 'close' ({ code, reason }). */
class WsConnection extends EventEmitter {
  constructor(socket, { maxMessage = MAX_MESSAGE } = {}) {
    super();
    this.socket = socket;
    this.open = true;
    this._closeSent = false;
    this._parser = new FrameParser(maxMessage);
    this._maxMessage = maxMessage;
    this._frag = null; // { opcode, parts, size } of a fragmented message
    socket.setNoDelay(true);
    socket.on('data', chunk => this._onData(chunk));
    socket.on('error', () => {});
    socket.on('close', () => this._finish(1006, ''));
  }

  _onData(chunk) {
    let frames;
    try { frames = this._parser.push(chunk); } catch (e) { return this.close(e.code || 1002, e.message); }
    for (const f of frames) {
      if (!this.open) return;
      // Clients must mask their frames (RFC 6455 5.1).
      if (!f.masked) return this.close(1002, 'Unmasked frame');
      this._onFrame(f);
    }
  }

  _onFrame({ fin, opcode, payload }) {
    if (opcode >= 0x8) {
      if (!fin || payload.length > 125) return this.close(1002, 'Bad control frame');
      if (opcode === OP.ping) return this._write(encodeFrame(OP.pong, payload));
      if (opcode === OP.pong) return;
      if (opcode === OP.close) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        if (!this._closeSent) this._sendClose(code === 1005 ? 1000 : code, '');
        this.socket.end();
        return this._finish(code, reason);
      }
      return this.close(1002, 'Unknown opcode');
    }
    if (opcode === OP.cont) {
      if (!this._frag) return this.close(1002, 'Continuation without a start');
    } else if (opcode === OP.text || opcode === OP.binary) {
      if (this._frag) return this.close(1002, 'New message inside a fragmented one');
      this._frag = { opcode, parts: [], size: 0 };
    } else {
      return this.close(1002, 'Unknown opcode');
    }
    const m = this._frag;
    m.parts.push(payload);
    m.size += payload.length;
    if (m.size > this._maxMessage) return this.close(1009, 'Message too large');
    if (!fin) return;
    this._frag = null;
    const data = Buffer.concat(m.parts, m.size);
    this.emit('message', m.opcode === OP.text ? data.toString('utf8') : data);
  }

  _write(buf) {
    if (!this.socket.destroyed && this.socket.writable) this.socket.write(buf);
  }

  _sendClose(code, reason) {
    this._closeSent = true;
    const r = Buffer.from(String(reason || '').slice(0, 120), 'utf8');
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0);
    r.copy(p, 2);
    this._write(encodeFrame(OP.close, p));
  }

  _finish(code, reason) {
    if (!this.open) return;
    this.open = false;
    this.emit('close', { code, reason });
  }

  send(data) {
    if (!this.open) return false;
    this._write(encodeFrame(Buffer.isBuffer(data) ? OP.binary : OP.text, data));
    return true;
  }

  ping(data = '') { if (this.open) this._write(encodeFrame(OP.ping, data)); }

  close(code = 1000, reason = '') {
    if (!this.open) return;
    if (!this._closeSent) this._sendClose(code, reason);
    this._finish(code, reason);
    // The peer answers with its own close frame; don't wait for it forever.
    const t = setTimeout(() => this.socket.destroy(), 1000);
    t.unref();
    this.socket.end();
  }
}

/** Refuses an upgrade with a plain HTTP answer. */
function rejectUpgrade(socket, code, text) {
  const body = String(text || '');
  try {
    socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  } catch (_) { /* socket already gone */ }
  socket.destroy();
}

/**
 * Completes the handshake for an http 'upgrade' event and returns the connection, or null after refusing
 * a request that is not a WebSocket upgrade. The caller checks path, Host and Origin before calling it.
 */
function acceptUpgrade(req, socket, head, opts) {
  const h = req.headers;
  const key = h['sec-websocket-key'];
  if (req.method !== 'GET' || String(h.upgrade).toLowerCase() !== 'websocket' || !key
    || !/^[A-Za-z0-9+/]{22}==$/.test(key) || String(h['sec-websocket-version']) !== '13') {
    rejectUpgrade(socket, 400, 'Bad Request');
    return null;
  }
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
  const ws = new WsConnection(socket, opts);
  // Frames sent right behind the request: parse them once the caller has added its listeners.
  if (head && head.length) process.nextTick(() => ws._onData(head));
  return ws;
}

module.exports = { acceptUpgrade, rejectUpgrade, acceptKey, encodeFrame, decodeFrame, FrameParser, WsConnection, OP, MAX_MESSAGE };
