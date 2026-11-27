// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Egress guard for the web tools a jailed model can call: only public http(s) hosts, every redirect hop re-checked.
// Known limit: the address is checked by a lookup before the request, so a DNS answer that changes between lookup and connect is not caught.
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export type Lookup = (host: string) => Promise<{ address: string }[]>;
const systemLookup: Lookup = (host) => dnsLookup(host, { all: true });

const MAX_HOPS = 5;

/** IPv4 dotted quad -> [a,b,c,d] */
const v4Parts = (ip: string): number[] => ip.split(".").map(Number);

function blockedV4(ip: string): boolean {
  const [a, b, c] = v4Parts(ip);
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)          // CGNAT
    || (a === 169 && b === 254)                    // link-local
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && c === 0)           // IETF protocol assignments
    || (a === 198 && (b === 18 || b === 19));      // benchmarking
}

/** Expand an IPv6 string to 8 16-bit groups (dotted v4 tail allowed). */
function v6Groups(ip: string): number[] {
  let s = ip.split("%")[0].toLowerCase();
  const tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const [a, b, c, d] = v4Parts(tail[1]);
    s = s.slice(0, -tail[1].length) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const [head, rest] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = rest === undefined ? [] : rest ? rest.split(":") : [];
  const fill = rest === undefined ? [] : Array(8 - h.length - t.length).fill("0");
  return [...h, ...fill, ...t].map((g) => parseInt(g, 16));
}

function blockedV6(ip: string): boolean {
  const g = v6Groups(ip);
  const embeddedV4 = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return g.slice(0, 7).every((x) => x === 0) && g[7] <= 1 ? true : blockedV4(embeddedV4);   // ::, ::1, ::ffff:a.b.c.d, ::a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return blockedV4(embeddedV4);   // NAT64
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00;   // ULA, link-local, multicast
}

/** True when the address must not be reached by a jailed model. Anything that is not an IP literal counts as blocked. */
export function isBlockedAddress(ip: string): boolean {
  let s = ip.trim();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  let kind = isIP(s);
  if (!kind && s) {                                  // legacy literals (decimal, hex, octal): let the URL parser normalise them
    try { s = new URL(`http://${s}`).hostname.replace(/^\[|\]$/g, ""); kind = isIP(s); } catch { /* not an address */ }
  }
  if (kind === 4) return blockedV4(s);
  if (kind === 6) return blockedV6(s);
  return true;
}

/** Validates scheme, credentials and host (all resolved addresses). Returns the parsed URL; throws when the URL must not be fetched. */
export async function checkUrl(url: string, lookup: Lookup = systemLookup): Promise<URL> {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("https/http only");
  if (u.username || u.password) throw new Error("refusing URL with credentials");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host)) {
    if (isBlockedAddress(host)) throw new Error(`refusing to fetch internal address: ${host}`);
    return u;
  }
  if (/^localhost$|\.localhost$|\.local$|\.internal$/.test(host)) throw new Error(`refusing to fetch internal host: ${host}`);
  const addrs = await lookup(host);
  if (!addrs.length) throw new Error(`host does not resolve: ${host}`);
  for (const { address } of addrs) if (isBlockedAddress(address)) throw new Error(`refusing to fetch internal host: ${host}`);
  return u;
}

/** fetch with redirect:"manual": every hop (max 5) is validated by checkUrl before it is requested. */
export async function guardedFetch(url: string, init: RequestInit, lookup: Lookup = systemLookup, fetchFn: typeof fetch = fetch): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    await checkUrl(current, lookup);
    const res = await fetchFn(current, { ...init, redirect: "manual" });
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!loc) return res;
    current = new URL(loc, current).href;
  }
  throw new Error(`too many redirects (max ${MAX_HOPS})`);
}
