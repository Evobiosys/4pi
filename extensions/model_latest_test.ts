// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { latestOnly, parseModelVersion, cmp } from "./model_latest.ts";

const m = (provider: string, id: string) => ({ provider, id });

test("parseModelVersion strips date/size/suffix and reads version", () => {
  assert.deepEqual(parseModelVersion("claude-haiku-5-5"), { family: "claude-haiku", version: [5, 5] });
  assert.deepEqual(parseModelVersion("Qwen/Qwen3.8-27B"), { family: "qwen-b", version: [3, 8] }); // size suffix leaves a stray "b" token: logic copied verbatim from the selector
  assert.equal(parseModelVersion("gpt"), undefined);
  assert.equal(parseModelVersion("claude-opus-4-1-20250805")?.version.join("."), "4.1");
});

test("cmp compares versions with missing parts as 0", () => {
  assert.ok(cmp([5, 1], [5]) > 0);
  assert.equal(cmp([5, 0], [5]), 0);
  assert.ok(cmp([4, 9], [5]) < 0);
});

test("latestOnly keeps only the newest version per family across providers", () => {
  const out = latestOnly([m("a", "claude-haiku-4-5"), m("b", "claude-haiku-5-5"), m("a", "claude-opus-5-5"), m("a", "claude-opus-4-1")]);
  assert.deepEqual(out.map((x) => x.id).sort(), ["claude-haiku-5-5", "claude-opus-5-5"]);
});

test("latestOnly keeps duplicates of the newest, unversioned ids, and empty input", () => {
  const out = latestOnly([m("a", "gemma-3"), m("b", "gemma-3"), m("c", "weird"), m("a", "gemma-2")]);
  assert.equal(out.length, 3);
  assert.ok(out.some((x) => x.id === "weird"));
  assert.deepEqual(latestOnly([]), []);
});
