// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs, planCommands, summarizeReuse, summarizeScanoss } from "./licence_check.ts";

test("parseArgs: default path is cwd, snippets off", () => {
  assert.deepEqual(parseArgs("", "/repo"), { path: "/repo", snippets: false });
});

test("parseArgs: --snippets and relative path", () => {
  assert.deepEqual(parseArgs("--snippets src", "/repo"), { path: "/repo/src", snippets: true });
});

test("planCommands: REUSE always, SCANOSS only with --snippets", () => {
  assert.deepEqual(planCommands({ path: "/r", snippets: false }).map((c) => c.label), ["reuse"]);
  const both = planCommands({ path: "/r", snippets: true });
  assert.deepEqual(both.map((c) => c.label), ["reuse", "scanoss"]);
  assert.ok(both[0].args.includes("/r"));
});

test("summarizeReuse: counts missing licence and copyright", () => {
  const json = JSON.stringify({
    non_compliant: { missing_licensing_info: ["a.ts", "b.ts"], missing_copyright_info: ["a.ts"], bad_licenses: [], missing_licenses: ["MPL-2.0"] },
    summary: { files_total: 10, compliant: false },
  });
  const s = summarizeReuse(json);
  assert.match(s, /10 files/);
  assert.match(s, /2 without licence/);
  assert.match(s, /1 without copyright/);
  assert.match(s, /MPL-2\.0/);
});

test("summarizeReuse: compliant repo", () => {
  const json = JSON.stringify({ non_compliant: {}, summary: { files_total: 3, compliant: true } });
  assert.match(summarizeReuse(json), /compliant/i);
});

test("summarizeScanoss: lists only matched files with licences", () => {
  const json = JSON.stringify({
    "src/a.ts": [{ id: "snippet", matched: "42%", purl: ["pkg:github/foo/bar"], licenses: [{ name: "GPL-3.0-only" }] }],
    "src/b.ts": [{ id: "none" }],
  });
  const s = summarizeScanoss(json);
  assert.match(s, /src\/a\.ts/);
  assert.match(s, /GPL-3\.0-only/);
  assert.doesNotMatch(s, /src\/b\.ts/);
});
