// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// node --test companion_import_test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importCompanionText, importCompanionFiles, sessionKey, provId } from "./companion_import.ts";

const TOP = "-".repeat(19) + "TOP (above is auto-ordered on next prompt)" + "-".repeat(19), BOT = "-".repeat(19) + "BOTTOM (below is auto-ordered on next prompt)" + "-".repeat(19);
const SRC = `\n${TOP}\n\n- [ ] Pi, UI: add archive view @2026-10-15 10:00:00\n\n# trash\n- [x] trashed one\n\n${BOT}\n\n# active (+)\n- [ ] refactor roadmap\n- [x] ticked one\n`;

test("ids", () => { assert.equal(sessionKey("pi001103v"), "pi001103v"); assert.equal(provId("abcdef12-3456"), "piabcdef12"); });

test("importCompanionText: rows + SesPrio+ come over under one parent, trash/ticked stay; second run adds nothing", () => {
  const r = importCompanionText(SRC, "", "2026-11-04 08:00:00", "pi001103v");
  assert.equal(r.nRoad, 2);
  assert.match(r.dstRaw, /^- \[ \] pi001103v: merged @/m);
  assert.match(r.dstRaw, /add archive view/); assert.match(r.dstRaw, /refactor roadmap/);
  assert.doesNotMatch(r.dstRaw, /trashed one|ticked one/);
  assert.equal(importCompanionText(SRC, r.dstRaw, "2026-11-04 08:01:00", "pi001103v").nRoad, 0);
});

test("importCompanionText: legacy current step becomes a row", () => {
  const r = importCompanionText("", "", "s", "pi1", { context: "Pi", sub: "UI", step: "legacy step" });
  assert.equal(r.nRoad, 1); assert.match(r.dstRaw, /Pi, UI: legacy step/);
});

test("importCompanionFiles: reads predecessor under srcCwd, writes dst, legacy stash json as fallback", async () => {
  const d = mkdtempSync(join(tmpdir(), "ci-")); mkdirSync(join(d, "roadmaps"));
  writeFileSync(join(d, "roadmaps", "companion_pi001103v.md"), SRC);
  writeFileSync(join(d, "stash-pi001103v.json"), JSON.stringify(["draft one", "[k] draft two", "[x] gone"]));
  const dst = join(d, "dst", "companion_pi001104a.md");
  const r = await importCompanionFiles("pi001103v", d, dst, join(d, "stash-pi001103v.json"));
  assert.equal(r.nRoad, 2);
  assert.deepEqual(r.stash, ["[pi001103v] draft one", "[pi001103v] draft two"]);
  assert.match(readFileSync(dst, "utf8"), /pi001103v: merged/);
});
