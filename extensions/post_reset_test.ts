// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { resetAtFromUsage, usageFresh } from "./post_reset.ts";
import { createQueue } from "./post-reset-extension.ts";

const NOW = 1_800_000_000_000;
const usage = (resets: number, seen = NOW / 1000) => ({ seen, windows: [{ label: "weekly", used: 1, resets_at: resets + 99 }, { label: "5h", used: 90, resets_at: resets }] });

test("resetAtFromUsage: 5h window reset + 1 min, in ms", () => {
  assert.equal(resetAtFromUsage(usage(NOW / 1000 + 3600), NOW), NOW + 3_600_000 + 60_000);
});
test("resetAtFromUsage: reset a hair before the full minute (x:59.65) lands on the next minute + 1, never the reset minute", () => {
  assert.equal(resetAtFromUsage(usage(NOW / 1000 + 3600 - 0.35), NOW), NOW + 3_600_000 + 60_000);
});
test("resetAtFromUsage: past reset or missing window → undefined (nothing to wait for)", () => {
  assert.equal(resetAtFromUsage(usage(NOW / 1000 - 5), NOW), undefined);
  assert.equal(resetAtFromUsage({ seen: NOW / 1000, windows: [] }, NOW), undefined);
  assert.equal(resetAtFromUsage(undefined, NOW), undefined);
});
const noFiveHour = (weeklyReset: number) => ({ seen: NOW / 1000, windows: [{ label: "weekly", used: 88, resets_at: weeklyReset }, { label: "weekly-B", used: 100, resets_at: weeklyReset }] });
test("resetAtFromUsage: plan without a 5h window (no 5h entry at all) → weekly reset + 1 min", () => {
  assert.equal(resetAtFromUsage(noFiveHour(NOW / 1000 + 86_400), NOW), NOW + 86_400_000 + 60_000);
});
test("resetAtFromUsage: no-5h plan with weekly reset in the past → undefined", () => {
  assert.equal(resetAtFromUsage(noFiveHour(NOW / 1000 - 5), NOW), undefined);
});
test("resetAtFromUsage: a plan with an idle 5h entry (reset 0) still sends now, never waits for the weekly reset", () => {
  const u = { seen: NOW / 1000, windows: [{ label: "weekly", used: 1, resets_at: NOW / 1000 + 86_400 }, { label: "5h", used: 0, resets_at: 0 }] };
  assert.equal(resetAtFromUsage(u, NOW), undefined);
});
test("usageFresh: cache must be younger than 10 min", () => {
  assert.ok(usageFresh(usage(0, NOW / 1000 - 599), NOW));
  assert.ok(!usageFresh(usage(0, NOW / 1000 - 601), NOW));
  assert.ok(!usageFresh(undefined, NOW));
});

function rig() {
  let now = NOW; let tickFn: (() => void) | undefined; let widget: any = "unset";
  const sent: { t: string; o: any }[] = [];
  const q = createQueue({ send: (t, o) => sent.push({ t, o }), setWidget: (c) => { widget = c; }, notify: () => {} },
    { now: () => now, every: (fn) => { tickFn = fn; return () => { tickFn = undefined; }; } });
  return { q, sent, widget: () => widget, advance: (ms: number) => { now += ms; tickFn?.(); }, hasTimer: () => !!tickFn };
}
test("queue: holds until fireAt, then sends in order with command dispatch, then clears", () => {
  const r = rig();
  r.q.add("/done wrap up", NOW + 120_000);
  r.q.add("second", NOW + 120_000);
  assert.match(r.q.lines()[0], /2 queued/);
  r.advance(119_000); assert.equal(r.sent.length, 0);
  r.advance(1_000);
  assert.deepEqual(r.sent.map((s) => s.t), ["/done wrap up", "second"]);
  assert.equal(r.sent[0].o.expandPromptTemplates, true);
  assert.equal(r.sent[0].o.deliverAs, "followUp");
  assert.equal(r.widget(), undefined); assert.ok(!r.hasTimer());
});
test("queue: cancel drops everything without sending", () => {
  const r = rig();
  r.q.add("x", NOW + 1000); r.q.cancel(); r.advance(5000);
  assert.equal(r.sent.length, 0); assert.equal(r.widget(), undefined);
});

import { splitPostCommand } from "./post_reset.ts";
test("splitPostCommand: /post or /pending followed by a newline (or tab) carries the rest as its text; pi only splits at a space", () => {
  assert.deepEqual(splitPostCommand("/post\n/merge com pi1\nmore"), { cmd: "post", text: "/merge com pi1\nmore" });
  assert.deepEqual(splitPostCommand("  /pending\tdo it"), { cmd: "pending", text: "do it" });
  assert.deepEqual(splitPostCommand("/post\n"), { cmd: "post", text: "" });
});
test("splitPostCommand: leaves the space form (pi dispatches it), bare /post, other commands and plain text alone", () => {
  assert.equal(splitPostCommand("/post do it"), undefined);
  assert.equal(splitPostCommand("/post"), undefined);
  assert.equal(splitPostCommand("/postit\nx"), undefined);
  assert.equal(splitPostCommand("check why /post is not installed\nx"), undefined);
  assert.equal(splitPostCommand("Pi v1.5.2\n /post\n /merge x"), undefined, "indented (pasted screen text) never triggers");
});

test("splitPostCommand: /post at the start of a LATER line (column 0) holds what follows; the words before it come back as preface", () => {
  assert.deepEqual(splitPostCommand("hello\n/post\nx"), { cmd: "post", text: "x", preface: "hello" });
  assert.deepEqual(splitPostCommand("this should launch once there is a reset\n/post /handover go: a\nb"), { cmd: "post", text: "/handover go: a\nb", preface: "this should launch once there is a reset" });
  assert.deepEqual(splitPostCommand("note\n/pending do it"), { cmd: "pending", text: "do it", preface: "note" });
  assert.equal(splitPostCommand("note\n/postit x"), undefined);
});

test("queue: user cancel leaves an undo line; reactivate restores the queue", () => {
  const r = rig();
  r.q.add("x", NOW + 1000); r.q.userCancel();
  assert.equal(r.q.size, 0);
  assert.match(r.q.lines()[0], /reactivate \/post/);
  r.q.reactivate();
  assert.equal(r.q.size, 1);
  assert.match(r.q.lines()[0], /1 queued for after the reset - at .* what's in the input box will be included/);
});
