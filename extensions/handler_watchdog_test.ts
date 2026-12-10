// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { guardHandlers, withDeadline } from "./handler_watchdog.ts";

test("withDeadline: a hung handler resolves undefined after the deadline and reports once", async () => {
  const hits: string[] = [];
  const r = await withDeadline(() => new Promise(() => {}), 30, () => hits.push("late"));
  assert.equal(r, undefined);
  assert.deepEqual(hits, ["late"]);
});

test("withDeadline: a fast handler's result passes through, no report", async () => {
  const hits: string[] = [];
  assert.equal(await withDeadline(async () => 7, 200, () => hits.push("late")), 7);
  assert.deepEqual(hits, []);
});

test("withDeadline: errors still propagate (pi's own catch reports them)", async () => {
  await assert.rejects(withDeadline(async () => { throw new Error("boom"); }, 200, () => {}), /boom/);
});

test("guardHandlers: wraps each watched handler once, keeps others, reports extension path", async () => {
  const hung = () => new Promise(() => {});
  const ok = async () => "ok";
  const other = () => "x";
  const exts = [{ path: "/a/slow.ts", handlers: new Map<string, Function[]>([["session_start", [hung, ok]], ["input", [other]]]) }];
  const late: string[] = [];
  guardHandlers(exts, "session_start", 20, (p, ev) => late.push(`${p}:${ev}`));
  guardHandlers(exts, "session_start", 20, (p, ev) => late.push(`${p}:${ev}`));   // idempotent
  const [g1, g2] = exts[0].handlers.get("session_start")!;
  assert.notEqual(g1, hung);
  assert.equal(exts[0].handlers.get("input")![0], other);
  assert.equal(await g1({}, {}), undefined);
  assert.equal(await g2({}, {}), "ok");
  assert.deepEqual(late, ["/a/slow.ts:session_start"]);
});
