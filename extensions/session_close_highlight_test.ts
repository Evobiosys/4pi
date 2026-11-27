// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// node --test session_close_highlight_test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rowKey, isHighlighted } from "./session_close_rows.ts";
import { restorePiArgs } from "./session_close_check.ts";

test("rowKey ignores tags, stamp, auto: prefix, punctuation and case", () => {
  const a = rowKey("think:  - ❗ Should the runner accept exit code 1 as success for the privacy check? @2026-11-02 16:27:56");
  const b = rowKey("Think: Should the runner accept exit code 1 as success for the privacy check?");
  assert.equal(a, b);
  assert.equal(rowKey("#aigen #loose auto: runner with vision model @2026-11-02 16:43:51"), rowKey("runner with vision model"));
});

test("isHighlighted: a roadmap row matches by its raw text or its composite fields", () => {
  const keys = ["think: Should the runner accept exit code 1 as success for the privacy check?", "runner with vision model"].map(rowKey);
  assert.equal(isHighlighted(keys, "think:  - ❗ Should the runner accept exit code 1 as success for the privacy check?"), true);
  assert.equal(isHighlighted(keys, "runner with vision model"), true);
  assert.equal(isHighlighted(keys, "something else entirely here"), false);
  assert.equal(isHighlighted(keys, ""), false);
  assert.equal(isHighlighted([], "runner with vision model"), false);
});

test("restorePiArgs: resumes the session with the highlight file in the environment and writes the titles", () => {
  const dir = mkdtempSync(join(tmpdir(), "hl-"));
  const argv = restorePiArgs({ id: "pi001102n", cwd: "/x", sessionFile: "/s/a b.jsonl", highlight: ["one", "two"] }, dir);
  const file = join(dir, "pi001102n-highlight.json");
  assert.ok(existsSync(file));
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), ["one", "two"]);
  assert.equal(argv[0], "env");
  assert.ok(argv[1].startsWith("PI_ROADMAP_HIGHLIGHT="));
  assert.ok(argv[1].includes(file));
  assert.deepEqual(argv.slice(2, 4), ["pi", "--session"]);
});

test("restorePiArgs: no highlight → plain resume, no file", () => {
  const dir = mkdtempSync(join(tmpdir(), "hl-"));
  const argv = restorePiArgs({ id: "pi1", cwd: "/x" }, dir);
  assert.deepEqual(argv.slice(0, 2), ["pi", "--session"]);
  assert.equal(existsSync(join(dir, "pi1-highlight.json")), false);
});
