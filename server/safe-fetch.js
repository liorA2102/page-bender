// The one way the server reads a URL that a captured page chose (an image to
// embed in a handoff, a stylesheet the page links to). Such a URL is
// untrusted, so the read is held to:
//
//   - https on the default port, no login in the URL, no IP-address host;
//   - a host that is either one of the team's allowed non-prod copies
//     (hostAllowed), or a public name that resolves only to public addresses;
//   - the address checked is the address connected to: the check runs inside
//     the connection's own DNS lookup, so a name cannot answer "public" to the
//     check and "private" to the connection (DNS rebinding);
//   - no redirects (a redirect could lead anywhere after the check);
//   - no cookies or credentials, a timeout, and a size cap.
import dns from "node:dns";
import https from "node:https";
import net from "node:net";
import { hostAllowed, isPrivateAddress } from "./auth.js";

const LOCAL_NAME = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|home\.arpa)$/;

// Why a URL may not be read at all, before any network access; null if it may.
export function refuseUrl(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { return "not a URL"; }
  if (u.protocol !== "https:") return "https only";
  if (u.username || u.password) return "URL carries a login";
  if (u.port && u.port !== "443") return "non-standard port";
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (net.isIP(host) || host.startsWith("[")) return "IP-address hosts are not read";
  if (hostAllowed(u.href)) return null;
  if (!host.includes(".") || LOCAL_NAME.test(host)) return "local host name";
  return null;
}

// A DNS lookup for https.request that refuses private addresses, unless the
// host is one of the allowed non-prod copies (those live on internal
// addresses by design, and are the only internal hosts ever read).
function guardedLookup(allowInternal) {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      if (!addresses.length) return callback(new Error(`${hostname} did not resolve`));
      if (!allowInternal && addresses.some((a) => isPrivateAddress(a.address))) {
        return callback(new Error(`refused: ${hostname} resolves to a private address`));
      }
      if (options && options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

// Resolves with { type, body } (body a Buffer). Throws on any refusal.
export function safeFetch(rawUrl, { maxBytes, timeoutMs = 8000 } = {}) {
  const refused = refuseUrl(rawUrl);
  if (refused) return Promise.reject(new Error(`refused: ${refused}`));
  const u = new URL(rawUrl);
  const allowInternal = hostAllowed(u.href);
  return new Promise((resolve, reject) => {
    const req = https.request(u, {
      method: "GET",
      lookup: guardedLookup(allowInternal),
      headers: { "user-agent": "Page Bender", accept: "*/*" },
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.resume();
        return reject(new Error(`refused: redirect (HTTP ${res.statusCode})`));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const declared = Number(res.headers["content-length"]);
      if (declared > maxBytes) {
        res.destroy();
        return reject(new Error(`refused: ${declared} bytes, the cap is ${maxBytes}`));
      }
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          res.destroy();
          reject(new Error(`refused: over the ${maxBytes} byte cap`));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => resolve({ type: String(res.headers["content-type"] || "").split(";")[0].trim(), body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });
}
