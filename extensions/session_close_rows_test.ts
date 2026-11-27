// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// node --test session_close_rows_test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { TOP_DIV, ROAD_DIV, STASH_DIV, BOT_DIV } from "./roadmap_blocks.ts";
import { collectItems, openForClose, markKept, popupLines, cleanTitle } from "./session_close_rows.ts";

const FILE = [
  "", TOP_DIV,
  "- #active  SesPrio ctx, sub: [] the step",
  "- [ ] plus open",
  "- [p] plus paused #check:sonnet",
  "- [x] plus ticked",
  "- [k] plus suggested",
  "- [ ] plus handed over #handover-intended",
  ROAD_DIV, "",
  "- [ ] road open @2026-11-02 10:00",
  "  Notes: needs the file /tmp/x.txt #check:local",
  "  - ☐ a sub row",
  "- [ ] road handed #handover-intended",
  "- [ ] road note flag",
  "  Notes: later #handover-intended",
  "",
  "#archive SesPrio+", "- [x] old step",
  "#archive roadmap", "- [x] road done", "- [k] road suggested",
  STASH_DIV,
  "- [ ] stash open", "  second draft line",
  "- [x] stash deleted",
  "- [k] stash suggested",
  "- [ ] stash tagged #check:haiku",
  BOT_DIV, "",
].join("\n");

test("collectItems: SesPrio+ [ ]/[p], roadmap [ ], stash drafts; sections, tags, notes", () => {
  const all = collectItems(FILE);
  const by = (t: string) => all.find(i => i.text.startsWith(t))!;
  assert.deepEqual(all.map(i => [i.section, i.text.split("\n")[0].replace(/ #.*$/, "")]), [
    ["SesPrio+", "plus open"], ["SesPrio+", "plus paused"], ["SesPrio+", "plus handed over"],
    ["roadmap", "road open @2026-11-02 10:00"], ["roadmap", "road handed"], ["roadmap", "road note flag"],
    ["stash", "stash open"], ["stash", "stash tagged"],
  ]);
  assert.equal(by("plus paused").mark, "p");
  assert.equal(by("plus open").mark, " ");
  assert.equal(by("plus paused").checker, "sonnet");
  assert.equal(by("road open").checker, "local");   // tag in the Notes lines counts
  assert.match(by("road open").notes.join("\n"), /a sub row/);
  assert.equal(by("stash tagged").checker, "haiku");
  assert.equal(by("plus open").checker, undefined);
  assert.equal(by("stash open").text, "stash open\nsecond draft line");
});

test("openForClose drops #handover-intended (title or notes) and keeps untagged rows", () => {
  const texts = openForClose(FILE).map(i => i.text.split("\n")[0]);
  assert.deepEqual(texts, ["plus open", "plus paused #check:sonnet", "road open @2026-11-02 10:00", "stash open", "stash tagged #check:haiku"]);
  assert.equal(openForClose(FILE).every(i => !i.handoverIntended), true);
});

test("an empty / marker-only companion has no items", () => {
  assert.deepEqual(collectItems(""), []);
  assert.deepEqual(collectItems(`\n${TOP_DIV}\n${ROAD_DIV}\n\n${BOT_DIV}\n`), []);
});

test("older layout (plain TOP..BOTTOM roadmap) is read too", () => {
  const old = ["", TOP_DIV, "- [ ] old road row", "- [x] old done", BOT_DIV, ""].join("\n");
  assert.deepEqual(collectItems(old).map(i => [i.section, i.text]), [["roadmap", "old road row"]]);
});

test("markKept: SesPrio+, roadmap and stash rows become [k], everything else stays", () => {
  const pick = openForClose(FILE).filter(i => /^(plus paused|road open|stash open)/.test(i.text));
  const out = markKept(FILE, pick);
  assert.match(out, /^- \[k\] plus paused #check:sonnet$/m);
  assert.match(out, /^- \[k\] road open @2026-11-02 10:00$/m);
  assert.match(out, /^- \[k\] stash open$/m);
  assert.match(out, /^  second draft line$/m);
  assert.match(out, /^- \[ \] plus open$/m);
  assert.match(out, /^- \[ \] stash tagged #check:haiku$/m);
  assert.match(out, /^- \[ \] road handed #handover-intended$/m);
  const after = openForClose(out).map(i => i.text.split("\n")[0]);
  assert.deepEqual(after, ["plus open", "stash tagged #check:haiku"]);
  assert.equal(after.some(t => /^(plus paused|road open|stash open)/.test(t)), false);
});

test("markKept with no items returns the text unchanged", () => {
  assert.equal(markKept(FILE, []), FILE);
});

test("markKept hits only the first of two identical lines per item", () => {
  const dup = ["", TOP_DIV, ROAD_DIV, "", "- [ ] same", "- [ ] same", BOT_DIV, ""].join("\n");
  const items = collectItems(dup);
  const out = markKept(dup, [items[0]]);
  assert.equal(out.split("\n").filter(l => l === "- [k] same").length, 1);
  assert.equal(out.split("\n").filter(l => l === "- [ ] same").length, 1);
});

test("popupLines: summary = clean titles only (no tags, auto:, stamp, section, verdict); details carry them", () => {
  const mk = (n: number) => Array.from({ length: n }, (_, i) => ({ item: { section: "roadmap" as const, text: `row ${i}\nmore`, mark: " " as const, line: "", notes: [], handoverIntended: false }, verdict: "open" as const }));
  assert.deepEqual(popupLines(mk(2)).summary, ["• row 0", "• row 1"]);
  const six = popupLines(mk(7)).summary;
  assert.equal(six.length, 6);
  assert.equal(six[5], "… and 2 more");
  const all = popupLines(mk(7)).all;
  assert.equal(all.hidden, 2);
  assert.deepEqual(all.summary.slice(5), ["• row 5", "• row 6"]);
  assert.equal(all.summary.length, 7);
  assert.match(all.details.join("\n"), /▾ row 6/);
});

test("cleanTitle: strips #tags, 'auto:', the @stamp (live popup 2026-11-02 started with '[roadmap] #aigen #loose auto:')", () => {
  assert.equal(cleanTitle("#aigen #loose auto: buy a red bicycle for the office #check:haiku @2026-11-02 12:57:58"), "buy a red bicycle for the office");
  assert.equal(cleanTitle("ship it #handover-intended @2026-11-02 12:08"), "ship it");
  assert.equal(cleanTitle("keep C# and issue #12 text"), "keep C# and issue #12 text");
});

test("popupLines: a truncated copy of another row is merged into it; details show section, tags, stamp, verdict", () => {
  const it = (text: string) => ({ item: { section: "roadmap" as const, text, mark: " " as const, line: "", notes: [], handoverIntended: false }, verdict: "open" as const });
  const r = popupLines([it("#aigen #loose auto: buy a red bicycle for the o @2026-11-02 12:57:58"), it("#aigen #loose auto: buy a red bicycle for the office #check:haiku @2026-11-02 12:57:58")]);
  assert.deepEqual(r.summary, ["• buy a red bicycle for the office"]);
  assert.equal(r.details[0], "▾ buy a red bicycle for the office");
  assert.match(r.details.join("\n"), /roadmap · open · #aigen #loose #check:haiku · @2026-11-02 12:57:58/);
});

// ---- pinned prompts = unread responses ----
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPins, pinnedItems } from "./session_close_rows.ts";

const pinsLog = (...entries: unknown[][]) => {
  const f = join(mkdtempSync(join(tmpdir(), "scr-pins-")), "s.jsonl");
  const lines = ['{"type":"session","id":"x"}'];
  entries.forEach((d, i) => { lines.push(JSON.stringify({ type: "custom", customType: "prompt-sidebar-pins", id: `p${i}`, data: d }), '{"type":"message"}'); });
  writeFileSync(f, lines.join("\n") + "\n");
  return f;
};
const pin = (id: string, text: string) => ({ id, text, fullTime: "t" });

test("readPins: several pins entries, the last one wins", () => {
  const f = pinsLog([pin("a", "first")], [pin("a", "first"), pin("b", "second")], [pin("b", "second")]);
  assert.deepEqual(readPins(f).map(p => p.id), ["b"]);
});

test("readPins: empty last list, no entry, missing file, garbage lines = none", () => {
  assert.deepEqual(readPins(pinsLog([pin("a", "x")], [])), []);
  assert.deepEqual(readPins(pinsLog()), []);
  assert.deepEqual(readPins("/nonexistent/s.jsonl"), []);
  assert.deepEqual(readPins(undefined), []);
});

test("pinnedItems: section 'pinned prompt', short one-line preview, never handover-intended", () => {
  const long = "line one\n" + "x".repeat(300);
  const [it] = pinnedItems(pinsLog([pin("a", long)]));
  assert.equal(it.section, "pinned prompt");
  assert.ok(!it.text.includes("\n") && it.text.length <= 120);
  assert.ok(it.text.startsWith("line one x"));
  assert.equal(it.handoverIntended, false);
});

test("popupLines: a pinned prompt shows as [pinned prompt]", () => {
  const [it] = pinnedItems(pinsLog([pin("a", "what about X?")]));
  const r = popupLines([{ item: it, verdict: "open" }]);
  assert.deepEqual(r.summary, ["• what about X?"]);
  assert.match(r.details.join("\n"), /pinned prompt · open/);
});

test("popupLines: a row carrying a pasted '- [k]' checkbox is the same row as its plain, longer twin (live popup 2026-11-10: 'verify build 5.2 loads' twice)", () => {
  assert.equal(cleanTitle("#aigen #loose auto: - [k] verify build 5.2 loads @2026-11-10 09:45:35"), "verify build 5.2 loads");
  const it = (text: string) => ({ item: { section: "stash" as const, text, mark: " " as const, line: "", notes: [], handoverIntended: false }, verdict: "open" as const });
  const r = popupLines([it("#aigen #loose auto: verify build 5.2 loads; live-test /a /b @2026-11-10 09:45:35"), it("#aigen #loose auto: - [k] verify build 5.2 loads @2026-11-10 09:45:35")]);
  assert.deepEqual(r.summary, ["• verify build 5.2 loads; live-test /a /b"]);
});
