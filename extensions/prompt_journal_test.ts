// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSubmitKey, promptBody, unresolved, createJournal, type JournalRec } from "./prompt_journal.ts";

const MODEL_CMDS = new Set(["fab", "op", "son", "hai", "s", "o", "h", "v", "f"]);

test("isSubmitKey: Enter and Option+Enter submit, Shift+Enter and letters do not", () => {
  for (const k of ["\r", "\x1b\r", "\x1b[13u", "\x1b[13;1u", "\x1b[13;3u"]) assert.equal(isSubmitKey(k), true, JSON.stringify(k));
  for (const k of ["a", "\x1b[13;2u", "\n\n", "", "\x1b[A"]) assert.equal(isSubmitKey(k), false, JSON.stringify(k));
});

test("promptBody: plain text, model commands with prompt, bang form; other commands and bash untracked", () => {
  assert.equal(promptBody("write the TrustWeb report", MODEL_CMDS), "write the TrustWeb report");
  assert.equal(promptBody("/fab review   the terms", MODEL_CMDS), "review the terms");
  assert.equal(promptBody("/s -eu -vision look at this", MODEL_CMDS), "look at this");
  assert.equal(promptBody("fix the bug! fab", MODEL_CMDS), "fix the bug");
  assert.equal(promptBody("/fab", MODEL_CMDS), "");
  assert.equal(promptBody("/stash something", MODEL_CMDS), "");
  assert.equal(promptBody("!ls -la", MODEL_CMDS), "");
  assert.equal(promptBody("   ", MODEL_CMDS), "");
});

const sub = (id: string, body: string, ts = 1000, extra: Partial<JournalRec> = {}): JournalRec =>
  ({ k: "submit", id, ts, sid: "pi1", pid: 1, cwd: "/w", text: body, body, ...extra }) as JournalRec;

test("unresolved: a submit is resolved by a later user message containing its body", () => {
  const recs: JournalRec[] = [sub("a", "write the report"), sub("b", "second one", 1100), { k: "user", ts: 1200, text: "Please: write   the report now" }];
  assert.deepEqual(unresolved(recs).map((r) => r.id), ["b"]);
});

test("unresolved: kept / dismissed resolve; user message before the submit does not", () => {
  const recs: JournalRec[] = [
    { k: "user", ts: 500, text: "old prompt" },
    sub("a", "old prompt", 1000), sub("b", "kept text", 1000), sub("c", "gone", 1000),
    { k: "kept", id: "b", ts: 1300 }, { k: "dismissed", id: "c", ts: 1400 },
  ];
  assert.deepEqual(unresolved(recs).map((r) => r.id), ["a"]);
});

test("unresolved: text still in the input box counts as safe", () => {
  assert.deepEqual(unresolved([sub("a", "draft  text")], { box: "x\ndraft text\ny" }).map((r) => r.id), []);
});

test("unresolved: empty bodies never count as lost", () => {
  assert.deepEqual(unresolved([sub("a", "")]), []);
});

test("journal: append-only JSONL, mode 0600, survives a new instance; dedupe same text within 1 s", () => {
  const dir = mkdtempSync(join(tmpdir(), "pj-"));
  let now = 10_000;
  const j = createJournal({ dir, sid: () => "pi261210x", pid: 42, cwd: "/w", now: () => now, models: MODEL_CMDS });
  const id = j.submit("/fab do the thing");
  assert.ok(id);
  now += 500;
  assert.equal(j.submit("/fab do the thing"), null);   // keystroke + input event = one record
  now += 3000;
  assert.ok(j.submit("/fab do the thing"));             // a real resend later counts again
  j.user("do the thing");
  const file = join(dir, "pi261210x.jsonl");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.k), ["submit", "submit", "user"]);
  const j2 = createJournal({ dir, sid: () => "pi261210y", pid: 43, cwd: "/w", now: () => now, models: MODEL_CMDS });
  assert.deepEqual(j2.scan({ sinceMs: 0 }).filter((r) => r.k === "submit").length, 2);
  assert.deepEqual(j2.lost({ sinceMs: 0, alive: () => false }).length, 0);
});

test("journal.lost: a prompt that never reached the model is reported; live other sessions are skipped", () => {
  const dir = mkdtempSync(join(tmpdir(), "pj-"));
  let now = 10_000;
  const a = createJournal({ dir, sid: () => "piA", pid: 1, cwd: "/w", now: () => now, models: MODEL_CMDS });
  a.submit("/fab write the TrustWeb report");
  const b = createJournal({ dir, sid: () => "piB", pid: 2, cwd: "/w", now: () => now, models: MODEL_CMDS });
  b.submit("queued in a live session");
  now += 60_000;
  const me = createJournal({ dir, sid: () => "piC", pid: 3, cwd: "/w", now: () => now, models: MODEL_CMDS });
  const lost = me.lost({ sinceMs: 24 * 3600_000, alive: (pid) => pid === 2 });
  assert.deepEqual(lost.map((r) => r.body), ["write the TrustWeb report"]);
  me.dismiss(lost[0]);
  assert.deepEqual(me.lost({ sinceMs: 24 * 3600_000, alive: (pid) => pid === 2 }), []);
});

test("journal.lost: own session counts even though its pid is alive; minAgeMs hides fresh submits", () => {
  const dir = mkdtempSync(join(tmpdir(), "pj-"));
  let now = 10_000;
  const j = createJournal({ dir, sid: () => "piA", pid: process.pid, cwd: "/w", now: () => now, models: MODEL_CMDS });
  j.submit("my own prompt");
  assert.equal(j.lost({ sinceMs: 1e9, alive: () => true, own: true, minAgeMs: 2000 }).length, 0);
  now += 2500;
  assert.equal(j.lost({ sinceMs: 1e9, alive: () => true, own: true, minAgeMs: 2000 }).length, 1);
  j.kept(j.lost({ sinceMs: 1e9, alive: () => true, own: true })[0]);
  assert.equal(j.lost({ sinceMs: 1e9, alive: () => true, own: true }).length, 0);
});
