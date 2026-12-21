// Who may talk to the local Page Bender server, and which hosts it may open.
//
// The server listens on 127.0.0.1 only, but any web page open in the browser
// can still send requests to it, and a hostile DNS name can point at it. So
// every route, with no exception, requires all three of:
//
//   1. a Host header that is exactly the server's own address (stops DNS
//      rebinding: a page on evil.example that resolves to 127.0.0.1 sends
//      "Host: evil.example");
//   2. an Origin header, when the request has one, that is the server's own
//      pages or this extension (stops a web page from calling it);
//   3. the secret token: in the X-Page-Bender-Token header (the extension, the
//      MCP server), or in a cookie that a link with ?t=<token> sets once
//      (the browser tabs that show a mock).
//
// The token is 32 random bytes, made on first start and kept in
// ~/.page-bender/token, readable by this user only. Nothing but the plugin's
// own setup copies it into the extension's folder.
import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

// 8790 always, except in tests, which run a second server beside the real one.
export const PORT = Number(process.env.PAGE_BENDER_PORT) || 8790;
export const HOST = "127.0.0.1";
// Fixed by the "key" in extension/manifest.json, so it is the same on every machine.
export const EXTENSION_ID = "kchppglignbbknfbelfmfghchabkcdha";

const HOME = process.env.PAGE_BENDER_HOME ? path.resolve(process.env.PAGE_BENDER_HOME) : path.join(os.homedir(), ".page-bender");
export const TOKEN_FILE = path.join(HOME, "token");
export const TOKEN_HEADER = "x-page-bender-token";
const COOKIE = "pb_session";

export function readToken() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    return /^[0-9a-f]{64}$/.test(t) ? t : null;
  } catch {
    return null;
  }
}

// Makes the token when there is none. "wx" so two starters racing never
// overwrite each other's token.
export function ensureToken() {
  const have = readToken();
  if (have) return have;
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString("hex");
  try {
    fs.rmSync(TOKEN_FILE, { force: true }); // a malformed leftover
    fs.writeFileSync(TOKEN_FILE, `${token}\n`, { mode: 0o600, flag: "wx" });
    return token;
  } catch (err) {
    if (err.code === "EEXIST") return readToken() || token;
    throw err;
  }
}

const same = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function cookieValue(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i !== -1 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}

export function makeGate(token) {
  const ownHost = `${HOST}:${PORT}`;
  const origins = new Set([`http://${ownHost}`, `chrome-extension://${EXTENSION_ID}`]);
  // What the browser cookie holds: derived from the token, so the token itself
  // never sits in a cookie, and it stays valid when the server restarts.
  const session = crypto.createHmac("sha256", token).update("page-bender browser session").digest("hex");

  return {
    // Host and Origin only: all a CORS preflight can be checked on.
    origin(req) {
      if (req.headers.host !== ownHost) return { ok: false, status: 403, error: "refused: wrong Host header" };
      const origin = req.headers.origin;
      if (origin !== undefined && !origins.has(origin)) return { ok: false, status: 403, error: "refused: unknown Origin" };
      return { ok: true };
    },
    // The token, from the header or the browser cookie.
    token(req) {
      const sent = req.headers[TOKEN_HEADER];
      if (typeof sent === "string" && same(sent, token)) return true;
      const cookie = cookieValue(req, COOKIE);
      return cookie !== "" && same(cookie, session);
    },
    // A link carrying ?t=<token> swaps it for the cookie and drops it from the URL.
    exchange(req, url) {
      const t = url.searchParams.get("t");
      if (req.method !== "GET" || t === null || !same(t, token)) return null;
      url.searchParams.delete("t");
      return {
        cookie: `${COOKIE}=${session}; Path=/; HttpOnly; SameSite=Strict`,
        location: `/${url.pathname.replace(/^\/+/, "")}${url.search}`,
      };
    },
    // A short-lived ticket for one purpose: "<expiry ms>.<hmac>". Whoever holds
    // the token can check it (the extension does, before a screenshot), and
    // nothing without the token can make one.
    ticket(purpose) {
      const exp = Date.now() + 60_000;
      const mac = crypto.createHmac("sha256", token).update(`page-bender ${purpose} ${exp}`).digest("hex");
      return `${exp}.${mac}`;
    },
    // What a sandboxed live view may hold: it proves only "may ask whether
    // this one mock changed", nothing else, and cannot be used on any other route.
    viewKey(slug) {
      return crypto.createHmac("sha256", token).update(`page-bender live view ${slug}`).digest("hex");
    },
    viewKeyOk(slug, k) {
      return typeof k === "string" && same(k, this.viewKey(slug));
    },
    // A link to open in a browser.
    link(rawUrl) {
      return `${rawUrl}${rawUrl.includes("?") ? "&" : "?"}t=${token}`;
    },
  };
}

// The only hosts Page Bender opens or reads with the user's sign-in: the team's
// non-prod copies. https only. The name must END in the suffix with something
// in front of it, so "evil-non-prod.us-west-2.int.isappcloud.com.evil.com"
// and the bare suffix both fail.
export const ALLOWED_HOST_SUFFIX = ".non-prod.us-west-2.int.isappcloud.com";
export const HOST_RULE = `https, and a host name ending in ${ALLOWED_HOST_SUFFIX}`;

export function hostAllowed(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" || u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    return host.length > ALLOWED_HOST_SUFFIX.length && host.endsWith(ALLOWED_HOST_SUFFIX);
  } catch {
    return false;
  }
}

// True for an address that is not on the public internet: loopback, private,
// link-local, shared (CGNAT), unspecified, multicast, reserved. IPv6 included,
// with IPv4-mapped forms (::ffff:10.0.0.1) judged by the IPv4 address inside.
export function isPrivateAddress(ip) {
  const kind = net.isIP(ip);
  if (kind === 4) {
    const [a, b, c] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 0 && c === 0)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19));
  }
  if (kind === 6) {
    const v = ip.toLowerCase();
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    if (v === "::" || v === "::1") return true;
    const first = parseInt(v.split(":")[0] || "0", 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
  }
  return true; // not an address at all
}

// Whether a host name resolves only to public addresses.
export async function resolvesPublic(host) {
  try {
    const found = await dns.lookup(host, { all: true });
    return found.length > 0 && found.every((a) => !isPrivateAddress(a.address));
  } catch {
    return false;
  }
}
