#!/usr/bin/env node
// Puts the Chrome extension where Chrome loads it from: a copy in
// ~/.page-bender/extension, with the server's token beside its code
// (token.local.json, read by extension/server-auth.js). The token is never
// written inside the plugin's or a checkout's own folder. Run on every setup,
// so the copy follows code changes and a replaced token.
//
//   node server/extension-copy.mjs    prints the folder to load in Chrome
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readToken } from "./auth.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = process.env.PAGE_BENDER_HOME ? path.resolve(process.env.PAGE_BENDER_HOME) : path.join(os.homedir(), ".page-bender");
export const EXTENSION_COPY_DIR = path.join(HOME, "extension");

export function copyExtension() {
  const token = readToken();
  if (!token) throw new Error("the server has not made its token yet");
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  fs.rmSync(EXTENSION_COPY_DIR, { recursive: true, force: true });
  fs.cpSync(path.join(ROOT, "extension"), EXTENSION_COPY_DIR, {
    recursive: true,
    filter: (src) => !/\.local\.json$/.test(src),
  });
  fs.writeFileSync(path.join(EXTENSION_COPY_DIR, "token.local.json"), `${JSON.stringify({ token })}\n`, { mode: 0o600 });
  return EXTENSION_COPY_DIR;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${copyExtension()}\n`);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}
