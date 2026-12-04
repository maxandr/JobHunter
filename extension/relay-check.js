// Checks for the "attach" command (Playwright engine through chrome.debugger), shared with the app's tests.
// Any local page with <meta name="job-hunter"> can talk to the extension, so attach is allowed only
// for a tab the extension itself just gave to that same app tab, and only towards that app's own relay.
'use strict';

const GRANT_MS = 5 * 60 * 1000;
const RELAY_EXT_PATH = /^\/relay\/[0-9a-f-]{36}\/ext\/[0-9a-f-]{36}$/;

// relayUrl must be the relay endpoint of the very server the app page came from: same host and port, ws: only.
function relayUrlOk(relayUrl, appUrl) {
  let u, app;
  try { u = new URL(String(relayUrl)); app = new URL(String(appUrl)); } catch (_) { return false; }
  return u.protocol === 'ws:' && app.protocol === 'http:' && /^(127\.0\.0\.1|localhost)$/.test(u.hostname)
    && u.host === app.host && RELAY_EXT_PATH.test(u.pathname) && !u.search && !u.hash && !u.username && !u.password;
}

// Grants: [{ app, tab, at }] — tab handed to app tab by open/lastTab. Expired ones drop out.
function addGrant(grants, app, tab, now) {
  return [...(grants || []).filter(g => now - g.at < GRANT_MS && !(g.app === app && g.tab === tab)), { app, tab, at: now }];
}

// Finds and uses up a grant: { ok, grants } with the rest still valid.
function takeGrant(grants, app, tab, now) {
  const live = (grants || []).filter(g => now - g.at < GRANT_MS);
  const i = live.findIndex(g => g.app === app && g.tab === tab);
  if (i < 0) return { ok: false, grants: live };
  return { ok: true, grants: live.filter((_, j) => j !== i) };
}

if (typeof module === 'object' && module.exports) module.exports = { relayUrlOk, addGrant, takeGrant, GRANT_MS };
