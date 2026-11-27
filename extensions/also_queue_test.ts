// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addItem, load, setStatus, openItems, readyItems, unconfirmed, ackFrom, protectSteer, deliveryText, nudgeText,
  triagePrompt, finalPrompt, parseTriage, isInterrupt, widgetLines, validSid,
} from "./also_queue.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "also-"));

test("addItem numbers items per session, persists, never loses on reload", () => {
  const d = tmp();
  const a = addItem(d, "s1", "check the footer too");
  const b = addItem(d, "s1", "and rename x");
  addItem(d, "s2", "other session");
  assert.deepEqual([a.id, b.id], [1, 2]);
  assert.equal(load(d, "s1").length, 2);
  assert.equal(load(d, "s2")[0].id, 1);
  assert.equal(load(d, "s1")[0].status, "triage");
});

test("validSid rejects path tricks", () => {
  assert.equal(validSid("01a15ecd"), true);
  for (const bad of ["", "../x", "a/b", ".h", "x".repeat(90)]) assert.equal(validSid(bad), false, bad);
  assert.throws(() => addItem(tmp(), "../x", "t"));
});

test("setStatus stores brief and survives reload; history is appended not overwritten", () => {
  const d = tmp();
  addItem(d, "s1", "t");
  setStatus(d, "s1", 1, "ready", { brief: "do t in file f" });
  const it = load(d, "s1")[0];
  assert.equal(it.status, "ready");
  assert.equal(it.brief, "do t in file f");
  assert.ok(readdirSync(d).length >= 1);
});

test("lifecycle sets: open = not acked; ready = ready only; unconfirmed = delivered not acked", () => {
  const d = tmp();
  for (const t of ["a", "b", "c", "d"]) addItem(d, "s", t);
  setStatus(d, "s", 2, "ready", { brief: "B" });
  setStatus(d, "s", 3, "delivered", {});
  setStatus(d, "s", 4, "acked", {});
  const items = load(d, "s");
  assert.deepEqual(openItems(items).map((i) => i.id), [1, 2, 3]);
  assert.deepEqual(readyItems(items).map((i) => i.id), [2]);
  assert.deepEqual(unconfirmed(items).map((i) => i.id), [3]);
});

test("ackFrom finds 'also #N' mentions (case/space tolerant) only among delivered items", () => {
  const d = tmp();
  for (const t of ["a", "b"]) addItem(d, "s", t);
  setStatus(d, "s", 1, "delivered", {});
  setStatus(d, "s", 2, "delivered", {});
  const ids = ackFrom(load(d, "s"), "Done.\nAlso #1: done (footer fixed)\nalso  #3 irrelevant");
  assert.deepEqual(ids, [1]);
});

test("isInterrupt: only explicit prefixes", () => {
  for (const t of ["now: stop that", "STOP: wrong dir", "interrupt: go", "abort: x", "!! switch"]) assert.equal(isInterrupt(t), true, t);
  for (const t of ["also fix the footer", "please stop using x", "now what", "nowhere"]) assert.equal(isInterrupt(t), false, t);
});

test("protectSteer wraps a normal steer as additive, strips the prefix of an explicit interrupt, leaves others alone", () => {
  const w = protectSteer("also fix the footer", "steer");
  assert.match(w, /keep going/i);
  assert.match(w, /also fix the footer$/);
  assert.match(w, /^STEERING; .*also handle THIS:\n\nalso fix the footer$/s);
  assert.equal(protectSteer("now: switch to the footer", "steer"), "switch to the footer");
  assert.equal(protectSteer("hello", undefined), "hello");
  assert.equal(protectSteer("hi", "steer", false), "hi");
  assert.equal(protectSteer("hello", "followUp"), "hello");
  assert.equal(protectSteer("/skill:x", "steer"), "/skill:x");
  assert.equal(protectSteer("[add-on] already wrapped", "steer").match(/add-on/g)?.length, 1);
  assert.equal(protectSteer("steering: add-on: wrapped", "steer").match(/add-on/g)?.length, 1);
});

test("deliveryText is additive, names the id and demands an 'also #N' line in the final report", () => {
  const d = tmp();
  addItem(d, "s", "raw text");
  setStatus(d, "s", 1, "ready", { brief: "BRIEF" });
  const t = deliveryText(load(d, "s")[0]);
  assert.match(t, /also #1/i);
  assert.match(t, /BRIEF/);
  assert.match(t, /do not (abandon|drop|restart)/i);
  assert.match(t, /final report/i);
});

test("nudgeText lists every unconfirmed id", () => {
  const d = tmp();
  addItem(d, "s", "a"); addItem(d, "s", "b");
  setStatus(d, "s", 1, "delivered", {}); setStatus(d, "s", 2, "delivered", {});
  const t = nudgeText(load(d, "s"));
  assert.match(t, /also #1/);
  assert.match(t, /also #2/);
});

test("parseTriage: json, fenced json, garbage falls back to raw note", () => {
  assert.deepEqual(parseTriage('{"questions":["Which file?"],"brief":""}', "raw"), { questions: ["Which file?"], brief: "" });
  assert.deepEqual(parseTriage('```json\n{"questions":[],"brief":"Do X"}\n```', "raw"), { questions: [], brief: "Do X" });
  assert.deepEqual(parseTriage("sorry no json", "raw"), { questions: [], brief: "raw", failed: true });
  assert.equal(parseTriage('{"questions":["a","b","c","d","e"],"brief":""}', "raw").questions.length, 3);   // capped
});

test("prompts carry the note, the main task and the answers; instruct JSON only", () => {
  const p = triagePrompt("fix footer", "build the dashboard");
  assert.match(p, /fix footer/);
  assert.match(p, /build the dashboard/);
  assert.match(p, /JSON/);
  assert.match(p, /only the side note/i);   // brief must not repeat the main task
  const f = finalPrompt("fix footer", "build the dashboard", [{ q: "Which footer?", a: "the status footer" }]);
  assert.match(f, /Which footer\?/);
  assert.match(f, /the status footer/);
});

test("widgetLines: one line per open item with status, empty when nothing open", () => {
  const d = tmp();
  addItem(d, "s", "first thing"); addItem(d, "s", "second thing");
  setStatus(d, "s", 2, "asking", {});
  const lines = widgetLines(load(d, "s"));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /#1/);
  assert.match(lines[1], /asking/i);
  setStatus(d, "s", 1, "acked", {}); setStatus(d, "s", 2, "acked", {});
  assert.deepEqual(widgetLines(load(d, "s")), []);
});

test("ledger file is plain JSON on disk (inspectable)", () => {
  const d = tmp();
  addItem(d, "s", "x");
  const f = readdirSync(d).find((n) => n.endsWith(".json"))!;
  assert.ok(Array.isArray(JSON.parse(readFileSync(join(d, f), "utf8"))));
});
