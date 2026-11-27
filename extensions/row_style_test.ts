// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { paintStamps, strike } from "./row_style.ts";

const base = (s: string) => `<${s}>`, st = (s: string) => `[${s}]`;

test("paintStamps: the @YYYY-MM-DD[ HH:MM[:SS]] stamp gets its own colour, the rest the base colour", () => {
  assert.equal(paintStamps("fix it @2026-11-01 12:30:05", base, st), "<fix it >[@2026-11-01 12:30:05]");
  assert.equal(paintStamps("pi000001p (merged @2026-11-01 12:30)", base, st), "<pi000001p (merged >[@2026-11-01 12:30]<)>");
  assert.equal(paintStamps("a @2026-10-15 b", base, st), "<a >[@2026-10-15]< b>");
});

test("paintStamps: no stamp -> whole text in the base colour; empty stays empty", () => {
  assert.equal(paintStamps("plain @home text", base, st), "<plain @home text>");
  assert.equal(paintStamps("", base, st), "");
});

test("strike: SGR 9 on, 29 off", () => {
  assert.equal(strike("x"), "\x1b[9mx\x1b[29m");
});
