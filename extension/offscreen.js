// Page Bender — agent-capture poll loop.
//
// An agent (a Claude session driving Chrome) cannot click the toolbar icon,
// so it asks the local server instead: POST /agent/capture queues a job, and
// this loop claims it with a long-poll on GET /agent/next. The capture itself
// needs chrome.scripting and chrome.tabs, which an offscreen document does
// not have, so the job is handed to the service worker as a runtime message
// (which also wakes it if it was asleep) and the result is posted back.
//
// Why here and not in background.js: MV3 kills an idle service worker within
// ~30s, and a loop living there leaves a queued job unclaimed until something
// else happens to wake it. An offscreen document is an ordinary extension
// page and is not torn down. Same arrangement as the Aura Bridge extension,
// where it has been verified to survive idling.

const SERVER = "http://127.0.0.1:8790";
// Custom header on every call, plus the secret token (see server-auth.js). A
// webpage cannot send either cross-origin without a CORS preflight, and the
// server never approves one for a web origin, so no site you happen to have
// open can claim or answer these jobs.
const HEADERS = { "X-Page-Bender-Agent": "1" };
let running = false;
// Longer than any single drive or capture should take (a settle caps at 15s,
// a page load at 20s), shorter than the server's own wait.
const SW_JOB_CEILING_MS = 100000;
// Every call to the server has a deadline. The poll is held open by the
// server for up to 20s, so 35s means the server is gone or stuck. Without a
// deadline a call that never settled (the server stopped or was replaced
// mid-request) kept this loop waiting forever, and the once-a-minute kick from
// the service worker was ignored because the loop counted as running.
const POLL_DEADLINE_MS = 35000;
const RESULT_DEADLINE_MS = 15000;
function serverFetch(url, init, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  return pbServerFetch(url, { ...init, signal: ctl.signal }).finally(() => clearTimeout(timer));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// An offscreen document gets only part of chrome.runtime, and calling
// getManifest() inside the poll once threw on every attempt, which the loop
// read as "server unreachable" and retried forever: the worker never polled.
// Read the packaged manifest.json instead, once, and never let this stop
// polling.
let versionPromise = null;
function extensionVersion() {
  if (!versionPromise) {
    versionPromise = fetch(chrome.runtime.getURL("manifest.json"))
      .then((r) => r.json())
      .then((m) => String(m.version || "unknown"))
      .catch(() => "unknown");
  }
  return versionPromise;
}

// ---------- authenticated reads ----------
// Reads URLs with the user's own browser login, for data an agent needs but
// cannot reach from the shell (internal hosts authenticate with HttpOnly
// session cookies). Runs here, not in the service worker: an offscreen
// document's fetch carries the session cookie, verified by the separate Aura
// Bridge extension this mirrors. It is independent of Aura Bridge, which
// keeps working on its own.
//
// Read only: GET, https, no custom headers, and redirects are never followed
// (a redirect could carry the user's sign-in to another host). Only the team's
// non-prod hosts, by the rule in server-auth.js; the server checks it first
// and this is the second check.
const FETCH_TIMEOUT_MS = 30000; // per URL, so one stalled request cannot strand a batch
const FETCH_GAP_MS = 80; // between URLs in a batch, to be polite to the host

// Never throws and never hangs: one bad URL in a batch must not lose the rest.
async function fetchOne(url) {
  if (!pbHostAllowed(url)) return { url, ok: false, error: `blocked by the extension's host check (${PB_HOST_RULE})` };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url, { method: "GET", credentials: "include", redirect: "manual", signal: ctl.signal });
    // "manual" hands back an opaque response for a redirect: report it, do not follow it.
    if (r.type === "opaqueredirect") return { url, ok: false, status: 0, redirected: true, error: "the host redirected; redirects are not followed" };
    const body = await r.text();
    return { url, ok: r.ok, status: r.status, contentType: r.headers.get("content-type"), body, ...(r.ok ? {} : { error: `HTTP ${r.status}` }) };
  } catch (err) {
    const why = err && err.name === "AbortError"
      ? `timed out after ${FETCH_TIMEOUT_MS / 1000}s (VPN down, or the host is not answering)`
      : `fetch failed: ${err.message}`;
    return { url, ok: false, error: why };
  } finally {
    clearTimeout(timer);
  }
}

async function runFetchJob(job) {
  const results = [];
  const urls = job.urls || [];
  for (let i = 0; i < urls.length; i++) {
    results.push(await fetchOne(urls[i]));
    if (i < urls.length - 1) await sleep(FETCH_GAP_MS);
  }
  return { ok: true, results };
}

async function runJob(job) {
  let result;
  try {
    // The service worker is given a hard ceiling. Without one, a single job
    // that never answered left this loop waiting forever, so the worker
    // stopped polling and every later request timed out too.
    result = job.kind === "fetch"
      ? await runFetchJob(job)
      : await Promise.race([
        chrome.runtime.sendMessage({ type: "PM_AGENT_JOB", job }),
        sleep(SW_JOB_CEILING_MS).then(() => ({ ok: false, error: `service worker gave no answer within ${SW_JOB_CEILING_MS / 1000}s` })),
      ]);
  } catch (err) {
    result = { ok: false, error: `${job.kind === "fetch" ? "fetch job crashed" : "service worker unreachable"}: ${err.message}` };
  }
  await serverFetch(`${SERVER}/agent/result`, {
    method: "POST",
    headers: { ...HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify({ id: job.id, ...(result || { ok: false, error: "empty result from service worker" }) }),
  }, RESULT_DEADLINE_MS);
}

async function loop() {
  if (running) return;
  running = true;
  try {
    for (;;) {
      let res;
      try {
        // The running version rides along, so /agent/health can say which
        // build is actually loaded; "is the reload in effect?" was otherwise
        // a guess.
        res = await serverFetch(`${SERVER}/agent/next`, { headers: { ...HEADERS, "X-Page-Bender-Version": await extensionVersion() } }, POLL_DEADLINE_MS);
      } catch (err) {
        // Server not running (or restarting after an update). Back off and
        // retry rather than exit, so it recovers by itself. Logged, because
        // a bug here once looked exactly like a server that was down.
        console.warn("[Page Bender] agent poll failed:", err && err.message);
        await sleep(5000);
        continue;
      }
      if (res.status === 200) {
        const job = await res.json().catch(() => null);
        if (job && job.id) await runJob(job).catch(() => {});
        continue;
      }
      if (res.status !== 204) await sleep(5000);
    }
  } finally {
    running = false;
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "PM_AGENT_KICK") loop();
});

loop();
