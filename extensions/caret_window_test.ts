// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { caretWindow } from "./caret_window.ts";

test("caretWindow: short text stays whole, long text scrolls so the caret is always inside the window", () => {
  assert.deepEqual(caretWindow("abc", 1, 10), { start: 0, win: "abc ", k: 1 });
  const buf = "0123456789ABCDEFGHIJ";   // 20 chars
  assert.equal(caretWindow(buf, 0, 10).start, 0);
  const end = caretWindow(buf, 20, 10);
  assert.equal(end.start, 11); assert.equal(end.k, 9); assert.equal(end.win.length, 10);
  const mid = caretWindow(buf, 12, 10);
  assert.ok(mid.k >= 0 && mid.k < 10 && mid.win[mid.k] === buf[12]);
});
