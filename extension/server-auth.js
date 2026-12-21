// Shared by the service worker (importScripts) and the agent worker page
// (offscreen.html): how this extension proves itself to the local Page Bender
// server, and the one rule for which hosts it may open or read signed in.
//
// The token is in token.local.json, next to this file, put there by the
// plugin's setup. It is not web-accessible, so no page can read it.

// Hosts: https, and a name ending in the team's non-prod suffix. Nothing else
// is ever driven or read with the user's sign-in. server/auth.js holds the same rule.
const PB_HOST_SUFFIX = ".non-prod.us-west-2.int.isappcloud.com";
const PB_HOST_RULE = `https, and a host name ending in ${PB_HOST_SUFFIX}`;

function pbHostAllowed(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" || u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    return host.length > PB_HOST_SUFFIX.length && host.endsWith(PB_HOST_SUFFIX);
  } catch {
    return false;
  }
}

let pbTokenCache = null;
async function pbToken(refresh) {
  if (pbTokenCache && !refresh) return pbTokenCache;
  try {
    const res = await fetch(chrome.runtime.getURL("token.local.json"), { cache: "no-store" });
    pbTokenCache = String((await res.json()).token || "");
  } catch {
    pbTokenCache = "";
  }
  return pbTokenCache;
}

// fetch() to the server with the token. A 401 means the token may have been
// replaced since it was cached (setup ran again), so read it again once.
async function pbServerFetch(url, init = {}) {
  for (let attempt = 0; ; attempt++) {
    const headers = { ...(init.headers || {}), "X-Page-Bender-Token": await pbToken(attempt > 0) };
    const res = await fetch(url, { ...init, headers });
    if (res.status !== 401 || attempt > 0) return res;
  }
}
