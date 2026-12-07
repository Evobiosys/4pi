// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { remainingResponses, countGlyphs } from "./response_count.ts";

// three turns: prompts at rows 0, 100, 200; content 300 rows
const P = [0, 100, 200];

test("remainingResponses: at the end nothing is left", () => {
  assert.equal(remainingResponses(P, 300, 260, 40), 0);
});

test("remainingResponses: the response under the viewport bottom counts half, every later one full", () => {
  assert.equal(remainingResponses(P, 300, 40, 40), 2.5);   // bottom 80: inside turn 1 (half) + turns 2, 3
  assert.equal(remainingResponses(P, 300, 120, 40), 1.5);  // bottom 160: inside turn 2 + turn 3
  assert.equal(remainingResponses(P, 300, 200, 40), 0.5);  // bottom 240: inside the last turn
});

test("remainingResponses: viewport ending exactly on a turn boundary counts the next turn full", () => {
  assert.equal(remainingResponses(P, 300, 60, 40), 2);     // bottom 100 = start of turn 2
});

test("remainingResponses: content above the first prompt is not a response; no prompts → 0", () => {
  assert.equal(remainingResponses([50, 150], 200, 0, 20), 2);
  assert.equal(remainingResponses([], 200, 0, 20), 0);
  assert.equal(remainingResponses(P, 300, 0, 0), 0);
});

test("countGlyphs: digits top-down, half as ½, nothing for 0", () => {
  assert.deepEqual(countGlyphs(0), []);
  assert.deepEqual(countGlyphs(0.5), ["½"]);
  assert.deepEqual(countGlyphs(1.5), ["1", "½"]);
  assert.deepEqual(countGlyphs(2), ["2"]);
  assert.deepEqual(countGlyphs(12.5), ["1", "2", "½"]);
});
