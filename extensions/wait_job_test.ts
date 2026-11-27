// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test"; import assert from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { readJobs, markAnnounced, pasteLine, widgetLines, explainText, endScript } from "./wait_job.ts";
const mk = (d: string, id: string, session: string, status?: string) => { mkdirSync(join(d, id)); writeFileSync(join(d, id, "job.json"), JSON.stringify({ id, label: "L" + id, resume: "go on", session, created: 1000 })); if (status) writeFileSync(join(d, id, "status"), status); };
test("states, session filter, announce", () => {
  const d = mkdtempSync(join(tmpdir(), "wj-")); mk(d, "a", "s1"); mk(d, "b", "s1", "done 5"); mk(d, "c", "s1", "failed rc=2 5"); mk(d, "x", "s2");
  const j = readJobs(d, "s1"); assert.deepEqual(j.map((x) => x.state).sort(), ["done", "failed", "running"]);
  assert.equal(readJobs(d, "s2").length, 1); assert.equal(readJobs(d, "none").length, 0);
  markAnnounced(d, "b"); assert.ok(readJobs(d, "s1").find((x) => x.id === "b")!.announced);
  assert.match(pasteLine(j.find((x) => x.id === "c")!), /FAILED/); const w = widgetLines([j.find((x) => x.id === "a")!], 1061000); assert.match(w[0], /1 min/); assert.equal(w.length, 3); assert.match(w[2], /^\s+run ~\/\.pi\/scripts\/wait_job\.sh brief a/); assert.ok(w[2].length < 140);
});
test("missing dir", () => assert.deepEqual(readJobs("/nonexistent/x", "s"), []));
test("estimate shown by default, hidden when collapsed", () => {
  const j = { id: "a", label: "L", resume: "", session: "s", created: 1000, etaMin: 120, state: "running", detail: "", announced: false } as any;
  const now = (1000 + 30 * 60) * 1000;
  assert.match(widgetLines([j], now)[0], /1:30:00 left/); assert.equal(widgetLines([j], now).length, 3);
  const c = widgetLines([j], now, false); assert.equal(c.length, 1); assert.doesNotMatch(c[0], /left/);
});

test("widget line links to the explanation file", () => {
  const j = { id: "x", label: "L", resume: "do Y", session: "s", created: 1000, etaMin: 5, state: "running", detail: "", announced: false } as any;
  const w = widgetLines([j], 1061000, true, "/tmp/wj");
  assert.match(w[0], /\x1b\]8;;file:\/\/\/tmp\/wj\/x\/explain\.txt/);
  assert.match(w[0], /ends by itself · \x1b\]8;;file:\/\/\/tmp\/wj\/x\/end_now\.command\x1b\\\x1b\[4mEnd it now\x1b\[24m\x1b\]8;;\x1b\\$/);
  assert.match(endScript("x"), /wait_job\.sh end x/);
  assert.match(explainText(j), /ends by itself/i); assert.match(explainText(j), /do Y/);
});

test("live ETA from progress data, falls back to the fixed estimate", () => {
  const base = { id: "a", label: "L", resume: "", session: "s", created: 1000, etaMin: 120, state: "running", detail: "", announced: false } as any;
  // 10 of 100 items in 600 s -> 60 s/item -> 90 left; last update 60 s ago -> 1:30 - 1:00 = 0:30 less
  const p = { baseDone: 0, baseT: 1000, done: 10, total: 100, t: 1600 };
  const j = { ...base, progress: p };
  assert.match(widgetLines([j], 1600 * 1000)[0], /1:30:00 left \(live 10\/100\)/);
  assert.match(widgetLines([j], 1660 * 1000)[0], /1:29:00 left \(live 10\/100\)/);
  assert.doesNotMatch(widgetLines([j], 1600 * 1000)[0], /1:3\d:00 left(?! \()/);
  // no item finished yet -> fixed estimate
  assert.match(widgetLines([{ ...base, progress: { ...p, done: 0 } }], 1600 * 1000)[0], /\(fixed estimate\)/);
  // no progress at all -> unchanged legacy text
  assert.match(widgetLines([base], (1000 + 1800) * 1000)[0], /1:30:00 left(?! \()/);
  // all done -> 0:00 left, never negative
  assert.match(widgetLines([{ ...base, progress: { ...p, done: 100 } }], 1600 * 1000)[0], /0:00 left \(live 100\/100\)/);
});
test("readJobs reads progress.json; bad file ignored", () => {
  const d = mkdtempSync(join(tmpdir(), "wj-")); mk(d, "a", "s1"); mk(d, "b", "s1");
  writeFileSync(join(d, "a", "progress.json"), JSON.stringify({ base_done: 0, base_t: 1000, done: 5, total: 50, t: 1500 }));
  writeFileSync(join(d, "b", "progress.json"), "{garbage");
  const j = readJobs(d, "s1");
  assert.deepEqual(j.find((x) => x.id === "a")!.progress, { baseDone: 0, baseT: 1000, done: 5, total: 50, t: 1500 });
  assert.equal(j.find((x) => x.id === "b")!.progress, undefined);
});
