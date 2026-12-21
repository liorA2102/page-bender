// Finding a running one-click copy of a product for the agent to explore.
//
// Page Bender never creates, wakes, extends or deletes an environment: it
// only picks one that is already up. The list comes from the team's one-click
// environment service: Claude Code calls that service's MCP tool and hands
// the result over, or, in a git checkout, Page Bender's own AI does it with a
// short run of the user's Claude Code setup. Either way it reuses the sign-in
// Claude Code already holds and no token lives here.
//
// Everything that names an internal host or service lives outside this
// public repo, in two parts: the product facts (the list tool, each
// product's hosts) ship with the team's marketplace copy of the plugin as
// config/products.json, and each person's own part (who they are, their
// team, used to rank copies) lives in environments.local.json in their data
// folder. A git checkout can keep all of it in environments.local.json
// (gitignored; see environments.example.json).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR, REPO_ROOT } from "./paths.js";
import { hostAllowed } from "./auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(CONFIG_DIR, "environments.local.json");
const SHIPPED_FILE = path.join(REPO_ROOT, "config", "products.json");
const CACHE_FILE = path.join(CONFIG_DIR, "environments.cache.local.json");
const CHOICE_FILE = path.join(CONFIG_DIR, "environments.choice.local.json");

// Stale-while-revalidate: a request older than this returns the cached list
// at once and refreshes behind it, so nobody waits on an agent run.
const LIST_MAX_AGE_MS = 5 * 60 * 1000;
const MIN_TIME_LEFT_MS = 2 * 60 * 60 * 1000;
const ANSWER_TIMEOUT_MS = 6000;

// The shipped product facts, with the person's own settings over them.
export function readConfig() {
  const shipped = readJson(SHIPPED_FILE, null);
  const own = readJson(CONFIG_FILE, null);
  if (!shipped && !own) return null;
  return { ...(shipped || {}), ...(own || {}), products: { ...(shipped?.products || {}), ...(own?.products || {}) } };
}

// Who the person is and their team: copies they or their team own are
// picked first. Kept in their data folder, never shipped.
export function personalSettings() {
  const c = readJson(CONFIG_FILE, {}) || {};
  return { me: c.me || null, team: c.team || null };
}

export function savePersonalSettings({ me, team }) {
  const c = readJson(CONFIG_FILE, {}) || {};
  if (me) c.me = String(me).split("@")[0].trim().toLowerCase();
  if (team) c.team = String(team).trim().toLowerCase();
  writeJson(CONFIG_FILE, c);
  return { me: c.me || null, team: c.team || null };
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
}

// An environment name as the service makes them: lowercase letters, digits and
// dashes. Anything else (a dot, a slash, a colon, a "#") could turn the host
// template into another host, so such an entry is dropped.
const ENV_NAME = /^[a-z][a-z0-9-]{0,62}$/;
const validEnvironments = (list) => list.filter((e) => e && typeof e === "object" && ENV_NAME.test(String(e.environment || "")));

// "cms-{env}.example.com" -> "cms-navy.example.com", and back.
function hostFor(product, env) {
  if (!ENV_NAME.test(String(env || ""))) throw new Error(`not an environment name: ${String(env).slice(0, 60)}`);
  return product.envHost.replace("{env}", env);
}

function envFromHost(product, host) {
  const [before, after] = product.envHost.split("{env}");
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`^${escape(before)}([a-z][a-z0-9-]*)${escape(after)}$`).exec(host.toLowerCase());
  return m ? m[1] : null;
}

// Which product a page belongs to, and whether it is already a one-click copy.
export function identifyPage(config, pageUrl) {
  let host;
  try {
    host = new URL(pageUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  for (const [key, product] of Object.entries(config.products || {})) {
    const env = envFromHost(product, host);
    if (env) return { product: key, env };
    if (product.prodHostPattern && new RegExp(product.prodHostPattern).test(host)) return { product: key, env: null };
  }
  return null;
}

// The service's dates are "YYYYMMDDHHmm" in local time.
function parseServiceDate(s) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(s || ""));
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime() : null;
}

// ---- The environment list, cached ----

let listCache = readJson(CACHE_FILE, { refreshedAt: 0, environments: [], status: "never", error: null });
let refreshing = null;

// Who fetches the list from the environment service. In a git checkout,
// Page Bender's own AI (agents.js) does, through the user's Claude Code
// setup. In the plugin, Claude Code calls the service through the Aura MCP
// gateway itself and posts the result to /environments/list (acceptList).
let listFetcher = null;
export function setListFetcher(fn) {
  listFetcher = fn;
}

// A list Claude Code fetched and handed over: the environment service's raw
// result, an object with an "environments" array, or the array itself.
export function acceptList(payload) {
  const raw = Array.isArray(payload) ? payload : Array.isArray(payload?.environments) ? payload.environments : null;
  if (!raw) return { ok: false, error: "expected the environment service's result, with an environments list" };
  const environments = validEnvironments(raw);
  listCache = { refreshedAt: Date.now(), environments, status: "ok", error: null };
  writeJson(CACHE_FILE, listCache);
  console.log(`[environments] list handed over: ${environments.length} environments`);
  return { ok: true, count: environments.length };
}

export function refreshList() {
  if (refreshing) return refreshing;
  const startedAt = Date.now();
  const listTool = readConfig()?.listTool;
  if (!listTool) return Promise.resolve({ ...listCache, status: "error", error: "no listTool in environments.local.json" });
  if (!listFetcher) {
    // Nothing here can reach the service: Claude Code fetches and hands it over.
    const fresh = listCache.status === "ok" && Date.now() - listCache.refreshedAt < LIST_MAX_AGE_MS;
    return Promise.resolve(fresh ? listCache : { ...listCache, status: "needs-list", error: `call ${listTool} and POST its result to /environments/list` });
  }
  refreshing = listFetcher(listTool)
    .catch((err) => ({ ok: false, authExpired: /sign in|authenticat|oauth/i.test(err.message), error: err.message.slice(0, 300) }))
    .then((r) => {
      // A failed refresh keeps the last good list and says why.
      listCache = r.ok
        ? { refreshedAt: Date.now(), environments: validEnvironments(r.environments || []), status: "ok", error: null }
        : { ...listCache, status: r.authExpired ? "auth-expired" : "error", error: r.error, failedAt: Date.now() };
      writeJson(CACHE_FILE, listCache);
      console.log(`[environments] refresh ${r.ok ? `ok, ${r.environments.length} environments` : `failed: ${r.error}`} in ${Date.now() - startedAt}ms`);
      return listCache;
    })
    .finally(() => { refreshing = null; });
  return refreshing;
}

// Returns the cached list at once, refreshing behind it when stale. Only the
// very first call ever (no list at all) waits for the service.
async function currentList({ force = false } = {}) {
  const stale = Date.now() - listCache.refreshedAt > LIST_MAX_AGE_MS;
  if (!listCache.refreshedAt || force) return refreshList();
  if (stale) refreshList();
  return listCache;
}

// ---- Picking one ----

// Only ever an allowed non-prod copy: a host the template made from a bad
// name, or a template pointing elsewhere, is never contacted.
async function answers(host) {
  if (!hostAllowed(`https://${host}/`)) return false;
  try {
    const r = await fetch(`https://${host}/`, { redirect: "manual", signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS) });
    return r.status < 500;
  } catch {
    return false;
  }
}

function describe(config, product, e) {
  const p = e.parameters || {};
  const owner = String(p.owner || "").split(",")[0].split("@")[0];
  return {
    env: e.environment,
    host: hostFor(product, e.environment),
    owner,
    team: p.team || null,
    baseline: p.baseline || null,
    expiresAt: parseServiceDate(p.expiryDate),
    mine: !!config.me && owner === config.me,
    myTeam: !!config.team && p.team === config.team,
  };
}

function rank(a, b) {
  if (a.mine !== b.mine) return a.mine ? -1 : 1;
  if (a.myTeam !== b.myTeam) return a.myTeam ? -1 : 1;
  return (b.expiresAt || 0) - (a.expiresAt || 0);
}

// Whether the user's browser is signed in to that copy: one authenticated
// read through the extension. The product's auth wall answers 401 (or 403)
// before routing, so those mean signed out and any other real answer means
// past the wall: a missing route answers 404 only once signed in. null means
// no answer at all, with the reason.
// How many other copies to check for an existing sign-in before asking for one.
const SIGN_IN_SCAN = 8;

async function checkSignIn(product, host, fetchThroughBrowser) {
  const r = await fetchThroughBrowser(`https://${host}${product.authProbePath || "/"}`);
  if (!r || r.workerDown) return { signedIn: null, signInCheck: r && r.workerDown ? "worker-down" : "no-answer" };
  // Redirects are not followed, so a redirect here is the copy sending an unsigned visitor to its sign-in.
  if (r.redirected) return { signedIn: false, signInCheck: "redirected" };
  if (r.status === 401 || r.status === 403) return { signedIn: false };
  if (r.status > 0) return { signedIn: true };
  return { signedIn: null, signInCheck: "no-answer" };
}

export async function findEnvironment({ productKey, pageUrl, force, fetchThroughBrowser }) {
  const config = readConfig();
  if (!config) return { ok: false, error: "Finding a copy isn't set up: copy server/environments.example.json to environments.local.json and fill it in." };

  const page = pageUrl ? identifyPage(config, pageUrl) : null;
  const key = productKey || page?.product;
  const product = key && config.products?.[key];
  if (!product) return { ok: false, error: pageUrl ? "This page isn't a product Page Bender knows yet." : "Unknown product." };

  // Already on a copy: use it, no lookup.
  if (page?.env) {
    const host = hostFor(product, page.env);
    return {
      ok: true, product: key, label: product.label, source: "current-page",
      pick: { env: page.env, host, ...(await checkSignIn(product, host, fetchThroughBrowser)) },
      candidates: [],
    };
  }

  const list = await currentList({ force });
  const now = Date.now();
  const described = validEnvironments(list.environments || [])
    .filter((e) => e.status === "ready")
    .filter((e) => !(e.parameters && e.parameters.pool)) // CI pools live one day and clear their data
    .map((e) => describe(config, product, e))
    .filter((c) => !c.expiresAt || c.expiresAt - now > MIN_TIME_LEFT_MS);

  const alive = await Promise.all(described.map(async (c) => ((await answers(c.host)) ? c : null)));
  const candidates = alive.filter(Boolean).sort(rank);

  // The remembered choice wins while it is still usable. Otherwise, and when
  // the user isn't signed in to it, a copy they are already signed in to
  // beats a better-ranked one: sign-ins are per copy, and asking for one is
  // the costliest step.
  const remembered = readJson(CHOICE_FILE, {})[key];
  let pick = candidates.find((c) => c.env === remembered) || candidates[0] || null;
  if (pick) Object.assign(pick, await checkSignIn(product, pick.host, fetchThroughBrowser));
  if (pick && pick.signedIn === false) {
    const others = candidates.filter((c) => c !== pick).slice(0, SIGN_IN_SCAN);
    const checked = await Promise.all(others.map(async (c) => Object.assign(c, await checkSignIn(product, c.host, fetchThroughBrowser))));
    pick = checked.find((c) => c.signedIn === true) || pick;
  }

  return {
    ok: true, product: key, label: product.label, source: "service",
    service: { status: list.status, refreshedAt: list.refreshedAt || null, error: list.error || null },
    pick,
    candidates: candidates.map(({ mine, myTeam, ...c }) => ({ ...c, mine, myTeam })),
  };
}

export function rememberChoice(productKey, env) {
  const choices = readJson(CHOICE_FILE, {});
  choices[productKey] = env;
  writeJson(CHOICE_FILE, choices);
}
