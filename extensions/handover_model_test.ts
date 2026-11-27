// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// node --test handover_model_test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseGo, parseGoExplicit, resolveTarget, MODEL_NAMES, type Tiers } from "./handover_model.ts";

test("parseGo: every spelling", () => {
  assert.deepEqual(parseGo("go: fix x"), { go: true, target: undefined, task: "fix x" });
  assert.deepEqual(parseGo("go-op: fix x"), { go: true, target: "op", task: "fix x" });
  assert.deepEqual(parseGo("go -son: fix x"), { go: true, target: "son", task: "fix x" });
  assert.deepEqual(parseGo("go-escalate: t"), { go: true, target: "escalate", task: "t" });
  assert.deepEqual(parseGo("go escalate: t"), { go: true, target: "escalate", task: "t" });
  assert.deepEqual(parseGo("escalate go: t"), { go: true, target: "escalate", task: "t" });
  for (const pre of ["op", "-op", "--op"]) assert.deepEqual(parseGo(`${pre} go: t`), { go: true, target: "op", task: "t" }, pre);
  assert.deepEqual(parseGo("go --op: t"), { go: true, target: "op", task: "t" });
  assert.deepEqual(parseGo("--escalate go: t"), { go: true, target: "escalate", task: "t" });
  assert.deepEqual(parseGoExplicit("fix go: t"), { go: false, target: undefined, task: "" });
  assert.deepEqual(parseGo("GO-O: t"), { go: true, target: "o", task: "t" });
  assert.deepEqual(parseGo("go: t", "op"), { go: true, target: "op", task: "t" });
  assert.deepEqual(parseGo("go-hai: t", "op"), { go: true, target: "hai", task: "t" });
  assert.deepEqual(parseGoExplicit("steer text", "op"), { go: false, target: "op", task: "" });
  assert.deepEqual(parseGoExplicit("going home"), { go: false, target: undefined, task: "" });
  assert.deepEqual(parseGo("steer text", "op"), { go: true, target: "op", task: "steer text" });
  assert.deepEqual(parseGo(""), { go: true, target: undefined, task: "" });
  // colon-less: "go" as the last word starts the new session with no task (2026-11-10)
  assert.deepEqual(parseGo("fab go"), { go: true, target: "fab", task: "" });
  assert.deepEqual(parseGo("go"), { go: true, target: undefined, task: "" });
  assert.deepEqual(parseGo("go-op"), { go: true, target: "op", task: "" });
  assert.deepEqual(parseGo("op"), { go: true, target: "op", task: "" });
  assert.deepEqual(parseGo("op fix the thing"), { go: true, target: "op", task: "fix the thing" });
  assert.deepEqual(parseGo("--op: fix"), { go: true, target: "op", task: "fix" });
  assert.deepEqual(parseGo("escalate t"), { go: true, target: "escalate", task: "t" });
  assert.deepEqual(parseGo("open the file"), { go: true, target: undefined, task: "open the file" });
  assert.deepEqual(parseGoExplicit("op fix"), { go: false, target: undefined, task: "" });
  assert.deepEqual(parseGoExplicit("let us go"), { go: false, target: undefined, task: "" });
});

test("resolveTarget fab: highest version wins, numerically (5-2 over 5-1, 5-10 over 5-9)", () => {
  const f = (...ids: string[]) => resolveTarget("fab", undefined, ids.map(id => ({ provider: "claude-bridge", id })), {});
  assert.deepEqual(f("claude-fable-5-1", "claude-fable-5-2"), { ok: true, ref: { provider: "claude-bridge", id: "claude-fable-5-2" }, label: "claude-fable-5-2" });
  assert.deepEqual(f("claude-fable-5-9", "claude-fable-5-10", "claude-fable-5"), { ok: true, ref: { provider: "claude-bridge", id: "claude-fable-5-10" }, label: "claude-fable-5-10" });
});

const avail = ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-sonnet-4-6", "claude-opus-5-5", "claude-fable-5-1"].map(id => ({ provider: "claude-bridge", id }))
  .concat([{ provider: "evroc", id: "glm-s" }, { provider: "greenpt", id: "glm-o" }, { provider: "berget", id: "small-h" }]);
const tiers: Tiers = {
  h: { provider: "berget", model: "small-h", active: true }, s: { provider: "evroc", model: "glm-s", active: true },
  o: { provider: "greenpt", model: "glm-o", active: true }, f: { provider: "claude-bridge", model: "claude-fable-5-1", active: true },
};
const cb = (id: string) => ({ provider: "claude-bridge", id });

test("resolveTarget: claude names take the latest, tiers read tiers.json", () => {
  for (const [n, id] of [["hai", "claude-haiku-5-5"], ["son", "claude-sonnet-5-5"], ["op", "claude-opus-5-5"], ["fab", "claude-fable-5-1"]]) {
    const r = resolveTarget(n, undefined, avail, tiers); assert.ok(r.ok && r.ref.id === id, n);
  }
  const s = resolveTarget("s", undefined, avail, tiers); assert.ok(s.ok && s.ref.id === "glm-s");
  assert.equal(resolveTarget("v", undefined, avail, tiers).ok, false);
  assert.equal(resolveTarget("zzz", undefined, avail, tiers).ok, false);
  assert.ok(MODEL_NAMES.includes("fab") && MODEL_NAMES.includes("o"));
});

test("escalate: haiku→sonnet→opus, opus stops (Fable needs consent)", () => {
  const up = (id: string) => resolveTarget("escalate", cb(id), avail, tiers);
  const a = up("claude-haiku-5-5"); assert.ok(a.ok && a.ref.id === "claude-sonnet-5-5");
  const b = up("claude-sonnet-5-5"); assert.ok(b.ok && b.ref.id === "claude-opus-5-5");
  const c = up("claude-opus-5-5"); assert.ok(!c.ok && /go-fab/.test((c as { ok: false; reason: string }).reason));
  assert.ok(!up("claude-fable-5-1").ok);
});

test("escalate: tier models h→s→o, o stops, unknown model refuses", () => {
  const up = (provider: string, id: string) => resolveTarget("escalate", { provider, id }, avail, tiers);
  const a = up("berget", "small-h"); assert.ok(a.ok && a.ref.id === "glm-s");
  const b = up("evroc", "glm-s"); assert.ok(b.ok && b.ref.id === "glm-o");
  assert.ok(!up("greenpt", "glm-o").ok);
  assert.ok(!up("other", "mystery").ok);
  assert.ok(!resolveTarget("escalate", undefined, avail, tiers).ok);
});
