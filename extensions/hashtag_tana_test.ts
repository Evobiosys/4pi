// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { hashtagLines, toTanaPaste } from "./hashtag_tana.ts";

test("hashtagLines: lines carrying a #tag, verbatim; control tags, headings, issue numbers, urls and code ignored", () => {
  const t = [
    "intro without tag",
    "#decision keep 1Prio shared",
    "also #opt do later",
    "# Heading",
    "see issue #123 and https://x.y/z#frag",
    "```",
    "#notatag in code",
    "```",
    "#one this becomes the step",
  ].join("\n");
  assert.deepEqual(hashtagLines(t), ["#decision keep 1Prio shared", "also #opt do later"]);
});

test("toTanaPaste: one top-level node per line, tagged #ai-formulated, no duplicate tag", () => {
  assert.equal(toTanaPaste(["#decision a", "b #ai-formulated"]), "%%tana%%\n- #decision a #ai-formulated\n- b #ai-formulated");
});
