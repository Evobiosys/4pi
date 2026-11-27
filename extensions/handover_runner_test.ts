// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// node --test handover_runner_test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writerChoice, blockerDeadline, isApproval, mmss, renameOldHandovers, patchRenamedRefs, firstPrompt, launchArgv, launchScriptText, parseLaunched, runnerArgv, runnerWritePrompt, launcherLines, integrateBlock, clickOnStart, handoverPathIn, START_BUTTON, CACHE_MINUTES } from "./handover_runner.ts";

test("writerChoice: warm cache → main, cold → runner, small model → main, force wins", () => {
  const now = 1_000_000_000;
  assert.equal(writerChoice({ now, lastAssistantAt: now - 60_000, modelId: "claude-fable-5-1" }), "main");
  assert.equal(writerChoice({ now, lastAssistantAt: now - (CACHE_MINUTES + 1) * 60_000, modelId: "claude-fable-5-1" }), "runner");
  assert.equal(writerChoice({ now, lastAssistantAt: now - 3_600_000, modelId: "claude-sonnet-5-5" }), "main");
  assert.equal(writerChoice({ now, modelId: "claude-opus-5-5" }), "main");
  assert.equal(writerChoice({ now, lastAssistantAt: now, modelId: "claude-fable-5-1", force: "runner" }), "runner");
});

test("blockerDeadline: 10 min present, 1 min AFK", () => {
  assert.equal(blockerDeadline(0, false), 600_000);
  assert.equal(blockerDeadline(0, true), 60_000);
});

test("isApproval + mmss", () => {
  for (const t of ["ok", "OK!", " good ", "go", "yes", "y", "fine."]) assert.equal(isApproval(t), true, t);
  for (const t of ["", "use port 5250", "ok but use 5250", "okay the blocker is wrong"]) assert.equal(isApproval(t), false, t);
  assert.equal(mmss(600_000), "10:00"); assert.equal(mmss(59_400), "1:00"); assert.equal(mmss(-5), "0:00");
});

test("renameOldHandovers + patchRenamedRefs", () => {
  const d = mkdtempSync(join(tmpdir(), "ho-"));
  writeFileSync(join(d, "HANDOVER-20261031_0829.txt"), "old");
  writeFileSync(join(d, "old_HANDOVER-20261030_0900.txt"), "older");
  writeFileSync(join(d, "HANDOVER-20261031_0700.txt"), "another session's, still in use");
  writeFileSync(join(d, "HANDOVER-20261101_1200.txt"), "see HANDOVER-20261031_0829.txt and HANDOVER-20261031_0829.txt");
  const r = renameOldHandovers(d, join(d, "HANDOVER-20261101_1200.txt"), [join(d, "HANDOVER-20261031_0829.txt"), join(d, "HANDOVER-20261101_1200.txt")]);
  assert.deepEqual(r, [["HANDOVER-20261031_0829.txt", "old_HANDOVER-20261031_0829.txt"]]);
  assert.ok(existsSync(join(d, "HANDOVER-20261031_0700.txt")), "another session's handover stays");
  assert.ok(existsSync(join(d, "old_HANDOVER-20261031_0829.txt")) && !existsSync(join(d, "HANDOVER-20261031_0829.txt")));
  assert.equal(patchRenamedRefs(join(d, "HANDOVER-20261101_1200.txt"), r), 2);
  assert.equal(readFileSync(join(d, "HANDOVER-20261101_1200.txt"), "utf8"), "see old_HANDOVER-20261031_0829.txt and old_HANDOVER-20261031_0829.txt");
  assert.deepEqual(renameOldHandovers(d, join(d, "HANDOVER-20261101_1200.txt"), [join(d, "HANDOVER-20261031_0829.txt")]), []);   // idempotent
});

test("firstPrompt carries task, path, blockers, answer", () => {
  const p = firstPrompt({ task: "fix X", path: "/c/HANDOVER-1.txt", blockers: ["which port?"], answer: "5250", overriddenAt: "12:10" });
  assert.match(p, /^Implement: fix X\n\nwith this context: \/c\/HANDOVER-1.txt\n/);
  assert.ok(p.includes("- which port?") && p.includes("at 12:10") && p.includes("the user answered them") && p.includes("The user's answer in the blocker box: 5250"));
  assert.ok(firstPrompt({ task: "t", path: "/p", blockers: ["b"] }).includes("not answered by the user"));
  assert.equal(firstPrompt({ task: "t", path: "/p", blockers: [] }), "Implement: t\n\nwith this context: /p");
});

test("launchArgv + terminalScript quote safely", () => {
  const argv = launchArgv({ model: { provider: "claude-bridge", id: "claude-fable-5-1" }, level: "high", promptFile: "/tmp/it's.txt" });
  assert.deepEqual(argv, ["pi", "--model", "'claude-bridge/claude-fable-5-1'", "--thinking", "'high'", `"$(cat '/tmp/it'\\''s.txt')"`]);
  assert.deepEqual(launchArgv({ promptFile: "/tmp/p" }), ["pi", `"$(cat '/tmp/p')"`]);
  assert.deepEqual(launchArgv({ model: { provider: "local-llm", id: "model-x" }, promptFile: "/p" }).slice(0, 3), ["pi", "--model", "'local-llm/model-x'"]);
  const s = launchScriptText("/Users/x/dir \"q\"", argv);
  assert.ok(s.startsWith("#!/bin/zsh -l\n") && s.includes("cd '/Users/x/dir \"q\"' || exit 1\n") && s.includes("exec pi --model") && !s.includes("activate") && !s.includes("front window"));
  assert.equal(parseLaunched("LAUNCHED window 4242\n"), "4242");
  assert.equal(parseLaunched("launch failed: no process\n"), undefined);
});

test("runnerArgv + runnerWritePrompt", () => {
  const a = runnerArgv({ prompt: "P", bridge: "/b", guard: "/g" });
  assert.deepEqual(a.slice(0, 2), ["-p", "--no-session"]); assert.ok(a.includes("--no-extensions") && a.includes("/b") && a.includes("/g") && a.at(-1) === "P" && a.includes("claude-bridge/claude-sonnet-5-5"));
  const p = runnerWritePrompt("BASE", { lastReply: "☑️ Report\n- did a", roadFile: "/r.md", sessionFile: "/s.jsonl" });
  assert.ok(p.includes("not the main session") && p.includes("BASE") && p.includes("=== LAST REPLY OF THE MAIN SESSION") && p.includes("- did a") && p.includes("/r.md") && p.includes("/s.jsonl"));
});

test("clickOnStart: last line, button columns only", () => {
  assert.equal(clickOnStart({ type: "click", x: 5, y: 7 }, 8), true);
  assert.equal(clickOnStart({ type: "click", x: 2 + START_BUTTON.length, y: 7 }, 8), false);
  assert.equal(clickOnStart({ type: "click", x: 5, y: 6 }, 8), false);
  assert.equal(clickOnStart({ type: "scroll", x: 5, y: 7 }, 8), false);
});

test("handoverPathIn: marker first (spaces ok), bare token fallback", () => {
  assert.equal(handoverPathIn("Implement: /merge pi1 x\n\nwith this context: /Users/a b/HANDOVER-20261101_1200.txt"), "/Users/a b/HANDOVER-20261101_1200.txt");
  assert.equal(handoverPathIn("Continue from the handover: /c/HANDOVER-20261101_1200_pi001101d.txt"), "/c/HANDOVER-20261101_1200_pi001101d.txt");
  assert.equal(handoverPathIn("nothing here"), undefined);
  assert.equal(handoverPathIn("Implement: x\n\nwith this context: /w b/HANDOVER-wave30-from-main-d377258f_2026-11-03.txt"), "/w b/HANDOVER-wave30-from-main-d377258f_2026-11-03.txt");
  assert.equal(handoverPathIn("see /c/HANDOVER-wave30_x.txt now"), "/c/HANDOVER-wave30_x.txt");
  assert.equal(handoverPathIn("see /c/old_HANDOVER-20261101_1200.txt and old_HANDOVER-a.txt"), undefined);
  assert.equal(handoverPathIn("with this context: /c/HANDOVER-a-first-prompt.txt"), undefined);
});

test("firstPrompt appends text typed during the handover", () => {
  const p = firstPrompt({ task: "t", path: "/p", blockers: [], typed: " also Y " });
  assert.ok(p.endsWith("while the handover was being written (part of the task):\nalso Y"));
  assert.ok(!firstPrompt({ task: "t", path: "/p", blockers: [], typed: "  " }).includes("typed"));
});

import { estimateSeconds, fmtDur, DEFAULT_EST_SEC } from "./handover_runner.ts";
test("estimateSeconds: default without history, median of the last 9 otherwise", () => {
  assert.equal(estimateSeconds([], "runner"), DEFAULT_EST_SEC.runner);
  assert.equal(estimateSeconds([100, 200, 900], "runner"), 200);
  assert.equal(estimateSeconds([9999, 9999, 100, 100, 100, 100, 100, 300, 300, 300, 300], "main"), 100);   // only the last 9 count
  assert.equal(estimateSeconds([0, 1], "main"), 10);   // floor
});
test("fmtDur renders m:ss", () => {
  assert.equal(fmtDur(0), "0:00");
  assert.equal(fmtDur(75.4), "1:15");
  assert.equal(fmtDur(600), "10:00");
});

test("launcherLines: parses the line with trailing superscripts", () => {
  const t = " - Launcher: new pi session window 251286 from HANDOVER-20261116_0940.txt³³⁸.\nother";
  assert.deepEqual(launcherLines(t), [{ window: "251286", file: "HANDOVER-20261116_0940.txt" }]);
  assert.deepEqual(launcherLines("none"), []);
});

test("integrateBlock + runnerWritePrompt: INTEGRATE names the resolved file (old_ variant too)", () => {
  const d = mkdtempSync(join(tmpdir(), "hl-"));
  writeFileSync(join(d, "old_HANDOVER-a.txt"), "x");
  writeFileSync(join(d, "HANDOVER-b.txt"), "x");
  const reply = "Launcher: new pi session window 12 from HANDOVER-a.txt²\nLauncher: new pi session window 13 from HANDOVER-b.txt\nLauncher: new pi session window 14 from HANDOVER-zz.txt";
  const b = integrateBlock(reply, d);
  assert.ok(b.includes("INTEGRATE") && b.includes(join(d, "old_HANDOVER-a.txt")) && b.includes(join(d, "HANDOVER-b.txt")) && b.includes("HANDOVER-zz.txt") && b.includes("window 12"));
  assert.equal(integrateBlock("nothing", d), "");
  const p = runnerWritePrompt("BASE", { lastReply: reply, roadFile: "r", sessionFile: "", cwd: d });
  assert.ok(p.includes("INTEGRATE") && p.includes(join(d, "HANDOVER-b.txt")));
  assert.ok(!runnerWritePrompt("BASE", { lastReply: "x", roadFile: "r", sessionFile: "" }).includes("INTEGRATE"));
});
