// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBangModel } from "./tier_commands.ts";

const T = new Set(["v", "h", "s", "o", "f"]);
test("trailing '! <model flags>' is split off", () => {
  assert.deepEqual(parseBangModel("fix the bug! fab", T), { text: "fix the bug", command: "fab", args: "" });
  assert.deepEqual(parseBangModel("fix the bug ! s eu vision", T), { text: "fix the bug", command: "s", args: "-eu -vision" });
  assert.deepEqual(parseBangModel("do it !/o -teu", T), { text: "do it", command: "o", args: "-teu" });
});
test("no match leaves the text alone", () => {
  assert.equal(parseBangModel("wow! great job", T), null);
  assert.equal(parseBangModel("!ls -la", T), null);
  assert.equal(parseBangModel("!fab", T), null);
  assert.equal(parseBangModel("hello! s", new Set()), null);
  assert.equal(parseBangModel("no bang here fab", T), null);
});
