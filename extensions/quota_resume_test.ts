// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseResetClock, fireAtFor, payload, clockLabel, inLabel } from "./quota_resume.ts";

const ERR = "Claude quota exceeded — rate limit (five_hour) — resets 2:00:00 PM: You've hit your session limit · resets 2pm (Europe/London)";

test("parseResetClock: 12-hour PM with seconds", () => {
  assert.deepEqual(parseResetClock(ERR), { h: 14, s: 0, m: 0 });
});
test("parseResetClock: 12 AM / 12 PM edge cases and 24-hour", () => {
  assert.deepEqual(parseResetClock("quota exceeded — resets 12:05:00 AM: x"), { h: 0, m: 5, s: 0 });
  assert.deepEqual(parseResetClock("quota exceeded — resets 12:05:00 PM: x"), { h: 12, m: 5, s: 0 });
  assert.deepEqual(parseResetClock("quota exceeded — resets 14:30:00: x"), { h: 14, m: 30, s: 0 });
});
test("parseResetClock: unrelated errors give undefined", () => {
  assert.equal(parseResetClock("Error: network down, resets 2:00 PM"), undefined);
  assert.equal(parseResetClock("Claude quota exceeded — rate limit"), undefined);
});
test("fireAtFor: reset time + 1 minute, today when still ahead", () => {
  const now = new Date(2026, 9, 30, 13, 30, 0);
  assert.equal(new Date(fireAtFor(now, { h: 14, m: 0, s: 0 })).getTime(), new Date(2026, 9, 30, 14, 1, 0).getTime());
});
test("fireAtFor: a clock time already past rolls to tomorrow", () => {
  const now = new Date(2026, 9, 30, 15, 0, 0);
  assert.equal(new Date(fireAtFor(now, { h: 14, m: 0, s: 0 })).getTime(), new Date(2026, 9, 31, 14, 1, 0).getTime());
});
test("payload: box text wins, empty or blank box means continue", () => {
  assert.equal(payload("do X then Y"), "do X then Y");
  assert.equal(payload("  \n"), "continue");
  assert.equal(payload(""), "continue");
});
test("labels", () => {
  assert.equal(clockLabel(new Date(2026, 9, 30, 14, 1).getTime()), "14:01");
  const n = new Date(2026, 9, 30, 13, 0).getTime();
  assert.equal(inLabel(n + 61 * 60_000, n), "1 h 1 min");
  assert.equal(inLabel(n + 20 * 60_000, n), "20 min");
});
