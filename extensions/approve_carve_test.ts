// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// node --test approve_carve_test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { carveApproval } from "./approve_carve.ts";

test("step 'ctx: rest' with no context: only the part before the colon is approved", () => {
  assert.deepEqual(carveApproval("Ideal food: recipe finder for exact grocery quantities", ""),
    { context: "Ideal food", step: "recipe finder for exact grocery quantities" });
});
test("no colon: nothing to carve", () => { assert.equal(carveApproval("recipe finder", ""), null); });
test("context already set: nothing to carve", () => { assert.equal(carveApproval("a: b", "ctx"), null); });
test("nothing after the colon: nothing to carve", () => { assert.equal(carveApproval("Ideal food:", ""), null); });
test("colon deep in a long sentence is not a context", () => {
  assert.equal(carveApproval("fix the very long running problem with the build pipeline today: now", ""), null);
});
