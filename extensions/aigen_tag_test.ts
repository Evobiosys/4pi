// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { aigenPrefix, takeAigenTags } from "./aigen_tag.ts";

test("aigenPrefix: AI-made rows get #aigen #loose (new writes), yours get nothing", () => {
  assert.equal(aigenPrefix({ loose: true, llm: true }), "#aigen #loose ");
  assert.equal(aigenPrefix({ llm: true }), "#aigen ");
  assert.equal(aigenPrefix({ loose: true }), "#loose ");
  assert.equal(aigenPrefix({}), "");
});

test("takeAigenTags: reads #aigen, legacy #llm and #loose in either order", () => {
  assert.deepEqual(takeAigenTags("#loose #aigen fix it"), { text: "fix it", loose: true, llm: true });
  assert.deepEqual(takeAigenTags("#aigen #loose fix it"), { text: "fix it", loose: true, llm: true });
  assert.deepEqual(takeAigenTags("#loose #llm old row"), { text: "old row", loose: true, llm: true });
  assert.deepEqual(takeAigenTags("my own row"), { text: "my own row", loose: false, llm: false });
});

test("toggleAigen: marks a user row aigen+loose (grey again); unmarks an aigen row (white)", async () => {
  const { toggleAigen } = await import("./aigen_tag.ts");
  assert.deepEqual(toggleAigen({}), { llm: true, loose: true });
  assert.deepEqual(toggleAigen({ llm: true, loose: true }), { llm: undefined, loose: undefined });
  assert.deepEqual(toggleAigen({ loose: true }), { llm: true, loose: true });
});

test("rankOpen: pinned first, then yours, then agent-made (#aigen), #omega last; stable inside each rank", async () => {
  const { rankOpen } = await import("./aigen_tag.ts");
  const r = (id: string, o: { llm?: boolean; pin?: boolean; omega?: boolean } = {}): { id: string; llm?: boolean; pin?: boolean; omega?: boolean } => ({ id, ...o });
  const out = rankOpen([r("u1"), r("om", { omega: true }), r("a1", { llm: true }), r("u2"), r("p", { pin: true }), r("a2", { llm: true })], i => !!(i as any).pin, i => !!(i as any).omega);
  assert.deepEqual(out.map(x => x.id), ["p", "u1", "u2", "a1", "a2", "om"]);
});
