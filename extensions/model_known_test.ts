// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, appendFile, readFile, readdir, utimes, rm, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanKnown } from "./model_known.ts";
import { loadApprovals, loadBalances, loadCatalog, loadDeployedSlugs, loadProviderFacts, loadSuggestions, loadTierRules } from "./stores.ts";
import { spawn } from "node:child_process";

const mc = (provider: string, modelId: string, ts: string) => JSON.stringify({ type: "model_change", id: "x", parentId: null, timestamp: ts, provider, modelId });
const asst = (provider: string, model: string, ts: string) => JSON.stringify({ type: "message", id: "y", parentId: "x", timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: "hi" }], provider, model } });
const user = () => JSON.stringify({ type: "message", message: { role: "user", content: "x" } });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "mk-"));
  const sessions = join(root, "sessions", "--proj--");
  await mkdir(sessions, { recursive: true });
  return { root, sessions, sdir: join(root, "sessions"), out: join(root, "known.json") };
}

test("scans model_change and assistant messages; ignores malformed and unrelated lines", async () => {
  const f = await fixture();
  const lines = [
    JSON.stringify({ type: "session", id: "s" }), mc("evroc", "glm", "2026-10-09T10:00:00.000Z"), user(),
    asst("evroc", "glm", "2026-10-09T10:01:00.000Z"), asst("evroc", "glm", "2026-10-09T10:02:00.000Z"),
    '{"type":"message","message":{"role":"assistant","provider":"broken', "not json at all \"model_change\"",
    asst("ollama", "qwen3:4b", "2026-10-09T09:00:00.000Z"), JSON.stringify({ type: "message", message: { role: "assistant", provider: 5 } }),
  ];
  await writeFile(join(f.sessions, "a.jsonl"), lines.join("\n") + "\n");
  const { file, stats } = await scanKnown({ sessionsDir: f.sdir, outFile: f.out });
  const glm = file.known.find((k) => k.id === "glm")!;
  assert.equal(glm.count, 2);
  assert.equal(glm.lastUsed, "2026-10-09T10:02:00.000Z");
  assert.equal(file.known.find((k) => k.id === "qwen3:4b")!.count, 1);
  assert.equal(file.known.length, 2);
  assert.equal(stats.malformed, 2);
  assert.equal(JSON.parse(await readFile(f.out, "utf8")).known.length, 2);
  await rm(f.root, { recursive: true });
});

test("incremental: unchanged files skipped; grown files read from offset without double counting; partial tail waits", async () => {
  const f = await fixture();
  const p = join(f.sessions, "a.jsonl");
  await writeFile(p, asst("evroc", "glm", "2026-10-09T10:00:00.000Z") + "\n" + asst("evroc", "glm", "2026-10-09T10:01:00.000Z"));
  let r = await scanKnown({ sessionsDir: f.sdir, outFile: f.out });
  assert.equal(r.file.known[0].count, 1);           // unterminated last line not consumed yet
  r = await scanKnown({ sessionsDir: f.sdir, outFile: f.out });
  assert.equal(r.stats.skipped, 1);                  // mtime unchanged -> skipped; the partial tail waits for the next write
  await appendFile(p, "\n" + asst("evroc", "glm", "2026-10-09T10:02:00.000Z") + "\n");
  await utimes(p, new Date(), new Date(Date.now() + 5000));
  r = await scanKnown({ sessionsDir: f.sdir, outFile: f.out });
  assert.equal(r.file.known[0].count, 3);
  assert.equal(r.stats.scanned, 1);
  r = await scanKnown({ sessionsDir: f.sdir, outFile: f.out });
  assert.deepEqual([r.stats.scanned, r.stats.skipped], [0, 1]);
  assert.equal(r.file.known[0].count, 3);
  await rm(f.root, { recursive: true });
});

test("new file adds; truncated file triggers a full rebuild; deleted file keeps history", async () => {
  const f = await fixture();
  const a = join(f.sessions, "a.jsonl"), b = join(f.sessions, "b.jsonl");
  await writeFile(a, [asst("p", "m1", "2026-10-01T00:00:00.000Z"), asst("p", "m1", "2026-10-01T00:01:00.000Z")].join("\n") + "\n");
  await scanKnown({ sessionsDir: f.sdir, outFile: f.out });
  await writeFile(b, asst("p", "m2", "2026-10-02T00:00:00.000Z") + "\n");
  let r = await scanKnown({ sessionsDir: f.sdir, outFile: f.out });
  assert.deepEqual(r.file.known.map((k) => k.id), ["m2", "m1"]);   // newest first
  await truncate(a, 0);
  await writeFile(a, asst("p", "m3", "2026-10-03T00:00:00.000Z") + "\n");
  r = await scanKnown({ sessionsDir: f.sdir, outFile: f.out });
  assert.equal(r.stats.rebuilt, true);
  assert.deepEqual(r.file.known.map((k) => k.id).sort(), ["m2", "m3"]);
  await rm(b);
  r = await scanKnown({ sessionsDir: f.sdir, outFile: f.out });
  assert.ok(r.file.known.some((k) => k.id === "m2"));
  await rm(f.root, { recursive: true });
});

test("missing sessions dir and corrupt cache: no throw, cache rebuilt", async () => {
  const f = await fixture();
  let r = await scanKnown({ sessionsDir: join(f.root, "nope"), outFile: f.out });
  assert.deepEqual(r.file.known, []);
  await writeFile(f.out, "{ corrupt");
  await writeFile(join(f.sessions, "a.jsonl"), asst("p", "m", "2026-10-01T00:00:00.000Z") + "\n");
  r = await scanKnown({ sessionsDir: f.sdir, outFile: f.out });
  assert.equal(r.file.known[0].count, 1);
  assert.equal(JSON.parse(await readFile(f.out, "utf8")).known[0].id, "m");
  await rm(f.root, { recursive: true });
});

test("warm scan stays fast (<300 ms) over many files", async () => {
  const f = await fixture();
  const body = Array.from({ length: 200 }, (_, i) => asst("p", `m${i % 5}`, "2026-10-01T00:00:00.000Z")).join("\n") + "\n";
  for (let i = 0; i < 150; i++) await writeFile(join(f.sessions, `s${i}.jsonl`), body);
  await scanKnown({ sessionsDir: f.sdir, outFile: f.out });
  const t = performance.now();
  const r = await scanKnown({ sessionsDir: f.sdir, outFile: f.out });
  assert.ok(performance.now() - t < 300, `warm scan took ${performance.now() - t} ms`);
  assert.equal(r.stats.scanned, 0);
  assert.equal(r.file.known.reduce((n, k) => n + k.count, 0), 150 * 200);
  await rm(f.root, { recursive: true });
});

test("stores: missing files self-heal (owned) or return clear problems (external)", async () => {
  const root = await mkdtemp(join(tmpdir(), "st-"));
  const bal = loadBalances(join(root, "b.json"));
  assert.deepEqual(bal.data, {});
  assert.match(bal.problems[0], /missing — created empty/);
  assert.deepEqual(JSON.parse(await readFile(join(root, "b.json"), "utf8")), {});
  const cat = loadCatalog(join(root, "c.json"));
  assert.deepEqual(cat.data.rows, []);
  assert.match(cat.problems[0], /run build_catalog\.py/);
  assert.equal((await readdir(root)).includes("c.json"), false);   // external file not created
  assert.deepEqual(loadTierRules(join(root, "r.json")).data, { fAllowsEuFree: false });
  await rm(root, { recursive: true });
});

test("stores: malformed owned file moves aside and resets; malformed external file is left alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "st-"));
  await writeFile(join(root, "a.json"), "{ nope");
  await utimes(join(root, "a.json"), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));   // old enough: not a transient read
  const a = loadApprovals(join(root, "a.json"));
  assert.deepEqual(a.data, { approved: [], unapproved: [], note: "" });
  assert.match(a.problems[0], /not valid JSON.*moved to .*\.corrupt\./);
  assert.ok((await readdir(root)).some((n) => n.startsWith("a.json.corrupt.")));
  await writeFile(join(root, "a.json"), JSON.stringify({ approved: "x" }));
  assert.match(loadApprovals(join(root, "a.json")).problems[0], /unexpected structure/);
  await writeFile(join(root, "f.json"), "][");
  const f = loadProviderFacts(join(root, "f.json"));
  assert.deepEqual(f.data, {});
  assert.match(f.problems[0], /not valid JSON/);
  assert.equal(await readFile(join(root, "f.json"), "utf8"), "][");
  await writeFile(join(root, "f2.json"), JSON.stringify({ _note: "x", evroc: { eu: true }, bad: 3 }));
  assert.deepEqual(Object.keys(loadProviderFacts(join(root, "f2.json")).data), ["evroc"]);
  await writeFile(join(root, "c.json"), JSON.stringify({ rows: [{ provider: "a", modelId: "b" }, { nope: 1 }, null] }));
  assert.equal(loadCatalog(join(root, "c.json")).data.rows.length, 1);
  await rm(root, { recursive: true });
});

test("stores: parse error on a just-written file retries once; a writer finishing within 300 ms wins", async () => {
  const root = await mkdtemp(join(tmpdir(), "st-"));
  const f = join(root, "b.json");
  await writeFile(f, '{"evroc": {"hasTok');   // half-written, mtime now
  spawn("sh", ["-c", `sleep 0.1; printf '%s' '{"evroc":{"hasTokens":true}}' > ${f}`], { stdio: "ignore", detached: true }).unref();
  const b = loadBalances(f);
  assert.deepEqual(b.data, { evroc: { hasTokens: true } });
  assert.deepEqual(b.problems, []);
  await rm(root, { recursive: true });
});

test("stores: still unreadable right after a write -> never self-healed (no .corrupt, file untouched)", async () => {
  const root = await mkdtemp(join(tmpdir(), "st-"));
  const f = join(root, "b.json");
  await writeFile(f, "{ half");
  const b = loadBalances(f);
  assert.deepEqual(b.data, {});
  assert.match(b.problems[0], /just written, left untouched/);
  assert.equal(await readFile(f, "utf8"), "{ half");
  assert.deepEqual(await readdir(root), ["b.json"]);
  await rm(root, { recursive: true });
});

test("stores: deployed slugs list (missing/garbage -> none)", async () => {
  const root = await mkdtemp(join(tmpdir(), "st-"));
  const f = join(root, "d.json");
  assert.deepEqual(loadDeployedSlugs(f), []);
  await writeFile(f, JSON.stringify({ at: "2026-10-14", slugs: ["evroc", 3, "berget"] }));
  assert.deepEqual(loadDeployedSlugs(f), ["evroc", "berget"]);
  await writeFile(f, "nope");
  assert.deepEqual(loadDeployedSlugs(f), []);
  await rm(root, { recursive: true });
});

test("scanKnown reads in chunks: tiny chunk size gives the same result, multibyte text and a half-written tail survive", async () => {
  const root = await mkdtemp(join(tmpdir(), "mk-"));
  const dir = join(root, "s");
  await mkdir(dir);
  const lines = [mc("evroc", "glm", "2026-10-01T00:00:00Z"), asst("evroc", "glm", "2026-10-02T00:00:00Z"), JSON.stringify({ type: "message", message: { role: "user", content: "äöü€😀 ".repeat(40) } }), asst("greenpt", "glm-5.3", "2026-10-03T00:00:00Z")];
  await writeFile(join(dir, "a.jsonl"), lines.join("\n") + "\n" + asst("x", "partial", "2026-10-04T00:00:00Z").slice(0, 30));
  const small = await scanKnown({ sessionsDir: dir, outFile: join(root, "k1.json"), chunkBytes: 7 });
  const big = await scanKnown({ sessionsDir: dir, outFile: join(root, "k2.json") });
  assert.deepEqual(small.file.known, big.file.known);
  assert.deepEqual(small.file.known.map((k) => `${k.provider}/${k.id}:${k.count}`).sort(), ["evroc/glm:1", "greenpt/glm-5.3:1"]);
  assert.equal(small.stats.malformed, 0);
  assert.equal(small.file.offsets[join(dir, "a.jsonl")], big.file.offsets[join(dir, "a.jsonl")]);
  await rm(root, { recursive: true });
});

test("stores: old {approved} approvals migrate to {approved, unapproved, note} with a .bak; idempotent", async () => {
  const root = await mkdtemp(join(tmpdir(), "st-"));
  const f = join(root, "m.json");
  const old = { approved: [{ provider: "evroc", id: "x", tiers: ["s"], flags: ["eu"], at: "2026-10-14", note: "seed" }] };
  await writeFile(f, JSON.stringify(old));
  await utimes(f, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const a = loadApprovals(f);
  assert.deepEqual(a.data, { ...old, unapproved: [], note: "" });
  assert.match(a.problems[0], /migrated/);
  const baks = (await readdir(root)).filter((n) => n.startsWith("m.json.bak."));
  assert.equal(baks.length, 1);
  assert.deepEqual(JSON.parse(await readFile(join(root, baks[0]), "utf8")), old);
  assert.deepEqual(JSON.parse(await readFile(f, "utf8")), a.data);
  const b = loadApprovals(f);                                // second load: nothing to migrate, no new backup
  assert.deepEqual(b.problems, []);
  assert.equal((await readdir(root)).filter((n) => n.startsWith("m.json.bak.")).length, 1);
  await rm(root, { recursive: true });
});

test("stores: provider-wide approval entries (id '*') pass validation and survive migration", async () => {
  const root = await mkdtemp(join(tmpdir(), "st-"));
  const f = join(root, "w.json");
  const wide = { provider: "greenpt", id: "*", tiers: [], flags: ["green"], at: "2026-10-14", note: "" };
  await writeFile(f, JSON.stringify({ approved: [], unapproved: [wide, { provider: "x" }, "junk"] }));   // legacy-ish: no note, junk entries
  await utimes(f, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const a = loadApprovals(f);
  assert.deepEqual(a.data.unapproved, [wide]);
  assert.match(a.problems[0], /migrated/);
  assert.deepEqual(loadApprovals(f).data.unapproved, [wide]);
  await writeFile(f, "{ broken");
  await utimes(f, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const c = loadApprovals(f);                                   // corrupt: moved aside, reset empty
  assert.deepEqual(c.data, { approved: [], unapproved: [], note: "" });
  assert.match(c.problems[0], /moved to/);
  await rm(root, { recursive: true });
});

test("stores: missing approvals file self-heals; suggestions: missing/malformed -> none, open ones formatted", async () => {
  const root = await mkdtemp(join(tmpdir(), "st-"));
  const a = loadApprovals(join(root, "none.json"));
  assert.deepEqual(a.data, { approved: [], unapproved: [], note: "" });
  assert.deepEqual(loadSuggestions(join(root, "nope.json")), []);
  await writeFile(join(root, "bad.json"), "{{");
  assert.deepEqual(loadSuggestions(join(root, "bad.json")), []);
  await writeFile(join(root, "s.json"), JSON.stringify({ suggestions: ["plain text", { provider: "greenpt", id: "x", action: "unapprove eu", reason: "US owner" }, { provider: "a", id: "b", status: "dismissed" }] }));
  assert.deepEqual(loadSuggestions(join(root, "s.json")), ["plain text", "greenpt/x: unapprove eu US owner"]);
  await rm(root, { recursive: true });
});
