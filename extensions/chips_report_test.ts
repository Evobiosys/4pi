// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
// node --test chips_report_test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { chipsState, hasDecisionLine, reporterArgs, reportOff, makeReporter, reportsHere } from "./chips_report.ts";

const f = (working = false, asking = false, decision = false) => ({ working, asking, decision });

test("turn running -> work", () => assert.equal(chipsState(f(true)), "work"));
test("turn ended, nothing open -> wait", () => assert.equal(chipsState(f()), "wait"));
test("question box open -> ask (also while the turn is suspended on it)", () => { assert.equal(chipsState(f(false, true)), "ask"); assert.equal(chipsState(f(true, true)), "ask"); });
test("last reply carries a decision line while idle -> ask", () => assert.equal(chipsState(f(false, false, true)), "ask"));
test("working beats a stale decision flag", () => assert.equal(chipsState(f(true, false, true)), "work"));

test("decision line: ❗ at line start, bullet allowed; not mid-sentence", () => {
  assert.equal(hasDecisionLine("text\n❗ Decide this"), true);
  assert.equal(hasDecisionLine("- ❗ Decide"), true);
  assert.equal(hasDecisionLine("a ❗ in the middle"), false);
  assert.equal(hasDecisionLine("❕ action only"), false);
});

test("reporter args", () => {
  assert.deepEqual(reporterArgs("work", 123), ["work", "--harness", "pi", "--pid", "123"]);
  assert.deepEqual(reporterArgs("clear", 123), ["clear", "--harness", "pi"]);
});

test("off switch: env 0 or file", () => {
  assert.equal(reportOff({ DESKTOPCHIPS_REPORT: "0" }, () => false), true);
  assert.equal(reportOff({}, (p) => p.endsWith("/.pi/state/chips-report.off")), true);
  assert.equal(reportOff({ DESKTOPCHIPS_REPORT: "1" }, () => false), false);
  assert.equal(reportOff({}, () => false), false);
});

function harness(delayMs = 300) {
  const runs: string[] = []; let t: { f: () => void; ms: number } | null = null; let cleared = 0;
  const r = makeReporter({ run: (s) => runs.push(s), delayMs, setTimer: (fn, ms) => (t = { f: fn, ms }), clearTimer: () => { t = null; cleared++; } });
  return { r, runs, fire: () => { const x = t; t = null; x?.f(); }, pending: () => t, cleared: () => cleared };
}

test("set schedules a debounced send, nothing at once", () => {
  const h = harness(); h.r.set("work");
  assert.equal(h.runs.length, 0); assert.equal(h.pending()?.ms, 300);
  h.fire(); assert.deepEqual(h.runs, ["work"]); assert.equal(h.r.last(), "work");
});
test("flicker work->wait->work within the delay sends nothing new", () => {
  const h = harness(); h.r.set("work"); h.fire();
  h.r.set("wait"); h.r.set("work"); h.fire();
  assert.deepEqual(h.runs, ["work"]);
});
test("latest state wins inside the window", () => {
  const h = harness(); h.r.set("work"); h.fire(); h.r.set("ask"); h.r.set("wait"); h.fire();
  assert.deepEqual(h.runs, ["work", "wait"]);
});
test("same state twice is not resent", () => {
  const h = harness(); h.r.set("wait"); h.fire(); h.r.set("wait"); assert.equal(h.pending(), null);
});
test("flush sends at once and cancels the pending timer", () => {
  const h = harness(); h.r.set("work"); h.r.flush("clear");
  assert.deepEqual(h.runs, ["clear"]); assert.equal(h.pending(), null); assert.equal(h.r.last(), "clear");
});
test("flush clear twice sends once", () => {
  const h = harness(); h.r.flush("clear"); h.r.flush("clear"); assert.equal(h.runs.length, 1);
});

// extension wiring with a fake pi (no pi runtime): events -> reporter states
import { install } from "./chips-report-extension.ts";
const tui = (branch: any[] = [], mode = "tui") => ({ mode, sessionManager: { getBranch: () => branch } });
function fakePi(env: Record<string, string | undefined> = {}) {
  const on: Record<string, Function> = {}, ev: Record<string, Function> = {};
  const pi: any = { on: (n: string, h: Function) => { on[n] = h; }, events: { on: (n: string, h: Function) => { ev[n] = h; } } };
  const runs: string[] = []; let t: (() => void) | null = null;
  install(pi, { env, run: (s) => runs.push(s), setTimer: (f) => { t = f; return 1; }, clearTimer: () => { t = null; } });
  const fire = () => { const f = t; t = null; f?.(); };
  return { on, ev, runs, fire };
}
test("wiring: start -> wait, turn -> work, settle -> wait, question -> ask, shutdown -> clear", () => {
  const p = fakePi();
  p.on.session_start({}, tui()); p.fire();
  p.on.agent_start(); p.fire();
  p.on.agent_end({ messages: [{ role: "assistant", content: "done" }] }); p.on.agent_settled(); p.fire();
  p.on.agent_start(); p.fire();
  p.ev["question:state"]({ open: true }); p.fire();
  p.ev["question:state"]({ open: false }); p.on.agent_settled(); p.fire();
  p.on.session_shutdown(); 
  assert.deepEqual(p.runs, ["wait", "work", "wait", "work", "ask", "wait", "clear"]);
});
test("wiring: ❗ decision line in the last reply -> ask while idle; next turn clears it", () => {
  const p = fakePi();
  p.on.session_start({}, tui()); p.fire();
  p.on.agent_start(); p.fire();
  p.on.agent_end({ messages: [{ role: "assistant", content: [{ text: "❗ pick one" }] }] }); p.on.agent_settled(); p.fire();
  p.on.agent_start(); p.fire();
  assert.deepEqual(p.runs, ["wait", "work", "ask", "work"]);
});
test("wiring: /reload recovers the decision flag from the last assistant message", () => {
  const p = fakePi();
  p.on.session_start({}, tui([{ type: "message", message: { role: "assistant", content: "❗ open" } }])); p.fire();
  assert.deepEqual(p.runs, ["ask"]);
});

// review6: subagents (pi -p children, same controlling tty, same Terminal window) and print/json runs must not report:
// a subagent's wait/clear would overwrite the parent's work dot and its clear would stop the parent's heartbeat loop.
test("reportsHere: interactive TUI top-level session only", () => {
  assert.equal(reportsHere("tui", {}), true);
  assert.equal(reportsHere("tui", { PI_SUBAGENT_DEPTH: "0" }), true);
  assert.equal(reportsHere("tui", { PI_SUBAGENT_DEPTH: "1" }), false);
  assert.equal(reportsHere("print", {}), false);
  assert.equal(reportsHere("json", {}), false);
  assert.equal(reportsHere("rpc", {}), false);
  assert.equal(reportsHere(undefined, {}), false);
});
test("wiring: a subagent (PI_SUBAGENT_DEPTH>0) reports nothing, not even clear at shutdown", () => {
  const p = fakePi({ PI_SUBAGENT_DEPTH: "1" });
  p.on.session_start({}, tui()); p.fire();
  p.on.agent_start(); p.fire(); p.on.agent_settled(); p.fire();
  p.on.session_shutdown({ reason: "quit" });
  assert.deepEqual(p.runs, []);
});
test("wiring: print mode (pi -p) reports nothing", () => {
  const p = fakePi();
  p.on.session_start({}, tui([], "print")); p.fire();
  p.on.agent_start(); p.fire(); p.on.agent_settled(); p.fire();
  p.on.session_shutdown({ reason: "quit" });
  assert.deepEqual(p.runs, []);
});
test("wiring: events before session_start report nothing", () => {
  const p = fakePi();
  p.on.agent_start(); p.fire();
  assert.deepEqual(p.runs, []);
});
