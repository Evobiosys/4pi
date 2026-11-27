// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { splitTyped } from "./typed_fields.ts";

test("splitTyped: 'context: step' sets context and clears sub", () => {
  assert.deepEqual(splitTyped("more: test"), { context: "more", sub: "", step: "test" });
});
test("splitTyped: ', sub: step' keeps the inherited context", () => {
  assert.deepEqual(splitTyped(", more: test"), { sub: "more", step: "test" });
});
test("splitTyped: 'ctx, sub: step' sets all three", () => {
  assert.deepEqual(splitTyped("p, y: o"), { context: "p", sub: "y", step: "o" });
});
test("splitTyped: plain text, URLs, long prose heads and bare colons stay a step", () => {
  assert.equal(splitTyped("just a step").context, undefined);
  assert.deepEqual(splitTyped("see http://x.y/z"), { step: "see http://x.y/z" });
  assert.deepEqual(splitTyped("this head has far too many words: x"), { step: "this head has far too many words: x" });
  assert.deepEqual(splitTyped("trailing colon:"), { step: "trailing colon:" });
});
