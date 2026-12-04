// Browser relay: lets Playwright (lib/apply-pw.js) fill a form in your everyday browser window, with your logins.
// Chrome 136+ refuses --remote-debugging-port on the main profile, so the extension attaches chrome.debugger to the
// one tab with the form and passes DevTools messages over a WebSocket to this server. Here they are turned into
// what looks like a browser's DevTools endpoint with a single tab, and Playwright connects to it with connectOverCDP.
// Modelled on the CDP relay of Microsoft's Playwright MCP Bridge extension.
'use strict';

const crypto = require('node:crypto');
const { acceptUpgrade, rejectUpgrade } = require('./ws-server');

const TAB_SESSION = 'jh-tab';
const CONNECT_MS = 2 * 60 * 1000; // a token not used by the extension within this time is dropped
// Extension connected, but no task took the session (the app page closed between attach and /apply). Once a task
// has it (claim), only the task ends it: the AI call inside the task may take minutes with no relay traffic.
const IDLE_MS = 2 * 60 * 1000;
const KEEPALIVE_MS = 20 * 1000; // the extension's service worker is stopped after 30 s without messages
const MAX_SESSIONS = 4;

/**
 * DevTools side of the relay, without sockets (unit-tested on its own).
 * toPlaywright(msg) sends a CDP message to Playwright; toExtension(method, params, sessionId, done) runs a command
 * through chrome.debugger in the tab (sessionId = a child session, e.g. a cross-origin iframe) and calls
 * done(error, result) as soon as the answer arrives.
 * Order matters: Playwright must get an answer before the events that came after it (Page.getFrameTree before the
 * iframe's Runtime.executionContextCreated), or it drops the frame's context and waits for it forever. So answers
 * go out from the done callback right away, never after an await, which would let a later event overtake them.
 */
class CdpRelay {
  constructor({ toPlaywright, toExtension, onLog = () => {} }) {
    this.toPlaywright = toPlaywright;
    this.toExtension = toExtension;
    this.onLog = onLog;
    this.targetInfo = null;
    this.attached = false; // Target.attachedToTarget for the tab sent to Playwright
    this.children = new Set(); // child sessions the tab reported (iframes, workers)
  }

  // The tab as the extension saw it right after chrome.debugger.attach.
  setTarget(targetInfo) {
    // Playwright files every page under its browser context; the default context has no id of its own.
    this.targetInfo = { browserContextId: 'jh-default-context', ...targetInfo, type: 'page', attached: true };
  }

  _attachTab() {
    if (this.attached || !this.targetInfo) return;
    this.attached = true;
    this.toPlaywright({ method: 'Target.attachedToTarget',
      params: { sessionId: TAB_SESSION, targetInfo: this.targetInfo, waitingForDebugger: false } });
  }

  _ask(method, params, sessionId) {
    return new Promise((resolve, reject) => this.toExtension(method, params, sessionId, (e, r) => e ? reject(e) : resolve(r)));
  }

  // Commands of the browser itself: chrome.debugger reaches only the tab, so these are answered here.
  async _browserCommand(method, params) {
    this.onLog('browser ' + method);
    switch (method) {
      case 'Browser.getVersion':
        return { protocolVersion: '1.3', product: 'Chrome/MyJobsDesk-Relay', revision: '', userAgent: '', jsVersion: '' };
      case 'Browser.setDownloadBehavior':
      case 'Target.setDiscoverTargets':
      case 'Browser.grantPermissions':
      case 'Browser.resetPermissions':
        return {};
      case 'Target.setAutoAttach':
        this._attachTab();
        return {};
      case 'Target.getTargetInfo':
        if (params && params.targetId && this.targetInfo && params.targetId === this.targetInfo.targetId) return { targetInfo: this.targetInfo };
        return { targetInfo: { targetId: 'jh-browser', type: 'browser', title: '', url: '', attached: true, canAccessOpener: false } };
      case 'Target.getTargets':
        return { targetInfos: this.targetInfo ? [this.targetInfo] : [] };
      case 'Target.getBrowserContexts':
        return { browserContextIds: [] };
      case 'Target.activateTarget':
        return this._ask('Page.bringToFront', {});
      case 'Browser.close':
        // "Close the browser" here means "let go of the tab"; your browser stays open.
        return {};
      case 'Target.closeTarget':
        if (!this.targetInfo || params.targetId !== this.targetInfo.targetId) throw new Error('No such tab');
        await this._ask('Page.close', {});
        return { success: true };
      case 'Target.createTarget':
      case 'Target.createBrowserContext':
      case 'Target.disposeBrowserContext':
      case 'Target.attachToTarget':
        throw new Error(`${method} is not available: the relay controls one tab only`);
    }
    // Storage.*, SystemInfo.* and the like: chrome.debugger takes some of them through the tab.
    return this._ask(method, params);
  }

  /** A message from Playwright: { id, method, params, sessionId }. Always answers it. */
  fromPlaywright(msg) {
    const { id, method, params, sessionId } = msg || {};
    if (id == null) return Promise.resolve();
    return new Promise(settle => {
      const done = (e, result) => {
        const reply = e ? { id, error: { code: -32000, message: String(e && e.message || e) } } : { id, result: result || {} };
        if (sessionId) reply.sessionId = sessionId;
        this.toPlaywright(reply);
        settle();
      };
      if (!sessionId) this._browserCommand(method, params || {}).then(r => done(null, r), done);
      else if (sessionId === TAB_SESSION && method === 'Target.getTargetInfo') done(null, { targetInfo: this.targetInfo });
      else this.toExtension(method, params || {}, sessionId === TAB_SESSION ? undefined : sessionId, done);
    });
  }

  /** A DevTools event from the tab (sessionId set when it comes from a child session). */
  fromExtension(method, params, sessionId) {
    if (method === 'Target.attachedToTarget' && params && params.sessionId) this.children.add(params.sessionId);
    if (method === 'Target.detachedFromTarget' && params && params.sessionId) this.children.delete(params.sessionId);
    this.toPlaywright({ method, params: params || {}, sessionId: sessionId || TAB_SESSION });
  }

  /** chrome.debugger let go of the tab (Cancel on the yellow bar, tab closed). */
  detached() {
    if (!this.attached) return;
    this.attached = false;
    this.toPlaywright({ method: 'Target.detachedFromTarget',
      params: { sessionId: TAB_SESSION, targetId: this.targetInfo && this.targetInfo.targetId } });
  }
}

// ---------- sessions: one per form fill ----------
const sessions = new Map();

const sameToken = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

class RelaySession {
  constructor(port, host) {
    this.id = crypto.randomUUID();
    this.port = port;
    this.tokens = { ext: crypto.randomUUID(), cdp: crypto.randomUUID() };
    // The extension only connects to the host:port its app page came from, so the address uses that very host.
    this.extUrl = `ws://${host || '127.0.0.1:' + port}/relay/${this.id}/ext/${this.tokens.ext}`;
    this.cdpUrl = `ws://127.0.0.1:${port}/relay/${this.id}/cdp/${this.tokens.cdp}`;
    this.ext = null;
    this.pw = null;
    this.closed = false;
    this.closeReason = '';
    this.ready = false; // the extension attached the debugger and reported the tab
    this.claimed = false; // a form-filling task has taken this session
    this._waiters = [];
    this._pending = new Map();
    this._seq = 0;
    this.log = [];
    this.relay = new CdpRelay({
      toPlaywright: m => { if (this.pw) this.pw.send(JSON.stringify(m)); },
      toExtension: (method, params, sessionId, done) => this._toExtension(method, params, sessionId, done),
      onLog: m => { if (this.log.length < 200) this.log.push(m); },
    });
    this._timer = setTimeout(() => this.close('The browser extension did not connect in time'), CONNECT_MS);
    this._timer.unref();
  }

  _toExtension(method, params, sessionId, done) {
    if (!this.ext || !this.ext.open) return done(new Error('The browser tab is no longer connected'));
    const id = ++this._seq;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    this._pending.set(id, done);
    this.ext.send(JSON.stringify(msg));
  }

  _onExtension(ws) {
    this.ext = ws;
    clearTimeout(this._timer);
    if (!this.claimed) {
      this._timer = setTimeout(() => this.close('Form filling did not start in time'), IDLE_MS);
      this._timer.unref();
    }
    this._keepalive = setInterval(() => ws.send('{"method":"keepalive"}'), KEEPALIVE_MS);
    this._keepalive.unref();
    ws.on('message', data => {
      let m;
      try { m = JSON.parse(String(data)); } catch (_) { return; }
      if (m.id != null) {
        const done = this._pending.get(m.id);
        if (!done) return;
        this._pending.delete(m.id);
        if (m.error) done(new Error(typeof m.error === 'string' ? m.error : m.error.message || 'Error in the browser'));
        else done(null, m.result);
      } else if (m.method === 'hello') {
        this.relay.setTarget((m.params || {}).targetInfo || {});
        this.ready = true;
        for (const w of this._waiters.splice(0)) w.resolve();
      } else if (m.method === 'event') {
        const e = m.params || {};
        this.relay.fromExtension(e.method, e.params, e.sessionId);
      } else if (m.method === 'detached') {
        const why = (m.params || {}).reason;
        this.close(why === 'canceled_by_user' ? 'Form filling was stopped in the browser (Cancel on the debugging bar)'
          : why === 'target_closed' ? 'The tab with the form was closed' : 'The browser let go of the tab' + (why ? ` (${why})` : ''));
      }
    });
    ws.on('close', () => this.close(this.ready ? 'The browser extension disconnected' : 'The browser extension could not attach to the tab'));
  }

  _onPlaywright(ws) {
    this.pw = ws;
    clearTimeout(this._timer);
    ws.on('message', data => {
      let m;
      try { m = JSON.parse(String(data)); } catch (_) { return; }
      this.relay.fromPlaywright(m);
    });
    // Playwright is done (browser.close()): the extension detaches the debugger and the bar goes away.
    ws.on('close', () => this.close(''));
  }

  /** A task takes the session: from now on the task (or its cancel) closes it, not the idle timer. */
  claim() {
    this.claimed = true;
    if (this.ext) clearTimeout(this._timer);
  }

  /** Resolves once the extension has attached to the tab; rejects after ms or when the session ends. */
  waitExtension(ms = 15000) {
    if (this.ready) return Promise.resolve();
    if (this.closed) return Promise.reject(new Error(this.closeReason || 'The browser connection is closed'));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('The browser extension did not connect to the tab in 15 s. Reload the extension and this page, then try again.')), ms);
      this._waiters.push({ resolve: () => { clearTimeout(t); resolve(); }, reject: e => { clearTimeout(t); reject(e); } });
    });
  }

  /** Ends the session: Playwright is cut off, the extension detaches the debugger. Safe to call twice. */
  close(reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    clearTimeout(this._timer);
    clearInterval(this._keepalive);
    sessions.delete(this.id);
    this.relay.detached();
    for (const done of this._pending.values()) done(new Error(reason || 'The browser connection is closed'));
    this._pending.clear();
    for (const w of this._waiters.splice(0)) w.reject(new Error(reason || 'The browser connection is closed'));
    if (this.pw) this.pw.close(1000, 'Relay closed');
    if (this.ext) this.ext.close(1000, 'Done');
  }
}

/**
 * A new relay session for one form fill: { id, extUrl, cdpUrl, waitExtension, claim, close }.
 * host: Host of the app page's request (localhost:port or 127.0.0.1:port, checked by the server).
 */
function create(port, host) {
  // Old unused sessions make room; there is one browser to fill forms in anyway.
  while (sessions.size >= MAX_SESSIONS) sessions.values().next().value.close('Replaced by a newer form fill');
  const s = new RelaySession(port, host);
  sessions.set(s.id, s);
  return s;
}

const get = id => sessions.get(String(id)) || null;

const RELAY_PATH = /^\/relay\/([0-9a-f-]{36})\/(ext|cdp)\/([0-9a-f-]{36})$/;

/**
 * http 'upgrade' handler. Returns false for paths that are not the relay's (the caller drops the socket).
 * Only this computer, only the app's own Host; the extension end must come from an extension (Origin
 * chrome-extension://...), the Playwright end must have no Origin, so web pages open in the browser can't use either.
 */
function handleUpgrade(req, socket, head, port) {
  const m = String(req.url || '').match(RELAY_PATH);
  if (!m) return false;
  const [, id, side, token] = m;
  const host = String(req.headers.host || '').toLowerCase();
  const origin = req.headers.origin;
  const local = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(socket.remoteAddress || '');
  const s = sessions.get(id);
  const originOk = side === 'ext' ? /^chrome-extension:\/\/[a-p]{32}$/.test(String(origin || '')) : origin === undefined;
  if (!local || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(host) || !originOk
    || !s || s.closed || !s.tokens[side] || !sameToken(s.tokens[side], token)) {
    rejectUpgrade(socket, 403, 'Forbidden');
    return true;
  }
  // Too early for Playwright: refused, but the token stays for the real attempt.
  if (side === 'cdp' && !s.ready) {
    rejectUpgrade(socket, 409, 'Conflict');
    return true;
  }
  s.tokens[side] = null; // one connection per token
  const ws = acceptUpgrade(req, socket, head);
  if (!ws) return true;
  if (side === 'ext') s._onExtension(ws); else s._onPlaywright(ws);
  return true;
}

module.exports = { create, get, handleUpgrade, CdpRelay, TAB_SESSION, RELAY_PATH };
