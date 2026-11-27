// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// node --test reload_extension_test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { sendOptions } from "./reload-extension.ts";

test("sendOptions: slash text dispatches as a command, plain text does not", () => {
  assert.deepEqual(sendOptions("/handover fab go"), { expandPromptTemplates: true });
  assert.deepEqual(sendOptions("fix the bug"), { expandPromptTemplates: false });
});

import { wrapAfterReload, lastUserPrompt, WAIT_TEXT } from "./reload-extension.ts";

test("wrapAfterReload: plain text names the previous prompt and demands a report on both", () => {
  const w = wrapAfterReload("integrate this https://x.example/pay", "fix the footer bug");
  assert.match(w, /integrate this https:\/\/x\.example\/pay/);
  assert.match(w, /fix the footer bug/);
  assert.match(w, /report on both/i);
});

test("wrapAfterReload: slash text stays untouched so the command still dispatches", () => {
  assert.equal(wrapAfterReload("/handover fab go", "anything"), "/handover fab go");
});

test("wrapAfterReload: no previous prompt, no wrapping", () => {
  assert.equal(wrapAfterReload("do the thing", ""), "do the thing");
});

test("wrapAfterReload: long previous prompt is cut", () => {
  const w = wrapAfterReload("next", "x".repeat(2000));
  assert.ok(w.length < 900);
});

test("lastUserPrompt: newest user message, skips assistant and /rel texts", () => {
  const entries = [
    { type: "message", message: { role: "user", content: "first task" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "second task" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
  ];
  assert.equal(lastUserPrompt(entries), "second task");
  assert.equal(lastUserPrompt([]), "");
});

test("WAIT_TEXT names the reload", () => {
  assert.match(WAIT_TEXT, /Reloading when done/);
});
