// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupBeforeWrite } from "./backup_copy.ts";

test("backupBeforeWrite: copies the old content once per change, skips identical, skips empty, keeps only the newest 200", () => {
  const d = mkdtempSync(join(tmpdir(), "bk-")), f = join(d, "1Prio.md"), b = join(d, "bk");
  writeFileSync(f, "one");
  backupBeforeWrite(f, b, "20261023_150000");
  backupBeforeWrite(f, b, "20261023_150001");           // identical to newest backup → skipped
  writeFileSync(f, "two"); backupBeforeWrite(f, b, "20261023_150002");
  const names = readdirSync(b).sort();
  assert.deepEqual(names, ["1Prio.20261023_150000.md", "1Prio.20261023_150002.md"]);
  assert.equal(readFileSync(join(b, names[1]), "utf8"), "two");
  writeFileSync(f, ""); backupBeforeWrite(f, b, "20261023_150003");
  assert.equal(readdirSync(b).length, 2);
  for (let i = 0; i < 210; i++) { writeFileSync(f, "v" + i); backupBeforeWrite(f, b, "2026102316" + String(i).padStart(4, "0")); }
  assert.equal(readdirSync(b).length, 200);
});
