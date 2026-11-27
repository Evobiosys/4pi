// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { hitRow, move, newForm, parseHandoverLine, render, spawnArgs, toggle } from "./subsession_dialog.ts";

const fresh = parseHandoverLine("fresh /p/HANDOVER-x.txt (2h old)");
const stale = parseHandoverLine("stale /p/HANDOVER-x.txt (30h old)");

test("parseHandoverLine", () => {
  assert.deepEqual(fresh, { state: "fresh", detail: "/p/HANDOVER-x.txt (2h old)" });
  assert.equal(stale.state, "stale");
  assert.equal(parseHandoverLine("none").state, "none");
  assert.equal(parseHandoverLine("").state, "none");
});

test("defaults: empty mode, handover checked only when fresh, prefill kept", () => {
  const f = newForm("do x", fresh);
  assert.equal(f.text, "do x"); assert.equal(f.context, false); assert.equal(f.archived, false); assert.equal(f.handover, true);
  assert.equal(newForm("", stale).handover, false);
  assert.equal(newForm("", parseHandoverLine("none")).handover, false);
});

test("empty mode argv carries no context flags and handover off", () => {
  assert.deepEqual(spawnArgs("pi1", newForm(" do x ", fresh)), ["spawn", "--parent", "pi1", "--task", "do x", "--handover", "off"]);
});

test("context mode argv: context, archived, handover on", () => {
  let f = toggle(newForm("t", fresh), "context");
  f = toggle(f, "archived");
  assert.deepEqual(spawnArgs("pi1", f), ["spawn", "--parent", "pi1", "--task", "t", "--with-context", "--archived", "--handover", "on"]);
});

test("archived and handover ignore toggles while context is off; context off clears archived", () => {
  const f = newForm("t", fresh);
  assert.deepEqual(toggle(f, "archived"), f);
  assert.deepEqual(toggle(f, "handover"), f);
  const on = toggle(toggle(f, "context"), "archived");
  assert.equal(toggle(on, "context").archived, false);
});

test("handover cannot be toggled when there is none", () => {
  const f = toggle(newForm("t", parseHandoverLine("none")), "context");
  assert.equal(toggle(f, "handover").handover, false);
});

test("focus wraps both ways", () => {
  const f = newForm("", fresh);
  assert.equal(move(f, -1).focus, "spawn");
  assert.equal(move(move(f, -1), 1).focus, "text");
});

test("clickable rows are underlined and hitRow maps lines to rows", () => {
  const lines = render(newForm("", stale));
  for (const y of [2, 4, 5, 6]) assert.match(lines[y], /\x1b\[4m/);
  assert.match(lines[5], /stale: .*30h old/);
  assert.equal(hitRow(2), "context"); assert.equal(hitRow(4), "archived"); assert.equal(hitRow(6), "spawn"); assert.equal(hitRow(0), undefined);
});
