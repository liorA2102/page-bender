// Where Page Bender keeps what it makes (mocks, design systems) and the
// settings a person sets up (environments, fetch hosts).
//
// Run from a git checkout, nothing changes: both live inside the checkout, as
// they always have. Installed as a Claude Code plugin, the code sits in a
// version-numbered folder that an update replaces, so the launcher sets
// PAGE_BENDER_DATA to a folder outside it and the work survives updates.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.join(SERVER_DIR, "..");
const DATA_ENV = process.env.PAGE_BENDER_DATA ? path.resolve(process.env.PAGE_BENDER_DATA) : null;
export const DATA_ROOT = DATA_ENV || REPO_ROOT;
export const MOCKS_DIR = path.join(DATA_ROOT, "mocks");
export const DS_ROOT = path.join(DATA_ROOT, "design-systems");
export const CONFIG_DIR = DATA_ENV ? path.join(DATA_ENV, "config") : SERVER_DIR;
if (DATA_ENV) fs.mkdirSync(CONFIG_DIR, { recursive: true });
