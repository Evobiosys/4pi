// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendChoice, backTarget, formatChoices, readChoices, recordFor, type ChoiceRecord } from "./tier_choices.ts";

const tmp = () => join(mkdtempSync(join(tmpdir(), "choices-")), "tier-choices.jsonl");
const rec = (id: string, prev: string | null, o: Partial<ChoiceRecord> = {}): ChoiceRecord =>
  recordFor({ provider: "p", id, name: id.toUpperCase() }, prev ? { provider: "p", id: prev } : null, { source: "/s", at: "2026-10-14T10:00:00.000Z", ...o });

test("append + readChoices: newest first, one JSON line each, n limits", () => {
  const f = tmp();
  for (const [i, id] of ["a", "b", "c"].entries()) assert.ok(appendChoice(rec(id, i ? "abc"[i - 1] : null), f));
  assert.equal(readFileSync(f, "utf8").trim().split("\n").length, 3);
  assert.deepEqual(readChoices(2, f).map((r) => r.id), ["c", "b"]);
  assert.deepEqual(readChoices(10, f).map((r) => r.id), ["c", "b", "a"]);
  assert.equal(readChoices(1, f)[0].previous?.id, "b");
});

test("empty / missing archive and corrupt lines", () => {
  const f = tmp();
  assert.deepEqual(readChoices(10, f), []);                                      // missing
  assert.equal(formatChoices([]), "no model choices recorded yet");
  writeFileSync(f, "");
  assert.deepEqual(readChoices(10, f), []);                                      // empty
  appendChoice(rec("a", null), f);
  appendFileSync(f, "{not json\n{\"at\":1}\n\n");                                // corrupt + wrong shape + blank
  appendChoice(rec("b", "a"), f);
  assert.deepEqual(readChoices(10, f).map((r) => r.id), ["b", "a"]);
  assert.equal(readChoices(0, f).length, 0);
});

test("rotation at the line limit: old file archived by date, new file starts empty, nothing lost", () => {
  const f = tmp();
  for (let i = 0; i < 5; i++) appendChoice(rec(`m${i}`, null), f, 5);
  const files = readdirSync(join(f, "..")).sort();
  assert.deepEqual(files, ["tier-choices.2026-10-14.jsonl"]);                    // 5th append rotated: live file gone until next append
  assert.equal(readFileSync(join(f, "..", files[0]), "utf8").trim().split("\n").length, 5);
  appendChoice(rec("next", "m4"), f, 5);
  assert.deepEqual(readChoices(10, f).map((r) => r.id), ["next"]);
  for (let i = 0; i < 4; i++) appendChoice(rec(`n${i}`, null), f, 5);            // second rotation the same day: -1 suffix
  assert.deepEqual(readdirSync(join(f, "..")).sort(), ["tier-choices.2026-10-14-1.jsonl", "tier-choices.2026-10-14.jsonl"]);
});

test("only the file tail is read (big archive stays cheap)", () => {
  const f = tmp();
  const filler = JSON.stringify(rec("old", null, { reasoning: ["x".repeat(2000)] })) + "\n";
  writeFileSync(f, filler.repeat(400));                                          // ~800 KB > tail window
  appendChoice(rec("last", "old"), f);
  const r = readChoices(3, f);
  assert.equal(r[0].id, "last");
  assert.equal(r.length, 3);
});

test("backTarget: /back = previous of newest, /back N = Nth entry, out of range and empty are errors", () => {
  const list = [rec("c", "b"), rec("b", "a"), rec("a", null)];
  assert.deepEqual(backTarget(list, { provider: "p", id: "c" })?.ref, { provider: "p", id: "b" });
  assert.deepEqual(backTarget(list, { provider: "p", id: "c" }, 3).ref, { provider: "p", id: "a" });
  assert.deepEqual(backTarget(list, undefined, 1).ref, { provider: "p", id: "c" });
  for (const n of [0, 4, -1, 1.5]) assert.match(backTarget(list, undefined, n).error!, /out of range/);
  assert.match(backTarget([], undefined).error!, /no previous model/);
  assert.match(backTarget([], undefined, 1).error!, /out of range \(0 choice/);
  assert.match(backTarget([rec("a", null)], undefined).error!, /no previous model/);
});

test("/back does not corrupt the previous chain: the /back switch is logged with source '/back' and /back again returns", () => {
  const f = tmp();
  // user: /s -> A (prev X), /h -> B (prev A); now /back (B -> A), logged like any change
  appendChoice(rec("a", "x"), f); appendChoice(rec("b", "a", { source: "/h" }), f);
  let cur = { provider: "p", id: "b" };
  const t1 = backTarget(readChoices(10, f), cur);
  assert.equal(t1.ref?.id, "a");
  appendChoice(rec("a", cur.id, { source: "/back" }), f);
  cur = { provider: "p", id: "a" };
  assert.equal(readChoices(1, f)[0].source, "/back");
  assert.equal(backTarget(readChoices(10, f), cur).ref?.id, "b");                // toggles back to B, not to X
  // a stale head (record's previous equals the current model) is skipped, not looped on
  assert.equal(backTarget([rec("a", "a"), rec("a", "z")], { provider: "p", id: "a" }).ref?.id, "z");
});

test("formatChoices: numbered, newest first, date + source + model; non-ok status shown", () => {
  const txt = formatChoices([rec("c", "b", { source: "ctrl+l" }), rec("b", "a", { status: "no-tokens-but-matches" })]);
  assert.match(txt, /^1\. 2026-10-14 10:00 · ctrl\+l · C \(p\/c\)\n2\. .* · \/s · B \(p\/b\) · no-tokens-but-matches$/);
});
