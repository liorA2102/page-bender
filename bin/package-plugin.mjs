#!/usr/bin/env node
// Builds the copy of Page Bender that goes on a team's plugin marketplace.
//
// This repo is public, so it holds no internal host or service names. The
// team's marketplace is not, so its copy adds them: the product facts (the
// environment service's list tool, each product's hosts) go into
// config/products.json, taken from a local config file. Each person's own
// settings (who they are, their team) are never packaged: setup asks once.
//
// The copy holds only what the plugin runs: no Page Bender AI (agents.js),
// no captures or design systems, no landing page.
//
// Layout: the marketplace accepts only its own top-level folders, so the
// runtime (mcp, server, extension, agent, config) goes under scripts/, all
// together. Every part finds the others as "the parent of my own folder",
// so moving them as one keeps those paths working. The manifest's MCP
// command is pointed at the new place.
//
//   node bin/package-plugin.mjs <out folder> [--config <file>]
//
// --config defaults to server/environments.local.json. Only its listTool (or
// pluginListTool), products and marketplace (the name in the install line)
// are used.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const out = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--config");
if (!out) {
  console.error("usage: node bin/package-plugin.mjs <out folder> [--config <file>]");
  process.exit(1);
}
const ci = args.indexOf("--config");
const configFile = ci !== -1 ? path.resolve(args[ci + 1]) : path.join(ROOT, "server", "environments.local.json");

const dest = path.resolve(out);
if (fs.existsSync(dest) && fs.readdirSync(dest).length) {
  console.error(`${dest} is not empty: give an empty or new folder.`);
  process.exit(1);
}

// What the plugin runs, and nothing else. TOP stays where the marketplace
// looks for it; RUNTIME goes under scripts/.
const TOP = [".claude-plugin/plugin.json", "skills/mock-product-page"];
const RUNTIME_DIR = "scripts";
const KEEP = [
  "mcp",
  "extension",
  "agent",
  "server/public",
  "server/package.json",
  "server/package-lock.json",
  "server/start.mjs",
  "server/extension-copy.mjs",
  "server/environments.example.json",
];
const SERVER_MODULES = fs.readdirSync(path.join(ROOT, "server"))
  .filter((f) => f.endsWith(".js") && f !== "agents.js")
  .map((f) => `server/${f}`);
const SKIP = /(^|\/)(node_modules|\.DS_Store|__pycache__)(\/|$)|\.local\.json$/;

const copy = (rel, to) => {
  const from = path.join(ROOT, rel);
  if (!fs.existsSync(from)) return;
  fs.cpSync(from, path.join(dest, to), { recursive: true, filter: (src) => !SKIP.test(path.relative(ROOT, src)) });
};
for (const rel of TOP) copy(rel, rel);
for (const rel of [...KEEP, ...SERVER_MODULES]) copy(rel, path.join(RUNTIME_DIR, rel));

// The plugin runs no Page Bender AI, so its package files must not carry the
// Claude Agent SDK (an optional package, used only by agents.js) or the many
// packages it pulls in. Rewrite package.json without it and build the lock
// file again from that, so a scanner reads only what the plugin installs.
const serverOut = path.join(dest, RUNTIME_DIR, "server");
const pkgFile = path.join(serverOut, "package.json");
const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
delete pkg.optionalDependencies;
fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
fs.rmSync(path.join(serverOut, "package-lock.json"), { force: true });
const lock = spawnSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: serverOut, encoding: "utf8" });
if (lock.status !== 0) {
  console.error(`Building the package lock failed: ${(lock.stderr || "").slice(-600)}`);
  process.exit(1);
}

// The product facts, from the local config.
let config;
try {
  config = JSON.parse(fs.readFileSync(configFile, "utf8"));
} catch (err) {
  console.error(`Can't read the config at ${configFile}: ${err.message}`);
  process.exit(1);
}
if (!config.listTool || !config.products || !Object.keys(config.products).length) {
  console.error(`${configFile} needs listTool and at least one product.`);
  process.exit(1);
}
fs.mkdirSync(path.join(dest, RUNTIME_DIR, "config"), { recursive: true });
// pluginListTool: the list tool as an installed plugin reaches it (through
// a gateway, say), when that differs from the checkout's own.
fs.writeFileSync(path.join(dest, RUNTIME_DIR, "config", "products.json"), `${JSON.stringify({ listTool: config.pluginListTool || config.listTool, products: config.products }, null, 2)}\n`);

// The guide names the marketplace to install from. Its name is internal, so
// it comes from the local config (marketplace), never from this repo.
const guide = fs.readFileSync(path.join(ROOT, "bin", "plugin-README.md"), "utf8")
  .replaceAll("{{MARKETPLACE}}", config.marketplace || "<your team's marketplace>");
fs.writeFileSync(path.join(dest, "README.md"), guide);

const manifestFile = path.join(dest, ".claude-plugin", "plugin.json");
const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
const mcpServers = typeof manifest.mcpServers === "object" ? manifest.mcpServers : {};
for (const server of Object.values(mcpServers)) {
  server.args = (server.args || []).map((a) => a.replace("${CLAUDE_PLUGIN_ROOT}/", `\${CLAUDE_PLUGIN_ROOT}/${RUNTIME_DIR}/`));
}
// The marketplace reviews MCP servers only from their own file, never
// declared inline in the manifest: move them to .mcp.json and point at it.
fs.writeFileSync(path.join(dest, ".mcp.json"), `${JSON.stringify({ mcpServers }, null, 2)}\n`);
manifest.mcpServers = "./.mcp.json";
fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
const files = [];
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name))));
walk(dest);
console.log(JSON.stringify({ ok: true, out: dest, version: manifest.version, files: files.length, products: Object.keys(config.products) }));
