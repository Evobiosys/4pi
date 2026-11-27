// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { idCandidates, idFromFile, pickSession, parseMergeArgs, replaceInlineMerges } from "./merge_resolve.ts";

test("idFromFile: timestamped jsonl, draft, time id with underscore", () => {
  assert.equal(idFromFile("/x/2026-10-23T20-35-50-427Z_pi000000cb.jsonl"), "pi000000cb");
  assert.equal(idFromFile("/x/pi000000_0809.draft"), "pi000000_0809");
  assert.equal(idFromFile("/x/01a14097-a6a1-75b9-bb27-6a93a5864ce2.draft"), "01a14097-a6a1-75b9-bb27-6a93a5864ce2");
});

test("idCandidates: a time id whose 8 chars are all hex keeps its literal form first", () => {
  assert.deepEqual(idCandidates("pi000000cb"), ["pi000000cb", "000000cb"]);
  assert.deepEqual(idCandidates("pi00000abf"), ["pi00000abf", "00000abf"]);
  assert.deepEqual(idCandidates("pi000004i"), ["pi000004i"]);
});

test("pickSession: pi000000cb resolves to its own file (2026-10-28 bug)", () => {
  const files = [
    "/s/2026-10-23T20-35-50-427Z_pi000000cb.jsonl",
    "/s/2026-10-23T09-36-16-520Z_pi000000c.jsonl",
    "/s/2026-10-23T09-14-52-018Z_pi000000b.jsonl",
  ];
  assert.equal(pickSession(files, "pi000000cb", () => 1), files[0]);
});

test("pickSession: footer form of a uuid session matches the uuid file by prefix", () => {
  const files = ["/s/2026-10-01T00-00-00-000Z_00000abf-aaaa-7000-8000-000000000000.jsonl"];
  assert.equal(pickSession(files, "pi00000abf", () => 1), files[0]);
});

test("pickSession: exact beats prefix, newest among equals", () => {
  const files = ["/s/2026-10-23T09-00-00-000Z_pi000000c.jsonl", "/s/2026-10-23T10-00-00-000Z_pi000000cb.jsonl", "/s/2026-10-23T11-00-00-000Z_pi000000cb.jsonl"];
  const mt = (f: string): number => (f.includes("T11") ? 2 : 1);
  assert.equal(pickSession(files, "pi000000c", mt), files[0]);
  assert.equal(pickSession(files, "pi000000cb", mt), files[2]);
  assert.equal(pickSession(files, "zzz", mt), undefined);
});

test("parseMergeArgs: several ids on one line, extra /merge lines, draft stays", () => {
  assert.deepEqual(parseMergeArgs("pi000000cb pi000004i"), { ids: ["pi000000cb", "pi000004i"], draft: "", companionOnly: false });
  assert.deepEqual(parseMergeArgs("pi000000cb\n/merge pi000004i\nmy draft"), { ids: ["pi000000cb", "pi000004i"], draft: "my draft", companionOnly: false });
  assert.deepEqual(parseMergeArgs("pi000000cb pizza please"), { ids: ["pi000000cb"], draft: "pizza please", companionOnly: false });
  assert.deepEqual(parseMergeArgs("my-session-name then do x\nmore"), { ids: ["my-session-name"], draft: "then do x\nmore", companionOnly: false });
  assert.deepEqual(parseMergeArgs(""), { ids: [], draft: "", companionOnly: false });
});

test("parseMergeArgs: companion|com token before or after any id, any case, several ids", () => {
  const t = (x: string) => parseMergeArgs(x);
  assert.deepEqual(t("companion pi000001p"), { ids: ["pi000001p"], draft: "", companionOnly: true });
  assert.deepEqual(t("com pi000001p"), { ids: ["pi000001p"], draft: "", companionOnly: true });
  assert.deepEqual(t("pi000001p COM"), { ids: ["pi000001p"], draft: "", companionOnly: true });
  assert.deepEqual(t("pi000001p Companion my draft"), { ids: ["pi000001p"], draft: "my draft", companionOnly: true });
  assert.deepEqual(t("pi000001p com pi000002b"), { ids: ["pi000001p", "pi000002b"], draft: "", companionOnly: true });
  assert.deepEqual(t("com"), { ids: [], draft: "", companionOnly: true });
});

test("replaceInlineMerges: '/merge com <id>' and '/merge companion <id>' pass companionOnly=true", async () => {
  const seen: string[] = [];
  const out = await replaceInlineMerges("a /merge com pi000001p b /merge pi000002b c /merge Companion pi000003aa", async (id, com) => { seen.push(`${id}:${com}`); return com ? "" : `<${id}>`; });
  assert.deepEqual(seen, ["pi000001p:true", "pi000002b:false", "pi000003aa:true"]);
  assert.equal(out.text, "a  b <pi000002b> c ");
  assert.deepEqual(out.ids, ["pi000001p", "pi000002b", "pi000003aa"]);
});

test("replaceInlineMerges: every /merge <id> token anywhere is replaced, async resolver, rest untouched", async () => {
  const out = await replaceInlineMerges("see /merge pi000003aa and\n/merge 00000abf-1234 ok /mergefoo /merge notanid", async (id) => `<${id}>`);
  assert.deepEqual(out, { text: "see <pi000003aa> and\n<00000abf-1234> ok /mergefoo /merge notanid", ids: ["pi000003aa", "00000abf-1234"] });
  assert.deepEqual(await replaceInlineMerges("plain", async () => "x"), { text: "plain", ids: [] });
});
