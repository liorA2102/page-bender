#!/usr/bin/env node
// Makes sure the Page Bender server is running, and starts it if not.
//
// The plugin calls this before any Page Bender tool, so nobody has to install
// a background service first. A server that is already up (the launchd one
// from setup.command, or one started earlier) is left alone. Prints one JSON
// line; exit code 0 when the server is up, 2 when it could not be started.
//
//   node server/start.mjs [--data <dir>]
//
// Where the work is kept: --data, else PAGE_BENDER_DATA, else the checkout
// itself when this runs from a git checkout (as it always has), else
// ~/.page-bender (an installed plugin, whose folder an update replaces).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureToken, TOKEN_HEADER, PORT } from "./auth.js";

const HEALTH_URL = `http://127.0.0.1:${PORT}/agent/health`;
const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(SERVER_DIR, "..");

function done(ok, fields) {
  console.log(JSON.stringify({ ok, ...fields }));
  process.exit(ok ? 0 : 2);
}

// "up" is a Page Bender server; "other" is something else holding the port.
// Every server route needs the token, so the probe sends it. A Page Bender
// server that refuses it says so ("service": "page-bender"): it was started
// with a different token and has to be restarted.
const TOKEN = ensureToken();
async function probe() {
  try {
    const res = await fetch(HEALTH_URL, { headers: { [TOKEN_HEADER]: TOKEN, "X-Page-Bender-Agent": "1" }, signal: AbortSignal.timeout(1500) });
    const body = await res.json().catch(() => null);
    if (body && body.service === "page-bender" && !("expectedVersion" in body)) return { state: "wrong-token" };
    return body && "expectedVersion" in body ? { state: "up", health: body } : { state: "other" };
  } catch (err) {
    const code = err?.cause?.code;
    return { state: code === "ECONNREFUSED" ? "down" : "other" };
  }
}

function dataDir() {
  const i = process.argv.indexOf("--data");
  if (i !== -1 && process.argv[i + 1]) return path.resolve(process.argv[i + 1]);
  if (process.env.PAGE_BENDER_DATA) return path.resolve(process.env.PAGE_BENDER_DATA);
  if (fs.existsSync(path.join(REPO_ROOT, ".git"))) return null;
  return path.join(os.homedir(), ".page-bender");
}

const first = await probe();
if (first.state === "up") done(true, { started: false, url: `http://127.0.0.1:${PORT}`, version: first.health.expectedVersion });
if (first.state === "wrong-token") done(false, { error: `A Page Bender server is running with a different token than ${"~/.page-bender/token"}. Quit it (its node process, or the launchd job com.aura.pagemock) and try again.` });
if (first.state === "other") done(false, { error: `Port ${PORT} is taken by something that is not Page Bender. Free it and try again.` });

if (!fs.existsSync(path.join(SERVER_DIR, "node_modules"))) {
  // The Claude Agent SDK is only for agents.js; an install without that file
  // (the plugin) skips it.
  const omit = fs.existsSync(path.join(SERVER_DIR, "agents.js")) ? ["--omit=dev"] : ["--omit=dev", "--omit=optional"];
  const npm = spawnSync("npm", ["install", ...omit, "--no-audit", "--no-fund"], { cwd: SERVER_DIR, encoding: "utf8" });
  if (npm.status !== 0) done(false, { error: "Installing the server's packages failed (npm install).", detail: (npm.stderr || "").slice(-800) });
}

const data = dataDir();
const logDir = process.platform === "darwin"
  ? path.join(os.homedir(), "Library", "Logs", "PageMock")
  : path.join(data || REPO_ROOT, "logs");
fs.mkdirSync(logDir, { recursive: true });
const out = fs.openSync(path.join(logDir, "server.log"), "a");
const err = fs.openSync(path.join(logDir, "server.err.log"), "a");

const env = { ...process.env };
if (data) env.PAGE_BENDER_DATA = data;
const child = spawn(process.execPath, [path.join(SERVER_DIR, "server.js")], {
  cwd: SERVER_DIR,
  env,
  detached: true,
  stdio: ["ignore", out, err],
});
child.unref();

for (let waited = 0; waited < 15000; waited += 500) {
  await new Promise((r) => setTimeout(r, 500));
  const now = await probe();
  if (now.state === "up") done(true, { started: true, pid: child.pid, url: `http://127.0.0.1:${PORT}`, version: now.health.expectedVersion, data: data || REPO_ROOT, logs: logDir });
}
done(false, { error: "The server did not come up within 15 seconds.", logs: logDir });
