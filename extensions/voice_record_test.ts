// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Pure helpers + daemon client of the voice-answers TUI. Run (from this directory):
//   node --experimental-strip-types --test voice_record_test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createServer } from "node:net";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PI_PARENT_URL } from "./test_pi_pkg.ts";
import type { Span } from "./voice_record.ts";

registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith("@earendil-works/")) return next(spec, { ...ctx, parentURL: PI_PARENT_URL });
    return next(spec, ctx);
  },
});
const { visibleWidth } = await import("@earendil-works/pi-tui");
const V = await import("./voice_record.ts");

const KEY_RE = /^pi__[A-Za-z0-9_-]{1,40}__[A-Za-z0-9._-]{1,40}$/;
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

process.env.VA_CAPTURE_CMD = "/usr/bin/true"; // tests never spawn the real capture daemon

test("fmtClock renders mm:ss", () => {
  assert.equal(V.fmtClock(0), "00:00");
  assert.equal(V.fmtClock(3999), "00:03");
  assert.equal(V.fmtClock(75_000), "01:15");
  assert.equal(V.fmtClock(3_600_000), "60:00");
});

test("spinner cycles the ten braille frames", () => {
  assert.equal(V.SPINNER.length, 10);
  assert.equal(V.spinner(0), "⠋");
  assert.equal(V.spinner(10), "⠋");
  assert.equal(V.spinner(2), "⠹");
});

test("waveform: dB scale, so conversational speech (RMS ~0.03 = -30 dBFS) shows mid-height bars, faint noise stays low", () => {
  assert.ok(V.BARS.indexOf(V.waveform([0.03], 1)) >= 3, "speech at -30 dBFS reaches at least the 4th bar");
  assert.ok(V.BARS.indexOf(V.waveform([0.001], 1)) <= 1, "-60 dBFS noise stays at the floor");
  assert.ok(V.BARS.indexOf(V.waveform([0.1], 1)) > V.BARS.indexOf(V.waveform([0.03], 1)), "louder = taller");
});

test("waveform: newest levels, exactly `width` bars, bounds", () => {
  assert.equal(V.waveform([], 5), "     ");
  assert.equal(V.waveform([0, 1], 4), "  ▁█");
  assert.equal(V.waveform([0, 0, 0, 0, 0, 0, 1], 3), "▁▁█");
  for (const w of [1, 8, 40]) {
    const out = V.waveform(Array.from({ length: 96 }, (_, i) => (i % 11) / 10), w);
    assert.equal([...out].length, w);
    assert.ok([...out].every((c) => V.BARS.includes(c)));
  }
  assert.ok([...V.waveform([-3, 7, NaN], 3)].every((c) => V.BARS.includes(c)), "out-of-range input is clamped");
});

test("headerRule: right-aligned underlined labels, exact width, exact hit ranges", () => {
  for (const w of [40, 80, 120]) {
    for (const labels of [[{ id: "record" as const, text: "Record" }], [{ id: "gui" as const, text: "Switch to GUI" }, { id: "stop" as const, text: "Stop" }]]) {
      const { line, hits } = V.headerRule(w, labels, (s) => s);
      assert.equal(visibleWidth(line), w, `width ${w}`);
      assert.equal(hits.length, labels.length);
      const plain = strip(line);
      for (const [i, h] of hits.entries()) {
        assert.equal(h.id, labels[i].id);
        assert.equal([...plain].slice(h.x0, h.x1).join(""), labels[i].text, "hit range covers exactly the label");
      }
      assert.ok(plain.endsWith(" ───"), "trailing rule after the label");
      assert.ok(plain.startsWith("──────"), "leading rule");
      assert.match(line, /\x1b\[4m/, "labels are underlined");
    }
  }
});

test("headerRule: too narrow for the labels degrades to a plain rule without hits", () => {
  const { line, hits } = V.headerRule(10, [{ id: "gui", text: "Switch to GUI" }, { id: "stop", text: "Stop" }], (s) => s);
  assert.equal(strip(line), "─".repeat(10));
  assert.deepEqual(hits, []);
});

test("rangesFromMarks: each mark owns time until the next; adjacent same-question spans merge", () => {
  const r = V.rangesFromMarks([
    { t_ms: 3000, qkey: "a", kind: "click" }, { t_ms: 15000, qkey: "b", kind: "focus" },
    { t_ms: 40000, qkey: "a", kind: "click" }, { t_ms: 41000, qkey: "a", kind: "focus" },
  ], 50000);
  assert.deepEqual(r.get("a"), [[3000, 15000], [40000, 50000]]);
  assert.deepEqual(r.get("b"), [[15000, 40000]]);
});

test("rangesFromMarks: unsorted input, zero-length and past-the-end marks", () => {
  const r = V.rangesFromMarks([{ t_ms: 9000, qkey: "b", kind: "click" }, { t_ms: 1000, qkey: "a", kind: "click" }, { t_ms: 1000, qkey: "c", kind: "click" }, { t_ms: 70000, qkey: "d", kind: "click" }], 20000);
  assert.deepEqual(r.get("a"), undefined, "zero-length span dropped");
  assert.deepEqual(r.get("c"), [[1000, 9000]]);
  assert.deepEqual(r.get("b"), [[9000, 20000]]);
  assert.equal(r.has("d"), false);
});

test("rangesFromMarks (property): spans ordered, non-overlapping, inside [0,end], total <= end", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let n = 0; n < 200; n++) {
    const marks = Array.from({ length: Math.floor(rnd() * 12) }, () => ({ t_ms: Math.floor(rnd() * 60000), qkey: "k" + Math.floor(rnd() * 4), kind: "click" }));
    const end = Math.floor(rnd() * 60000);
    const all: Span[] = [];
    for (const spans of V.rangesFromMarks(marks, end).values()) {
      for (const [i, [a, b]] of spans.entries()) {
        assert.ok(a < b && a >= 0 && b <= end);
        if (i) assert.ok(spans[i - 1][1] < a, "same-question spans are separated");
        all.push([a, b]);
      }
    }
    all.sort((x, y) => x[0] - y[0]);
    for (let i = 1; i < all.length; i++) assert.ok(all[i - 1][1] <= all[i][0], "no overlap between questions");
  }
});

test("fmtRanges: mm:ss-mm:ss list, open end shows now", () => {
  assert.equal(V.fmtRanges([[3000, 15000], [40000, 50000]], null), "00:03-00:15, 00:40-00:50");
  assert.equal(V.fmtRanges([[3000, 15000], [40000, 50000]], 50000), "00:03-00:15, 00:40-now");
  assert.equal(V.fmtRanges([], 1), "");
});

test("newNonce: 6 base36 characters, different per call", () => {
  const seen = new Set(Array.from({ length: 50 }, () => V.newNonce()));
  assert.ok(seen.size > 45);
  for (const n of seen) assert.match(n, /^[0-9a-z]{6}$/);
});

test("sanitizeSid / qkeyOf / toAdhoc: keys carry the box nonce and match the server regex", () => {
  assert.equal(V.sanitizeSid("ab/c d.é"), "ab_c_d__");
  assert.equal(V.sanitizeSid("x".repeat(80)).length, 40);
  assert.equal(V.sanitizeSid(""), "pi");
  assert.equal(V.qkeyOf("sid", "ab12cd", 3), "pi__sid__bab12cdq3");
  const specs = [{ question: "Apple?", options: [{ label: "a1" }, { label: "a2" }] }, { question: "Pear?", options: [] }];
  const qs = V.toAdhoc("pi001123/x y", "k1k1k1", specs);
  assert.deepEqual(qs.map((q) => q.key), ["pi__pi001123_x_y__bk1k1k1q0", "pi__pi001123_x_y__bk1k1k1q1"]);
  assert.ok(qs.every((q) => KEY_RE.test(q.key)));
  assert.deepEqual(qs[0], { key: qs[0].key, q: "Apple?", options: ["a1", "a2"], default: null, item_title: "" });
  for (let g = 0; g < 100; g++) assert.ok(KEY_RE.test(V.qkeyOf("s".repeat(90), V.newNonce(), g)));
});

test("keyPrefix / groupOfKey: only keys of this box (same pi session, same nonce) map back to a group", () => {
  assert.equal(V.keyPrefix("sid", "ab12cd"), "pi__sid__bab12cdq");
  assert.ok(V.qkeyOf("sid", "ab12cd", 7).startsWith(V.keyPrefix("sid", "ab12cd")));
  assert.equal(V.groupOfKey("sid", "ab12cd", V.qkeyOf("sid", "ab12cd", 7)), 7);
  assert.equal(V.groupOfKey("sid", "ab12cd", V.qkeyOf("sid", "zzzzzz", 7)), -1, "an earlier box of the same pi session");
  assert.equal(V.groupOfKey("sid", "ab12cd", "pi__other__bab12cdq1"), -1);
  assert.equal(V.groupOfKey("sid", "ab12cd", "foreign__x"), -1);
});

// ---- daemon client against a fake daemon on a unix socket ----
import { Server } from "node:net";
async function fakeDaemon() {
  const dir = mkdtempSync(join(tmpdir(), "vr-"));
  const seen: any[] = [];
  const srv: Server = createServer((c) => {
    let buf = "";
    c.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); seen.push(m); c.write(JSON.stringify({ ok: true, echo: m.cmd }) + "\n"); } });
  });
  await new Promise<void>((r) => srv.listen(join(dir, "ctl.sock"), r));
  return { dir, seen, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

test("client.request: one JSON line out, one JSON line back", async () => {
  const f = await fakeDaemon();
  process.env.VA_CAPTURE_DIR = f.dir;
  try {
    const res = await V.daemon().request({ cmd: "status" });
    assert.deepEqual(res, { ok: true, echo: "status" });
    assert.deepEqual(f.seen, [{ cmd: "status" }]);
  } finally { await f.close(); }
});

test("client.request: dead socket runs the ensure command once, then retries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vr-"));
  const marker = join(dir, "ensured");
  const script = join(dir, "ensure.sh");
  // the fake `ensure` starts nothing: the retry must fail cleanly, but the command must have been run
  writeFileSync(script, `#!/bin/sh\necho "$@" > ${marker}\n`); chmodSync(script, 0o755);
  process.env.VA_CAPTURE_DIR = dir; process.env.VA_CAPTURE_CMD = script;
  try {
    await assert.rejects(V.daemon().request({ cmd: "status" }));
    assert.equal(readFileSync(marker, "utf8").trim(), "ensure");
  } finally { process.env.VA_CAPTURE_CMD = "/usr/bin/true"; }
});

test("client.readState / readLevels read the daemon files, tolerate absence", () => {
  const dir = mkdtempSync(join(tmpdir(), "vr-"));
  process.env.VA_CAPTURE_DIR = dir;
  assert.equal(V.daemon().readState(), null);
  assert.deepEqual(V.daemon().readLevels(), { t_ms: 0, levels: [] });
  writeFileSync(join(dir, "state.json"), JSON.stringify({ state: "recording", elapsed_ms: 5, marks: [] }));
  writeFileSync(join(dir, "levels.json"), JSON.stringify({ t_ms: 5, frame_ms: 50, levels: [0.1, 0.2] }));
  assert.equal(V.daemon().readState()?.state, "recording");
  assert.deepEqual(V.daemon().readLevels(), { t_ms: 5, levels: [0.1, 0.2] });
  writeFileSync(join(dir, "state.json"), "{broken");
  assert.equal(V.daemon().readState(), null);
});

test("isStale: only a state with an old updated_epoch_ms counts as a silent daemon", () => {
  const now = 1_000_000;
  assert.equal(V.isStale(null, now), false);
  assert.equal(V.isStale({ state: "recording" }, now), false, "no timestamp: unknown, not stale");
  assert.equal(V.isStale({ state: "recording", updated_epoch_ms: now - 1000 }, now), false);
  assert.equal(V.isStale({ state: "recording", updated_epoch_ms: now - V.hooks.staleMs - 1 }, now), true);
});

// ---- live transcript under the question + one-line instructions ----
test("headerRule: one-line hint on the left, labels and hits unchanged, exact width", () => {
  const labels = [{ id: "record" as const, text: "Record" }];
  for (const w of [60, 100, 160]) {
    const bare = V.headerRule(w, labels, (s) => s);
    const { line, hits } = V.headerRule(w, labels, (s) => s, "⌥M starts: speak, click a question to aim, ⌥M ends");
    assert.equal(visibleWidth(line), w);
    assert.deepEqual(hits, bare.hits, "the label stays clickable at the same columns");
    const plain = strip(line);
    assert.ok(plain.startsWith("── "), "hint starts after a short rule");
    assert.ok(plain.includes("⌥M starts") || plain.includes("…"), "hint shown (or cut with …)");
    assert.ok(plain.endsWith("Record ───"));
  }
  const narrow = V.headerRule(40, labels, (s) => s, "x".repeat(200));
  assert.equal(visibleWidth(narrow.line), 40);
  assert.ok(strip(narrow.line).includes("…"), "a long hint is cut with …");
});

test("recHint: one line per state, each says how to stop or what happens next", () => {
  assert.equal(V.recHint("idle"), "");
  assert.match(V.recHint("recording"), /click a question/i);
  assert.match(V.recHint("recording"), /⌥M/);
  for (const s of ["idle", "starting", "recording", "finalizing"] as const)
    for (const label of ["Record", "Stop", "Switch to GUI"]) assert.ok(!V.recHint(s).includes(label), `hint never repeats the link "${label}"`);
  assert.match(V.recHint("finalizing"), /Submit|review/i);
  for (const s of ["idle", "starting", "recording", "finalizing"] as const) assert.ok(!V.recHint(s).includes("\n"));
});

test("liveTextByKey: rows grouped per question in time order, unattributed and empty skipped", () => {
  const m = V.liveTextByKey([
    { t0_ms: 2000, t1_ms: 3000, text: " pears ", qkey: "b" },
    { t0_ms: 0, t1_ms: 900, text: "apples", qkey: "a" },
    { t0_ms: 900, t1_ms: 1500, text: "are  red", qkey: "a" },
    { t0_ms: 1600, t1_ms: 1700, text: "lost", qkey: null },
    { t0_ms: 1700, t1_ms: 1800, text: "   ", qkey: "c" },
  ]);
  assert.equal(m.get("a"), "apples are red");
  assert.equal(m.get("b"), "pears");
  assert.equal(m.has("c"), false);
  assert.equal(m.size, 2);
});

test("daemon.readPartials: rows of the given session only", () => {
  const dir = mkdtempSync(join(tmpdir(), "vap"));
  const d = V.daemon(dir);
  assert.deepEqual(d.readPartials("s1"), []);
  writeFileSync(join(dir, "partials.json"), JSON.stringify({ sid: "s1", rows: [{ t0_ms: 0, t1_ms: 1, text: "hi", qkey: "a" }] }));
  assert.deepEqual(d.readPartials("s1"), [{ t0_ms: 0, t1_ms: 1, text: "hi", qkey: "a" }]);
  assert.deepEqual(d.readPartials("other"), [], "a different recording's text never shows in this box");
  writeFileSync(join(dir, "partials.json"), "{broken");
  assert.deepEqual(d.readPartials("s1"), []);
});
