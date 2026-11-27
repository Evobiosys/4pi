// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { prioGlyph } from "./prio_glyph.ts";

test("1Prio line, declared session: × when empty, · with archive, + with active items (open window keeps + so it can close)", () => {
  assert.equal(prioGlyph({ declared: true, active: false, archived: false, open: false }), "×");
  assert.equal(prioGlyph({ declared: true, active: false, archived: true, open: false }), "·");
  assert.equal(prioGlyph({ declared: true, active: true, archived: true, open: false }), "+");
  assert.equal(prioGlyph({ declared: true, active: false, archived: false, open: true }), "+");
});

test("SesPrio line: no ×, blank when empty, · with archive, + with active items", () => {
  assert.equal(prioGlyph({ declared: false, active: false, archived: false, open: false }), " ");
  assert.equal(prioGlyph({ declared: false, active: false, archived: true, open: false }), "·");
  assert.equal(prioGlyph({ declared: false, active: true, archived: false, open: false }), "+");
  assert.equal(prioGlyph({ declared: false, active: false, archived: false, open: true }), "+");
});
