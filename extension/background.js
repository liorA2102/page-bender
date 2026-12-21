// Page Bender — background service worker.
//
// Two distinct jobs, from two distinct callers:
// 1. Relay for content.js (running on the live third-party page being
//    captured) — its fetch() would be attributed to THAT page's origin, not
//    chrome-extension://, so it can't call the local server directly.
// 2. Screenshot capture for the mock page itself. The mock page is a normal
//    webpage served by our own local server (same-origin with it, so it
//    calls /prompt, /diff, /save directly, no relay needed) — but capturing
//    tab pixels is an extension-only capability, so that one call comes in
//    via `externally_connectable` (see manifest.json) as an EXTERNAL
//    message, not a content-script message — a different Chrome API
//    (onMessageExternal) than the one content.js uses (onMessage).

importScripts("server-auth.js");

const SERVER = "http://127.0.0.1:8790";

async function postJson(pathName, body) {
  const res = await pbServerFetch(`${SERVER}${pathName}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `server returned ${res.status}`);
  return data;
}

// From content.js on the live page being captured.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "PM_CAPTURE") {
        // The live page's style census goes with every capture: when there is
        // no design system for the product, the editing agent builds from the
        // page's own measured colours, type and radii (see server/page-ds.js).
        let census = null;
        if (sender.tab && sender.tab.id != null) {
          try { census = await callDriver(sender.tab.id, "styles"); } catch { /* a capture never fails for want of it */ }
        }
        const data = await postJson("/capture", { html: msg.html, title: msg.title, url: msg.url, screenshot: msg.screenshot, fontDiagnostics: msg.fontDiagnostics, census });
        sendResponse({ ok: true, ...data });
        return;
      }
      if (msg.type === "PM_BAKE_FRAME") {
        // A frame asks for one of its child iframes to be baked. Only this
        // extension's own content scripts reach here; the page itself cannot.
        if (!sender.tab || sender.tab.id == null || typeof msg.src !== "string") throw new Error("no source tab");
        const frames = (await chrome.webNavigation.getAllFrames({ tabId: sender.tab.id })) || [];
        const kids = frames.filter((f) => f.parentFrameId === sender.frameId && f.url === msg.src);
        const kid = kids[Math.min(Number(msg.nth) || 0, kids.length - 1)];
        if (!kid) { sendResponse({ ok: false }); return; }
        const out = await chrome.tabs.sendMessage(sender.tab.id, { type: "PBX_BAKE_FRAME" }, { frameId: kid.frameId });
        sendResponse(out && typeof out.html === "string" ? { ok: true, html: out.html } : { ok: false });
        return;
      }
      if (msg.type === "PM_OPEN_PREVIEW") {
        // The link opens the mock in a tab; the token in it is swapped for a
        // cookie by the server and dropped from the address.
        const preview = new URL(msg.url);
        if (preview.origin !== SERVER) throw new Error("refused: not a Page Bender link");
        preview.searchParams.set("t", await pbToken());
        await chrome.tabs.create({ url: preview.href, active: true });
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "PM_CAPTURE_SCREENSHOT") {
        // Same capability as the mock page's PM_SCREENSHOT below, just
        // reached via the internal (content-script) message channel instead
        // of the external one — content.js runs on the LIVE page being
        // captured, not the mock page, so it never needs externally_connectable.
        if (!sender.tab) throw new Error("no source tab for screenshot request");
        // A hidden driven tab is never the visible one, so captureVisibleTab
        // would photograph whatever the user is looking at instead.
        const dataUrl = (await isHiddenDriven(sender.tab.id))
          ? await hiddenScreenshot(sender.tab.id)
          : await chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: "png" });
        sendResponse({ ok: true, dataUrl });
        return;
      }
      if (msg.type === "PM_FETCH_TEXT") {
        // Relay for a cross-origin stylesheet content.js's own fetch() can't
        // read the body of (page-context fetch is bound by the SAME CORS
        // policy that already blocks document.styleSheets[i].cssRules for
        // it). A fetch from THIS context — the extension's background
        // service worker — is a different, less restrictive privilege
        // boundary: Chrome grants it cross-origin response bodies for any
        // host covered by host_permissions ("<all_urls>" here), no CORS
        // header from the server required. Bounded with its own timeout —
        // this used to be a bare fetch with nothing capping it, so a CDN
        // that silently drops the connection instead of erroring (rather
        // than a clean failure) hung the ENTIRE capture indefinitely, with
        // no timeout anywhere upstream either to catch it.
        sendResponse({ ok: true, text: await fetchStylesheet(msg.url) });
        return;
      }
      if (msg.type === "PM_AGENT_JOB") {
        // From offscreen.js: a capture an agent asked for. No tab involved as
        // the sender, so this is dispatched on the job's own target.
        sendResponse(await (msg.job.kind === "drive" ? runAgentDrive(msg.job) : runAgentCapture(msg.job)));
        return;
      }
      if (msg.type === "PM_AGENT_KICK") {
        // Meant for offscreen.js, which listens for it too. Nothing to do
        // here, and no reply, so the offscreen side is not left waiting.
        return;
      }
      sendResponse({ ok: false, error: `unknown message type ${msg.type}` });
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
  })();
  return msg.type !== "PM_AGENT_KICK";
});

// ---------- stylesheet relay ----------
// content.js asks for the body of a cross-origin stylesheet the page itself
// cannot read. The local server reads it (GET /stylesheet), under its own
// rules: https on the default port, an allowed non-prod copy or a public
// address, the address checked being the one connected to, no redirects, a
// 2 MB cap (server/safe-fetch.js). This worker never fetches a URL a captured
// page chose.
async function fetchStylesheet(rawUrl) {
  const res = await pbServerFetch(`${SERVER}/stylesheet?url=${encodeURIComponent(String(rawUrl))}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || `server returned ${res.status}`);
  return data.text;
}

// ---------- screenshot tickets ----------
// A mock tab gets a ticket from the server (GET /screenshot-ticket) and sends
// it with its screenshot request. It is "<expiry>.<hmac of the token>", so
// only the real server can make one; each is used once.
const usedTickets = new Map(); // ticket -> expiry
async function checkTicket(ticket) {
  const m = /^(\d{13})\.([0-9a-f]{64})$/.exec(String(ticket || ""));
  if (!m) throw new Error("refused: no screenshot ticket");
  const exp = Number(m[1]);
  const now = Date.now();
  if (exp < now || exp > now + 120000) throw new Error("refused: screenshot ticket expired");
  for (const [t, e] of usedTickets) if (e < now) usedTickets.delete(t);
  if (usedTickets.has(ticket)) throw new Error("refused: screenshot ticket already used");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(await pbToken()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`page-bender screenshot ${exp}`)));
  const hex = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  let diff = hex.length ^ m[2].length;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ m[2].charCodeAt(i);
  if (diff !== 0) throw new Error("refused: screenshot ticket is not from the Page Bender server");
  usedTickets.set(ticket, exp);
}

// ---------- agent capture ----------
// The tab is named by id when the agent knows it (Claude in Chrome reports
// real tab ids), otherwise by a URL substring, newest matching tab first.
// Ambiguity fails loudly instead of capturing the wrong page.
async function resolveAgentTab(job) {
  if (job.tabId != null) {
    try {
      return await chrome.tabs.get(Number(job.tabId));
    } catch {
      throw new Error(`no tab with id ${job.tabId}`);
    }
  }
  if (job.urlContains) {
    const tabs = (await chrome.tabs.query({})).filter((t) => t.url && t.url.includes(job.urlContains));
    if (!tabs.length) throw new Error(`no open tab whose URL contains "${job.urlContains}"`);
    if (tabs.length > 1) {
      throw new Error(`${tabs.length} tabs match "${job.urlContains}", pass tabId instead: ${tabs.map((t) => `${t.id} ${t.url}`).join(" | ")}`);
    }
    return tabs[0];
  }
  throw new Error("job names no tab: pass tabId or urlContains");
}

async function runAgentCapture(job) {
  try {
    const tab = await resolveAgentTab(job);
    // Every tab an agent captures, driven or not, must be on an allowed
    // non-prod host: an agent never copies any other open tab.
    assertDriveHost(tab.url);
    if (await isDrivenTab(tab.id)) {
      // A driven tab is captured where it is, in the background.
      await ensureHidden(tab.id);
    } else {
      // Any other tab: captureVisibleTab reads whatever tab is showing in
      // that window, so the target has to be the active one. Window focus is
      // not needed and is left alone, so Chrome is not pulled in front.
      if (!tab.active) {
        await chrome.tabs.update(tab.id, { active: true });
        await new Promise((r) => setTimeout(r, 400));
      }
      await assertTabVisible(tab.id);
    }
    const [{ result: injected }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => !!window.__pageMockInjected,
    });
    if (!injected) {
      // Flag first, so content.js keeps its pill hidden on a page the user
      // never activated it on.
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => { window.__pbAgentMode = true; } });
      await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["content.js"] });
    }
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (selector, ref, keepAncestors) => (window.__pbAgentCapture
        ? window.__pbAgentCapture(selector, ref, { keepAncestors })
        : { ok: false, error: "Page Bender on this tab predates agent capture: reload the tab and retry" }),
      args: [job.selector || null, job.ref ?? null, job.keepAncestors !== false],
    });
    return result || { ok: false, error: "capture returned nothing" };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ---------- agent driving ----------
// Lets an agent navigate and click, so it can find more components to capture
// than anyone opened by hand. Deliberately narrow, because it acts inside the
// user's own logged-in session:
//
// 1. Non-prod hosts only. Every drive action checks the tab's current URL
//    with pbHostAllowed, before acting and again after, so a redirect off
//    non-prod (an SSO bounce, a link to prod) stops it. The server keeps its
//    own copy of this rule and checks it too.
// 2. No writes. Each driven tab gets a declarativeNetRequest session rule
//    that blocks every POST, PUT, PATCH and DELETE from it, so a wrong click
//    cannot save, approve or delete anything. The rule id is the tab id,
//    which is also how a driven tab is recognised, so this survives the
//    service worker being restarted.
// 3. Out of the way. Driven tabs open in the background of the user's
//    window, in an expanded "Page Bender" group, and are never made active
//    (see "hidden driven tabs" below).
//
// agent-driver.js adds a softer third layer inside the page (refuses
// commit-looking buttons, swallows form submits).
// A host is drivable only by the rule in server-auth.js (pbHostAllowed): https,
// and a name ending in the team's non-prod suffix.
const WRITE_METHODS = ["post", "put", "patch", "delete"];

function assertDriveHost(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`not a URL: ${rawUrl}`);
  }
  if (!pbHostAllowed(rawUrl)) {
    throw new Error(`refused: ${u.hostname || rawUrl} is not an allowed host (${PB_HOST_RULE})`);
  }
}

async function drivenTabIds() {
  const rules = await chrome.declarativeNetRequest.getSessionRules();
  return rules.map((r) => r.id);
}

async function isDrivenTab(tabId) {
  return (await drivenTabIds()).includes(tabId);
}

async function blockWrites(tabId) {
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [tabId],
    addRules: [{
      id: tabId,
      priority: 1,
      action: { type: "block" },
      condition: { tabIds: [tabId], requestMethods: WRITE_METHODS },
    }],
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  cancelledTabs.delete(tabId);
  chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [tabId] }).catch(() => {});
});

function waitForTabLoad(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const onUpdated = (id, info) => { if (id === tabId && info.status === "complete") done(); };
    const timer = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    // Checked after a beat, not at once: straight after tabs.update the tab
    // can still report "complete" for the page it is leaving.
    setTimeout(() => {
      chrome.tabs.get(tabId).then((t) => { if (t.status === "complete") done(); }).catch(done);
    }, 500);
  });
}

// A short beat after each action so its effects have started (a route change,
// a dialog opening) before snapshotTab waits for the page to go quiet.
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

// ---------- hidden driven tabs ----------
// Driven tabs open in the background of the user's own window and stay
// there: the debugger tells the page it is visible and focused, so Chrome
// does not throttle it, and takes its screenshots, so nothing has to be on
// screen. Chrome shows its "is debugging this browser" bar meanwhile. The
// tabs sit in one "Page Bender" tab group, kept expanded: a screenshot of a
// tab inside a collapsed group brings that tab to the front.
const cdp = (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params || {});
// Tabs whose debugger the user cancelled from Chrome's bar: stopped on purpose.
const cancelledTabs = new Set();

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId != null && reason === "canceled_by_user") cancelledTabs.add(source.tabId);
});

async function isAttached(tabId) {
  const targets = await chrome.debugger.getTargets();
  return targets.some((t) => t.tabId === tabId && t.attached);
}

async function isHiddenDriven(tabId) {
  return (await isDrivenTab(tabId)) && (await isAttached(tabId));
}

// Attaches (or re-attaches after a service-worker restart) and re-applies
// the "you are in front" emulation, which a navigation can reset.
async function ensureHidden(tabId) {
  if (cancelledTabs.has(tabId)) {
    throw new Error("background work was stopped from Chrome's debugging bar (Cancel): start again from Page Bender");
  }
  if (!(await isAttached(tabId))) await chrome.debugger.attach({ tabId }, "1.3");
  await cdp(tabId, "Page.enable");
  await cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
  await cdp(tabId, "Page.setWebLifecycleState", { state: "active" }).catch(() => {});
}

async function hiddenScreenshot(tabId) {
  await ensureHidden(tabId);
  const shot = await cdp(tabId, "Page.captureScreenshot", { format: "png" });
  return `data:image/png;base64,${shot.data}`;
}

async function groupDrivenTab(tab) {
  try {
    const groups = await chrome.tabGroups.query({ windowId: tab.windowId, title: "Page Bender" });
    const groupId = await chrome.tabs.group({ tabIds: [tab.id], ...(groups.length ? { groupId: groups[0].id } : { createProperties: { windowId: tab.windowId } }) });
    await chrome.tabGroups.update(groupId, { title: "Page Bender", color: "pink", collapsed: false });
  } catch {
    /* grouping is cosmetic; a failure leaves a plain background tab */
  }
}

async function openDriveTab(url) {
  assertDriveHost(url);
  // A background tab in the window the user was last in, never a new window
  // and never the active tab.
  const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
  const tab = win
    ? await chrome.tabs.create({ windowId: win.id, url: "about:blank", active: false })
    : (await chrome.windows.create({ url: "about:blank", focused: false, state: "minimized" })).tabs[0];
  // The write block goes on before the first request to the real host.
  await blockWrites(tab.id);
  await groupDrivenTab(tab);
  await ensureHidden(tab.id);
  await chrome.tabs.update(tab.id, { url });
  return tab.id;
}

async function requireDrivenTab(tabId) {
  if (tabId == null) throw new Error("pass tabId (from an open action)");
  const id = Number(tabId);
  if (!(await isDrivenTab(id))) throw new Error(`tab ${id} is not an agent-driven tab: open one with action "open"`);
  const tab = await chrome.tabs.get(id);
  assertDriveHost(tab.url);
  return tab;
}

// Chrome throttles timers and stops animation frames in a window that is
// minimized or covered, so a drive or capture there crawls or hangs, and
// its screenshot can come back stale. Check first and say so, rather than
// letting the job run into the ceiling.
async function assertTabVisible(tabId) {
  const [{ result: state }] = await chrome.scripting.executeScript({ target: { tabId }, func: () => document.visibilityState });
  if (state === "hidden") {
    throw new Error("the agent's Chrome window is hidden (minimized or covered by another window): keep it visible on screen while the agent works, then retry");
  }
}

async function injectDriver(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ["agent-driver.js"] });
}

async function callDriver(tabId, method, arg) {
  await injectDriver(tabId);
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (m, a) => window.__pbDriver[m](a),
    args: [method, arg ?? null],
  });
  // A throw inside the page comes back as an undefined result, not an
  // error, which once let a broken settle pass silently. Make it loud.
  if (result === undefined) throw new Error(`driver "${method}" failed inside the page (check the driven tab's console)`);
  return result;
}

async function snapshotTab(tab) {
  // Wait for the page itself to go quiet (agent-driver.js settle) before
  // reading it. A fixed delay answered while CMS still showed "Loading…".
  await ensureHidden(tab.id);
  const settled = await callDriver(tab.id, "settle");
  const outline = { ...(await callDriver(tab.id, "snapshot")), settled };
  let screenshot = null;
  try {
    screenshot = await hiddenScreenshot(tab.id);
  } catch (err) {
    outline.screenshotError = err.message;
  }
  return { ...outline, screenshot, tabId: tab.id };
}

async function runAgentDrive(job) {
  try {
    const { action } = job;
    if (action === "open") {
      const tabId = await openDriveTab(job.url);
      await waitForTabLoad(tabId);
      await settle();
      return snapshotTab(await requireDrivenTab(tabId));
    }
    if (action === "hosts") return { ok: true, rule: PB_HOST_RULE };
    const tab = await requireDrivenTab(job.tabId);
    if (action === "styles") {
      // Answers with the census alone, no snapshot or screenshot: it is read
      // many times per page and the outline would only repeat itself.
      await ensureHidden(tab.id);
      await callDriver(tab.id, "settle");
      return await callDriver(tab.id, "styles");
    }
    let step = { ok: true };
    if (action === "navigate") {
      assertDriveHost(job.url);
      await chrome.tabs.update(tab.id, { url: job.url });
      await waitForTabLoad(tab.id);
      await settle();
    } else if (action === "back") {
      await chrome.tabs.goBack(tab.id);
      await waitForTabLoad(tab.id);
      await settle();
    } else if (action === "click" || action === "hover") {
      if (job.ref == null) throw new Error(`${action} needs a ref from the last snapshot`);
      step = await callDriver(tab.id, action, job.ref);
      if (!step.ok) return step;
      await settle();
    } else if (action === "escape") {
      step = await callDriver(tab.id, "escape");
      await settle();
    } else if (action === "scroll") {
      step = await callDriver(tab.id, "scroll", job.dy);
      await settle();
    } else if (action === "close") {
      await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
      await chrome.tabs.remove(tab.id);
      return { ok: true, closed: tab.id };
    } else if (action !== "snapshot") {
      throw new Error(`unknown drive action "${action}"`);
    }
    // Every action answers with a fresh snapshot, re-checked against the
    // allowlist, so the agent always sees where it ended up.
    const after = await requireDrivenTab(tab.id);
    return { ...(await snapshotTab(after)), step };
  } catch (err) {
    // Chrome's own wording when the tab never loaded ("Frame with ID 0 is
    // showing error page") says nothing about why. The usual cause on an
    // internal host is the VPN, so say that.
    if (/showing error page/i.test(err.message)) {
      return { ok: false, error: "the page did not load (Chrome is showing its error page): check the VPN, and that the host opens in a normal tab", tabId: job.tabId ?? null };
    }
    return { ok: false, error: err.message };
  }
}

// Keeps the offscreen poll loop (offscreen.js) alive. Re-checked on every
// service-worker wake and once a minute, because Chrome can close an
// offscreen document on its own, and nothing else would notice.
const OFFSCREEN_URL = "offscreen.html";
async function ensureAgentWorker() {
  try {
    const existing = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    if (existing.length) {
      chrome.runtime.sendMessage({ type: "PM_AGENT_KICK" }).catch(() => {});
      return;
    }
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ["WORKERS"],
      justification: "Keeps a poll loop open against the local Page Bender server so an agent can request a capture.",
    });
  } catch (err) {
    // "Only a single offscreen document" is a harmless race with another wake.
    if (!String(err && err.message).includes("single offscreen")) {
      console.warn("[Page Bender] agent worker unavailable:", err && err.message);
    }
  }
}

// From the mock page itself (a plain webpage matched by
// externally_connectable, not a content script).
chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "PM_SCREENSHOT") {
        // Only a Page Bender mock tab, only with a ticket from the server, and
        // only a picture of itself: the sender must be the tab showing in its
        // window, so the screenshot can never be of another site.
        if (!sender.tab || !sender.url) throw new Error("no source tab for screenshot request");
        const from = new URL(sender.url);
        if (from.origin !== SERVER || !from.pathname.startsWith("/mock/")) throw new Error("refused: screenshots are for Page Bender mock tabs only");
        await checkTicket(msg.ticket);
        const tab = await chrome.tabs.get(sender.tab.id);
        if (!tab.active || !tab.url || new URL(tab.url).origin !== SERVER) throw new Error("refused: the mock tab must be the one showing");
        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
        sendResponse({ ok: true, dataUrl });
        return;
      }
      sendResponse({ ok: false, error: `unknown external message type ${msg.type}` });
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
  })();
  return true;
});

// Toolbar icon click activates (or toggles) the Capture button on the
// current tab. allFrames:true also injects into every same-tab <iframe> —
// content.js checks window.top === window.self and only builds the visible
// pill/section-select UI in the actual top frame; every other frame just
// sits there silently able to bake itself on request (see content.js's
// PBX_BAKE_FRAME handling), which is what lets a captured page freeze an
// iframe's content instead of leaving it as a live, network-dependent embed.
chrome.action.onClicked.addListener((tab) => {
  chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["content.js"] });
});

// An older install may still show the "update available" badge dot it once
// set; clear it. The extension and server never update themselves now: a new
// version arrives through the plugin marketplace.
chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.clear("pm-version-check");
  chrome.action.setBadgeText({ text: "" });
});
const AGENT_WORKER_ALARM = "pm-agent-worker";
chrome.alarms.create(AGENT_WORKER_ALARM, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === AGENT_WORKER_ALARM) ensureAgentWorker();
});
ensureAgentWorker();
