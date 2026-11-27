// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// node --test handover_history_test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { transcriptOf, withoutHistory, HISTORY_TYPE, historyLine, historyPathIn } from "./handover_history.ts";

const line = (o: unknown) => JSON.stringify(o);
const msg = (role: string, content: unknown) => line({ type: "message", message: { role, content } });

test("transcriptOf: user + assistant text only, in order", () => {
  const jsonl = [
    line({ type: "session", id: "x" }),
    msg("system", "sys"),
    msg("user", [{ type: "text", text: "hello" }]),
    msg("assistant", [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "hi" }, { type: "toolCall", name: "bash" }]),
    msg("toolResult", [{ type: "text", text: "output" }]),
    msg("assistant", "plain string"),
    "not json",
    line({ type: "custom_message", customType: HISTORY_TYPE, content: "x" }),
  ].join("\n");
  assert.deepEqual(transcriptOf(jsonl), [
    { role: "user", text: "hello" }, { role: "assistant", text: "hi" }, { role: "assistant", text: "plain string" },
  ]);
});

test("transcriptOf: keeps the newest turns within the byte budget", () => {
  const jsonl = Array.from({ length: 10 }, (_, i) => msg("user", `turn${i}-${"x".repeat(100)}`)).join("\n");
  const out = transcriptOf(jsonl, 350);
  assert.equal(out.length, 3);
  assert.ok(out[2].text.startsWith("turn9"));
});

test("withoutHistory: drops only the display-only history messages", () => {
  const keep = { role: "user", content: "a" };
  const msgs = [{ role: "custom", customType: HISTORY_TYPE, content: "x" }, keep, { role: "custom", customType: "other", content: "y" }];
  assert.deepEqual(withoutHistory(msgs as any), [keep, msgs[2]]);
});

test("HISTORY_FROM line round-trips and tolerates absence", () => {
  const raw = `text\n${historyLine("/a/b c/2026_pi1.jsonl")}\nMODEL {}\n`;
  assert.equal(historyPathIn(raw), "/a/b c/2026_pi1.jsonl");
  assert.equal(historyPathIn("nothing"), undefined);
});
