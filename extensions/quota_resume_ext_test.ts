// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { createController, lastError } from "./quota-resume-extension.ts";

const ERR = "Claude quota exceeded — rate limit (five_hour) — resets 2:00:00 PM: limit";
function rig(answer: boolean) {
  let now = new Date(2026, 9, 30, 13, 50, 0).getTime();
  let tickFn: (() => void) | undefined;
  const sent: string[] = []; let box = ""; let widget: any = "unset";
  const host = {
    getEditorText: () => box, setEditorText: (t: string) => { box = t; }, send: (t: string) => sent.push(t),
    setWidget: (c: any) => { widget = c; }, confirm: async () => answer, notify: () => {},
  };
  const c = createController(host, { now: () => now, every: (fn) => { tickFn = fn; return () => { tickFn = undefined; }; } });
  return { c, sent, setBox: (t: string) => { box = t; }, getBox: () => box, widget: () => widget, advance: (ms: number) => { now += ms; tickFn?.(); }, hasTimer: () => !!tickFn };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

test("lastError: only an error stop of the last assistant message", () => {
  assert.equal(lastError([{ role: "assistant", stopReason: "error", errorMessage: "x" }]), "x");
  assert.equal(lastError([{ role: "assistant", stopReason: "error", errorMessage: "x" }, { role: "assistant", stopReason: "stop" }]), undefined);
});
test("Enter (confirm yes) arms; box text typed later is what gets sent at reset + 1 min", async () => {
  const r = rig(true);
  assert.ok(r.c.offer(ERR, new Date(2026, 9, 30, 13, 50)));
  await flush();
  assert.ok(r.c.armed);
  assert.match(r.c.lines()[0], /armed for 14:01/);
  r.setBox("first draft"); r.setBox("edited prompt");
  r.advance(10 * 60_000);          // 14:00 — not yet
  assert.deepEqual(r.sent, []);
  r.advance(60_000);               // 14:01
  assert.deepEqual(r.sent, ["edited prompt"]);
  assert.equal(r.getBox(), "");
  assert.equal(r.widget(), undefined);
  assert.equal(r.hasTimer(), false);
});
test("empty box sends continue", async () => {
  const r = rig(true); r.c.offer(ERR, new Date(2026, 9, 30, 13, 50)); await flush();
  r.advance(11 * 60_000);
  assert.deepEqual(r.sent, ["continue"]);
});
test("popup declined: widget stays, nothing fires; click arms, second click cancels", async () => {
  const r = rig(false); r.c.offer(ERR, new Date(2026, 9, 30, 13, 50)); await flush();
  assert.equal(r.c.armed, false);
  assert.match(r.c.lines()[0], /click or press Enter/);
  const comp = r.c.component({ requestRender() {} });
  assert.deepEqual(comp.handleMouse({ type: "press", button: "left" }), { handled: true });
  assert.ok(r.c.armed);
  comp.handleMouse({ type: "press", button: "left" });
  assert.equal(r.c.armed, false);
  r.advance(30 * 60_000);
  assert.deepEqual(r.sent, []);
});
test("non-quota text is ignored", () => {
  assert.equal(rig(true).c.offer("network down"), false);
});
