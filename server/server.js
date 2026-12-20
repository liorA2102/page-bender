// Page Bender — local companion server.
//
// Model: capture a live page ONCE into a self-contained static HTML file,
// then edit that file directly. The working file on disk IS the state.
//
// This file needs no AI: it captures, stores, serves and exports mocks and
// drives the browser for an agent. Whatever edits the mock is either Claude
// Code (the plugin) or, in a git checkout, Page Bender's own agent in
// agents.js, loaded only when present.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createTwoFilesPatch } from "diff";
import { startQuickLearn, quickLearnState } from "./quick-learn.js";
import { pageHeader, pageOutline, screensIn } from "./outline.js";
import { designSystemParts } from "./ds-parts.js";
import { detectLibraries, pageParts, tokenSummary } from "./page-ds.js";
import { designMdFor } from "./design-md.js";
import { buildHandoffZip, standaloneMock } from "./handoff.js";
import { REPO_ROOT, MOCKS_DIR, DS_ROOT, CONFIG_DIR } from "./paths.js";
import { acceptList, setListFetcher, findEnvironment, rememberChoice, readConfig as readEnvironmentsConfig, refreshList as refreshEnvironmentList, personalSettings, savePersonalSettings } from "./environments.js";

const PORT = 8790;
const HOST = "127.0.0.1";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
fs.mkdirSync(MOCKS_DIR, { recursive: true });

const execFileP = promisify(execFile);
const GITHUB_REPO = "liorA2102/page-bender";
const VERSION_CACHE_TTL_MS = 15 * 60 * 1000;
let versionCache = { checkedAt: 0, currentSha: null, latestSha: null, latestMessage: null, error: null };

const ORIGINAL_FILE = "original.html";
const WORKING_FILE = "working.html";
const SCREENSHOT_FILE = "capture-screenshot.txt";
// The live page's style census, taken at capture (see server/page-ds.js).
const CENSUS_FILE = "census.json";
// CHANGES.md written by Claude Code into the mock's folder (see changesMarkdown).
const CHANGES_FILE = "CHANGES.md";

function cors(res, origin) {
  if (origin && origin.startsWith("chrome-extension://")) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Page-Bender-Agent, X-Page-Bender-Version");
}

function nameify(input) {
  return (input || "page")
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "page";
}

function slugify(input) {
  return `${nameify(input)}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
}

// Downloaded artifacts (HTML export, diff export) get a name built from the
// real captured title + date, not the internal slug's opaque timestamp+hash
// suffix — that suffix exists purely so concurrent captures of the same
// page never collide on disk, but to someone looking at a Downloads folder
// it just reads as noise ("publisher-dashboard-mri4geh5-6974" says nothing
// about which run this was, unlike "publisher-dashboard-2026-07-13").
function friendlyDownloadName(dir, slug) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
    const date = (meta.capturedAt || "").slice(0, 10); // YYYY-MM-DD
    const name = nameify(meta.title || meta.url);
    if (name && date) return `${name}-${date}`;
  } catch {
    // meta.json missing/unreadable (a capture from before it existed, or a
    // read race) — fall back to the slug itself rather than fail the
    // download outright.
  }
  return slug;
}

function readMeta(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
  } catch {
    return {};
  }
}

function writeMetaPatch(dir, patch) {
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ ...readMeta(dir), ...patch }, null, 2), "utf8");
}

// Resolves a slug to a real, contained directory under MOCKS_DIR — refuses
// anything that would escape it (e.g. a slug containing "..").
function resolveProjectDir(slug) {
  if (typeof slug !== "string" || !slug) throw new Error("missing slug");
  const dir = path.resolve(MOCKS_DIR, slug);
  const mocksReal = fs.realpathSync(MOCKS_DIR);
  if (dir !== mocksReal && !dir.startsWith(mocksReal + path.sep)) {
    throw new Error("invalid slug");
  }
  return dir;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

async function handleCapture(req, res) {
  const body = JSON.parse(await readBody(req));
  const { html, title, url, screenshot, fontDiagnostics, census } = body;
  if (!html) return sendJson(res, 400, { error: "missing html" });

  const slug = slugify(title || url);
  const dir = resolveProjectDir(slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ORIGINAL_FILE), html, "utf8");
  fs.writeFileSync(path.join(dir, WORKING_FILE), html, "utf8");
  fs.writeFileSync(
    path.join(dir, "meta.json"),
    JSON.stringify({ title: title || "", url: url || "", capturedAt: new Date().toISOString(), fidelityStarted: false }, null, 2)
  );

  console.log(`[capture] ${slug} (${html.length} bytes) from ${url || "unknown url"}`);
  if (fontDiagnostics) {
    console.log(
      `[capture] fonts: ${fontDiagnostics.embedded} embedded, ${fontDiagnostics.rulesFound} @font-face rule(s) found, ${fontDiagnostics.sheetsSkippedCrossOrigin} stylesheet(s) unreadable (cross-origin)`
    );
    if (fontDiagnostics.images) {
      const im = fontDiagnostics.images;
      console.log(`[capture] images: ${im.embedded} of ${im.found} embedded (${Math.round((im.bytes || 0) / 1024)} KB), ${im.failed} left as links`);
    }
    if (fontDiagnostics.failures && fontDiagnostics.failures.length) {
      console.warn(`[capture] font embed failures: ${JSON.stringify(fontDiagnostics.failures)}`);
    }
  }

  // The fidelity pass no longer runs automatically here — most captures
  // don't need it, and the user was reflexively hitting Stop on it most of
  // the time. Just persist the screenshot (it only lived transiently in the
  // agent's temp-image file before, cleaned up as soon as a pass finished)
  // so the toolbar can offer it as an opt-in action later — see
  // handleFidelityStart, triggered from the mock page's own UI.
  if (screenshot) fs.writeFileSync(path.join(dir, SCREENSHOT_FILE), screenshot, "utf8");
  if (census && census.ok) fs.writeFileSync(path.join(dir, CENSUS_FILE), JSON.stringify(census), "utf8");
  // The fidelity pass runs only when the capture found a real gap: a font the
  // live page rendered but the capture couldn't embed, or a stylesheet it
  // couldn't read. Then it starts by itself, aimed at that gap. Otherwise it
  // never runs and nothing asks (the old one-time banner asked on every
  // capture, and people skipped it by reflex).
  const gaps = [];
  if (fontDiagnostics) {
    for (const f of fontDiagnostics.renderedMissing || []) gaps.push(`the font "${f}" (the live page rendered it; the capture couldn't embed it)`);
    if (fontDiagnostics.sheetsSkippedCrossOrigin > 0) gaps.push(`${fontDiagnostics.sheetsSkippedCrossOrigin} stylesheet(s) the capture couldn't read`);
  }
  if (gaps.length && screenshot) {
    // Without Page Bender's own AI (the plugin), the gaps stay in meta.json
    // for Claude Code to fix before mocking.
    writeMetaPatch(dir, { fidelityStarted: true, fidelityGaps: gaps });
    console.log(`[capture] gaps found${agents ? ", fixing" : ""}: ${gaps.join("; ")}`);
    if (agents) agents.runFidelityPass(dir, slug, screenshot, gaps);
  } else {
    writeMetaPatch(dir, { fidelityStarted: true });
  }

  sendJson(res, 200, { slug, previewUrl: `http://${HOST}:${PORT}/mock/${slug}/${WORKING_FILE}` });
  // While the user looks at the copy, learn the product it came from, so
  // their first prompt already has the design system behind it.
  productForMock(dir).then(startQuickLearnFor).catch((err) => console.warn(`[capture] product lookup failed: ${err.message}`));
}

// ---------- agent capture ----------
// Lets an agent (a Claude session driving Chrome) capture a tab without
// clicking the toolbar icon. The agent POSTs /agent/capture and waits; the
// extension's offscreen worker long-polls /agent/next, runs the capture in
// the named tab, and POSTs /agent/result, which answers the waiting request.
// The capture itself goes through the normal /capture route, so an agent
// capture lands in mocks/<slug>/ exactly like a manual one.
//
// All three routes require the X-Page-Bender-Agent header. A webpage can only
// send a custom header cross-origin after a CORS preflight, and cors() never
// approves a web origin, so a site open in the browser cannot queue captures,
// claim jobs or forge results. curl and the extension are unaffected.
const AGENT_HEADER = "x-page-bender-agent";
const AGENT_POLL_HOLD_MS = 20000;
const AGENT_DEFAULT_TIMEOUT_MS = 120000;
// The worker re-polls within ~20s while alive; allow slack for a restart.
const AGENT_WORKER_STALE_MS = 45000;
const agentQueue = []; // jobs not yet claimed
const agentWaiters = new Map(); // job id -> { finish }
let agentPoll = null; // { res, timer } for the one held /agent/next request
let agentLastPollAt = 0;
let agentExtensionVersion = null; // reported by the offscreen worker on each poll
const agentPollers = new Map(); // "origin vVersion" -> last poll time

function agentHeaderOk(req, res) {
  if (req.headers[AGENT_HEADER] === "1") return true;
  sendJson(res, 403, { error: "missing X-Page-Bender-Agent: 1 header" });
  return false;
}

function dispatchAgentJob() {
  if (!agentPoll || !agentQueue.length) return;
  const { res, timer } = agentPoll;
  agentPoll = null;
  clearTimeout(timer);
  sendJson(res, 200, agentQueue.shift());
}

function handleAgentNext(req, res) {
  if (!agentHeaderOk(req, res)) return;
  agentLastPollAt = Date.now();
  agentExtensionVersion = req.headers["x-page-bender-version"] || agentExtensionVersion;
  // Every distinct poller seen, keyed by extension origin and version. More
  // than one live entry means two installs (another Chrome profile, say) are
  // claiming jobs, so a job can land on one that was never reloaded.
  const pollerKey = `${req.headers.origin || "no-origin"} v${req.headers["x-page-bender-version"] || "?"}`;
  agentPollers.set(pollerKey, Date.now());
  // Only one worker exists, so a newer poll supersedes any held one.
  if (agentPoll) {
    clearTimeout(agentPoll.timer);
    agentPoll.res.writeHead(204);
    agentPoll.res.end();
  }
  const timer = setTimeout(() => {
    if (agentPoll && agentPoll.res === res) agentPoll = null;
    res.writeHead(204);
    res.end();
  }, AGENT_POLL_HOLD_MS);
  agentPoll = { res, timer };
  // res, not req: on Node 16+ a GET request's "close" fires as soon as its
  // (empty) body is read, which would drop the poll immediately.
  res.on("close", () => {
    if (agentPoll && agentPoll.res === res) {
      clearTimeout(timer);
      agentPoll = null;
    }
  });
  dispatchAgentJob();
}

function agentWorkerStale(res) {
  if (Date.now() - agentLastPollAt <= AGENT_WORKER_STALE_MS) return false;
  sendJson(res, 503, {
    ok: false,
    error: "the extension's agent worker is not polling: is Chrome open, and has Page Bender been reloaded in chrome://extensions since it was updated?",
  });
  return true;
}

// Queues a job for the extension and resolves with its result, or with a
// timeout error if none arrives.
function runAgentJob(job, timeoutMs, logLine) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      agentWaiters.delete(job.id);
      const i = agentQueue.indexOf(job);
      if (i >= 0) agentQueue.splice(i, 1);
      resolve({ ok: false, error: `no result after ${timeoutMs}ms`, timedOut: true });
    }, timeoutMs);
    agentWaiters.set(job.id, { finish: (r) => { clearTimeout(timer); agentWaiters.delete(job.id); resolve(r); } });
    agentQueue.push(job);
    console.log(`[agent] queued ${logLine} ${job.id}`);
    dispatchAgentJob();
  });
}

async function handleAgentCapture(req, res) {
  if (!agentHeaderOk(req, res)) return;
  const body = JSON.parse((await readBody(req)) || "{}");
  const { tabId, urlContains, selector, ref, keepAncestors } = body;
  if (tabId == null && !urlContains) return sendJson(res, 400, { ok: false, error: "pass tabId or urlContains" });
  if (agentWorkerStale(res)) return;
  const timeoutMs = Math.min(Number(body.timeoutMs) || AGENT_DEFAULT_TIMEOUT_MS, 300000);
  const job = { id: crypto.randomUUID(), kind: "capture", tabId: tabId ?? null, urlContains: urlContains || null, selector: selector || null, ref: ref ?? null, keepAncestors: keepAncestors !== false };
  const result = await runAgentJob(
    job,
    timeoutMs,
    `capture (${tabId != null ? `tab ${tabId}` : `url ~ ${urlContains}`}${selector ? `, selector ${selector}` : ""}${ref != null ? `, ref ${ref}` : ""})`
  );
  if (result.ok && result.slug) {
    // Local paths, so the agent can read the capture straight off disk.
    const dir = resolveProjectDir(result.slug);
    result.dir = dir;
    result.originalFile = path.join(dir, ORIGINAL_FILE);
    result.workingFile = path.join(dir, WORKING_FILE);
    if (fs.existsSync(path.join(dir, SCREENSHOT_FILE))) result.screenshotFile = path.join(dir, SCREENSHOT_FILE);
  }
  console.log(`[agent] capture ${job.id} ${result.ok ? `done: ${result.slug}` : `failed: ${result.error}`}`);
  sendJson(res, result.ok ? 200 : result.timedOut ? 504 : 502, result);
}

// Driving: open, navigate, click, hover, escape, scroll, back, snapshot,
// close, hosts. The extension enforces the non-prod allowlist and blocks
// every write request from a driven tab (see background.js); this copy of the
// rule is the second lock, so a URL off it never even reaches Chrome.
// Keep it identical to isNonProdHost in background.js: "non-prod" must be one
// whole dot-separated label of the host name, not the last one, over https.
const DRIVE_HOST_RULE = "any https host with a whole .non-prod. label";
const AGENT_SNAPSHOT_DIR = path.join(MOCKS_DIR, "_agent-snapshots");

function driveHostAllowed(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.protocol === "https:" && u.hostname.toLowerCase().split(".").slice(0, -1).includes("non-prod");
  } catch {
    return false;
  }
}

async function handleAgentDrive(req, res) {
  if (!agentHeaderOk(req, res)) return;
  const body = JSON.parse((await readBody(req)) || "{}");
  const { action, tabId, url, ref, dy } = body;
  if (!action) return sendJson(res, 400, { ok: false, error: "missing action" });
  if ((action === "open" || action === "navigate") && !driveHostAllowed(url)) {
    return sendJson(res, 403, { ok: false, error: `refused: ${url} is not a non-prod host (${DRIVE_HOST_RULE})` });
  }
  if (agentWorkerStale(res)) return;
  const timeoutMs = Math.min(Number(body.timeoutMs) || 60000, 300000);
  const job = { id: crypto.randomUUID(), kind: "drive", action, tabId: tabId ?? null, url: url || null, ref: ref ?? null, dy: dy ?? null };
  const result = await runAgentJob(job, timeoutMs, `drive ${action}${tabId != null ? ` tab ${tabId}` : ""}${ref != null ? ` ref ${ref}` : ""}`);
  // The screenshot comes back as a data URL; write it to disk and hand back a
  // path instead, so the agent can look at it and the JSON stays small.
  if (result.screenshot) {
    fs.mkdirSync(AGENT_SNAPSHOT_DIR, { recursive: true });
    const file = path.join(AGENT_SNAPSHOT_DIR, `snap-${Date.now().toString(36)}.png`);
    fs.writeFileSync(file, Buffer.from(result.screenshot.split(",", 2)[1], "base64"));
    result.screenshotFile = file;
    delete result.screenshot;
  }
  console.log(`[agent] drive ${action} ${job.id} ${result.ok ? `ok: ${result.url || ""}` : `failed: ${result.error}`}`);
  sendJson(res, result.ok ? 200 : result.timedOut ? 504 : result.refused ? 409 : 502, result);
}

// Authenticated reads through the user's browser login (see offscreen.js):
// a batch of GET URLs in, one result per URL out, bodies included. Hosts come
// from a local, gitignored file so the public repo never names an internal
// host; the extension holds their fingerprints as its own, second check. Any
// whole "non-prod" host label is allowed too, as for driving.
const FETCH_HOSTS_FILE = path.join(CONFIG_DIR, "fetch-hosts.local.json");
const FETCH_MAX_BATCH = 500;

function readFetchHosts() {
  try {
    return new Set(JSON.parse(fs.readFileSync(FETCH_HOSTS_FILE, "utf8")).map((h) => String(h).toLowerCase()));
  } catch {
    return new Set();
  }
}

function fetchHostAllowed(rawUrl, hosts) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return host.split(".").slice(0, -1).includes("non-prod") || hosts.has(host);
  } catch {
    return false;
  }
}

async function handleAgentFetch(req, res) {
  if (!agentHeaderOk(req, res)) return;
  const body = JSON.parse((await readBody(req)) || "{}");
  const urls = (body.urls || (body.url ? [body.url] : [])).map((u) => String(u).trim()).filter(Boolean);
  if (!urls.length) return sendJson(res, 400, { ok: false, error: "pass url or urls" });
  if (urls.length > FETCH_MAX_BATCH) return sendJson(res, 400, { ok: false, error: `batch too large (${urls.length}), max ${FETCH_MAX_BATCH}` });
  const hosts = readFetchHosts();
  const rejected = urls.filter((u) => !fetchHostAllowed(u, hosts));
  // A batch with one bad URL is refused whole, before anything is fetched.
  if (rejected.length) {
    return sendJson(res, 403, { ok: false, error: "url(s) not on the fetch allowlist (server/fetch-hosts.local.json, or a non-prod host)", rejected: rejected.slice(0, 10), rejectedCount: rejected.length });
  }
  if (agentWorkerStale(res)) return;
  // The browser paces itself between URLs, so the wait scales with the batch.
  const timeoutMs = Math.min(Number(body.timeoutMs) || Math.max(120000, 20000 + 3000 * urls.length), 30 * 60000);
  const job = { id: crypto.randomUUID(), kind: "fetch", urls };
  const result = await runAgentJob(job, timeoutMs, `fetch of ${urls.length} url(s)`);
  const results = result.results || [];
  const failed = results.filter((r) => !r.ok).length;
  console.log(`[agent] fetch ${job.id} ${result.ok ? `${results.length - failed} ok, ${failed} failed` : `failed: ${result.error}`}`);
  sendJson(res, result.ok ? 200 : result.timedOut ? 504 : 502, result);
}

async function handleAgentResult(req, res) {
  if (!agentHeaderOk(req, res)) return;
  const body = JSON.parse((await readBody(req)) || "{}");
  const waiter = agentWaiters.get(body.id);
  if (waiter) {
    const { id, ...result } = body;
    waiter.finish(result);
  }
  sendJson(res, 200, { ok: true, matched: !!waiter });
}

function handleAgentHealth(req, res) {
  const sinceMs = agentLastPollAt ? Date.now() - agentLastPollAt : null;
  sendJson(res, 200, {
    workerPolling: sinceMs != null && sinceMs <= AGENT_WORKER_STALE_MS,
    extensionVersion: agentExtensionVersion,
    pollers: Array.from(agentPollers, ([k, t]) => ({ poller: k, lastPollMsAgo: Date.now() - t })).filter((p) => p.lastPollMsAgo < 120000),
    expectedVersion: (() => { try { return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "extension", "manifest.json"), "utf8")).version; } catch { return null; } })(),
    lastPollMsAgo: sinceMs,
    queued: agentQueue.length,
    inFlight: agentWaiters.size - agentQueue.length,
  });
}


// CHANGES.md: what changed against the captured page, as a readable
// changelog for whoever builds it. Claude Code writes it into the mock's
// folder before export (the plugin); without that, Page Bender's own AI
// summarises the raw diff when it is installed; otherwise the raw diff goes in.
async function changesMarkdown(dir, slug) {
  const original = fs.readFileSync(path.join(dir, ORIGINAL_FILE), "utf8");
  const working = fs.readFileSync(path.join(dir, WORKING_FILE), "utf8");
  if (original === working) return "# No changes\n\nThe mock is identical to the original capture.";
  const written = path.join(dir, CHANGES_FILE);
  if (fs.existsSync(written) && fs.statSync(written).mtimeMs >= fs.statSync(path.join(dir, WORKING_FILE)).mtimeMs) {
    return fs.readFileSync(written, "utf8");
  }
  const rawDiff = createTwoFilesPatch(ORIGINAL_FILE, WORKING_FILE, original, working, "before", "after");
  const t0 = Date.now();
  console.log(`[diff] ${slug} rawDiffBytes=${rawDiff.length}`);
  let markdown = "";
  if (agents) {
    try {
      markdown = await agents.summarizeDiff(rawDiff);
    } catch (err) {
      console.error(`[diff] summarization failed after ${Date.now() - t0}ms:`, err.message);
    }
  }
  // The raw diff wrapped as markdown rather than failing the whole request:
  // still a usable handoff, just unannotated.
  if (!markdown) markdown = `# Changes (raw diff)\n\n\`\`\`diff\n${rawDiff}\n\`\`\``;
  console.log(`[diff] done in ${Date.now() - t0}ms mdBytes=${markdown.length}`);
  return markdown;
}

async function handleDiff(req, res) {
  const body = JSON.parse(await readBody(req));
  const { slug } = body;
  if (!slug) return sendJson(res, 400, { error: "missing slug" });
  const dir = resolveProjectDir(slug);
  if (!fs.existsSync(path.join(dir, ORIGINAL_FILE)) || !fs.existsSync(path.join(dir, WORKING_FILE))) {
    return sendJson(res, 404, { error: "unknown slug" });
  }
  sendJson(res, 200, { markdown: await changesMarkdown(dir, slug), filename: friendlyDownloadName(dir, slug) });
}

// DESIGN.md for this mock's product, on its own (also from the Design panel).
function handleDesignMd(req, res, slug) {
  let dir;
  try { dir = resolveProjectDir(slug); } catch { return notFound(res); }
  let md;
  try { md = designMdFor(dir, { designSystemInfo }); } catch (err) { return sendJson(res, 500, { error: err.message }); }
  res.writeHead(200, {
    "Content-Type": "text/markdown; charset=utf-8",
    "Content-Disposition": `attachment; filename="${friendlyDownloadName(dir, slug)}-DESIGN.md"`,
    "Cache-Control": "no-store",
  });
  res.end(md);
}

// The handoff zip: mock.html (standalone), CHANGES.md, DESIGN.md, README.md.
async function handleExportHandoff(req, res, slug) {
  let dir;
  try { dir = resolveProjectDir(slug); } catch { return notFound(res); }
  if (!fs.existsSync(path.join(dir, WORKING_FILE))) return notFound(res);
  const t0 = Date.now();
  const baseName = friendlyDownloadName(dir, slug);
  const [changesMd, designMd] = await Promise.all([changesMarkdown(dir, slug), Promise.resolve().then(() => designMdFor(dir, { designSystemInfo }))]);
  const { zipPath, tmp, images } = await buildHandoffZip({ dir, meta: readMeta(dir), html: fs.readFileSync(path.join(dir, WORKING_FILE), "utf8"), changesMd, designMd, baseName });
  console.log(`[handoff] ${slug} in ${Date.now() - t0}ms, images ${images.embedded}/${images.found} embedded`);
  res.writeHead(200, {
    "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="${baseName}-handoff.zip"`,
    "Cache-Control": "no-store",
  });
  fs.createReadStream(zipPath).on("close", () => fs.rmSync(tmp, { recursive: true, force: true })).pipe(res);
}

// Client-side changes (a manual text edit, or landing on a past undo/redo
// entry) only ever send the BODY's inner HTML, never the full document —
// splice it back into the existing file rather than trusting the client to
// reconstruct doctype/head correctly, and so an AI-authored <body ...>
// attribute change (rare, but the agent has full file access) survives a
// later manual edit too.
function handleSave(req, res) {
  return readBody(req).then((raw) => {
    const { slug, bodyHtml } = JSON.parse(raw);
    if (!slug || typeof bodyHtml !== "string") return sendJson(res, 400, { error: "missing slug or bodyHtml" });
    console.log(`[save] ${slug} bodyBytes=${bodyHtml.length}`);
    const dir = resolveProjectDir(slug);
    const filePath = path.join(dir, WORKING_FILE);
    if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: "unknown slug" });
    const current = fs.readFileSync(filePath, "utf8");
    const match = current.match(/<body([^>]*)>[\s\S]*<\/body>/i);
    if (!match) return sendJson(res, 500, { error: "working.html has no <body> to replace" });
    // Trim trailing whitespace at the end of body — the browser's own
    // innerHTML serialization otherwise accumulates a growing run of blank
    // lines across repeated save round-trips (each save re-serializes
    // whatever trailing whitespace text node was already there, then adds
    // its own).
    const updated = current.slice(0, match.index) + `<body${match[1]}>${bodyHtml.replace(/\s+$/, "")}</body>` + current.slice(match.index + match[0].length);
    fs.writeFileSync(filePath, updated, "utf8");
    sendJson(res, 200, { ok: true });
  });
}


// Serves the RAW working.html (no toolbar injection — that only happens in
// serveStatic, at HTTP-serve time, never on disk) as a forced download, for
// the toolbar's "HTML Export" option — a plain copy of the prototype file
// itself, as opposed to "Diff Export"'s summarized changelog.
// The mock on its own: one standalone file (images embedded, first screen
// showing).
async function handleExportHtml(req, res, slug) {
  if (!slug) return notFound(res);
  let dir;
  try {
    dir = resolveProjectDir(slug);
  } catch {
    return notFound(res);
  }
  let data;
  try { data = fs.readFileSync(path.join(dir, WORKING_FILE), "utf8"); } catch { return notFound(res); }
  const { html } = await standaloneMock(data);
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Disposition": `attachment; filename="${friendlyDownloadName(dir, slug)}.html"`,
    // The export URL is otherwise byte-identical every time with no
    // freshness hints, leaving a repeat download eligible to come from cache
    // and hand back a version older than the file on disk.
    "Cache-Control": "no-store, must-revalidate",
  });
  res.end(html);
}

const MIME = { ".html": "text/html; charset=utf-8", ".json": "application/json", ".js": "text/javascript; charset=utf-8", ".woff2": "font/woff2" };

// The toolbar is injected into the HTTP response only — never written to
// working.html on disk — so the file that gets diffed for handoff always
// stays exactly what the capture + the agent's own edits produced.
function injectToolbar(html, slug) {
  // Both tags remain DOM nodes inside <body> once parsed (HTML parsing rules
  // fold anything after </body>/</html> back into body too, so there's no
  // "outside body" injection point) — self-remove instead, so by the time
  // mock-toolbar.js reads document.body.innerHTML for its own history
  // snapshots/saves, neither of these tags is still there to be captured.
  const pending = agents ? agents.pending(slug) : false;
  let dir = null;
  try {
    dir = resolveProjectDir(slug);
  } catch {
    // unresolvable slug — fidelity flags below just fall back to "unavailable"
  }
  const hasScreenshot = Boolean(dir && fs.existsSync(path.join(dir, SCREENSHOT_FILE)));
  const fidelityStarted = dir ? Boolean(readMeta(dir).fidelityStarted) : true;
  const showFidelityBanner = hasScreenshot && !fidelityStarted && !pending;
  const script = `<script>window.__PM_SLUG=${JSON.stringify(slug)};window.__PM_AGENT_PENDING=${JSON.stringify(pending)};window.__PM_FIDELITY_SHOW_BANNER=${JSON.stringify(showFidelityBanner)};document.currentScript.remove();</script>\n<script src="/mock-toolbar.js"></script>\n`;
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${script}</body>`);
  return html + script;
}

// The plugin's view of a mock: no editor bar, reloads itself on each edit
// (see public/mock-live.js). Claude Code edits the file; the user watches.
function mockVersion(dir) {
  try { return String(Math.round(fs.statSync(path.join(dir, WORKING_FILE)).mtimeMs)); } catch { return null; }
}

function injectLive(html, slug, dir) {
  const script = `<script>window.__PM_SLUG=${JSON.stringify(slug)};window.__PM_VERSION=${JSON.stringify(mockVersion(dir))};document.currentScript.remove();</script>\n<script src="/mock-live.js"></script>\n`;
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${script}</body>`);
  return html + script;
}

function serveStatic(req, res, urlPath, live = false) {
  // urlPath is everything after "/mock/", e.g. "some-slug/working.html"
  const parts = urlPath.split("/").filter(Boolean);
  if (parts.length < 2) return notFound(res);
  const [slug, ...rest] = parts;
  let dir;
  try {
    dir = resolveProjectDir(slug);
  } catch {
    return notFound(res);
  }
  const filePath = path.resolve(dir, rest.join("/"));
  const dirReal = fs.existsSync(dir) ? fs.realpathSync(dir) : dir;
  if (filePath !== dirReal && !filePath.startsWith(dirReal + path.sep)) return notFound(res);
  const relName = rest.join("/");
  fs.readFile(filePath, "utf8", (err, data) => {
    if (err) return notFound(res);
    if (relName === WORKING_FILE) data = live ? injectLive(data, slug, dir) : injectToolbar(data, slug);
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream", ...(live ? { "Cache-Control": "no-store" } : {}) });
    res.end(data);
  });
}

function servePublic(req, res, relPath) {
  const filePath = path.resolve(PUBLIC_DIR, relPath);
  const publicReal = fs.realpathSync(PUBLIC_DIR);
  if (filePath !== publicReal && !filePath.startsWith(publicReal + path.sep)) return notFound(res);
  fs.readFile(filePath, (err, data) => {
    if (err) return notFound(res);
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
    res.end(data);
  });
}

function notFound(res) {
  res.writeHead(404);
  res.end("not found");
}

// Finding a running one-click copy of the product (see environments.js).
// The signed-in check is one authenticated read through the extension; with
// no worker polling it comes back unknown, with that reason, rather than
// failing the lookup.
async function fetchThroughBrowser(url) {
  if (Date.now() - agentLastPollAt > AGENT_WORKER_STALE_MS) return { workerDown: true };
  const result = await runAgentJob({ id: crypto.randomUUID(), kind: "fetch", urls: [url] }, 30000, "fetch (signed-in check)");
  return result.ok && result.results ? result.results[0] : null;
}

async function handleEnvironments(req, res, params) {
  const result = await findEnvironment({
    productKey: params.get("product"),
    pageUrl: params.get("url"),
    force: params.get("refresh") === "1",
    fetchThroughBrowser,
  });
  sendJson(res, result.ok ? 200 : 400, result);
}

async function handleEnvironmentChoose(req, res) {
  if (!agentHeaderOk(req, res)) return;
  const { product, env } = JSON.parse((await readBody(req)) || "{}");
  if (!product || !env) return sendJson(res, 400, { ok: false, error: "pass product and env" });
  rememberChoice(product, env);
  sendJson(res, 200, { ok: true });
}

// ---------- design systems ----------
// Every capture of a product Page Bender knows (see environments.js) gets
// that product's design system behind it: a quick learn starts in the
// background as soon as the page is captured, and the editor's agent builds
// with it (designSystemPrompt). "Generate design system" in the editor runs
// the mocker skill's job A as a hosted agent run for the full one.
//
// Folders live in design-systems/<product>/<YYYY-MM-DD>[-quick]/ (gitignored,
// local only). A full one has a catalog.html; a quick learn does not.
const DS_FRESH_DAYS = 30;
const QUESTION_FILE = "question.json";

function designSystemInfo(product) {
  const out = { full: null, quick: null };
  if (!/^[a-z0-9-]+$/i.test(product || "")) return out;
  const base = path.join(DS_ROOT, product);
  let names = [];
  try {
    names = fs.readdirSync(base).filter((n) => /^\d{4}-\d{2}-\d{2}(-quick)?$/.test(n)).sort().reverse();
  } catch {
    return out;
  }
  for (const name of names) {
    const dir = path.join(base, name);
    const date = name.slice(0, 10);
    const ageDays = Math.floor((Date.now() - Date.parse(date)) / 86400000);
    if (ageDays > DS_FRESH_DAYS) continue;
    let index = { components: [], pages: [] };
    try { index = JSON.parse(fs.readFileSync(path.join(dir, "raw", "index.json"), "utf8")); } catch {}
    const info = { dir, date, ageDays, components: (index.components || []).length, pages: (index.pages || []).length };
    if (!name.endsWith("-quick") && !out.full && fs.existsSync(path.join(dir, "catalog.html"))) {
      out.full = { ...info, url: `http://${HOST}:${PORT}/ds/${product}/${name}/catalog.html` };
    } else if (name.endsWith("-quick") && !out.quick && fs.existsSync(path.join(dir, "README.md"))) {
      out.quick = { ...info, url: index.pages && index.pages[0] ? `http://${HOST}:${PORT}/ds/${product}/${name}/${index.pages[0].file}` : null };
    }
  }
  return out;
}

function selfCall(route, body) {
  return fetch(`http://${HOST}:${PORT}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Page-Bender-Agent": "1" },
    body: JSON.stringify(body),
  }).then(async (r) => {
    const data = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
    if (!data.ok) throw new Error(data.error || `${route} failed`);
    return data;
  });
}

// Which product a mock belongs to, and the running copy to learn it from.
// Remembered in meta.json; the copy is looked up again when it is needed,
// since copies come and go daily.
async function productForMock(dir) {
  const meta = readMeta(dir);
  if (meta.product === null) return null; // looked up before: not a known product
  const env = await findEnvironment({ productKey: meta.product, pageUrl: meta.url, fetchThroughBrowser });
  if (!env.ok) {
    if (!meta.product) writeMetaPatch(dir, { product: null });
    return null;
  }
  if (!meta.product) writeMetaPatch(dir, { product: env.product, productLabel: env.label });
  return { product: env.product, label: env.label, pick: env.pick, serviceStatus: env.service?.status || null };
}

function startQuickLearnFor(found) {
  if (!found || !found.pick || found.pick.signedIn !== true) return;
  const info = designSystemInfo(found.product);
  if (info.full || (info.quick && info.quick.ageDays === 0)) return;
  startQuickLearn({
    product: found.product,
    host: found.pick.host,
    pageUrl: null,
    repoRoot: REPO_ROOT,
    dsRoot: DS_ROOT,
    mocksDir: MOCKS_DIR,
    call: selfCall,
    workerReady: () => Date.now() - agentLastPollAt < AGENT_WORKER_STALE_MS,
  });
}

// What the editor shows about this mock's design system, starting the quick
// learn when it can (right after a capture, or once the user has signed in
// to the copy).
async function handleDesignSystemEnsure(req, res) {
  const { slug } = JSON.parse((await readBody(req)) || "{}");
  const dir = resolveProjectDir(slug);
  const found = await productForMock(dir);
  // With no design system to use, the agent builds from the page itself:
  // say so, and which library the page is built on.
  const fromPage = () => {
    try {
      return { libraries: detectLibraries(fs.readFileSync(path.join(dir, WORKING_FILE), "utf8")).map((l) => l.name) };
    } catch {
      return { libraries: [] };
    }
  };
  if (!found) return sendJson(res, 200, { ok: true, product: null, page: fromPage() });
  startQuickLearnFor(found);
  const info = designSystemInfo(found.product);
  const learning = quickLearnState(found.product);
  sendJson(res, 200, {
    ok: true,
    product: found.product,
    label: found.label,
    full: info.full && { date: info.full.date, components: info.full.components, url: info.full.url },
    quick: info.quick && { date: info.quick.date, pages: info.quick.pages, url: info.quick.url },
    learning: learning && learning.status === "running" ? { done: learning.done, total: learning.total } : null,
    learnError: learning && learning.status === "failed" ? learning.error : null,
    // A copy to learn from, or what is missing: none running, or not signed in.
    copy: !found.pick ? "none" : found.pick.signedIn === false ? "sign-in" : "ok",
    signInUrl: found.pick && found.pick.signedIn === false ? `https://${found.pick.host}/` : null,
    serviceExpired: found.serviceStatus === "auth-expired",
    page: info.full || info.quick ? null : fromPage(),
    generating: agents ? agents.generatingFor(found.product) : null,
  });
}


// The editor's agent builds with the product's design system, and may add
// whole screens inside the product's own shell. Empty when the mock is not a
// known product or no design system exists yet.
function designSystemPrompt(dir, slug) {
  const meta = readMeta(dir);
  const info = meta.product ? designSystemInfo(meta.product) : { full: null, quick: null };
  const ds = info.full || info.quick;
  if (!ds) return pageDesignPrompt(dir);
  const label = meta.productLabel || meta.product;
  const what = info.full
    ? `a full design system at ${ds.dir}: tokens.json and tokens.css (measured values), components/index.md and components/*.html (real component captures with their class names), shell.html, and README.md (which names the visual families; keep each screen to one).`
    : `a quick design system at ${ds.dir}: full-page captures in pages/*.html and each page's style census in raw/styles-<page>.json (no tokens.json yet: the most-used value in a group is the system value).`;
  // The small summary files go in whole, so the agent doesn't spend its
  // turns finding them (a first real run spent about 45 shell calls
  // exploring, 4 Oct 2026). Component captures stay on disk: open one only
  // to reuse its markup.
  const readSmall = (f, max = 16000) => {
    try {
      const t = fs.readFileSync(path.join(ds.dir, f), "utf8");
      return t.length <= max ? t : null;
    } catch {
      return null;
    }
  };
  let index = { components: [], pages: [] };
  try { index = JSON.parse(fs.readFileSync(path.join(ds.dir, "raw", "index.json"), "utf8")); } catch {}
  const summary = [
    readSmall("README.md") && `--- README.md ---\n${readSmall("README.md")}`,
    readSmall("tokens.css") && `--- tokens.css ---\n${readSmall("tokens.css")}`,
    ...partsFor(ds.dir, index.components, dir),
    index.pages.length && `--- page captures (file, family) ---\n${index.pages.map((pg) => `${pg.file} | ${pg.family || "-"} | ${pg.page}`).join("\n")}`,
  ].filter(Boolean).join("\n\n");
  return `

THIS PRODUCT'S DESIGN SYSTEM: this page is a capture of ${label}, and Page Bender holds ${what}
When you add or change UI, take colours, type, radii and spacing from it, and reuse real markup and
class names. The design system's parts are below as ready-to-copy markup from anywhere in the
product, each wrapped in the ancestors its rules are scoped to (keep those wrappers). Their CSS is
added for you (see NEW SCREENS). Copy from the parts instead of searching. Build each new screen
from one family where you can, and prefer the richest part of a kind (a table that already shows
status pills over a plain one).

WORK FAST: the user is waiting. The outline and the parts answer most "where" and "what does it
look like" questions, so search only for what they don't. Write the new markup in as few edits as
you can. Afterwards run at most one combined check that the change landed; don't count rows,
re-read what you wrote, or verify styling by grepping. Never invent a
style the product doesn't have. A component the request needs that exists in neither is designed
in the product's language from the closest real one. Read only the files you need; they are large.

NEW SCREENS: a request may need screens this page doesn't have. They live inside this product's
shell (its navigation and header stay). Make one in exactly two steps:
1. Write the whole screen's markup, in one Write, to ${path.join(dir, "screen-<name>.html")}: compose
   it from the parts below (page header, buttons, table, pills...), copying their markup and
   changing only the text, columns and rows. Keep each part's wrappers and classes as they are.
   For a table, repeat the part's row markup for your rows. Add no <style>: it isn't needed.
2. Place it with one command, which also adds the CSS every part you used needs and wires the
   product's own navigation to it:
   node ${path.join(REPO_ROOT, "agent", "pb-screens.mjs")} screen ${path.join(dir, WORKING_FILE)} ${ds.dir} "<Name>" ${path.join(dir, "screen-<name>.html")} --nav-after "<a top-level nav label, never one inside a collapsed group>"
   (or --nav "<label>" to make an existing nav item open it). The existing page keeps its own
   name, read from its title, and its nav item switches back to it.
That is the whole job for a new screen: no searching, no reading the file back. To change a screen
later, edit its section in place. To use a part on an existing screen, add its CSS first with
   node ${path.join(REPO_ROOT, "agent", "pb-screens.mjs")} css ${path.join(dir, WORKING_FILE)} ${ds.dir} <part name>
Never delete a screen the user didn't ask to remove.

ASKING: for a PRD or a request that spans several screens, first propose the screen list and wait.
When a part has no counterpart in the product and its shape is a real choice (a stepper, an
editor, an allocation control), offer two or three concepts on one board, concepts-<topic>.html in
${dir}, in the product's visual language. To ask, write ${path.join(dir, QUESTION_FILE)} as
{"question": "...", "options": ["...", "..."], "board": "concepts-<topic>.html" or null}
and end your turn at once with one line. The answer arrives as the next message. Small edits never
need a question.

DESIGN SYSTEM SUMMARY (${ds.dir}):
${summary}`;
}

// Where the page's navigation, header and main content area sit right now,
// from the landmarks the capture marked. Empty for captures made before
// landmarks existed, or for section captures.
function outlinePrompt(dir) {
  let html;
  try { html = fs.readFileSync(path.join(dir, WORKING_FILE), "utf8"); } catch { return ""; }
  const outline = pageOutline(html);
  if (!outline) return "";
  const lines = outline.map((l) => `- ${l.role}: <${l.tag}> at line ${l.line}, character offset ${l.offset}, ${l.length} characters long. Opening tag (unique in the file): ${l.openTag}${l.labels ? `\n  its items: ${l.labels.join(" | ")}` : ""}`);
  const screens = screensIn(html);
  return `

PAGE OUTLINE: the capture marked this page's landmarks with data-pb-landmark (unique in the file),
so start here instead of searching. To read inside one, slice by offset (for example
python3 -c "print(open(FILE).read()[OFFSET:OFFSET+3000])") rather than grepping whole lines.
${lines.join("\n")}${screens.length ? `\nScreens in this mock: ${screens.join(", ")}.` : ""}`;
}

// The design system's parts as ready-to-use markup, each marked with
// whether this page already styles it or needs its CSS added
// (pb-screens.mjs css), so parts from any page of the product can be used.
function partsFor(dsDir, components, dir) {
  let header = null;
  try { header = pageHeader(fs.readFileSync(path.join(dir, WORKING_FILE), "utf8")); } catch {}
  // With this page's own header on offer, other pages' headers are left out:
  // one may lay its actions out differently, and given the choice an agent
  // picked one in two runs of three (4 Oct 2026).
  const parts = designSystemParts(dsDir, components).filter((pt) => !(header && /header/i.test(pt.name)));
  return [
    header && `--- part: this-page-header (THIS page's own header: start every new screen with it, changing only the title and the buttons) ---\n${header}`,
  ].filter(Boolean).concat(parts.map((pt) => pt.markup
    ? `--- part: ${pt.name} (${pt.family || "-"} family, from ${pt.page || "?"}) ---\n${pt.markup}`
    : `--- part: ${pt.name} (from ${pt.page || "?"}): too large to list (${pt.size} characters); open ${path.join(dsDir, pt.file)} only if you need it ---`));
}

// The page's design language, for the editor's "Design" panel: what it is
// built with and what it measures, read from the capture alone, so it works
// on any page. Marks the panel as shown the first time it is asked for, so
// it opens by itself once per capture.
function handlePageDesign(req, res, params) {
  const slug = params.get("slug");
  let dir;
  try { dir = resolveProjectDir(slug); } catch { return sendJson(res, 400, { ok: false, error: "bad slug" }); }
  let html = "";
  try { html = fs.readFileSync(path.join(dir, ORIGINAL_FILE), "utf8"); } catch { return sendJson(res, 404, { ok: false, error: "unknown mock" }); }
  let census = null;
  try { census = JSON.parse(fs.readFileSync(path.join(dir, CENSUS_FILE), "utf8")); } catch {}
  const meta = readMeta(dir);
  const firstTime = !meta.designShown;
  if (firstTime && params.get("mark") === "1") writeMetaPatch(dir, { designShown: true });
  const top = (arr, n) => (arr || []).slice(0, n).map((x) => ({ value: x.value, count: x.count }));
  sendJson(res, 200, {
    ok: true,
    firstTime,
    libraries: detectLibraries(html),
    parts: pageParts(html).map((p) => p.kind),
    measured: !!census,
    body: census && census.body,
    textColors: census ? top(census.textColors, 8) : [],
    backgrounds: census ? top(census.backgrounds, 8) : [],
    borders: census ? top(census.borders, 4) : [],
    fontFamilies: census ? top(census.fontFamilies, 3) : [],
    typeScale: census ? top(census.typeScale, 7) : [],
    radii: census ? top(census.radii, 6) : [],
    shadows: census ? top(census.shadows, 3) : [],
    variables: census && census.rootCustomProperties ? Object.keys(census.rootCustomProperties).length : 0,
    elementsCounted: census ? census.elementsCounted : 0,
  });
}

// No design system for this product (unknown to Page Bender, or no running
// copy to learn from): the agent builds from the captured page itself, its
// own parts, its measured values, and the component library it is built on.
function pageDesignPrompt(dir) {
  let html = "";
  try { html = fs.readFileSync(path.join(dir, WORKING_FILE), "utf8"); } catch { return ""; }
  let census = null;
  try { census = JSON.parse(fs.readFileSync(path.join(dir, CENSUS_FILE), "utf8")); } catch {}
  const libs = detectLibraries(html);
  const parts = pageParts(html);
  const tokens = tokenSummary(census);
  const header = pageHeader(html);
  if (!libs.length && !parts.length && !tokens && !header) return "";
  const lib = libs.length ? libs.map((l) => l.name).join(", ") : "no recognisable component library (hand-written CSS)";
  const component = libs.find((l) => !l.styling);
  return `

THIS PAGE'S DESIGN LANGUAGE: Page Bender has no design system for this product, so build from the
page itself. It is built with ${lib} (detected from its class names). Its own parts below are
already styled here: copy them as they are, changing only text. For a component the page doesn't
have, build it the way ${component ? component.name : "the page's own markup"} builds it (its markup structure, class
naming and states${component ? `, from your knowledge of ${component.name}` : ""}), and style it with a <style> block that uses only the
measured values below: never a colour, font, size or radius the page doesn't use.

WORK FAST: the user is waiting. The outline, the parts and the values answer most questions, so
search only for what they don't. Write new markup in as few edits as you can, then run at most one
combined check; don't count rows, re-read what you wrote, or verify styling by grepping.

NEW SCREENS: a request may need screens this page doesn't have. They live inside the page's shell
(its navigation and header stay). Write the whole screen's markup, in one Write, to
${path.join(dir, "screen-<name>.html")} (start it with this page's header, and put the <style> block
for anything you build at its top), then place it with one command:
   node ${path.join(REPO_ROOT, "agent", "pb-screens.mjs")} screen ${path.join(dir, WORKING_FILE)} - "<Name>" ${path.join(dir, "screen-<name>.html")} --nav-after "<a top-level nav label>"
(or --nav "<label>" to make an existing nav item open it). Never delete a screen the user didn't
ask to remove.

ASKING: for a PRD or a request that spans several screens, first propose the screen list and wait,
by writing ${path.join(dir, QUESTION_FILE)} as {"question": "...", "options": ["..."], "board": null}
and ending your turn with one line. Small edits never need a question.

MEASURED ON THE LIVE PAGE:
${tokens || "(no census for this capture: read the values from the page's own CSS)"}

THIS PAGE'S PARTS:
${[header && `--- this-page-header ---\n${header}`, ...parts.map((p) => `--- ${p.kind} ---\n${p.markup}`)].filter(Boolean).join("\n\n")}`;
}


// ---------- for Claude Code (the plugin's tools) ----------

// Every capture, newest first, so Claude can offer to reuse one rather than
// capture the same page again. ?q= matches the title or URL.
function handleMocksList(req, res, params) {
  const q = (params.get("q") || "").toLowerCase();
  const mocks = [];
  for (const slug of fs.readdirSync(MOCKS_DIR)) {
    if (slug.startsWith("_") || slug.startsWith(".")) continue;
    const dir = path.join(MOCKS_DIR, slug);
    const working = path.join(dir, WORKING_FILE);
    if (!fs.existsSync(working)) continue;
    const meta = readMeta(dir);
    if (meta.kind === "design-system" || meta.kind === "learn") continue;
    if (String(meta.url || "").startsWith(`http://${HOST}`)) continue; // Page Bender's own pages
    if (q && !`${meta.title || ""} ${meta.url || ""}`.toLowerCase().includes(q)) continue;
    let edited = false;
    try { edited = fs.statSync(working).size !== fs.statSync(path.join(dir, ORIGINAL_FILE)).size || fs.readFileSync(working, "utf8") !== fs.readFileSync(path.join(dir, ORIGINAL_FILE), "utf8"); } catch {}
    mocks.push({
      slug,
      title: meta.title || "",
      url: meta.url || "",
      capturedAt: meta.capturedAt || null,
      edited,
      gaps: meta.fidelityGaps || [],
      link: `http://${HOST}:${PORT}/mock/${slug}/${WORKING_FILE}?view=live`,
    });
  }
  mocks.sort((a, b) => String(b.capturedAt).localeCompare(String(a.capturedAt)));
  sendJson(res, 200, { ok: true, mocks });
}

// The capture screenshot is stored as a data URL in a text file, which
// Claude Code can't look at. Decode it once to a PNG next to it.
function screenshotImage(dir) {
  const png = path.join(dir, "capture-screenshot.png");
  if (fs.existsSync(png)) return png;
  try {
    const m = /^data:image\/(?:png|jpeg);base64,(.+)$/s.exec(fs.readFileSync(path.join(dir, SCREENSHOT_FILE), "utf8").trim());
    if (!m) return null;
    fs.writeFileSync(png, Buffer.from(m[1], "base64"));
    return png;
  } catch {
    return null;
  }
}

// What Claude Code needs to edit one mock well: where the file is, what the
// capture missed, and the same design context the in-page editor's agent
// gets (the product's design system or the page's own, and the outline).
async function handleMockContext(req, res, slug) {
  let dir;
  try { dir = resolveProjectDir(slug); } catch { return sendJson(res, 400, { ok: false, error: "missing or invalid slug" }); }
  if (!fs.existsSync(path.join(dir, WORKING_FILE))) return sendJson(res, 404, { ok: false, error: "unknown slug" });
  // The editor bar starts learning the product's design system when a mock
  // opens; without the bar, this does. Learning runs in the background
  // (about a minute): until it is done, the design below is the page's own.
  let learning = null;
  try {
    const known = readMeta(dir).product;
    const info = known ? designSystemInfo(known) : null;
    const current = info && (info.full || (info.quick && info.quick.ageDays === 0));
    // Finding a copy probes every running one: skip it when there is nothing to learn.
    const found = current ? { product: known } : await productForMock(dir);
    if (!current) startQuickLearnFor(found);
    const state = found && quickLearnState(found.product);
    if (state && state.status === "running") learning = { done: state.done, total: state.total, note: "Learning the product's design system: call mock_context again in a minute for it." };
  } catch {}
  const meta = readMeta(dir);
  // The in-page agent asks through a question file; Claude Code just asks.
  const design = `${designSystemPrompt(dir, slug)}${outlinePrompt(dir)}`.replace(/\nASKING:[\s\S]*?(?:\n\n|$)/g, "\n\n");
  sendJson(res, 200, {
    ok: true,
    slug,
    title: meta.title || "",
    url: meta.url || "",
    capturedAt: meta.capturedAt || null,
    workingFile: path.join(dir, WORKING_FILE),
    originalFile: path.join(dir, ORIGINAL_FILE),
    screenshotFile: screenshotImage(dir),
    changesFile: path.join(dir, CHANGES_FILE),
    gaps: meta.fidelityGaps || [],
    link: `http://${HOST}:${PORT}/mock/${slug}/${WORKING_FILE}?view=live`,
    learning,
    design: design.trim(),
  });
}

// Design-system files for the editor's link, served to this machine only.
function serveDesignSystem(req, res, rel) {
  const filePath = path.resolve(DS_ROOT, rel);
  if (!fs.existsSync(DS_ROOT) || !filePath.startsWith(fs.realpathSync(DS_ROOT) + path.sep)) return notFound(res);
  fs.readFile(filePath, (err, data) => {
    if (err) return notFound(res);
    const type = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json", ".woff2": "font/woff2", ".js": "text/javascript" }[path.extname(filePath)];
    res.writeHead(200, { "Content-Type": type || "application/octet-stream" });
    res.end(data);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

async function refreshVersionCache() {
  try {
    const [{ stdout }, ghRes] = await Promise.all([
      execFileP("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT }),
      fetch(`https://api.github.com/repos/${GITHUB_REPO}/commits/main`, {
        headers: { "User-Agent": "page-bender-update-check", Accept: "application/vnd.github+json" },
      }).then((r) => {
        if (!r.ok) throw new Error(`GitHub API returned ${r.status}`);
        return r.json();
      }),
    ]);
    versionCache = {
      checkedAt: Date.now(),
      currentSha: stdout.trim(),
      latestSha: ghRes.sha,
      latestMessage: (ghRes.commit && ghRes.commit.message || "").split("\n")[0] || null,
      error: null,
    };
  } catch (err) {
    // Keep whatever sha values we last had (e.g. offline, GitHub rate limit)
    // rather than blanking them out — a stale "update available" is a
    // harmless false-stay-quiet, but losing the last known state entirely
    // would flip an already-flagged update back to "unknown" on every blip.
    versionCache = { ...versionCache, checkedAt: Date.now(), error: err.message };
  }
  return versionCache;
}

async function handleVersionCheck(req, res) {
  if (Date.now() - versionCache.checkedAt > VERSION_CACHE_TTL_MS) await refreshVersionCache();
  const { currentSha, latestSha, latestMessage, error } = versionCache;
  sendJson(res, 200, {
    ok: !error,
    error: error || undefined,
    currentSha,
    latestSha,
    updateAvailable: Boolean(currentSha && latestSha && currentSha !== latestSha),
    latestMessage,
  });
}

// Pulls the repo in place and, if the update pulled in server dependency
// changes, reinstalls them — then exits. The launchd job (KeepAlive: true)
// relaunches the process immediately, so this IS the "restart" step; there's
// no separate restart command to run. Only exits on a successful pull/install
// — a failed pull (diverged branch, local edits) reports the error and
// leaves the running server untouched instead of killing a working process.
async function handleUpdate(req, res) {
  const lockPath = path.join(REPO_ROOT, "server", "package-lock.json");
  const before = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, "utf8") : null;
  try {
    await execFileP("git", ["pull", "--ff-only"], { cwd: REPO_ROOT });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: `git pull failed: ${err.message}` });
  }
  try {
    const after = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, "utf8") : null;
    if (before !== after) {
      await execFileP("npm", ["install"], { cwd: path.join(REPO_ROOT, "server") });
    }
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: `npm install failed: ${err.message}` });
  }
  versionCache = { checkedAt: 0, currentSha: null, latestSha: null, latestMessage: null, error: null };
  sendJson(res, 200, { ok: true, restarting: true });
  // Give the response above time to actually flush to the socket before the
  // process disappears out from under the connection.
  setTimeout(() => process.exit(0), 300);
}

const server = http.createServer((req, res) => {
  const origin = req.headers.origin;
  cors(res, origin);

  req.on("error", (err) => console.warn("[server] request error:", err.message));
  res.on("error", (err) => console.warn("[server] response error:", err.message));

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "GET" && url.pathname.startsWith("/mock/")) {
    return serveStatic(req, res, url.pathname.slice("/mock/".length), url.searchParams.get("view") === "live");
  }
  if (req.method === "GET" && url.pathname === "/mock-toolbar.js") {
    return servePublic(req, res, "mock-toolbar.js");
  }
  if (req.method === "GET" && url.pathname === "/mock-live.js") {
    return servePublic(req, res, "mock-live.js");
  }
  if (req.method === "GET" && url.pathname === "/mock-version") {
    let dir;
    try { dir = resolveProjectDir(url.searchParams.get("slug")); } catch { return sendJson(res, 400, { ok: false }); }
    res.setHeader("Cache-Control", "no-store");
    return sendJson(res, 200, { ok: true, version: mockVersion(dir) });
  }
  if (req.method === "GET" && url.pathname.startsWith("/fonts/")) {
    return servePublic(req, res, url.pathname.slice(1));
  }
  if (req.method === "POST" && url.pathname === "/capture") {
    return handleCapture(req, res).catch((err) => sendJson(res, 500, { error: err.message }));
  }
  if (req.method === "POST" && url.pathname === "/agent/capture") {
    return handleAgentCapture(req, res).catch((err) => sendJson(res, 500, { ok: false, error: err.message }));
  }
  if (req.method === "POST" && url.pathname === "/agent/drive") {
    return handleAgentDrive(req, res).catch((err) => sendJson(res, 500, { ok: false, error: err.message }));
  }
  if (req.method === "POST" && url.pathname === "/agent/fetch") {
    return handleAgentFetch(req, res).catch((err) => sendJson(res, 500, { ok: false, error: err.message }));
  }
  if (req.method === "GET" && url.pathname === "/agent/next") {
    return handleAgentNext(req, res);
  }
  if (req.method === "POST" && url.pathname === "/agent/result") {
    return handleAgentResult(req, res).catch((err) => sendJson(res, 500, { error: err.message }));
  }
  if (req.method === "GET" && url.pathname === "/agent/health") {
    return handleAgentHealth(req, res);
  }
  if (req.method === "GET" && url.pathname === "/environments") {
    return handleEnvironments(req, res, url.searchParams).catch((err) => sendJson(res, 500, { ok: false, error: err.message }));
  }
  if (req.method === "POST" && url.pathname === "/environments/list") {
    if (!agentHeaderOk(req, res)) return;
    return readBody(req).then((raw) => {
      const r = acceptList(JSON.parse(raw || "null"));
      sendJson(res, r.ok ? 200 : 400, r);
    }).catch((err) => sendJson(res, 400, { ok: false, error: err.message }));
  }
  if (url.pathname === "/settings/personal") {
    if (!agentHeaderOk(req, res)) return;
    if (req.method === "GET") return sendJson(res, 200, { ok: true, ...personalSettings(), productsKnown: Object.keys(readEnvironmentsConfig()?.products || {}) });
    if (req.method === "POST") {
      return readBody(req).then((raw) => sendJson(res, 200, { ok: true, ...savePersonalSettings(JSON.parse(raw || "{}")) }))
        .catch((err) => sendJson(res, 400, { ok: false, error: err.message }));
    }
  }
  if (req.method === "POST" && url.pathname === "/environments/choose") {
    return handleEnvironmentChoose(req, res).catch((err) => sendJson(res, 500, { ok: false, error: err.message }));
  }
  if (req.method === "POST" && url.pathname === "/design-system/ensure") {
    return handleDesignSystemEnsure(req, res).catch((err) => sendJson(res, 500, { ok: false, error: err.message }));
  }
  if (req.method === "POST" && url.pathname === "/design-system/generate") {
    if (!agents) return noAgents(res);
    return agents.handleDesignSystemGenerate(req, res).catch((err) => sendJson(res, 500, { ok: false, error: err.message }));
  }
  if (req.method === "GET" && url.pathname === "/export-handoff") {
    return handleExportHandoff(req, res, url.searchParams.get("slug")).catch((err) => sendJson(res, 500, { error: err.message }));
  }
  if (req.method === "GET" && url.pathname === "/design-md") {
    return handleDesignMd(req, res, url.searchParams.get("slug"));
  }
  if (req.method === "GET" && url.pathname === "/mocks") {
    return handleMocksList(req, res, url.searchParams);
  }
  if (req.method === "GET" && url.pathname === "/mock-context") {
    return handleMockContext(req, res, url.searchParams.get("slug")).catch((err) => sendJson(res, 500, { ok: false, error: err.message }));
  }
  if (req.method === "GET" && url.pathname === "/page-design") {
    return handlePageDesign(req, res, url.searchParams);
  }
  if (req.method === "GET" && url.pathname.startsWith("/ds/")) {
    return serveDesignSystem(req, res, decodeURIComponent(url.pathname.slice(4)));
  }
  if (req.method === "POST" && url.pathname === "/prompt") {
    if (!agents) return noAgents(res);
    return agents.handlePrompt(req, res).catch((err) => sendJson(res, 500, { error: err.message }));
  }
  if (req.method === "POST" && url.pathname === "/diff") {
    return handleDiff(req, res).catch((err) => sendJson(res, 500, { error: err.message }));
  }
  if (req.method === "POST" && url.pathname === "/save") {
    return handleSave(req, res).catch((err) => sendJson(res, 500, { error: err.message }));
  }
  if (req.method === "GET" && url.pathname === "/agent-status") {
    if (!agents) return sendJson(res, 200, { status: "none" });
    return agents.handleAgentStatus(req, res, url.searchParams.get("slug"));
  }
  if (req.method === "POST" && url.pathname === "/agent-cancel") {
    if (!agents) return sendJson(res, 200, { ok: true, status: "none" });
    return agents.handleAgentCancel(req, res).catch((err) => sendJson(res, 500, { error: err.message }));
  }
  if (req.method === "POST" && url.pathname === "/fidelity-start") {
    if (!agents) return noAgents(res);
    return agents.handleFidelityStart(req, res).catch((err) => sendJson(res, 500, { error: err.message }));
  }
  if (req.method === "POST" && url.pathname === "/fidelity-dismiss") {
    if (!agents) return noAgents(res);
    return agents.handleFidelityDismiss(req, res).catch((err) => sendJson(res, 500, { error: err.message }));
  }
  if (req.method === "GET" && url.pathname === "/export-html") {
    return handleExportHtml(req, res, url.searchParams.get("slug")).catch((err) => sendJson(res, 500, { error: err.message }));
  }
  if (req.method === "GET" && url.pathname === "/version-check") {
    return handleVersionCheck(req, res).catch((err) => sendJson(res, 500, { error: err.message }));
  }
  if (req.method === "POST" && url.pathname === "/update") {
    return handleUpdate(req, res).catch((err) => sendJson(res, 500, { error: err.message }));
  }
  return notFound(res);
});

// Page Bender's own AI (agents.js), when this install has it: a git checkout
// does, so the in-page editor bar works; the Claude Code plugin does not,
// since there Claude Code does that work. PAGE_BENDER_AGENTS=off turns it off.
let agents = null;
if (process.env.PAGE_BENDER_AGENTS !== "off") {
  try {
    const { createAgents } = await import("./agents.js");
    agents = createAgents({
      ORIGINAL_FILE, WORKING_FILE, SCREENSHOT_FILE, QUESTION_FILE, REPO_ROOT,
      readBody, readMeta, writeMetaPatch, resolveProjectDir, sendJson, slugify,
      designSystemInfo, designSystemPrompt, outlinePrompt, productForMock,
    });
  } catch (err) {
    if (err.code !== "ERR_MODULE_NOT_FOUND") throw err;
  }
}
if (agents) setListFetcher(agents.fetchEnvironmentList);
console.log(`Page Bender's own AI: ${agents ? "on" : "off (edit from Claude Code)"}`);

function noAgents(res) {
  sendJson(res, 404, { ok: false, error: "This install has no built-in AI: prompt in Claude Code instead." });
}

server.listen(PORT, HOST, () => {
  console.log(`Page Bender server on http://${HOST}:${PORT}`);
  // Warm the environment list so the first "Mock a feature" never waits on it.
  if (readEnvironmentsConfig()) refreshEnvironmentList();
});
