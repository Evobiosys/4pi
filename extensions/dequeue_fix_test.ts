// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { decideDequeue } from "./dequeue_fix.ts";

const base = { running: true, queued: true, overlay: false };

test("lone ESC while a run has queued messages is held (could be the first half of Option+Up)", () => {
  assert.equal(decideDequeue(false, { ...base, d: "\x1b" }), "hold");
});
test("ESC is not held when nothing is queued, the agent is idle, or an overlay is open", () => {
  assert.equal(decideDequeue(false, { ...base, d: "\x1b", queued: false }), "pass");
  assert.equal(decideDequeue(false, { ...base, d: "\x1b", running: false }), "pass");
  assert.equal(decideDequeue(false, { ...base, d: "\x1b", overlay: true }), "pass");
});
test("plain keys pass when nothing is held", () => {
  assert.equal(decideDequeue(false, { ...base, d: "a" }), "pass");
  assert.equal(decideDequeue(false, { ...base, d: "\x1b[A" }), "pass");
});
test("held ESC followed by Up (CSI or SS3) is Option+Up: dequeue", () => {
  assert.equal(decideDequeue(true, { ...base, d: "\x1b[A" }), "dequeue");
  assert.equal(decideDequeue(true, { ...base, d: "\x1bOA" }), "dequeue");
});
test("held ESC followed by any other key was a real Esc: release it, then pass the key", () => {
  assert.equal(decideDequeue(true, { ...base, d: "x" }), "release_then_pass");
  assert.equal(decideDequeue(true, { ...base, d: "\x1b[B" }), "release_then_pass");
  assert.equal(decideDequeue(true, { ...base, d: "\x1b[1;2A" }), "release_then_pass");
});
