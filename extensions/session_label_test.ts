import { test } from "node:test";
import assert from "node:assert/strict";
import { dueAt, cleanLabel, labelPrompt, userPrompts } from "./session_label.ts";

test("dueAt: next step only once", () => {
  assert.equal(dueAt(1, 0), 1); assert.equal(dueAt(2, 1), undefined); assert.equal(dueAt(3, 1), 3);
  assert.equal(dueAt(9, 3), 8); assert.equal(dueAt(0, 0), undefined); assert.equal(dueAt(60, 50), undefined);
});
test("cleanLabel: 1-3 lowercase words, quotes stripped", () => {
  assert.equal(cleanLabel('"FYI".'), "fyi"); assert.equal(cleanLabel("Label: Desktop Chips Sales Plan\nextra"), "desktop chips sales");
});
test("userPrompts + prompt", () => {
  const p = userPrompts([{ type: "message", message: { role: "user", content: "a  b" } }, { type: "message", message: { role: "assistant", content: "x" } }]);
  assert.deepEqual(p, ["a b"]); assert.match(labelPrompt(p), /- a b/);
});
