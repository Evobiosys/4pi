// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { readingPromptIndex } from "./reading_prompt.ts";

test("readingPromptIndex: following the end → the latest prompt", () => {
  assert.equal(readingPromptIndex([0, 40, 90], 50, 30, true), 2);
});

test("readingPromptIndex: scrolled up → the last prompt starting above the top third of the viewport", () => {
  assert.equal(readingPromptIndex([0, 40, 90], 45, 30, false), 1);   // anchor 55
  assert.equal(readingPromptIndex([0, 40, 90], 10, 30, false), 0);   // anchor 20
  assert.equal(readingPromptIndex([0, 40, 90], 35, 30, false), 1);   // anchor 45: prompt 1 sits in the top third
  assert.equal(readingPromptIndex([0, 40, 90], 85, 30, false), 2);
});

test("readingPromptIndex: no prompts or viewport above the first → -1", () => {
  assert.equal(readingPromptIndex([], 0, 30, false), -1);
  assert.equal(readingPromptIndex([], 0, 30, true), -1);
  assert.equal(readingPromptIndex([50], 0, 30, false), -1);
});
