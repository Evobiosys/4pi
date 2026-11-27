// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPrioMd, mirrorText, mergeExternalLines } from "./prio_md.ts";
import { TOP_DIV, BOT_DIV } from "./roadmap_blocks.ts";

test("buildPrioMd: focus lines + sidecar + done/trash logs → open rows / archive / # trash, no dividers", () => {
  const md = buildPrioMd(["a", "b"], { b: { pin: true, notes: "n1" } }, ["2026-10-23 13:11\tdone one"], ["2026-10-23 13:12\tgone"]);
  const L = md.trim().split("\n");
  assert.ok(!md.includes("TOP") && !md.includes("BOTTOM"));
  assert.ok(L.includes("- [ ] a") && L.includes("- [ ] #pin b"));
  assert.ok(L.some(l => /^\s+n1$|Notes: n1/.test(l)));
  assert.ok(L.includes("- [x] done one @2026-10-23 13:11"));
  assert.ok(L.indexOf("#trash roadmap") > L.indexOf("- [x] done one @2026-10-23 13:11"));
  assert.ok(L.includes("- [\\] gone @2026-10-23 13:12"));
});

test("mirrorText: open rows only, in order, one per line (line 1 = the one thing)", () => {
  assert.equal(mirrorText([{ text: "a", done: false }, { text: "x", done: true }, { text: "b", done: false, suggested: false }]), "a\nb");
  assert.equal(mirrorText([]), "");
});

test("mergeExternalLines: lines edited into focus.txt from outside come in at the top, known ones stay", () => {
  assert.deepEqual(mergeExternalLines(["new", "a"], ["a", "b"]), ["new"]);
  assert.deepEqual(mergeExternalLines(["a"], ["a"]), []);
  assert.deepEqual(mergeExternalLines(["", "  "], ["a"]), []);
});

import { layoutPrioMd, prioShim } from "./prio_md.ts";

test("layoutPrioMd: no divider lines; blank line at the top, after archive, around trash; notes stay with their row", () => {
  const out = layoutPrioMd(["- [ ] a", "  Notes: n", "", "- [ ] b", "- [x] c @2026-10-23 13:11", "# trash", "- [x] d"]);
  assert.equal(out, "\n- [ ] a\n  Notes: n\n- [ ] b\n\n#archive roadmap\n\n- [x] c @2026-10-23 13:11\n\n#trash roadmap\n\n- [\\] d\n");
  assert.doesNotMatch(out, /TOP|BOTTOM|SesPrio\+/);
  assert.equal(layoutPrioMd([]), "\n");
  assert.equal(layoutPrioMd(["- [ ] a"]), "\n- [ ] a\n");
});

test("prioShim: the new divider-free file reads like the companion layout; an old file with dividers passes through", () => {
  const shim = prioShim("\n- [ ] a\n\n#archive roadmap\n\n- [x] c\n\n#trash roadmap\n\n- [\\] d\n");
  const L = shim.split("\n");
  assert.equal(L[0], TOP_DIV); assert.equal(L.at(-1), BOT_DIV); assert.ok(L.includes("# trash")); assert.ok(!L.some(l => /archive/.test(l)));
  const old = `\n${TOP_DIV}\n- [ ] a\n${BOT_DIV}\n`;
  assert.equal(prioShim(old), old);
});

import { normalizePrioMd } from "./prio_md.ts";
const NOW = "2026-10-23 14:50";

test("normalizePrioMd: typed prose in a blank line becomes an open row; [x] → archive; [\\] → trash; stamps added; canonical layout restored", () => {
  const raw = ["", "typed in the top blank", "- [ ] keep", "- [x] finished one", "- [\\] bin this", "  Notes: stays with its row", "", "#archive roadmap", "", "- [x] old @2026-10-22 09:00", "typed under archive", "", "#trash roadmap", "", "- [x] gone @2026-10-21 08:00"].join("\n");
  const out = normalizePrioMd(raw, NOW);
  assert.equal(out, ["", "- [ ] typed in the top blank", "- [ ] keep", "- [ ] typed under archive", "", "#archive roadmap", "",
    `- [x] finished one @${NOW}`, "- [x] old @2026-10-22 09:00", "", "#trash roadmap", "",
    `- [\\] bin this @${NOW}`, "  Notes: stays with its row", "- [\\] gone @2026-10-21 08:00", ""].join("\n").replace(/\n$/, "") + "\n");
});

test("normalizePrioMd: an already canonical file comes back identical; old divider files migrate; empty stays empty", () => {
  const canon = "\n- [ ] a\n- [ ] b\n\n#archive roadmap\n\n- [x] c @2026-10-23 13:11\n\n#trash roadmap\n\n- [\\] d @2026-10-23 13:12\n";
  assert.equal(normalizePrioMd(canon, NOW), canon);
  const old = `\n${TOP_DIV}\n- [ ] a\n${BOT_DIV}\n`;
  assert.equal(normalizePrioMd(old, NOW), "\n- [ ] a\n");
  assert.equal(normalizePrioMd("", NOW), "\n");
});

test("normalizePrioMd: repairs rows an older reader made — heading rows are dropped, a nested `- [ ] - [\\ ] text` is unwrapped and binned", () => {
  const raw = ["", "- [ ] a", "- [ ] #archive roadmap", "- [ ] #trash roadmap", "- [ ] - [\\ ] bin me", "- [ ] - [x] done one"].join("\n");
  assert.equal(normalizePrioMd(raw, NOW), `\n- [ ] a\n\n#archive roadmap\n\n- [x] done one @${NOW}\n\n#trash roadmap\n\n- [\\] bin me @${NOW}\n`);
});

test("trash rows are written [\\]; [\\] / [ \\] / [\\ ] all bin a row from any section; reading maps [\\] back to a done row", () => {
  for (const mark of ["[\\]", "[ \\]", "[\\ ]"]) {
    const out = normalizePrioMd(`\n- [ ] keep\n- ${mark} bin me\n  Notes: n\n\n#archive roadmap\n\n- [x] old @2026-10-22 09:00\n`, NOW);
    assert.equal(out, `\n- [ ] keep\n\n#archive roadmap\n\n- [x] old @2026-10-22 09:00\n\n#trash roadmap\n\n- [\\] bin me @${NOW}\n  Notes: n\n`, mark);
  }
  // already-binned rows stay [\] (also ones an older version wrote as [x])
  const again = "\n- [ ] a\n\n#trash roadmap\n\n- [x] old trash @2026-10-21 08:00\n- [\\] newer @2026-10-22 08:00\n";
  assert.equal(normalizePrioMd(again, NOW), "\n- [ ] a\n\n#trash roadmap\n\n- [\\] old trash @2026-10-21 08:00\n- [\\] newer @2026-10-22 08:00\n");
  const shim = prioShim("\n- [ ] a\n\n#trash roadmap\n\n- [\\] gone @2026-10-22 08:00\n");
  assert.ok(shim.includes("- [x] gone @2026-10-22 08:00") && !shim.includes("[\\]"));
});
