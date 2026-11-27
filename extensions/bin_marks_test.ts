// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { takeBinRows } from "./bin_marks.ts";

test("takeBinRows: [\\] rows (with their indented notes) leave the list and come back as stamped [x] trash rows", () => {
  const r = takeBinRows(["- [ ] keep", "- [\\] bin me", "  Notes: n", "- [x] done", "- [ \\ ] spaced @2026-10-20 08:00"], "2026-10-23 15:00");
  assert.deepEqual(r.kept, ["- [ ] keep", "- [x] done"]);
  assert.deepEqual(r.trash, ["- [x] bin me @2026-10-23 15:00", "  Notes: n", "- [x] spaced @2026-10-20 08:00"]);
  assert.deepEqual(takeBinRows(["- [ ] a"], "now"), { kept: ["- [ ] a"], trash: [] });
});
