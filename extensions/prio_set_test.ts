// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { plusToTop, swapLine, shortLabel } from "./prio_set.ts";

test("plusToTop: new items go on top in the given order, existing wording keeps its state, no duplicates", () => {
  const cur = [{ st: "p" as const, t: "fix unfixed" }];
  assert.deepEqual(plusToTop(cur, ["desktop view update", "fix unfixed"]), [
    { st: " ", t: "desktop view update" }, { st: "p", t: "fix unfixed" },
  ]);
});

test("plusToTop: blanks are ignored", () => {
  assert.deepEqual(plusToTop([], [" ", ""]), []);
});

test("swapLine: replaces only the exact line", () => {
  assert.equal(swapLine("- [ ] a\n- [ ] b", "b", "c"), "- [ ] a\n- [ ] c");
  assert.equal(swapLine("a\nb", "b", "c"), "a\nc");
  assert.equal(swapLine("a\nbb", "b", "c"), "a\nbb");
});

test("applyOneThing: one thing becomes the step, the displaced step goes on top of SesPrio+", async () => {
  const { applyOneThing } = await import("./prio_set.ts");
  assert.deepEqual(applyOneThing("continue task A", "demo step", [{ st: " " as const, t: "a" }]), {
    step: "demo step", plus: [{ st: " ", t: "continue task A" }, { st: " ", t: "a" }], changed: true,
  });
});

test("applyOneThing: same step or empty one thing changes nothing; an empty step just fills", async () => {
  const { applyOneThing } = await import("./prio_set.ts");
  assert.equal(applyOneThing("x", "x", []).changed, false);
  assert.equal(applyOneThing("x", " ", []).changed, false);
  assert.deepEqual(applyOneThing("", "y", []), { step: "y", plus: [], changed: true });
});

test("applyOneThing: the new step is removed from SesPrio+ if it sat there", async () => {
  const { applyOneThing } = await import("./prio_set.ts");
  assert.deepEqual(applyOneThing("", "y", [{ st: " " as const, t: "y" }]).plus, []);
});

test("mayReplaceOneThing: only a line the model itself wrote may be replaced; manual or picked lines stay", async () => {
  const { mayReplaceOneThing } = await import("./prio_set.ts");
  assert.equal(mayReplaceOneThing("model line", "model line"), true);
  assert.equal(mayReplaceOneThing("picked by the user", "model line"), false);
  assert.equal(mayReplaceOneThing("picked by the user", ""), false);
  assert.equal(mayReplaceOneThing("", ""), false);
});

test("shortLabel: first clause, at most 4 words, no trailing punctuation", () => {
  assert.equal(shortLabel("Project X, wave 1 done, 0 items yet"), "Project X");
  assert.equal(shortLabel("L1 120 items: []"), "L1 120 items");
  assert.equal(shortLabel("Project X: 12-item review, then 7-question trial"), "Project X");
  assert.equal(shortLabel("one two three four five six"), "one two three four");
  assert.equal(shortLabel("  "), "");
});
