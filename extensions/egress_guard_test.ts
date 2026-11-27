// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkUrl, guardedFetch, isBlockedAddress, type Lookup } from "./egress_guard.ts";

// CIDR fixtures below (192.168 etc.) are the addresses the guard must refuse.
const BLOCKED = [
  "127.0.0.1", "127.255.255.254", "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.0.1", "192.168.2.5",
  "169.254.169.254", "100.64.0.1", "100.127.255.255", "0.0.0.0", "224.0.0.1", "255.255.255.255",
  "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "64:ff9b::7f00:1",
];
const ALLOWED = ["8.8.8.8", "93.184.216.34", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"];

test("isBlockedAddress: refuses loopback/private/link-local/CGNAT/ULA/unspecified/multicast, v4 + v6 + mapped", () => {
  for (const ip of BLOCKED) assert.equal(isBlockedAddress(ip), true, ip);
});
test("isBlockedAddress: lets public addresses through, refuses anything that is no IP", () => {
  for (const ip of ALLOWED) assert.equal(isBlockedAddress(ip), false, ip);
  assert.equal(isBlockedAddress("not-an-ip"), true);
  assert.equal(isBlockedAddress(""), true);
});

const lookupTo = (...addrs: string[]): Lookup => async () => addrs.map((address) => ({ address }));
const never: Lookup = async () => { throw new Error("lookup must not run for IP literals"); };

test("checkUrl: scheme must be http/https, no credentials", async () => {
  await assert.rejects(checkUrl("file:///etc/passwd", lookupTo("8.8.8.8")));
  await assert.rejects(checkUrl("ftp://example.org/", lookupTo("8.8.8.8")));
  await assert.rejects(checkUrl("https://user:pw@example.org/", lookupTo("8.8.8.8")));
});
test("checkUrl: IP literals incl. decimal, hex, octal, mapped v6, bracketed v6", async () => {
  for (const u of ["http://127.0.0.1/", "http://10.1.2.3/", "http://172.16.5.5/", "http://192.168.2.1/", "http://169.254.169.254/", "http://100.64.0.9/",
    "http://0.0.0.0/", "http://[::1]/", "http://[fc00::1]/", "http://[fe80::1]/", "http://[::ffff:127.0.0.1]/", "http://2130706433/", "http://0x7f.1/", "http://0177.0.0.1/"]) {
    await assert.rejects(checkUrl(u, never), u);
  }
});
test("checkUrl: hostname resolving to loopback or to ANY blocked address is refused", async () => {
  await assert.rejects(checkUrl("https://evil.example/", lookupTo("127.0.0.1")));
  await assert.rejects(checkUrl("https://evil.example/", lookupTo("8.8.8.8", "::1")));
  await assert.rejects(checkUrl("https://localhost/", lookupTo("8.8.8.8")));
  await assert.rejects(checkUrl("https://nothing.example/", lookupTo()));
});
test("checkUrl: public IP literal and public hostname pass", async () => {
  assert.equal((await checkUrl("https://8.8.8.8/x", never)).hostname, "8.8.8.8");
  assert.equal((await checkUrl("https://example.org/", lookupTo("93.184.216.34"))).hostname, "example.org");
});

const redirect = (loc: string) => new Response(null, { status: 302, headers: { location: loc } });

test("guardedFetch: a redirect hop to a private address is refused before it is fetched", async () => {
  const seen: string[] = [];
  const fetchFn = (async (u: string) => { seen.push(String(u)); return redirect("http://127.0.0.1:5174/api"); }) as unknown as typeof fetch;
  await assert.rejects(guardedFetch("https://public.example/", {}, lookupTo("93.184.216.34"), fetchFn));
  assert.deepEqual(seen, ["https://public.example/"]);
});
test("guardedFetch: follows public redirects (relative too), always with redirect:manual, max 5 hops", async () => {
  const modes: unknown[] = [];
  let n = 0;
  const ok = (async (_u: string, init: RequestInit) => { modes.push(init.redirect); return n++ === 0 ? redirect("/next") : new Response("done"); }) as unknown as typeof fetch;
  const res = await guardedFetch("https://public.example/a", {}, lookupTo("93.184.216.34"), ok);
  assert.equal(await res.text(), "done");
  assert.deepEqual(modes, ["manual", "manual"]);
  const loop = (async () => redirect("https://public.example/again")) as unknown as typeof fetch;
  await assert.rejects(guardedFetch("https://public.example/", {}, lookupTo("93.184.216.34"), loop), /redirect/i);
});
test("guardedFetch: hostname that resolves to loopback on a hop is refused", async () => {
  const lookup: Lookup = async (h) => [{ address: h === "rebind.example" ? "127.0.0.1" : "93.184.216.34" }];
  const fetchFn = (async () => redirect("https://rebind.example/")) as unknown as typeof fetch;
  await assert.rejects(guardedFetch("https://public.example/", {}, lookup, fetchFn));
});
