// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Bare model switch (/op, /s ...) only unstashes the newest own draft into the box; the user sends it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { newestOwnIndex, SwitchGate } from "./stash_switch.ts";

const id = (s: string) => s;

test("newestOwnIndex: skips imported predecessor drafts ([piYYMMDD..] prefix)", () => {
  assert.equal(newestOwnIndex(["a", "b", "[pi001112d] old"], id), 1);
  assert.equal(newestOwnIndex(["[pi001112d] x"], id), -1);
  assert.equal(newestOwnIndex([], id), -1);
});

test("model change outside a command: unstash into the box at once (old behaviour)", () => {
  const g = new SwitchGate();
  assert.equal(g.onModelSelect(), "unstash");
});

test("bare switch: no box refill during the switch, then unstash into the box, never send", () => {
  const g = new SwitchGate();
  g.hold();
  assert.equal(g.onModelSelect(), "defer");
  assert.equal(g.release(true), "unstash");
});

test("switch with a prompt argument: deferred refill happens after the command", () => {
  const g = new SwitchGate();
  g.hold();
  g.onModelSelect();
  assert.equal(g.release(false), "unstash");
});

test("failed switch (no model change): nothing happens, gate open again", () => {
  const g = new SwitchGate();
  g.hold();
  assert.equal(g.release(true), "none");
  assert.equal(g.onModelSelect(), "unstash");
});
