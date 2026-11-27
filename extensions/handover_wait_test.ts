// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { waitUntilQuiet } from "./handover_wait.ts";

const fake = (script: boolean[]) => {   // script: successive isIdle() answers
  const calls: string[] = [];
  let i = 0;
  return {
    calls,
    probe: {
      waitForIdle: async () => { calls.push("wait"); },
      isIdle: () => script[Math.min(i++, script.length - 1)],
      hasPendingMessages: () => false,
      settleMs: 0,
    },
  };
};

test("already idle: no notice, returns at once", async () => {
  const f = fake([true]);
  const notes: (string | undefined)[] = [];
  await waitUntilQuiet(f.probe, (t) => notes.push(t));
  assert.deepEqual(notes, []);
});

test("busy: shows 'Handing over when done', clears it afterwards", async () => {
  const f = fake([false, true, true]);
  const notes: (string | undefined)[] = [];
  await waitUntilQuiet(f.probe, (t) => notes.push(t));
  assert.deepEqual(notes, ["Handing over when done", undefined]);
});

test("a new turn starting right after idle (follow-up, subagent) keeps waiting", async () => {
  const f = fake([false, false, true]);
  await waitUntilQuiet(f.probe, () => {});
  assert.ok(f.calls.length >= 2);
});

test("queued messages count as not done", async () => {
  let pending = true;
  const probe = { waitForIdle: async () => { pending = false; }, isIdle: () => true, hasPendingMessages: () => pending, settleMs: 0 };
  const notes: (string | undefined)[] = [];
  await waitUntilQuiet(probe, (t) => notes.push(t));
  assert.deepEqual(notes, ["Handing over when done", undefined]);
});

test("cancel while waiting: returns false at once, clears the notice", async () => {
  const ac = new AbortController();
  const probe = { waitForIdle: () => new Promise<void>(() => {}), isIdle: () => false, hasPendingMessages: () => false, settleMs: 0 };
  const notes: (string | undefined)[] = [];
  const p = waitUntilQuiet(probe, (t) => notes.push(t), ac.signal);
  ac.abort();
  assert.equal(await p, false);
  assert.deepEqual(notes, ["Handing over when done", undefined]);
});

test("quiet reached: returns true", async () => {
  assert.equal(await waitUntilQuiet(fake([true]).probe, () => {}), true);
});
