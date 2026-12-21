#!/usr/bin/env node
// Page Bender's tools for Claude Code: an MCP server over stdio, with no
// packages, so the plugin needs nothing installed to start it.
//
// Each tool is a thin call to the local Page Bender server (127.0.0.1:8790),
// which this file starts when it isn't running (server/start.mjs). Nothing
// here runs an AI: Claude Code is the one editing, and these tools give it
// the browser (through the extension), the captures and the exports.
//
// The limits live in the server and the extension, not here: driving only
// the team's non-prod hosts, every write request from a driven tab blocked,
// and every server route behind a secret token.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readToken, TOKEN_HEADER, PORT } from "../server/auth.js";
import { copyExtension } from "../server/extension-copy.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = `http://127.0.0.1:${PORT}`;
// The extension is always loaded from a copy outside the plugin's folder
// (server/extension-copy.mjs): an installed plugin lives in a version-numbered
// folder an update replaces, and the server's token, which the extension
// needs, is never written inside the plugin's or a checkout's folder.

// ---------- calling the Page Bender server ----------

// Every call carries the server's secret token (server/auth.js), read fresh
// from its file so a server restarted with a new token still works.
const auth = () => ({ "X-Page-Bender-Agent": "1", [TOKEN_HEADER]: readToken() || "" });

async function call(route, body) {
  const init = body === undefined
    ? { headers: auth() }
    : { method: "POST", headers: { ...auth(), "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const res = await fetch(`${SERVER}${route}`, init);
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status} with no JSON` }));
  return data;
}

async function download(route, file) {
  const res = await fetch(`${SERVER}${route}`, { headers: auth() });
  if (!res.ok) throw new Error(`${route} failed: HTTP ${res.status}`);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  return file;
}

function ensureServer() {
  const run = spawnSync(process.execPath, [path.join(ROOT, "server", "start.mjs")], { encoding: "utf8", timeout: 180000 });
  try {
    return JSON.parse(run.stdout.trim().split("\n").pop());
  } catch {
    return { ok: false, error: `the server launcher failed: ${(run.stderr || run.stdout || "").slice(-400)}` };
  }
}

function extensionDir() {
  return copyExtension();
}

// Exports go only under the user's Downloads, Desktop or Documents folder,
// never anywhere else a tool call names (a startup folder, a repo's hooks).
// Checked on the real path, so a symlink cannot lead out.
const EXPORT_ROOTS = ["Downloads", "Desktop", "Documents"].map((d) => path.join(os.homedir(), d));
function exportFolder(folder) {
  const out = path.resolve(folder ? String(folder).replace(/^~(?=$|\/)/, os.homedir()) : EXPORT_ROOTS[0]);
  const root = EXPORT_ROOTS.find((r) => out === r || out.startsWith(`${r}${path.sep}`));
  if (!root) throw new Error(`refused: exports go in ~/Downloads, ~/Desktop or ~/Documents, not ${out}`);
  if (path.relative(root, out).split(path.sep).some((part) => part.startsWith("."))) throw new Error("refused: no hidden folders");
  // The deepest part that exists must still be inside the root once symlinks are followed.
  let existing = out;
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  const real = fs.realpathSync(existing);
  const realRoot = fs.realpathSync(root);
  if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) throw new Error("refused: that folder leads outside ~/Downloads, ~/Desktop or ~/Documents");
  return out;
}

// ---------- the tools ----------

const TOOLS = [
  {
    name: "setup",
    description: "Start Page Bender and check it is ready: the local server, and the Chrome extension that captures and drives pages. Call this first in any Page Bender session. When the extension is missing or out of date, the answer says exactly what the user has to do in Chrome. Also keeps who the user is and their team, used to pick copies they or their team own first: when the answer's personal settings are missing, call setup again with `me` (the user's work email or its name part) and `team` (ask the user for their team once).",
    inputSchema: {
      type: "object",
      properties: {
        me: { type: "string", description: "The user's work email, or the part before the @" },
        team: { type: "string", description: "The user's team, as the environment service names it" },
      },
    },
    async run({ me, team } = {}) {
      const server = ensureServer();
      if (!server.ok) return { ready: false, server };
      const health = await call("/agent/health");
      const dir = extensionDir();
      const extension = !health.workerPolling
        ? { state: "not-connected", todo: `In Chrome open chrome://extensions, turn on Developer mode, click "Load unpacked" and pick ${dir} (already loaded? press its reload button). Make sure Chrome is open.` }
        : health.extensionVersion !== health.expectedVersion
          ? { state: "out-of-date", running: health.extensionVersion, expected: health.expectedVersion, todo: `In chrome://extensions press reload on Page Bender (it loads from ${dir}).` }
          : { state: "ready", version: health.extensionVersion };
      const personal = me || team
        ? await call("/settings/personal", { me, team })
        : await call("/settings/personal");
      const settings = { me: personal.me || null, team: personal.team || null, productsKnown: personal.productsKnown };
      if (!settings.me || !settings.team) settings.todo = "Call setup again with me and team so copies the user or their team own are picked first.";
      return { ready: extension.state === "ready", server: { url: server.url, version: server.version, started: server.started }, extension, settings };
    },
  },
  {
    name: "find_copy",
    description: "Find a running, signed-in non-prod copy of a product to capture from. Page Bender only picks a copy that is already up; it never creates or changes one. The list of copies comes from the team's environment service: when the answer's service status is needs-list, call the list tool it names (through the MCP gateway, which can add a short suffix to the name: search your tools for it) and call find_copy again with that tool's result in `environments`, as it came. Copies come and go daily, so pass a fresh list every time. Give `product` (a key from the config) or `page_url` (any page of the product, prod or non-prod).",
    inputSchema: {
      type: "object",
      properties: {
        product: { type: "string", description: "Product key, e.g. cms" },
        page_url: { type: "string", description: "Any URL of the product, used to tell which product and page" },
        environments: { description: "The environment service's list-environments result, as it came" },
      },
    },
    async run({ product, page_url, environments }) {
      const handed = environments === undefined ? null : await call("/environments/list", typeof environments === "string" ? JSON.parse(environments) : environments);
      if (handed && !handed.ok) return handed;
      const q = new URLSearchParams();
      if (product) q.set("product", product);
      if (page_url) q.set("url", page_url);
      return call(`/environments?${q}`);
    },
  },
  {
    name: "list_captures",
    description: "List pages already captured, newest first, with their date, whether they were edited, and their link. Check this before capturing: when the page the user wants is already here, ask whether to reuse it or capture a fresh copy.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Matches the title or URL" } } },
    async run({ query }) {
      return call(`/mocks${query ? `?q=${encodeURIComponent(query)}` : ""}`);
    },
  },
  {
    name: "capture",
    description: "Capture one or more pages into editable mocks. Each URL opens in a background tab of the user's Chrome (in a 'Page Bender' tab group), is frozen into a standalone copy, and the tab closes. Only https hosts ending in .non-prod.us-west-2.int.isappcloud.com can be driven, and the user must already be signed in there. Returns each mock's slug, link and any gaps the capture found (fix those first, see mock_context).",
    inputSchema: {
      type: "object",
      properties: { urls: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10, description: "Pages to capture" } },
      required: ["urls"],
    },
    async run({ urls }) {
      const results = [];
      for (const url of urls) {
        const opened = await call("/agent/drive", { action: "open", url, timeoutMs: 90000 });
        if (!opened.ok) { results.push({ url, ok: false, error: opened.error }); continue; }
        // Sent to another host (single sign-on), or to the product's own
        // sign-in page, means the user isn't signed in.
        let login = false;
        try {
          const landed = new URL(opened.url);
          login = landed.host !== new URL(url).host || /(^|\/)(login|signin|sign-in|sso|auth)(\/|$|\?)/i.test(`${landed.pathname}${landed.hash.replace(/^#/, "")}`);
        } catch {}
        if (login) {
          await call("/agent/drive", { action: "close", tabId: opened.tabId }).catch(() => {});
          results.push({ url, ok: false, error: `landed on a sign-in page (${opened.url}). Ask the user to sign in there in Chrome, then try again.` });
          continue;
        }
        const captured = await call("/agent/capture", { tabId: opened.tabId, keepAncestors: false });
        await call("/agent/drive", { action: "close", tabId: opened.tabId }).catch(() => {});
        if (!captured.ok) { results.push({ url, ok: false, error: captured.error }); continue; }
        const context = await call(`/mock-context?slug=${encodeURIComponent(captured.slug)}`);
        results.push({ url, ok: true, slug: captured.slug, title: context.title, link: context.link, gaps: context.gaps || [] });
      }
      return { results };
    },
  },
  {
    name: "mock_context",
    description: "Everything needed to edit one mock: the path of its working HTML file (edit that file directly; the mock's link shows it), the capture screenshot, the gaps the capture found, and the product's design language: its design system or the page's own measured values, ready-made parts with their CSS, and an outline of the page's landmarks with offsets. Read it before the first edit of a mock.",
    inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
    async run({ slug }) {
      return call(`/mock-context?slug=${encodeURIComponent(slug)}`);
    },
  },
  {
    name: "export_handoff",
    description: "Export a finished mock. Writes the handoff zip (mock.html, CHANGES.md, DESIGN.md, components/ with each new or changed component's HTML and exact CSS, README) and the standalone mock HTML into a folder (default ~/Downloads). Write CHANGES.md into the mock's folder first (its path is in mock_context), describing what changed for whoever builds it; without it the zip carries the raw diff.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" }, folder: { type: "string", description: "Where to write the files: ~/Downloads (the default), ~/Desktop or ~/Documents, or a folder inside one of them" } },
      required: ["slug"],
    },
    async run({ slug, folder }) {
      const out = exportFolder(folder);
      fs.mkdirSync(out, { recursive: true });
      const context = await call(`/mock-context?slug=${encodeURIComponent(slug)}`);
      if (!context.ok) return context;
      // Many pages of one product share a title, so the date goes in the
      // name, and an existing file is never overwritten.
      const title = `${context.title || slug}`.replace(/[^a-zA-Z0-9 _-]+/g, "").trim().replace(/\s+/g, "-").toLowerCase() || slug;
      const base = `${title}-${new Date().toISOString().slice(0, 10)}`;
      const free = (name, ext) => {
        for (let n = 1; ; n++) {
          const file = path.join(out, `${name}${n > 1 ? `-${n}` : ""}${ext}`);
          if (!fs.existsSync(file)) return file;
        }
      };
      const zip = await download(`/export-handoff?slug=${encodeURIComponent(slug)}`, free(`${base}-handoff`, ".zip"));
      const html = await download(`/export-html?slug=${encodeURIComponent(slug)}`, free(base, ".html"));
      return { ok: true, zip, html };
    },
  },
];

// ---------- MCP over stdio (JSON-RPC 2.0, one message per line) ----------

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "product-page-mock-builder", version: JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8")).version },
      },
    });
  }
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") {
    return send({ jsonrpc: "2.0", id, result: { tools: TOOLS.map(({ run, ...t }) => t) } });
  }
  if (method === "tools/call") {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool ${params?.name}` } });
    try {
      if (tool.name !== "setup") {
        const up = ensureServer();
        if (!up.ok) throw new Error(up.error || "the Page Bender server is not running");
      }
      const result = await tool.run(params.arguments || {});
      const failed = result && result.ok === false;
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: failed } });
    } catch (err) {
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: err.message }], isError: true } });
    }
  }
  if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  handle(msg).catch((err) => msg.id !== undefined && send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: err.message } }));
});
