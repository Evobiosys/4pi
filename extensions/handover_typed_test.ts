// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { typedAhead, type TypedUi } from "./handover_typed.ts";

function fake(initial: string) {
  const s = { text: initial, afk: false, enter: undefined as undefined | (() => void), widgets: [] as (string[] | undefined)[], cleared: 0, withAsk: undefined as unknown as () => TypedUi, asks: 0, answers: [] as ("start" | "wait")[], done: undefined as undefined | (() => void) };
  const ui: TypedUi = {
    getText: () => s.text, clear: () => { s.text = ""; s.cleared++; }, widget: (l) => { s.widgets.push(l); },
    onEnter: (cb) => { s.enter = cb; return () => { s.enter = undefined; }; }, afk: () => s.afk,
  };
  const withAsk = () => { ui.ask = async () => { s.asks++; return s.answers.shift() ?? "start"; }; ui.onDone = (cb) => { s.done = cb; return () => { s.done = undefined; }; }; return ui; };
  s.withAsk = withAsk;
  return { s, ui };
}

test("empty input box: returns at once, no widget", async () => {
  const { s, ui } = fake("  ");
  assert.equal(await typedAhead(ui, 5), "");
  assert.equal(s.widgets.length, 0);
});

test("text waits until Enter, then is taken and the box cleared", async () => {
  const { s, ui } = fake("also fix X");
  const p = typedAhead(ui, 5);
  await new Promise(r => setTimeout(r, 30));
  assert.ok(s.enter, "Enter hook installed");
  s.text = "also fix X and Y"; s.enter!();
  assert.equal(await p, "also fix X and Y");
  assert.equal(s.cleared, 1);
  assert.equal(s.widgets.at(-1), undefined);
});

test("AFK releases it with the text", async () => {
  const { s, ui } = fake("note");
  const p = typedAhead(ui, 5);
  setTimeout(() => { s.afk = true; }, 20);
  assert.equal(await p, "note");
});

test("deleting all text releases it with nothing", async () => {
  const { s, ui } = fake("oops");
  const p = typedAhead(ui, 5);
  setTimeout(() => { s.text = ""; }, 20);
  assert.equal(await p, "");
  assert.equal(s.cleared, 0);
});

test("ask: Enter never dispatches; 'wait' then idle re-offers; 'start' clears and returns the text", async () => {
  const { s, ui } = fake("also fix X");
  s.answers = ["wait", "start"];
  s.withAsk();
  const p = typedAhead(ui, 5, 300);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(s.asks, 1);
  s.enter?.();   // consumed, ignored
  await new Promise(r => setTimeout(r, 15));
  assert.equal(s.cleared, 0);
  assert.equal(s.asks, 1, "not re-offered before the idle pause");
  assert.equal(await p, "also fix X");
  assert.equal(s.asks, 2);
  assert.equal(s.cleared, 1);
});

test("ask: typing keeps postponing the re-offer; the Done button re-offers at once", async () => {
  const { s, ui } = fake("a");
  s.answers = ["wait", "start"];
  s.withAsk();
  const p = typedAhead(ui, 5, 10_000);
  await new Promise(r => setTimeout(r, 20));
  s.text = "ab"; await new Promise(r => setTimeout(r, 20));
  assert.equal(s.asks, 1);
  assert.ok(s.widgets.at(-1)?.some(l => l.includes("[ Done ]")));
  s.done!();
  assert.equal(await p, "ab");
  assert.equal(s.asks, 2);
});

test("ask: AFK starts without asking", async () => {
  const { s, ui } = fake("note");
  s.afk = true;
  s.withAsk();
  assert.equal(await typedAhead(ui, 5), "note");
  assert.equal(s.asks, 0);
});
