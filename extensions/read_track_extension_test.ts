// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
// node --test read_track_extension_test.ts — drives the extension with a fake pi + fake fullscreen TUI.
import { test } from "node:test";
process.env.PI_READ_TRACK_STATE = "/tmp/rt_live/state";
import assert from "node:assert/strict";
const { default: register, findScrollView, wrapGrey } = await import("./read-track-extension.ts");

const A = "Alpha line one says the builder finished the tracker core today";

function fakePi() {
  const h: Record<string, Function> = {}; const tools: any[] = [];
  const pi: any = { registerTool: (t: any) => tools.push(t), on: (e: string, f: Function) => { h[e] = f; } };
  register(pi, { pollIdle: false, watchScreenshots: process.env.RT_SHOT_DIR ? true : false, screenshotDir: process.env.RT_SHOT_DIR });
  return { h, tools };
}

test("findScrollView finds the transcript under wrapped roots", () => {
  const sv = { scrollTo() {}, getContentWidth() { return 80; }, viewportHeight: 3, scrollTop: 0 };
  assert.equal(findScrollView({ children: [{ component: { children: [sv, {}] } }] }), sv);
  assert.equal(findScrollView({ items: [{ component: { children: [sv] } }] }), sv);
  assert.equal(findScrollView({ children: [] }), undefined);
});

test("registers read_check + session hooks; live frames + focus events feed the grades", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { h, tools } = fakePi();
  assert.deepEqual(tools.map((x) => x.name), ["read_check"]);
  let widget: any;
  const sv = { scrollTo() {}, getContentWidth() { return 80; }, viewportHeight: 1, scrollTop: 0, isFollowingEnd: true };
  const tui: any = { layoutRoot: { children: [sv] }, currentLayout: { lines: [A, "footer line not in the transcript"] }, handleViewportInput: (_d: string) => ({ consume: true }) };
  await h.session_start({}, { mode: "tui", sessionManager: { getSessionId: () => "readtracktest" + Date.now() }, ui: { setWidget: (_n: string, f: Function) => { widget = f(tui, {}); } } });
  assert.ok(widget);
  tui.handleViewportInput("\x1b[O");   // window lost focus → no credit
  for (let i = 0; i < 20; i++) t.mock.timers.tick(500);
  let out = await tools[0].execute("1", { items: [A] });
  assert.match(out.content[0].text, /^1\. scrolled/);
  tui.handleViewportInput("\x1b[I");
  const p0 = performance.now(); let fake = p0; t.mock.method(performance, "now", () => (fake += 500));
  for (let i = 0; i < 20; i++) t.mock.timers.tick(500);
  out = await tools[0].execute("1", { items: [A, "footer line not in the transcript"] });
  assert.match(out.content[0].text, /^1\. read/m);
  assert.match(out.content[0].text, /^2\. unseen/m);
  widget.dispose();
});

test("wrapGrey draws grey lines faint, leaves others, unwraps cleanly", async () => {
  const { ReadTracker } = await import("./read_track.ts");
  const tr = new ReadTracker();
  for (let t = 0; t <= 7000; t += 500) tr.frame([A], t, { active: true, scrollTop: 0 });
  tr.frame(["Other line that is now on screen instead"], 7500, { active: true, scrollTop: 1 });
  const sv: any = { render: () => [A, "plain line stays white"] };
  const orig = sv.render;
  const undo = wrapGrey(sv, () => tr);
  assert.equal(wrapGrey(sv, () => tr), undo, "idempotent");
  assert.deepEqual(sv.render(80), [`\x1b[2m${A}\x1b[22m`, "plain line stays white"]);
  undo();
  assert.equal(sv.render, orig);
});

test("copy through the TUI marks the copied text read", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { h, tools } = fakePi();
  let widget: any; const copied: string[] = [];
  const tui: any = { layoutRoot: { children: [] }, currentLayout: { lines: [] }, handleViewportInput: () => ({}), copyTextToClipboard: async (x: string) => { copied.push(x); return true; } };
  await h.session_start({}, { mode: "tui", sessionManager: { getSessionId: () => "rtcopy" + Date.now() }, ui: { setWidget: (_n: string, f: Function) => { widget = f(tui, {}); } } });
  await tui.copyTextToClipboard(A);
  assert.deepEqual(copied, [A]);
  const out = await tools[0].execute("1", { items: [A] });
  assert.match(out.content[0].text, /^1\. read/);
  widget.dispose();
  assert.equal(tui.__readTrackCopy, undefined, "unwrapped on dispose");
});

test("a screenshot file appearing while focused lifts visible lines to skimmed", async (t) => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const dir = mkdtempSync("/tmp/rt_live/shots-");
  const h: Record<string, Function> = {}; const tools: any[] = [];
  register({ registerTool: (x: any) => tools.push(x), on: (e: string, f: Function) => { h[e] = f; } } as any, { pollIdle: false, screenshotDir: dir });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const sv = { scrollTo() {}, getContentWidth() { return 80; }, viewportHeight: 1, scrollTop: 0, isFollowingEnd: true, render: () => [A] };
  const tui: any = { layoutRoot: { children: [sv] }, currentLayout: { lines: [A] }, handleViewportInput: () => ({}) };
  let widget: any;
  await h.session_start({}, { mode: "tui", sessionManager: { getSessionId: () => "rtshot" + Date.now() }, ui: { setWidget: (_n: string, f: Function) => { widget = f(tui, {}); } } });
  t.mock.timers.tick(500);   // one frame: A visible, no dwell yet
  writeFileSync(`${dir}/Screenshot 2026-12-11 at 21.30.00.png`, "x");
  t.mock.timers.reset();
  await new Promise((r) => setTimeout(r, 300));
  try {
    const out = await tools[0].execute("1", { items: [A] });
    assert.match(out.content[0].text, /^1\. skimmed/);
  } finally { widget.dispose(); }
});

test("the extension wraps the transcript ScrollView's child, not the ScrollView", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { h } = fakePi();
  const child: any = { render: () => [A] };
  const sv: any = { scrollTo() {}, getContentWidth() { return 80; }, viewportHeight: 1, scrollTop: 0, isFollowingEnd: true, child, render: () => [A] };
  const svRender = sv.render;
  const tui: any = { layoutRoot: { children: [sv] }, currentLayout: { lines: [A] }, handleViewportInput: () => ({}) };
  let widget: any;
  await h.session_start({}, { mode: "tui", sessionManager: { getSessionId: () => "rtchild" + Date.now() }, ui: { setWidget: (_n: string, f: Function) => { widget = f(tui, {}); } } });
  t.mock.timers.tick(500);
  try {
    assert.ok(child.__readTrackGrey, "child wrapped");
    assert.equal(sv.render, svRender, "ScrollView.render untouched");
  } finally { widget.dispose(); }
  assert.equal(child.__readTrackGrey, undefined, "unwrapped on dispose");
});
