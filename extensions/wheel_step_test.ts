// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { wheelStep } from "./wheel_step.ts";

test("wheelStep: one line per tick in the wheel direction, throttled by minMs", () => {
  assert.deepEqual(wheelStep(-3, 1000, 0, 60), { lines: -1, at: 1000 });
  assert.deepEqual(wheelStep(5, 1030, 1000, 60), { lines: 0, at: 1000 });   // inside the throttle window: swallowed
  assert.deepEqual(wheelStep(5, 1060, 1000, 60), { lines: 1, at: 1060 });
  assert.deepEqual(wheelStep(0, 2000, 0, 60), { lines: 0, at: 0 });         // no delta: nothing
});
