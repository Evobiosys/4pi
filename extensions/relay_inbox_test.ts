// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enqueue, takeAll, draftFor, validId, peek, pendingLabel, keyLabel, isPullInput, shouldAutoSteer, steerText, decidePull, RELAY_MODE, relayModeFrom, usesBox } from "./relay_inbox.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "relay-"));

test("validId accepts pi session ids, rejects path tricks", () => {
  assert.equal(validId("pi001104b"), true);
  assert.equal(validId("7af5431f"), true);
  for (const bad of ["", "../x", "a/b", "pi 1", ".hidden", "a".repeat(80)]) assert.equal(validId(bad), false, bad);
});

test("enqueue then takeAll returns messages in order and archives them", () => {
  const d = tmp();
  enqueue(d, "pi001104b", "first", "pi001104i");
  enqueue(d, "pi001104b", "second", "pi001104i");
  enqueue(d, "pi001104k", "other session", "pi001104i");
  const got = takeAll(d, "pi001104b");
  assert.deepEqual(got.map((m) => m.text), ["first", "second"]);
  assert.equal(got[0].from, "pi001104i");
  assert.deepEqual(takeAll(d, "pi001104b"), []);
  assert.equal(takeAll(d, "pi001104k").length, 1);
  assert.equal(readdirSync(join(d, "delivered")).length, 3);   // archived, never deleted
});

test("enqueue refuses an invalid target id", () => {
  assert.throws(() => enqueue(tmp(), "../evil", "x", "pi001104i"));
});

test("takeAll on a missing dir returns nothing", () => {
  const d = join(tmp(), "nope");
  assert.deepEqual(takeAll(d, "pi001104b"), []);
  assert.equal(existsSync(d), false);
});

test("draftFor joins messages with their sender line", () => {
  const t = draftFor([{ text: "a", from: "pi001104i" }, { text: "b", from: "pi001104k" }]);
  assert.equal(t, "[relayed from pi001104i] a\n\n[relayed from pi001104k] b");
});

import { decideDelivery, SETTLE_MS } from "./relay_inbox.ts";
const base = { pendingCount: 2, draft: "", idle: true, now: 1_000_000, emptySince: null as number | null, delivered: false };

test("SETTLE_MS defaults to 60 s", () => assert.equal(SETTLE_MS, 60_000));

test("decide: nothing pending -> wait", () => assert.equal(decideDelivery({ ...base, pendingCount: 0 }).action, "wait"));
test("decide: draft present -> wait and notify, never place", () => assert.equal(decideDelivery({ ...base, draft: " x" }).action, "notify_draft"));
test("decide: first delivery into empty idle box is immediate", () => assert.equal(decideDelivery(base).action, "deliver"));
test("decide: after a delivery, busy agent -> wait", () => assert.equal(decideDelivery({ ...base, delivered: true, idle: false, emptySince: 0 }).action, "wait"));
test("decide: after a delivery, box empty < settle -> wait", () => assert.equal(decideDelivery({ ...base, delivered: true, emptySince: base.now - 59_000 }).action, "wait"));
test("decide: after a delivery, box empty >= settle and idle -> deliver", () => assert.equal(decideDelivery({ ...base, delivered: true, emptySince: base.now - 60_000 }).action, "deliver"));
test("decide: after a delivery, emptySince unknown -> wait (start settle)", () => assert.equal(decideDelivery({ ...base, delivered: true }).action, "wait"));

test("several pending notes become ONE text, oldest first, each with its prefix", () => {
  const d = tmp();
  enqueue(d, "pi1", "one", "pi9"); enqueue(d, "pi1", "two", "pi8");
  assert.equal(draftFor(takeAll(d, "pi1")), "[relayed from pi9] one\n\n[relayed from pi8] two");
  assert.equal(readdirSync(join(d, "delivered")).length, 2);
});

// ---- steer mode: pending model, label, edit-pull decision, mode switch ----
test("peek reads pending notes oldest first without moving them", () => {
  const d = tmp();
  enqueue(d, "pi1", "one", "supA"); enqueue(d, "pi1", "two", "supB");
  assert.deepEqual(peek(d, "pi1").map((m) => m.text), ["one", "two"]);
  assert.equal(peek(d, "pi1").length, 2);          // still pending
  assert.equal(takeAll(d, "pi1").length, 2);
  assert.deepEqual(peek(d, "pi1"), []);
});

test("pendingLabel: first line, sender, key hint; batch counts the rest", () => {
  const one = pendingLabel([{ text: "hello there\nsecond line", from: "pi001111b" }], "alt+up");
  assert.equal(one, "relayed from supersession pi001111b: hello there…  (alt+up to edit)");
  const two = pendingLabel([{ text: "a", from: "x1" }, { text: "b", from: "x2" }, { text: "c", from: "x1" }], "alt+up");
  assert.equal(two, "relayed from supersession x1, x2: a  (+2 more, alt+up to edit)");
  assert.equal(pendingLabel([], "alt+up"), "");
  assert.ok(pendingLabel([{ text: "x".repeat(300), from: "s" }], "alt+up").length < 200);   // long first line is cut
});

test("decidePull: only an empty editor with nothing blocking pulls", () => {
  const base = { pendingCount: 1, draft: "", nativeQueued: false, overlay: false, handoverWaiting: false, fallbackKey: false };
  assert.equal(decidePull(base), "pull");
  assert.equal(decidePull({ ...base, pendingCount: 0 }), "pass");
  assert.equal(decidePull({ ...base, draft: "  my draft" }), "draft_present");   // never overwrite a draft
  assert.equal(decidePull({ ...base, overlay: true }), "pass");                  // an overlay owns the key
  assert.equal(decidePull({ ...base, nativeQueued: true }), "pass");             // alt+up restores the native queue first
  assert.equal(decidePull({ ...base, handoverWaiting: true }), "pass");          // handover widget owns alt+up
  assert.equal(decidePull({ ...base, nativeQueued: true, handoverWaiting: true, fallbackKey: true }), "pull");   // the neighbour key ignores both
  assert.equal(decidePull({ ...base, overlay: true, fallbackKey: true }), "pass");
});

test("mode switch: default steer leaves the box alone, box places text", () => {
  assert.equal(RELAY_MODE, "box");   // safe default: text lands in the input box, the user presses Enter
  assert.equal(relayModeFrom({}), "box");
  assert.equal(relayModeFrom({ PI_RELAY_MODE: "steer" }), "steer");
  assert.equal(relayModeFrom({ PI_RELAY_MODE: "STEER" }), "box");
  assert.equal(relayModeFrom({ PI_RELAY_MODE: "garbage" }), "box");
  assert.equal(usesBox("steer"), false);
  assert.equal(usesBox("box"), true);
});

test("keyLabel shows Mac glyphs on darwin only", () => {
  assert.equal(keyLabel("alt+up", "darwin"), "⌥↑");
  assert.equal(keyLabel("alt+shift+up", "darwin"), "⌥⇧↑");
  assert.equal(keyLabel("alt+up", "linux"), "alt+up");
});
test("isPullInput accepts Option+Shift+Up shapes", () => {
  const m = (d: string, k: string) => d === "<" + k + ">";
  assert.ok(isPullInput("\x1b[1;4A", true, m));
  assert.ok(isPullInput("\x1b\x1b[1;2A", true, m));
  assert.ok(isPullInput("<alt+up>", false, m));
  assert.ok(!isPullInput("x", true, m));
});

test("auto-steer only while the agent runs and nothing blocks", () => {
  assert.ok(shouldAutoSteer(1, false, false, false));
  assert.ok(!shouldAutoSteer(1, true, false, false));
  assert.ok(!shouldAutoSteer(0, false, false, false));
  assert.ok(!shouldAutoSteer(1, false, true, false));
  assert.ok(!shouldAutoSteer(1, false, false, true));
  assert.equal(steerText([{ text: "a", from: "x" }, { text: "b", from: "y" }]), "relayed from supersession x:\na\n\nrelayed from supersession y:\nb");
});

// ---- review: Option-as-Meta split, lost steers ----
import { metaPairPull, META_PAIR_MS, takeBatch, requeue, pending } from "./relay_inbox.ts";

test("metaPairPull: Terminal.app Option-as-Meta arrives split as ESC then the arrow (pi's stdin buffer splits ESC ESC [A)", () => {
  assert.equal(metaPairPull(1000, 1000, "\x1b[A"), "pull");          // ⌥↑
  assert.equal(metaPairPull(1000, 1005, "\x1bOA"), "pull");          // ⌥↑ in application cursor mode
  assert.equal(metaPairPull(1000, 1000, "\x1b[1;2A"), "fallback");   // ⌥⇧↑
  assert.equal(metaPairPull(null, 1000, "\x1b[A"), null);            // plain Up
  assert.equal(metaPairPull(1000, 1000 + META_PAIR_MS + 1, "\x1b[A"), null);   // a real Esc, then Up later
  assert.equal(metaPairPull(1000, 1000, "\x1b[B"), null);
});

test("takeBatch + requeue: an unconfirmed steer goes back to pending, never lost", () => {
  const d = tmp();
  enqueue(d, "pi1", "one", "s"); enqueue(d, "pi1", "two", "s");
  const b = takeBatch(d, "pi1");
  assert.deepEqual(b.msgs.map((m) => m.text), ["one", "two"]);
  assert.equal(pending(d, "pi1").length, 0);
  assert.equal(requeue(d, b.files), 2);
  assert.deepEqual(peek(d, "pi1").map((m) => m.text), ["one", "two"]);
  assert.equal(requeue(d, b.files), 0);                               // already back: no-op
});

test("a note from a sub-session is labelled SubSession, not supersession", () => {
  const d = mkdtempSync(join(tmpdir(), "relay-role-"));
  enqueue(d, "piparent", "done", "pichild", "sub");
  const msgs = peek(d, "piparent");
  assert.equal(msgs[0].role, "sub");
  assert.equal(steerText(msgs), "relayed from SubSession pichild:\ndone");
  assert.equal(pendingLabel(msgs, "alt+up"), "relayed from SubSession pichild: done  (alt+up to edit)");
  assert.equal(steerText([{ text: "a", from: "x" }]), "relayed from supersession x:\na");
});
