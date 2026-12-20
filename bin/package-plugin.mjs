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
//   node bin/package-plugin.mjs <out folder> [--config <file>]
//
// --config defaults to server/environments.local.json. Only its listTool (or
// pluginListTool) and products are copied.
import fs from "node:fs";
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

// What the plugin runs, and nothing else.
const KEEP = [
  ".claude-plugin/plugin.json",
  "mcp",
  "skills/page-bender",
  "extension",
  "agent",
  "server/public",
  "server/package.json",
  "server/package-lock.json",
  "server/start.mjs",
  "server/environments.example.json",
];
const SERVER_MODULES = fs.readdirSync(path.join(ROOT, "server"))
  .filter((f) => f.endsWith(".js") && f !== "agents.js")
  .map((f) => `server/${f}`);
const SKIP = /(^|\/)(node_modules|\.DS_Store|__pycache__)(\/|$)|\.local\.json$/;

for (const rel of [...KEEP, ...SERVER_MODULES]) {
  const from = path.join(ROOT, rel);
  if (!fs.existsSync(from)) continue;
  fs.cpSync(from, path.join(dest, rel), { recursive: true, filter: (src) => !SKIP.test(path.relative(ROOT, src)) });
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
fs.mkdirSync(path.join(dest, "config"), { recursive: true });
// pluginListTool: the list tool as an installed plugin reaches it (through
// a gateway, say), when that differs from the checkout's own.
fs.writeFileSync(path.join(dest, "config", "products.json"), `${JSON.stringify({ listTool: config.pluginListTool || config.listTool, products: config.products }, null, 2)}\n`);

fs.copyFileSync(path.join(ROOT, "bin", "plugin-README.md"), path.join(dest, "README.md"));

const manifest = JSON.parse(fs.readFileSync(path.join(dest, ".claude-plugin", "plugin.json"), "utf8"));
const files = [];
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name))));
walk(dest);
console.log(JSON.stringify({ ok: true, out: dest, version: manifest.version, files: files.length, products: Object.keys(config.products) }));
