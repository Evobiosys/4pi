// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// node --test focus_open_test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { opensAsText } from "./focus_open.ts";

test("html/htm go to the default browser, source and data files to the text app", () => {
  for (const p of ["/a/x.html", "/a/X.HTM", "/a/b.c/x.html"]) assert.equal(opensAsText(p), false, p);
  for (const p of ["/a/x.ts", "/a/x.JSON", "/a/x.md", "/a/x.css"]) assert.equal(opensAsText(p), true, p);
  for (const p of ["/a/x.pdf", "/a/noext"]) assert.equal(opensAsText(p), false, p);
});
