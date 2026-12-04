// Job Hunter form filler: opens the application page in your browser, reads its form fields and fills in the
// answers the app got from Claude. Presses Submit only for "Try to auto apply".
'use strict';

const SCRIPTS = ['form-scripts.js'];
// relayUrlOk, addGrant, takeGrant. Firefox runs the background as a page and loads relay-check.js from manifest "scripts".
if (typeof importScripts === 'function') importScripts('relay-check.js');

// Tabs you looked at, newest first — filling without opening a page uses the last one that is not the app itself.
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const { recent = [] } = await chrome.storage.session.get('recent');
  await chrome.storage.session.set({ recent: [tabId, ...recent.filter(t => t !== tabId)].slice(0, 20) });
});

async function lastFormTab(appTab) {
  const { recent = [] } = await chrome.storage.session.get('recent');
  const appOrigin = new URL(appTab.url).origin;
  for (const id of recent) {
    if (id === appTab.id) continue;
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (tab && /^https?:/.test(tab.url || '') && new URL(tab.url).origin !== appOrigin) return tab;
  }
  throw new Error('No page to fill. Open the application form in a tab first.');
}

function waitLoaded(tabId, ms = 30000) {
  return new Promise(resolve => {
    const done = () => { chrome.tabs.onUpdated.removeListener(on); clearTimeout(timer); resolve(); };
    const on = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    const timer = setTimeout(done, ms);
    chrome.tabs.onUpdated.addListener(on);
    chrome.tabs.get(tabId).then(t => t.status === 'complete' && done(), done);
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Field ids get a random prefix per frame, so fields in embedded forms (iframes) never clash.
async function collect(tabId) {
  let fields = [];
  for (let i = 0; i < 12; i++) {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: SCRIPTS });
    const res = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => collectFields('f' + Math.random().toString(36).slice(2, 7)),
    });
    fields = res.flatMap(r => r.result || []);
    if (fields.length) break;
    await sleep(500); // single-page sites render the form a moment after loading
  }
  return fields;
}

async function fill(tabId, answers, files) {
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: SCRIPTS });
  const res = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: (answers, files) => fillFields(answers, window === window.top,
      files.filter(f => document.querySelector(`[data-jh-id="${f.id}"]`))),
    args: [answers, files],
  });
  const tab = await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  return res.reduce((s, r) => ({ filled: s.filled + (r.result?.filled || 0), uploaded: s.uploaded + (r.result?.uploaded || 0) }),
    { filled: 0, uploaded: 0 });
}

const handlers = {
  ping: async () => ({ version: chrome.runtime.getManifest().version }),
  open: async ({ url }, sender) => {
    const tab = await chrome.tabs.create({ url, openerTabId: sender.tab.id, index: sender.tab.index + 1 });
    await waitLoaded(tab.id);
    await grant(sender.tab.id, tab.id);
    return { tabId: tab.id };
  },
  lastTab: async (_, sender) => {
    const tab = await lastFormTab(sender.tab);
    await grant(sender.tab.id, tab.id);
    return { tabId: tab.id, url: tab.url };
  },
  collect: async ({ tabId }) => ({ fields: await collect(tabId) }),
  fill: async ({ tabId, answers, files }) => fill(tabId, answers, files || []),
  submit: async ({ tabId }) => submit(tabId),
  attach: async ({ tabId, relayUrl }, sender) => {
    if (!relayUrlOk(relayUrl, sender.tab.url)) throw new Error('Bad relay address');
    const { grants } = await chrome.storage.session.get('grants');
    const g = takeGrant(grants, sender.tab.id, tabId, Date.now());
    await chrome.storage.session.set({ grants: g.grants });
    if (!g.ok) throw new Error('Open the form from the app first');
    return attach(tabId, relayUrl);
  },
};

// ---------- relay: the app's Playwright engine fills the form in this tab through chrome.debugger ----------
// The extension passes DevTools messages between the tab and the local app (lib/relay.js) over a WebSocket.
// The yellow "started debugging" bar shows while it runs; the debugger is detached as soon as the app is done,
// the connection drops, or you press Cancel on the bar.
const relays = new Map(); // tabId → { ws, done }

// The tab open/lastTab gave to an app tab: only that one may be attached, by that app tab, for a few minutes.
async function grant(appTabId, tabId) {
  const { grants } = await chrome.storage.session.get('grants');
  await chrome.storage.session.set({ grants: addGrant(grants, appTabId, tabId, Date.now()) });
}

async function rememberAttached(tabId, on) {
  const { attached = [] } = await chrome.storage.session.get('attached');
  await chrome.storage.session.set({ attached: on ? [...new Set([...attached, tabId])] : attached.filter(t => t !== tabId) });
}

function attach(tabId, relayUrl) {
  if (!chrome.debugger) return Promise.reject(new Error('This browser has no debugger API for the Playwright engine'));
  if (relays.has(tabId)) return Promise.reject(new Error('This tab is already being filled'));
  const target = { tabId };
  return new Promise((resolve, reject) => {
    let ws = null, ready = false, finished = false;
    const done = async (err) => {
      if (finished) return;
      finished = true;
      relays.delete(tabId);
      if (ws && ws.readyState <= 1) ws.close(1000);
      await chrome.debugger.detach(target).catch(() => {}); // already detached (Cancel, tab closed)
      await rememberAttached(tabId, false).catch(() => {});
      if (!ready) reject(err || new Error('The app closed the connection'));
    };
    const send = m => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
    relays.set(tabId, { send, done });
    chrome.debugger.attach(target, '1.3').then(async () => {
      // Anything failing from here on must still detach, or the debugging bar stays.
      try {
        await rememberAttached(tabId, true);
        ws = new WebSocket(relayUrl);
      } catch (e) { return done(e); }
      ws.onopen = async () => {
        try {
          const { targetInfo } = await chrome.debugger.sendCommand(target, 'Target.getTargetInfo');
          send({ method: 'hello', params: { targetInfo } });
          ready = true;
          resolve({ ok: true });
        } catch (e) { done(e); }
      };
      ws.onmessage = async e => {
        let m;
        try { m = JSON.parse(e.data); } catch (_) { return; }
        if (m.id == null) return; // keepalive
        try {
          const result = await chrome.debugger.sendCommand(m.sessionId ? { tabId, sessionId: m.sessionId } : target, m.method, m.params || {});
          send({ id: m.id, result: result || {} });
        } catch (err) {
          send({ id: m.id, error: err.message || String(err) });
        }
      };
      ws.onerror = () => done(new Error('Cannot connect to the MyJobsDesk app'));
      ws.onclose = () => done();
    }, e => {
      relays.delete(tabId);
      finished = true;
      reject(new Error(`This page cannot be filled with the Playwright engine (${e.message}). `
        + 'Pages like chrome://, the extension store, or a tab with DevTools already open do not allow it.'));
    });
  });
}

// Browsers without chrome.debugger keep the plain script filling above.
if (chrome.debugger) {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    const r = relays.get(source.tabId);
    if (r) r.send({ method: 'event', params: { method, params, sessionId: source.sessionId } });
  });
  // Cancel on the yellow bar, or the tab was closed: tell the app, then drop the connection.
  chrome.debugger.onDetach.addListener((source, reason) => {
    const r = relays.get(source.tabId);
    if (!r) return;
    r.send({ method: 'detached', params: { reason } });
    r.done(new Error('The debugger was detached: ' + reason));
  });

  // A service worker stopped mid-fill loses its connections but not the debugger: let go of those tabs on start.
  (async () => {
    const { attached = [] } = await chrome.storage.session.get('attached');
    for (const tabId of attached) if (!relays.has(tabId)) await chrome.debugger.detach({ tabId }).catch(() => {});
    await chrome.storage.session.set({ attached: attached.filter(t => relays.has(t)) });
  })();
}

// Presses Send in the frame that holds the filled form, then checks the page a few seconds later.
async function submit(tabId) {
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: SCRIPTS });
  const clicks = (await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => submitForm() }))
    .map(r => r.result).filter(r => r && !r.skip);
  const hit = clicks.find(r => r.clicked);
  if (!hit) {
    return { clicked: false, invalid: clicks.flatMap(r => r.invalid || []),
      reason: (clicks.find(r => r.reason) || {}).reason || (clicks.length ? '' : 'The filled form is gone from the page.') };
  }
  await sleep(4000);
  await waitLoaded(tabId, 15000);
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: SCRIPTS }).catch(() => {});
  const checks = (await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => submitCheck() }).catch(() => []))
    .map(r => r.result).filter(Boolean);
  return { ...hit, check: { success: checks.some(c => c.success), stillForm: checks.some(c => c.stillForm), errors: checks.flatMap(c => c.errors) } };
}

// Content scripts reach only pages loaded after the extension started, so an app tab that was already open
// (browser restored it at startup, or you pressed ↻ on the extension) gets the bridge here.
async function injectBridge() {
  const tabs = await chrome.tabs.query({ url: ['http://localhost/*', 'http://127.0.0.1/*'] });
  for (const t of tabs) chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['bridge.js'] }).catch(() => {});
}
chrome.runtime.onInstalled.addListener(injectBridge);
chrome.runtime.onStartup.addListener(injectBridge);

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const h = handlers[msg && msg.cmd];
  if (!h || !sender.tab) return false;
  h(msg.args || {}, sender).then(reply, e => reply({ error: e.message || String(e) }));
  return true; // answer comes later
});
