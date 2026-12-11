// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { ReadTracker, DEFAULT_PROFILE, normLine, profileFromEpisodes } from "./read_track.ts";

const L = (n: number, ch: string) => `${ch}`.repeat(1) + " " + "word ".repeat(Math.floor((n - 2) / 5)).trim();
const A = "Alpha line one says the builder finished the tracker core today", B = "Beta line two names the open question about eye tracking now", C = "Gamma line three lists the evidence file and the test command";
const screen = [A, B, C];   // ~186 chars → read needs ~6.2 s at 30 cps, skim ~2.5 s at 75 cps

function hold(tr: ReadTracker, lines: string[], ms: number, t0 = 0, opts = { active: true, scrollTop: 0, following: false }) {
  for (let t = t0; t <= t0 + ms; t += 500) tr.frame(lines, t, opts);
  return t0 + ms;
}

test("normLine strips ANSI, OSC, bullets, quote marks and extra spaces", () => {
  assert.equal(normLine("\x1b[2m> - **Bold**  text\x1b[0m "), "**Bold** text");
  assert.equal(normLine("\x1b]8;;file:///x\x07link\x1b]8;;\x07 │ tail"), "link │ tail");
  assert.equal(normLine("   • item"), "item");
});

test("a still screen held long enough to read → every line read", () => {
  const tr = new ReadTracker();
  hold(tr, screen, 7000);
  for (const l of screen) assert.equal(tr.grade(l), "read");
});

test("held only long enough to skim → skimmed, not read", () => {
  const tr = new ReadTracker();
  hold(tr, screen, 3500);
  for (const l of screen) assert.equal(tr.grade(l), "skimmed");
});

test("flicked past → scrolled; never on screen → unseen", () => {
  const tr = new ReadTracker();
  hold(tr, screen, 500);
  assert.equal(tr.grade(A), "scrolled");
  assert.equal(tr.grade("Delta never shown on the screen at any time"), "unseen");
});

test("inactive (window not in front / away) accrues nothing", () => {
  const tr = new ReadTracker();
  hold(tr, screen, 20000, 0, { active: false, scrollTop: 0, following: false });
  assert.equal(tr.grade(A), "scrolled");
});

test("fast user scrolling accrues nothing (dwell.js velocity cutoff)", () => {
  const tr = new ReadTracker();
  for (let i = 0; i < 40; i++) tr.frame(screen, i * 100, { active: true, scrollTop: i * 10, following: false });   // 100 rows/s
  assert.equal(tr.grade(A), "scrolled");
});

test("auto-follow while the session writes is not reading: no dwell credit, no episode", () => {
  const tr = new ReadTracker();
  for (let i = 0; i <= 16; i++) tr.frame(screen, i * 500, { active: true, scrollTop: i * 3, following: true });   // view pushed down by new output
  assert.equal(tr.grade(A), "scrolled");
  assert.equal(tr.episodes.length, 0);
});

test("auto-follow stops, view rests at the bottom → dwell counts again", () => {
  const tr = new ReadTracker();
  tr.frame(screen, 0, { active: true, scrollTop: 0, following: true });
  tr.frame(screen, 500, { active: true, scrollTop: 3, following: true });
  hold(tr, screen, 8000, 1000, { active: true, scrollTop: 3, following: true });
  assert.equal(tr.grade(A), "read");
});

test("session writing while the window is out of focus credits nothing, even at the very bottom", () => {
  const tr = new ReadTracker();
  for (let i = 0; i <= 40; i++) tr.frame(screen, i * 500, { active: false, scrollTop: i, following: true });
  assert.equal(tr.grade(A), "scrolled");
});

test("a sleep gap longer than 2 s is capped, not credited in full", () => {
  const tr = new ReadTracker();
  tr.frame(screen, 0, { active: true }); tr.frame(screen, 60000, { active: true });
  assert.notEqual(tr.grade(A), "read");
});

test("classify a report item spanning wrapped lines", () => {
  const tr = new ReadTracker();
  hold(tr, screen, 7000);
  const item = `${A} ${B}`;
  assert.equal(tr.classify(item).grade, "read");
  const half = `${A} and then a long tail that never appeared anywhere on screen at all, so most is unseen`;
  assert.equal(tr.classify(half).grade, "scrolled");
  assert.equal(tr.classify("completely new text never shown").grade, "unseen");
});

test("classify: skimmed item", () => {
  const tr = new ReadTracker();
  hold(tr, screen, 3500);
  const c = tr.classify(`${B} ${C}`);
  assert.equal(c.grade, "skimmed");
  assert.ok(c.skim > 0.6 && c.read < 0.8);
});

test("calibration: still then small downward scroll records an episode", () => {
  const tr = new ReadTracker();
  const t = hold(tr, screen, 4000);
  tr.frame([B, C, "Next new line arrives at the bottom of the view"], t + 500, { active: true, scrollTop: 1, following: false });
  assert.equal(tr.episodes.length, 1);
  assert.ok(tr.episodes[0] > 10 && tr.episodes[0] < 20, String(tr.episodes[0]));   // ~63 chars / 4 s ≈ 16 cps
});

test("profileFromEpisodes: needs 15, clamps, skim = 2.5x", () => {
  assert.deepEqual(profileFromEpisodes([20, 20], DEFAULT_PROFILE), DEFAULT_PROFILE);
  const p = profileFromEpisodes(Array(15).fill(20), DEFAULT_PROFILE);
  assert.equal(p.readCps, 25); assert.equal(p.skimCps, 62.5); assert.match(p.source, /n=15/);
  assert.equal(profileFromEpisodes(Array(20).fill(100), DEFAULT_PROFILE).readCps, 45);
});

test("toJSON/fromJSON round trip keeps grades", () => {
  const tr = new ReadTracker();
  hold(tr, screen, 3500);
  const back = ReadTracker.fromJSON(JSON.parse(JSON.stringify(tr.toJSON())));
  assert.equal(back.grade(A), "skimmed");
});

test("key cap: oldest keys dropped beyond the cap", () => {
  const tr = new ReadTracker(DEFAULT_PROFILE, 50);
  for (let i = 0; i < 100; i++) tr.frame([`unique line number ${i} with enough text`], i * 500, { active: true });
  assert.equal(tr.grade("unique line number 0 with enough text"), "unseen");
  assert.notEqual(tr.grade("unique line number 99 with enough text"), "unseen");
});
test("calibration: a big jump (more than half the view) is no reading episode", () => {
  const tr = new ReadTracker();
  const t = hold(tr, screen, 4000);
  tr.frame(screen, t + 500, { active: true, scrollTop: 2, following: false });
  assert.equal(tr.episodes.length, 0);
});

test("a scroll burst keeps blocking credit for 250 ms after the last step", () => {
  const tr = new ReadTracker();
  tr.frame(screen, 0, { active: true, scrollTop: 0 });
  tr.frame(screen, 100, { active: true, scrollTop: 10 });   // 100 rows/s → scrolling
  tr.frame(screen, 200, { active: true, scrollTop: 10 });
  tr.frame(screen, 300, { active: true, scrollTop: 10 });
  assert.equal(tr.creditMs(A), 0);
  tr.frame(screen, 600, { active: true, scrollTop: 10 });
  assert.ok(tr.creditMs(A) > 0);
});
void L;

// --- 2026-12-11: sticky grey for read lines that left the view, copy + screenshot signals ---
import { dimLine } from "./read_track.ts";

test("a read line turns grey only after it leaves the view, and stays grey when it comes back", () => {
  const tr = new ReadTracker();
  const t = hold(tr, screen, 7000);
  assert.equal(tr.isGrey(A), false, "still on screen: not grey while being read");
  tr.frame([B, C, "Next new line arrives at the bottom of the view"], t + 500, { active: true, scrollTop: 1 });
  assert.equal(tr.isGrey(A), true);
  assert.equal(tr.isGrey(B), false);
  tr.frame(screen, t + 1000, { active: true, scrollTop: 0 });
  assert.equal(tr.isGrey(A), true, "scrolled back up: still grey");
});

test("a merely scrolled line that leaves the view does not turn grey", () => {
  const tr = new ReadTracker();
  hold(tr, screen, 500);
  tr.frame([C], 1000, { active: true, scrollTop: 2 });
  assert.equal(tr.isGrey(A), false);
});

test("copying marks the copied lines read", () => {
  const tr = new ReadTracker();
  tr.markCopied(`${A}\n${B}`);
  assert.equal(tr.grade(A), "read"); assert.equal(tr.grade(B), "read");
  assert.equal(tr.grade(C), "unseen");
});

test("a screenshot lifts the visible lines to at least skimmed, never lowers read", () => {
  const tr = new ReadTracker();
  hold(tr, [A], 7000);
  tr.markScreenshot(screen);
  assert.equal(tr.grade(A), "read"); assert.equal(tr.grade(B), "skimmed"); assert.equal(tr.grade(C), "skimmed");
});

test("grey state survives toJSON/fromJSON", () => {
  const tr = new ReadTracker();
  const t = hold(tr, screen, 7000);
  tr.frame([C], t + 500, { active: true, scrollTop: 2 });
  assert.equal(ReadTracker.fromJSON(JSON.parse(JSON.stringify(tr.toJSON()))).isGrey(A), true);
});

test("dimLine keeps faint across resets inside the line", () => {
  assert.equal(dimLine("ab"), "\x1b[2mab\x1b[22m");
  assert.equal(dimLine("\x1b]133;A\x07you"), "\x1b]133;A\x07\x1b[2myou\x1b[22m", "OSC 133 prompt mark stays at the line start");
  assert.equal(dimLine("a\x1b[0mb\x1b[1;22mc\x1b[31md"), "\x1b[2ma\x1b[0m\x1b[2mb\x1b[1;22m\x1b[2mc\x1b[31md\x1b[22m");
});
