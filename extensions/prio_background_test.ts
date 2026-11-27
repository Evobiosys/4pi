// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { blueTint, greyTint, nextPrioMode, parseRgb16 } from "./prio_background.ts";

test("blueTint pulls the colour halfway toward deep blue, stays within 16-bit", () => {
  assert.deepEqual(blueTint([0, 0, 0]), [1500, 4000, 13000]);
  const [r, g, b] = blueTint([65535, 65535, 65535]);
  assert.ok(b > r && b > g && b <= 65535);
});

test("parseRgb16 reads osascript output", () => {
  assert.deepEqual(parseRgb16("6447, 7462, 10000\n"), [6447, 7462, 10000]);
  assert.equal(parseRgb16("garbage"), null);
});

test("greyTint lightens a dark colour toward neutral grey, stays within 16-bit", () => {
  const [r, g, b] = greyTint([6447, 7462, 10000]);
  assert.ok(r > 6447 && g > 7462 && b > 10000 && b <= 65535);
  assert.ok(b - r < 10000 - 6447);   // less saturated than the original
});

test("nextPrioMode: blue while declared; grey once demoted; standard when never declared", () => {
  assert.equal(nextPrioMode("none", true), "blue");
  assert.equal(nextPrioMode("none", false), "none");
  assert.equal(nextPrioMode("blue", false), "grey");
  assert.equal(nextPrioMode("grey", false), "grey");
  assert.equal(nextPrioMode("grey", true), "blue");
});
