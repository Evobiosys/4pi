// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// question_extension_test.ts — drives the real question tool (execute + its TUI component) headlessly.
// Run (from this directory):
//   node --experimental-strip-types --test question_extension_test.ts
// Fake ctx.ui.custom captures the component; keys and mouse events go straight into it.

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// pi package location: env PI_PKG_DIR, else the global npm root
const PI_PKG_DIR = process.env.PI_PKG_DIR ?? `${execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim()}/@earendil-works/pi-coding-agent`;

registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith("@earendil-works/") || spec === "typebox") {
      return next(spec, { ...ctx, parentURL: `${pathToFileURL(PI_PKG_DIR).href}/dist/index.js` });
    }
    return next(spec, ctx);
  },
});
const { default: question } = await import("./question-extension.ts");
const VR = await import("./voice_record.ts");
import { createServer } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DOWN = "\x1b[B", UP = "\x1b[A", ENTER = "\r";
const flush = () => new Promise((r) => setTimeout(r, 0));
const Q = (q: string, n = 2) => ({ question: q, options: Array.from({ length: n }, (_, i) => ({ label: `${q[0].toLowerCase()}${i + 1}` })) });

let live: any[] = []; // every box opened by the current test
afterEach(async () => { for (const c of live) c.handleInput("\x1b\x1b"); live = []; await flush(); await flush(); }); // ⌥Esc: the open box closes, module state resets

function rig(rows = 40) {
  const tools: any[] = []; const sent: any[] = []; const comps: any[] = []; const calls: Promise<any>[] = []; let box = "";
  const pi = { registerTool: (t: any) => tools.push(t), events: { emit() {} }, sendMessage: (m: any) => sent.push(m) };
  question(pi as any);
  const tui = { requestRender() {}, terminal: { rows, columns: 100 } };
  const theme = { fg: (c: string, s: string) => (globalThis as any).__tagColors ? `<${c}>${s}</${c}>` : s, bold: (s: string) => s };
  const ctx = {
    mode: "tui",
    sessionManager: { getSessionId: () => "PISID" },
    ui: {
      getEditorText: () => box, setEditorText: (t: string) => { box = t; }, setWidget() {}, onTerminalInput: () => () => {},
      custom: (factory: any) => new Promise((res) => { const c = factory(tui, theme, {}, res); comps.push(c); live.push(c); }),
    },
  };
  const call = (params: any) => { const p = tools[0].execute("id", params, undefined, undefined, ctx); calls.push(p); return p; };
  const cursorLine = (c: any) => c.render(100).find((l: string) => l.startsWith("  > ")) ?? "";
  return { call, calls, sent, comps, cursorLine };
}

test("a second async wave joins the open box: one box, one Submit, one answers message", async () => {
  const r = rig();
  await r.call({ questions: [Q("Apple?")], startedWork: ["x"] }); await flush();
  await r.call({ questions: [Q("Berry?")], startedWork: ["y"] }); await flush();
  assert.equal(r.comps.length, 1, "only one box opens");
  const c = r.comps[0];
  const text = c.render(100).join("\n");
  assert.match(text, /Apple\?/); assert.match(text, /Berry\?/);
  c.handleInput(ENTER); c.handleInput(ENTER); c.handleInput(ENTER); // a1, b1 (single select jumps on), Submit
  await flush(); await flush();
  assert.equal(r.sent.length, 1, "one message for both waves");
  assert.match(r.sent[0].content, /Apple\?\nUser selected: a1/);
  assert.match(r.sent[0].content, /Berry\?\nUser selected: b1/);
});

test("a wave added while the box is open lands at the bottom, before Ω", async () => {
  const r = rig();
  await r.call({ questions: [Q("Apple?")], startedWork: ["x"] }); await flush();
  const c = r.comps[0];
  c.render(100);
  await r.call({ questions: [Q("Berry?")], startedWork: ["y"] }); await flush();
  const text = c.render(100).join("\n");
  assert.ok(text.indexOf("Apple?") < text.indexOf("Berry?") && text.indexOf("Berry?") < text.indexOf("Anything else"));
  assert.match(r.cursorLine(c), /a1/, "the cursor stays where it was");
});

test("a sync wave joining an async box gets its own answer as the tool result", async () => {
  const r = rig();
  await r.call({ questions: [Q("Apple?")], startedWork: ["x"] }); await flush();
  const p = r.call({ questions: [Q("Berry?")] }); await flush();
  assert.equal(r.comps.length, 1);
  const c = r.comps[0];
  c.handleInput(ENTER); c.handleInput(DOWN); c.handleInput(ENTER); c.handleInput(ENTER); // a1, b2, Submit
  const res: any = await p;
  assert.match(res.content[0].text, /Berry\?\nUser selected: b2/);
  assert.doesNotMatch(res.content[0].text, /Apple/);
  await flush();
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0].content, /Apple\?\nUser selected: a1/);
  assert.doesNotMatch(r.sent[0].content, /Berry/);
});

test("after Submit the next call opens a fresh box", async () => {
  const r = rig();
  const p1 = r.call({ questions: [Q("Apple?")] }); await flush();
  const c = r.comps[0]; c.handleInput(ENTER); c.handleInput(ENTER); await p1;
  const p2 = r.call({ questions: [Q("Berry?")] }); await flush();
  assert.equal(r.comps.length, 2);
  r.comps[1].handleInput(ENTER); r.comps[1].handleInput(ENTER);
  assert.match((await p2 as any).content[0].text, /b1/);
});

test("↓ on the last line of an open custom line saves it and moves on", async () => {
  const r = rig();
  r.call({ questions: [Q("Apple?")] }); await flush();
  const c = r.comps[0];
  c.handleInput(DOWN); c.handleInput(DOWN); // custom row
  for (const ch of "hello") c.handleInput(ch);
  c.handleInput(DOWN);
  assert.match(r.cursorLine(c), /type a line/, "cursor left the editor to the row below");
  const text = c.render(100).join("\n");
  assert.match(text, /☒ 3\. ✎ hello/, "the typed line was saved and ticked");
  assert.doesNotMatch(text, /custom ✎/, "the editor is closed");
  c.handleInput(DOWN);
  assert.match(r.cursorLine(c), /Submit/, "↓ keeps moving down");
});

test("↑ on the first line of an open custom line saves it and moves up", async () => {
  const r = rig();
  r.call({ questions: [Q("Apple?")] }); await flush();
  const c = r.comps[0];
  c.handleInput(DOWN); c.handleInput(DOWN);
  for (const ch of "hi") c.handleInput(ch);
  c.handleInput(UP);
  assert.match(r.cursorLine(c), /✎ hi/, "lands on the saved line just above");
  c.handleInput(UP);
  assert.match(r.cursorLine(c), /a2/);
});

test("wheel over a short open editor scrolls the box", async () => {
  const r = rig(30);
  r.call({ questions: [Q("Apple?", 40)] }); await flush();
  const c = r.comps[0];
  for (let i = 0; i < 40; i++) c.handleInput(DOWN); // custom row at the end
  c.handleInput("x");
  const before = c.render(100);
  const above = (ls: string[]) => Number((ls.find((l) => /more above/.test(l)) ?? "0").replace(/\D+/g, " ").trim().split(" ")[0] || 0);
  const edY = before.findIndex((l: string) => /^ {4}.*\bx\b/.test(l) && !/custom/.test(l));
  assert.ok(edY > 0, "editor line found");
  c.handleMouse({ type: "wheel", wheelDelta: -3, x: 10, y: edY, button: "none" });
  assert.ok(above(c.render(100)) < above(before), "the box scrolled up");
});

test("⌥Esc cancels every wave: the sync call and one async message", async () => {
  const r = rig();
  await r.call({ questions: [Q("Apple?")], startedWork: ["x"] }); await flush();
  const p = r.call({ questions: [Q("Berry?")] }); await flush();
  r.comps[0].handleInput("\x1b\x1b");
  assert.match((await p as any).content[0].text, /cancelled/);
  await flush();
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0].content, /^User cancelled the questions/);
});

test("Ω lines go to the sync wave, not to the async message", async () => {
  const r = rig();
  await r.call({ questions: [Q("Apple?")], startedWork: ["x"] }); await flush();
  const p = r.call({ questions: [Q("Berry?")] }); await flush();
  const c = r.comps[0];
  c.handleInput(ENTER); c.handleInput(ENTER); // a1, b1 → cursor on Submit
  c.handleInput(UP); // Submit → Ω input row
  for (const ch of "note") c.handleInput(ch);
  c.handleInput(ENTER); // adds the Ω line
  c.handleInput("\x1b[13;9u"); // ⌘Enter sends everything
  const res: any = await p; await flush();
  assert.match(res.content[0].text, /Anything else\nUser wrote:\n- note/);
  assert.doesNotMatch(r.sent[0].content, /note/);
});

test("↑ inside a two-line custom line moves the caret first, then leaves", async () => {
  const r = rig();
  r.call({ questions: [Q("Apple?")] }); await flush();
  const c = r.comps[0];
  c.handleInput(DOWN); c.handleInput(DOWN);
  c.handleInput("a"); c.handleInput("\x1b[13;2u"); c.handleInput("b"); // a ⇧⏎ b
  c.handleInput(UP);
  assert.match(c.render(100).join("\n"), /custom ✎/, "still editing after the first ↑");
  c.handleInput(UP);
  assert.doesNotMatch(c.render(100).join("\n"), /custom ✎/, "the second ↑ leaves");
});

test("a wave joining while the Ω input is open keeps typing in Ω", async () => {
  const r = rig();
  await r.call({ questions: [Q("Apple?")], startedWork: ["x"] }); await flush();
  const c = r.comps[0];
  c.handleInput(DOWN); c.handleInput(DOWN); c.handleInput(DOWN); // Ω input row
  c.handleInput("z");
  await r.call({ questions: [Q("Berry?")], startedWork: ["y"] }); await flush();
  c.handleInput("q"); c.handleInput(ENTER);
  const text = c.render(100).join("\n");
  assert.match(text, /☒ ✎ zq/, "the Ω line kept its text");
  assert.ok(text.indexOf("Berry?") < text.indexOf("✎ zq"));
});

test("Enter on an edited option of a single-select question moves to the next question", async () => {
  const r = rig();
  r.call({ questions: [Q("Apple?"), Q("Pear?")] }); await flush();
  const c = r.comps[0];
  c.handleInput(DOWN); c.handleInput(DOWN); // custom row of question 1
  for (const ch of "hello") c.handleInput(ch);
  c.handleInput("\r");
  assert.match(c.render(100).join("\n"), /☒ 3\. ✎ hello/, "typed line saved");
  assert.match(r.cursorLine(c), /p1/, "cursor now sits in question 2");
});

test("single choice greys the other options; ticked Ω line turns white", async () => {
  (globalThis as any).__tagColors = true;
  try {
    const r = rig();
    r.call({ questions: [Q("Apple?")] }); await flush();
    const c = r.comps[0];
    const row = (re: RegExp) => c.render(100).find((l: string) => re.test(l)) ?? "";
    assert.match(row(/a2/), /<text>/, "before a choice: normal");
    c.handleInput("\r"); // choose option 1 (single select), cursor moves on
    assert.match(row(/a2/), /<dim>/, "unchosen option greyed");
    assert.match(row(/a1/), /<text>|<accent>/, "chosen option stays normal");
    c.handleInput("\x1b[B"); // keep cursor off Ω checks
    const omega = () => c.render(100).find((l: string) => /Anything else/.test(l)) ?? "";
    assert.match(omega(), /<muted>/, "Ω grey while empty");
  } finally { (globalThis as any).__tagColors = false; }
});

test("Ω turns white once it holds a line that will be sent", async () => {
  (globalThis as any).__tagColors = true;
  try {
    const r = rig();
    r.call({ questions: [Q("Apple?")] }); await flush();
    const c = r.comps[0];
    for (let i = 0; i < 12 && !/type a line/.test(r.cursorLine(c)); i++) c.handleInput("\x1b[B");
    for (const ch of "note") c.handleInput(ch);
    c.handleInput("\r");
    const out = c.render(100).join("\n");
    assert.match(out, /<text>Ω\. Anything else\?<\/text>/, "header white");
    assert.match(out, /<text>☒ ✎ note<\/text>/, "symbol and content white");
  } finally { (globalThis as any).__tagColors = false; }
});

test("a Quote line leaves the question body and renders last, grey", async () => {
  const r = rig();
  r.call({ questions: [{ ...Q("Apple?"), question: 'Quote on 2026-11-22: "specifically recipes"\nWhat should exist first?' }] }); await flush();
  const lines = r.comps[0].render(100);
  const qi = lines.findIndex((l: string) => /Quote on 2026-11-22/.test(l));
  const wi = lines.findIndex((l: string) => /What should exist first/.test(l));
  assert.ok(wi >= 0 && qi > wi, "quote follows the question");
});

// ---- voice recording in the box (fake capture daemon on a unix socket) ----
const until = async (cond: () => boolean, ms = 2000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error("timeout waiting for condition"); await new Promise((r) => setTimeout(r, 5)); } };
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const PURPLE = "\x1b[38;5;135m";
process.env.VA_CAPTURE_CMD = "/usr/bin/true"; // a dead fake socket must never spawn the real capture daemon

async function fakeDaemon(opts: { startDelay?: number; recordingBy?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vq-"));
  const seen: any[] = []; const answers: Record<string, any> = {}; let keys: string[] = []; let marks = 0;
  const st: any = { state: opts.recordingBy ? "recording" : "idle", sid: opts.recordingBy ?? "S1", elapsed_ms: 0, gui_url: "http://127.0.0.1:8377/?attach=S1" };
  const flushState = () => writeFileSync(join(dir, "state.json"), JSON.stringify({ updated_epoch_ms: Date.now(), ...st }));
  const handle = async (m: any): Promise<any> => {
    seen.push(m);
    if (m.cmd === "start") {
      await new Promise((r) => setTimeout(r, opts.startDelay ?? 0));
      keys = m.questions.map((q: any) => q.key);
      Object.assign(st, { state: "recording", sid: "S1", elapsed_ms: 40000 }); flushState();
      writeFileSync(join(dir, "levels.json"), JSON.stringify({ t_ms: 40000, frame_ms: 50, levels: [0, 0.2, 1] }));
      return { ok: true, sid: "S1", started_epoch_ms: 1, gui_url: st.gui_url };
    }
    if (m.cmd === "mark") return { ok: true, t_ms: 3000 + 4000 * marks++ };
    if (m.cmd === "stop") {
      if (st.state === "error") return { ok: false, error: "not recording" };
      st.state = "done"; flushState();
      return { ok: true, result: { answers: [{ qkey: keys[0], text: "spoken apple" }], unattached: [{ text: "orphan words", t0_ms: 1, t1_ms: 2 }] } };
    }
    if (m.cmd === "gui") return { ok: true, gui_url: st.gui_url };
    if (m.cmd === "adhoc") return { ok: true, count: m.questions.length };
    if (m.cmd === "answers") return { ok: true, answers };
    return { ok: false, error: "unknown" };
  };
  const srv = createServer((c) => { let buf = ""; c.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); void handle(m).then((res) => c.write(JSON.stringify(res) + "\n")); } }); });
  await new Promise<void>((r) => srv.listen(join(dir, "ctl.sock"), r));
  process.env.VA_CAPTURE_DIR = dir;
  if (opts.recordingBy) flushState();
  return { seen, st, answers, keys: () => keys, flushState, close: () => new Promise<void>((r) => srv.close(() => r())) };
}
const hitX = (line: string, label: string) => strip(line).indexOf(label) + 1;
const click = (c: any, x: number, y: number) => c.handleMouse({ type: "click", button: "left", x, y });
const marksOf = (d: Awaited<ReturnType<typeof fakeDaemon>>) => d.seen.filter((m) => m.cmd === "mark");
const toSubmit = (r: ReturnType<typeof rig>, c: any) => { for (let i = 0; i < 30 && !/Submit/.test(r.cursorLine(c)); i++) c.handleInput(DOWN); };
const withHooks = async (h: Partial<typeof VR.hooks>, fn: () => Promise<void>) => {
  const saved = { ...VR.hooks }; Object.assign(VR.hooks, h);
  try { await fn(); } finally { Object.assign(VR.hooks, saved); }
};
async function recording(r: ReturnType<typeof rig>, d: Awaited<ReturnType<typeof fakeDaemon>>, qs = [Q("Apple?"), Q("Pear?")]) {
  r.call({ questions: qs }); await flush();
  const c = r.comps[r.comps.length - 1];
  click(c, hitX(c.render(100)[0], "Record"), 0);
  await until(() => d.seen.some((m) => m.cmd === "start"));
  await until(() => /Switch to GUI/.test(c.render(100)[0]));
  return c;
}

test("idle: header rule carries an underlined Record, nothing else", async () => {
  const r = rig();
  r.call({ questions: [Q("Apple?")] }); await flush();
  const head = r.comps[0].render(100)[0];
  assert.match(strip(head), /─ Record ───$/);
  assert.match(head, /\x1b\[4mRecord\x1b\[24m/);
  assert.doesNotMatch(strip(head), /Switch to GUI|Stop/);
});

test("click Record starts the daemon with the questions as box-unique ad-hoc keys; header and bottom line switch to recording", async () => {
  const d = await fakeDaemon();
  try {
    const r = rig(); const c = await recording(r, d);
    const start = d.seen.find((m) => m.cmd === "start");
    assert.equal(start.pisid, "PISID");
    assert.match(start.questions[0].key, /^pi__PISID__b[0-9a-z]{6}q0$/);
    const nonce = start.questions[0].key.slice("pi__PISID__b".length, -2);
    assert.deepEqual(start.questions.map((q: any) => [q.key, q.q, q.options]), [[`pi__PISID__b${nonce}q0`, "Apple?", ["a1", "a2"]], [`pi__PISID__b${nonce}q1`, "Pear?", ["p1", "p2"]]]);
    const out = c.render(100);
    assert.match(strip(out[0]), /Switch to GUI +Stop ───$/);
    assert.equal(out[0].replace(/\x1b\[[0-9;]*m/g, "").length, 100);
    const last = strip(out[out.length - 1]);
    assert.match(last, /● 00:40 +▁▇█/, "elapsed time and the waveform from levels.json");
    assert.equal([...last].length, 100);
    assert.ok(out.some((l: string) => l.includes(PURPLE) && /Apple\?/.test(l)), "question titles purple while recording");
    assert.ok(!r.comps[0].render(100).slice(1, -1).some((l: string) => /Anything else/.test(l) && l.includes(PURPLE)), "Ω stays as is");
  } finally { await d.close(); }
});

test("R4: two boxes of one pi session use different key prefixes", async () => {
  const d = await fakeDaemon();
  try {
    const r = rig(); const c = await recording(r, d, [Q("Apple?")]);
    const first = d.seen.find((m) => m.cmd === "start").questions[0].key;
    c.handleInput("\x1b\x1b"); await flush(); await flush();
    d.st.state = "idle"; d.flushState(); d.seen.length = 0;
    const c2 = await recording(r, d, [Q("Apple?")]);
    assert.notEqual(d.seen.find((m) => m.cmd === "start").questions[0].key, first);
    assert.ok(c2);
  } finally { await d.close(); }
});

test("R4: answers of another box (same pi session, other nonce) never land in this box; the poll prefix carries the box nonce", async () => {
  const d = await fakeDaemon();
  await withHooks({ pollMs: 15 }, async () => {
    try {
      const r = rig(); const c = await recording(r, d);
      d.answers["pi__PISID__bzzzzzzq1"] = { text: "stale answer of an earlier box" };
      c.handleInput("\x1bm");
      await until(() => /spoken apple/.test(c.render(100).join("\n")));
      const polls = () => d.seen.filter((m) => m.cmd === "answers");
      await until(() => polls().length >= 2);
      assert.equal(polls()[0].prefix, d.keys()[0].slice(0, -1), "prefix = this box's key without the group digit");
      assert.doesNotMatch(c.render(100).join("\n"), /stale answer/);
    } finally { await d.close(); }
  });
});

test("recording: click on a question title marks click; cursor into the next question marks focus; ranges come from the box's own marks", async () => {
  const d = await fakeDaemon();
  try {
    const r = rig(); const c = await recording(r, d);
    await until(() => marksOf(d).some((m) => m.kind === "focus" && m.qkey === d.keys()[0]));
    const y = c.render(100).findIndex((l: string) => /Pear\?/.test(l));
    click(c, 5, y);
    await until(() => marksOf(d).some((m) => m.kind === "click" && m.qkey === d.keys()[1]));
    assert.equal(typeof marksOf(d).pop().epoch_ms, "number");
    for (let i = 0; i < 3; i++) c.handleInput(DOWN); // a2, custom, p1: the cursor enters question 2
    await until(() => marksOf(d).some((m) => m.kind === "focus" && m.qkey === d.keys()[1]));
    await until(() => /🎙 00:03-00:07/.test(strip(c.render(100).join("\n"))));
    assert.match(strip(c.render(100).join("\n")), /🎙 00:07-now/);
  } finally { await d.close(); }
});

test("live finding: the first focus mark is stamped at sample 0 (started_epoch_ms), so speech during the start latency belongs to the cursor question", async () => {
  const d = await fakeDaemon();
  try {
    const r = rig(); await recording(r, d);
    await until(() => marksOf(d).some((m) => m.kind === "focus" && m.qkey === d.keys()[0]));
    assert.equal(marksOf(d).find((m) => m.kind === "focus").epoch_ms, 1); // the fake daemon's started_epoch_ms
  } finally { await d.close(); }
});

test("R13: five question changes within 200 ms send one focus mark, for the question the cursor rests on", async () => {
  const d = await fakeDaemon();
  try {
    const r = rig(); const c = await recording(r, d, Array.from({ length: 6 }, (_, i) => Q(`Q${i}?`)));
    await until(() => marksOf(d).length === 1);
    for (let i = 0; i < 15; i++) c.handleInput(DOWN);
    await until(() => marksOf(d).length >= 2);
    await new Promise((res) => setTimeout(res, 500));
    assert.equal(marksOf(d).length, 2);
    assert.deepEqual(marksOf(d).map((m) => m.qkey), [d.keys()[0], d.keys()[5]]);
  } finally { await d.close(); }
});

test("⌥M stops: spoken text prefills a ticked custom answer, unattributed block appears, click appends it to the cursor question", async () => {
  const d = await fakeDaemon();
  try {
    const r = rig(); const c = await recording(r, d);
    c.handleInput("\x1bm");
    await until(() => /Unattributed speech/.test(c.render(100).join("\n")));
    let text = strip(c.render(100).join("\n"));
    assert.match(text, /☒ 3\. ✎ spoken apple/);
    assert.match(text, /orphan words/);
    assert.match(strip(c.render(100)[0]), /─ Record ───$/, "idle again after the stop");
    const y = c.render(100).findIndex((l: string) => /orphan words/.test(l));
    click(c, 8, y);
    text = strip(c.render(100).join("\n"));
    assert.doesNotMatch(text, /Unattributed speech/);
    assert.match(text, /☒ 4\. ✎ orphan words/, "appended to the question the cursor was in (α)");
  } finally { await d.close(); }
});

test("Option+M arrives as raw ESC m or µ: both toggle recording", async () => {
  const d = await fakeDaemon();
  try {
    const r = rig();
    r.call({ questions: [Q("Apple?")] }); await flush();
    const c = r.comps[0];
    c.handleInput("µ");
    await until(() => /Switch to GUI/.test(c.render(100)[0]));
    c.handleInput("\x1bm");
    await until(() => d.seen.some((m) => m.cmd === "stop"));
  } finally { await d.close(); }
});

test("R14: inside an open editor µ is typed text, not the record key", async () => {
  const d = await fakeDaemon();
  try {
    const r = rig();
    r.call({ questions: [Q("Apple?")] }); await flush();
    const c = r.comps[0];
    c.handleInput(DOWN); c.handleInput(DOWN); // the custom row
    c.handleInput("x"); c.handleInput("µ"); c.handleInput(ENTER);
    assert.match(strip(c.render(100).join("\n")), /✎ xµ/);
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(d.seen.length, 0, "no recording started");
  } finally { await d.close(); }
});

test("Stop label stops; Switch to GUI asks the daemon and opens the attach url (no real open)", async () => {
  const d = await fakeDaemon();
  const opened: string[] = [];
  const realOpen = VR.hooks.open; VR.hooks.open = (u: string) => { opened.push(u); };
  try {
    const r = rig(); const c = await recording(r, d);
    click(c, hitX(c.render(100)[0], "Switch to GUI"), 0);
    await until(() => opened.length === 1);
    assert.deepEqual(opened, ["http://127.0.0.1:8377/?attach=S1"]);
    assert.ok(d.seen.some((m) => m.cmd === "gui"));
    click(c, hitX(c.render(100)[0], "Stop"), 0);
    await until(() => d.seen.some((m) => m.cmd === "stop"));
  } finally { VR.hooks.open = realOpen; await d.close(); }
});

test("a stop from the GUI (daemon state done) makes the box fetch the result", async () => {
  const d = await fakeDaemon();
  await withHooks({ tickMs: 10, stateMs: 10 }, async () => {
    try {
      const r = rig(); const c = await recording(r, d);
      d.st.state = "done"; d.flushState();
      await until(() => /spoken apple/.test(c.render(100).join("\n")));
      assert.ok(d.seen.some((m) => m.cmd === "stop"));
    } finally { await d.close(); }
  });
});

test("P3: the box does not re-read state.json on every render tick", async () => {
  const d = await fakeDaemon();
  await withHooks({ tickMs: 10, stateMs: 400 }, async () => {
    try {
      const r = rig(); const c = await recording(r, d);
      d.st.state = "done"; d.flushState();
      await new Promise((res) => setTimeout(res, 150));
      assert.match(strip(c.render(100)[0]), /Switch to GUI/, "still on the old state after 15 ticks");
      await until(() => /spoken apple/.test(c.render(100).join("\n")));
    } finally { await d.close(); }
  });
});

test("GUI-confirmed answers replace an unedited prefill", async () => {
  const d = await fakeDaemon();
  await withHooks({ pollMs: 15 }, async () => {
    try {
      const r = rig(); const c = await recording(r, d);
      d.answers[d.keys()[0]] = { text: "gui apple" };
      c.handleInput("\x1bm");
      await until(() => /gui apple/.test(c.render(100).join("\n")));
      assert.doesNotMatch(c.render(100).join("\n"), /spoken apple/);
    } finally { await d.close(); }
  });
});

test("GUI-confirmed answers leave an edited prefill alone", async () => {
  const d = await fakeDaemon();
  await withHooks({ pollMs: 15 }, async () => {
    try {
      const r = rig(); const c = await recording(r, d);
      c.handleInput("\x1bm");
      await until(() => /spoken apple/.test(c.render(100).join("\n")));
      c.handleInput(DOWN); c.handleInput(DOWN); // a2, then the prefilled line
      c.handleInput("!"); c.handleInput(ENTER);
      assert.match(c.render(100).join("\n"), /spoken apple!/);
      d.answers[d.keys()[0]] = { text: "gui apple" };
      const polls = d.seen.filter((m) => m.cmd === "answers").length;
      await until(() => d.seen.filter((m) => m.cmd === "answers").length > polls + 1);
      const text = c.render(100).join("\n");
      assert.match(text, /spoken apple!/); assert.doesNotMatch(text, /gui apple/);
    } finally { await d.close(); }
  });
});

test("no interval survives Submit or ⌥Esc, and the ones that run are unref'd", async () => {
  const d = await fakeDaemon();
  const live2 = new Set<any>(); const si = globalThis.setInterval, ci = globalThis.clearInterval;
  (globalThis as any).setInterval = (...a: any[]) => { const t = (si as any)(...a); live2.add(t); return t; };
  (globalThis as any).clearInterval = (t: any) => { live2.delete(t); return ci(t); };
  try {
    const r = rig(); const c = await recording(r, d);
    assert.ok(live2.size >= 1, "a render tick runs while recording");
    assert.ok([...live2].every((t) => !t.hasRef()), "timers never keep pi alive");
    c.handleInput("\x1bm");
    await until(() => /Unattributed speech/.test(c.render(100).join("\n")));
    c.handleInput("\x1b\x1b");
    await flush();
    assert.equal(live2.size, 0);
  } finally { globalThis.setInterval = si; globalThis.clearInterval = ci; await d.close(); }
});

test("a daemon failure on start shows a warning and the box stays usable", async () => {
  process.env.VA_CAPTURE_DIR = mkdtempSync(join(tmpdir(), "vq-")); process.env.VA_CAPTURE_CMD = "/usr/bin/true";
  try {
    const r = rig();
    r.call({ questions: [Q("Apple?")] }); await flush();
    const c = r.comps[0];
    click(c, hitX(c.render(100)[0], "Record"), 0);
    await until(() => /recording failed/.test(c.render(100).join("\n")));
    assert.match(strip(c.render(100)[0]), /─ Record ───$/);
  } finally { process.env.VA_CAPTURE_CMD = "/usr/bin/true"; }
});

test("R3: Submit while recording stops and prefills first; the second Submit sends", async () => {
  const d = await fakeDaemon();
  try {
    const r = rig(); const c = await recording(r, d, [Q("Apple?")]);
    let settled = false; void r.calls[0].then(() => { settled = true; });
    toSubmit(r, c); c.handleInput(ENTER);
    await until(() => /Recording stopped: review the prefilled answers, then Submit again/.test(c.render(100).join("\n")));
    assert.ok(d.seen.some((m) => m.cmd === "stop"));
    assert.match(strip(c.render(100).join("\n")), /☒ 3\. ✎ spoken apple/);
    await flush();
    assert.equal(settled, false, "the first Submit only stopped the recording");
    toSubmit(r, c); c.handleInput(ENTER);
    const res = await r.calls[0];
    assert.match(res.content[0].text, /wrote: spoken apple/);
  } finally { await d.close(); }
});

test("R3: ⌥Esc while recording stops the daemon recording", async () => {
  const d = await fakeDaemon();
  try {
    const r = rig(); const c = await recording(r, d);
    c.handleInput("\x1b\x1b");
    await until(() => d.seen.some((m) => m.cmd === "stop"));
  } finally { await d.close(); }
});

test("R3/P1: component teardown (dispose) while recording stops the recording and the timers", async () => {
  const d = await fakeDaemon();
  try {
    const r = rig(); const c = await recording(r, d);
    c.dispose();
    await until(() => d.seen.some((m) => m.cmd === "stop"));
    c.dispose(); // idempotent
    await flush();
    assert.equal(d.seen.filter((m) => m.cmd === "stop").length, 1);
  } finally { await d.close(); }
});

test("R3: leaving while the daemon is still starting stops the recording once it began", async () => {
  const d = await fakeDaemon({ startDelay: 120 });
  try {
    const r = rig();
    r.call({ questions: [Q("Apple?")] }); await flush();
    const c = r.comps[0];
    click(c, hitX(c.render(100)[0], "Record"), 0);
    await until(() => d.seen.some((m) => m.cmd === "start"));
    c.handleInput("\x1b\x1b");
    await until(() => d.seen.some((m) => m.cmd === "stop"));
    assert.deepEqual(d.seen.map((m) => m.cmd).slice(0, 2), ["start", "stop"]);
  } finally { await d.close(); }
});

test("R3: a box opening while the daemon records another session offers an underlined Stop other recording", async () => {
  const d = await fakeDaemon({ recordingBy: "OTHERSID" });
  try {
    const r = rig();
    r.call({ questions: [Q("Apple?")] }); await flush();
    const c = r.comps[0];
    const head = c.render(100)[0];
    assert.match(strip(head), /Stop other recording ───$/);
    assert.match(head, /\x1b\[4mStop other recording\x1b\[24m/);
    assert.doesNotMatch(strip(head), /Record ───$/);
    click(c, hitX(head, "Stop other recording"), 0);
    await until(() => d.seen.some((m) => m.cmd === "stop"));
    await until(() => /─ Record ───$/.test(strip(c.render(100)[0])));
  } finally { await d.close(); }
});

test("R9: a wave added while recording is sent to the daemon as the full ad-hoc list", async () => {
  const d = await fakeDaemon();
  try {
    const r = rig(); await recording(r, d);
    void r.call({ questions: [Q("Plum?")] });
    await until(() => d.seen.some((m) => m.cmd === "adhoc"));
    const adhoc = d.seen.find((m) => m.cmd === "adhoc");
    assert.deepEqual(adhoc.questions.map((q: any) => q.q), ["Apple?", "Pear?", "Plum?"]);
    assert.deepEqual(adhoc.questions.map((q: any) => q.key), [...d.keys(), d.keys()[0].slice(0, -1) + "2"]);
  } finally { await d.close(); }
});

test("R7: a daemon error while recording leaves the recording state with a warning, Record available again", async () => {
  const d = await fakeDaemon();
  await withHooks({ tickMs: 10, stateMs: 10 }, async () => {
    try {
      const r = rig(); const c = await recording(r, d);
      d.st.state = "error"; d.st.error = "mic denied"; d.flushState();
      await until(() => /─ Record ───$/.test(strip(c.render(100)[0])));
      assert.match(strip(c.render(100).join("\n")), /mic denied/);
    } finally { await d.close(); }
  });
});

test("R7: a daemon that stopped answering (stale state.json) leaves the recording state", async () => {
  const d = await fakeDaemon();
  await withHooks({ tickMs: 10, stateMs: 10 }, async () => {
    try {
      const r = rig(); const c = await recording(r, d);
      d.st.updated_epoch_ms = Date.now() - 60_000; d.flushState();
      await until(() => /─ Record ───$/.test(strip(c.render(100)[0])));
      assert.match(strip(c.render(100).join("\n")), /stopped answering/);
    } finally { await d.close(); }
  });
});

test("live transcript: text under the spoken question while recording, hint in the top rule", async () => {
  const d = await fakeDaemon();
  try {
    const r = rig();
    r.call({ questions: [Q("Apple?"), Q("Pear?")] }); await flush();
    const c0 = r.comps[r.comps.length - 1];
    assert.match(strip(c0.render(120)[0]), /^─+ Record ───$/, "idle top rule is bare, Record link only");
    const c = await recording(r, d);
    assert.match(strip(c.render(120)[0]), /── Listening: click a question/, "recording hint in the top rule");
    const sid = "S1";
    writeFileSync(join(process.env.VA_CAPTURE_DIR!, "partials.json"), JSON.stringify({ sid, rows: [
      { t0_ms: 0, t1_ms: 900, text: "apples are", qkey: d.keys()[0] },
      { t0_ms: 900, t1_ms: 1800, text: "red", qkey: d.keys()[0] },
      { t0_ms: 1800, t1_ms: 2400, text: "pears too", qkey: d.keys()[1] },
    ] }));
    await until(() => /🎙 ✎ apples are red/.test(strip(c.render(120).join("\n"))));
    const out = strip(c.render(120).join("\n"));
    const a = out.indexOf("α. Apple?"), live1 = out.indexOf("🎙 ✎ apples are red"), b = out.indexOf("β. Pear?"), live2 = out.indexOf("🎙 ✎ pears too");
    assert.ok(a >= 0 && a < live1 && live1 < b && b < live2, "each live line sits under its own question");
    writeFileSync(join(process.env.VA_CAPTURE_DIR!, "partials.json"), JSON.stringify({ sid: "OTHER", rows: [{ t0_ms: 0, t1_ms: 1, text: "foreign", qkey: d.keys()[0] }] }));
    await new Promise((res) => setTimeout(res, 300));
    assert.ok(!/foreign/.test(strip(c.render(120).join("\n"))), "another recording's text never shows");
  } finally { await d.close(); }
});
