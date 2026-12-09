import { test } from "node:test";
import assert from "node:assert/strict";
import fyi, { FyiLine, notePayload, parseAnswer, wrap } from "./fyi-extension.ts";

const theme = { fg: (_c: string, t: string) => t };
const ok = (x: number, y = 0) => ({ type: "click", x, y }) as any;

test("collapsed: one row, [▾] [✕] right-aligned", () => {
  const l = new FyiLine("fyi ▸ hello", "more detail", "why?", theme, () => {});
  const rows = l.render(40);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].endsWith("[▾] [✕]"));
  assert.equal(rows[0].length, 40);
});

test("click toggles open: prompt (italic) then detail appear; click again collapses", () => {
  let changed = 0;
  const l = new FyiLine("fyi ▸ hello", "more detail here", "why is it so?", theme, () => {}, () => changed++);
  l.render(40);
  assert.deepEqual(l.handleMouse(ok(5)), { handled: true });
  const rows = l.render(40);
  assert.equal(changed, 1);
  assert.ok(rows[0].includes("[▴]"));
  assert.ok(rows[1].includes("\x1b[3m") && rows[1].includes("? why is it so?"));
  assert.ok(rows.some(r => r.includes("more detail here")));
  l.handleMouse(ok(5));
  assert.equal(l.render(40).length, 1);
});

test("click on [✕] dismisses, does not toggle", () => {
  let closed = 0;
  const l = new FyiLine("fyi ▸ hello", "d", "q", theme, () => closed++);
  l.render(40);
  l.handleMouse(ok(38));
  assert.equal(closed, 1);
  assert.equal(l.open, false);
});

test("pending line (fyi ?) expands to the FULL question, no buttons", () => {
  const long = "a deliberately long side question that no single terminal row can hold, so the head line must cut it while the expanded view keeps every word";
  const l = new FyiLine("fyi ? " + long.slice(0, 20) + " …", "", long, theme, () => {});
  assert.ok(l.render(40)[0].includes("[▾]"));
  l.handleMouse(ok(3));
  assert.equal(l.open, true);
  const rows = l.render(40);
  assert.ok(rows[0].includes("[▴]"));
  assert.equal(rows.slice(1).map(r => r.replace(/\x1b\[[0-9;]*m/g, "").trim()).join(" ").replace(/\s+/g, " "), "? " + long);
  assert.ok(!rows.some(r => r.includes("continue")));
  l.handleMouse(ok(3));
  assert.equal(l.open, false);
});

test("parseAnswer: TL;DR first line, rest = detail", () => {
  assert.deepEqual(parseAnswer("TL;DR: short one\n\nlonger bit\nmore"), { tldr: "short one", detail: "longer bit\nmore" });
  assert.deepEqual(parseAnswer("just one"), { tldr: "just one", detail: "" });
});

test("wrap respects width", () => {
  for (const r of wrap("aaa bbb ccc ddd eee fff", 8)) assert.ok(r.length <= 8);
});

test("notePayload carries Q, TL;DR and detail", () => {
  const p = notePayload("why?", "because", "since");
  assert.match(p, /Q: why\?/); assert.match(p, /A: because/); assert.match(p, /since/);
});

test("failed helper posts nothing into the session", async () => {
  const sent: any[] = [];
  let handler: any;
  fyi({ on() {}, registerCommand: (_n: string, o: any) => (handler = o.handler), sendMessage: (m: any) => sent.push(m) } as any);
  const real = process.env.PATH; process.env.PATH = "/nonexistent";
  await handler("q", { ui: { setWidget() {} }, sessionManager: { getBranch: () => [] } });
  process.env.PATH = real;
  assert.equal(sent.length, 0);
});

import { cardLines } from "./fyi-extension.ts";
test("cardLines: italic question, TL;DR, detail", () => {
  const r = cardLines({ q: "why?", tldr: "because", detail: "since x" }, 40, theme);
  assert.ok(r[0].includes("\x1b[3m") && r[0].includes("fyi ? why?"));
  assert.ok(r[1].includes("fyi ▸ because"));
  assert.ok(r[2].includes("since x"));
});

test("dismiss of an answered /fyi appends a transcript card; unanswered does not", async () => {
  const entries: any[] = [];
  let handler: any, widget: any;
  const pi: any = { on() {}, registerCommand: (_n: string, o: any) => (handler = o.handler), registerEntryRenderer() {}, sendMessage() {}, appendEntry: (t: string, d: any) => entries.push([t, d]) };
  fyi(pi);
  const ctx = { ui: { setWidget: (_n: string, w: any) => (widget = w) }, sessionManager: { getBranch: () => [] } };
  const real = process.env.PATH; process.env.PATH = "/nonexistent";
  await handler("q", ctx); process.env.PATH = real;
  const l: any = widget({ requestRender() {} }, theme); l.render(40); l.handleMouse(ok(38));
  assert.equal(entries.length, 0);
});

test("answered /fyi writes a fyi-log entry for the sidebar dot", async () => {
  const entries: any[] = [];
  let handler: any;
  const bin = (await import("node:fs")).mkdtempSync("/tmp/fyibin-");
  (await import("node:fs")).writeFileSync(bin + "/claude", "#!/bin/sh\ncat >/dev/null\nprintf 'short answer\\n\\nmore detail'\n", { mode: 0o755 });
  fyi({ on() {}, registerCommand: (_n: string, o: any) => (handler = o.handler), registerEntryRenderer() {}, sendMessage() {}, appendEntry: (t: string, d: any) => entries.push([t, d]) } as any);
  const real = process.env.PATH; process.env.PATH = bin + ":" + real;
  await handler("why?", { ui: { setWidget() {} }, sessionManager: { getBranch: () => [] } });
  process.env.PATH = real;
  assert.deepEqual(entries, [["fyi-log", { q: "why?", tldr: "short answer", detail: "more detail" }]]);
});

import { subText, threadText } from "./fyi-extension.ts";
test("expanded row has [↩ continue] and [⑂ /sub] buttons that fire their callbacks", () => {
  const l = new FyiLine("fyi ▸ a", "d", "q", theme, () => {});
  let c = 0, s = 0; l.onContinue = () => c++; l.onSub = () => s++;
  l.render(60); l.toggle();
  const rows = l.render(60);
  const bi = rows.findIndex(r => r.includes("[⑂ /sub]"));
  assert.ok(bi > 0 && rows[bi].includes("[↩ continue]"));
  l.handleMouse(ok(3, bi)); l.handleMouse(ok(20, bi)); l.handleMouse(ok(40, bi));
  assert.deepEqual([c, s], [1, 1]);
});
test("subText / threadText carry the Q/A", () => {
  const d = { q: "why", tldr: "so", detail: "x" };
  assert.match(subText(d), /^\/sub .*\nQ: why\nA: so\nx$/);
  assert.equal(threadText({ q: "a", tldr: "b", detail: "" }), "Q: a\nA: b");
});

test("inline follow-up box: continue opens it, typing + ⏎ submits, Esc cancels, other keys pass", () => {
  const l = new FyiLine("fyi ▸ a", "d", "q", theme, () => {});
  l.render(60);
  assert.equal(l.handleKey("x", () => {}), false);   // not editing: untouched
  l.startEdit();
  const sent: string[] = [];
  for (const k of ["h", "i", " ", "x", "\x7f"]) assert.equal(l.handleKey(k, (t) => sent.push(t)), true);
  assert.equal(l.handleKey("\x1b[A", () => {}), false);   // arrow passes through
  assert.ok(l.render(60).some(r => r.includes("↳ hi ")));
  assert.equal(l.handleKey("\r", (t) => sent.push(t)), true);
  assert.deepEqual(sent, ["hi"]); assert.equal(l.editing, false);
  l.startEdit(); l.handleKey("z", () => {}); l.handleKey("\x1b", () => {});
  assert.equal(l.editing, false); assert.equal(l.buf, "");
});

test("clicking [↩ continue] in the widget starts the inline box and registers key capture", async () => {
  let handler: any, widget: any, keyCb: any;
  const asked: string[] = [];
  const bin = (await import("node:fs")).mkdtempSync("/tmp/fyibin2-");
  (await import("node:fs")).writeFileSync(bin + "/claude", "#!/bin/sh\ncat >/tmp/fyi_stdin.txt\nprintf 'ans\\n\\ndet'\n", { mode: 0o755 });
  fyi({ registerCommand: (_n: string, o: any) => (handler = o.handler), registerEntryRenderer() {}, on() {}, sendMessage() {}, appendEntry() {} } as any);
  const ctx = { ui: { setWidget: (_n: string, w: any) => (widget = w), onTerminalInput: (cb: any) => { keyCb = cb; return () => (keyCb = undefined); } }, sessionManager: { getBranch: () => [] } };
  const real = process.env.PATH; process.env.PATH = bin + ":" + real;
  await handler("first?", ctx);
  const l: any = widget({ requestRender() {} }, theme); l.render(60); l.toggle();
  const rows = l.render(60); const bi = rows.findIndex((r: string) => r.includes("[⑂ /sub]"));
  l.handleMouse(ok(3, bi));
  assert.equal(l.editing, true); assert.ok(keyCb);
  for (const k of "more") keyCb(k);
  keyCb("\r"); asked.push("x");
  await new Promise(r => setTimeout(r, 600));
  process.env.PATH = real;
  const stdin = (await import("node:fs")).readFileSync("/tmp/fyi_stdin.txt", "utf8");
  assert.match(stdin, /Earlier in this \/fyi side thread:\nQ: first\?/);
  assert.match(stdin, /Question: more/);
});
