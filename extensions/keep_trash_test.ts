// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSections, emptyTail, setTrashFile, keepTrashInFile, TOP_DIV, BOT_DIV } from "./roadmap_blocks.ts";

const parts = [TOP_DIV, "- [ ] a\n\n- [x] b\n\n# trash\n- [x] c", BOT_DIV];

test("keepTrashInFile: the # trash block stays in the file (1Prio.md); otherwise the session trash sink takes it", () => {
  const d = mkdtempSync(join(tmpdir(), "keeptrash-"));
  setTrashFile(join(d, "trash.txt"));
  try {
    const kept = keepTrashInFile(() => withSections(parts, emptyTail()));
    assert.match(kept, /#trash roadmap\n- \[x\] c/);
    assert.equal(existsSync(join(d, "trash.txt")), false);
    const diverted = withSections(parts, emptyTail());
    assert.doesNotMatch(diverted, /- \[x\] c/);
    assert.equal(existsSync(join(d, "trash.txt")), true);
  } finally { setTrashFile(null); }
});
