import { test } from "node:test";
import assert from "node:assert/strict";
import { isEmptyName, fallbackName, firstPrompt } from "./session_fallback_name.ts";

test("empty names: blank, spinner, flags, [x]", () => {
  for (const n of ["", "◐", "◑ ", "[x] ", "❓ ◐", undefined]) assert.ok(isEmptyName(n as any), String(n));
  assert.ok(!isEmptyName("1Prio, sub: step"));
});
test("fallback = first prompt + sid; no prompt = folder + sid", () => {
  const e = [{ type: "message", message: { role: "user", content: [{ type: "text", text: "  hello   world " }] } }];
  assert.equal(fallbackName(e, "pi261208c", "4pi"), "hello world · pi261208c");
  assert.equal(fallbackName([], "pi261208c", "4pi"), "4pi · pi261208c");
  assert.equal(firstPrompt([{ type: "message", message: { role: "user", content: "x".repeat(100) } }]).length, 60);
});
