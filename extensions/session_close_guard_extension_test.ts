// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// node --test session_close_guard_extension_test.ts   (drives the real extension against a fake pi)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOP_DIV, ROAD_DIV, BOT_DIV } from "./roadmap_blocks.ts";
import { install } from "./session-close-guard-extension.ts";
import { markHandedOver } from "./session_close_guard.ts";

delete process.env.PI_SUBAGENT_DEPTH;   // hermetic: inside a pi subagent every close would be skipped

function setup(rows: string[], plus: string[] = [], id = "pi001102_1200", big = true) {
  const cwd = mkdtempSync(join(tmpdir(), "scge-"));
  mkdirSync(join(cwd, "roadmaps"));
  const companion = join(cwd, "roadmaps", `companion_${id}.md`);
  writeFileSync(companion, ["", TOP_DIV, ...plus, ROAD_DIV, "", ...rows, BOT_DIV, ""].join("\n"));
  const log = Array.from({ length: big ? 5 : 2 }, (_, i) => JSON.stringify({ type: "message", message: { role: "assistant", usage: { totalTokens: big && i === 0 ? 200_000 : 1000 } } }));
  writeFileSync(join(cwd, "s.jsonl"), log.join("\n") + "\n");
  if (big) writeFileSync(companion, ["", TOP_DIV, ...plus, ROAD_DIV, "", ...rows, ...["- [x] pad1", "- [x] pad2", "- [x] pad3", "- [x] pad4", "- [x] pad5", "- [x] pad6"], BOT_DIV, ""].join("\n"));
  const handlers: Record<string, (e: any, c: any) => any> = {};
  const pi: any = { on: (n: string, h: any) => { handlers[n] = h; return () => {}; }, events: { on() {}, emit() {} } };
  const notes: [string, string][] = [];
  const ctx: any = { cwd, ui: { notify: (m: string, l: string) => notes.push([m, l]) }, sessionManager: { getSessionId: () => id, getSessionFile: () => join(cwd, "s.jsonl") } };
  const spawned: { cmd: string; args: string[] }[] = [];
  let t = 1_000_000;
  const g = install(pi, { spawn: (cmd, args) => { spawned.push({ cmd, args }); }, now: () => t, tickMs: 0 });
  return { handlers, ctx, notes, spawned, companion, cwd, id, g, advance: (min: number) => { t += min * 60_000; } };
}

test("quit with an open row → one detached checker run; nothing blocks", async () => {
  const s = setup(["- [ ] still open"]);
  await s.handlers.session_start({ reason: "startup" }, s.ctx);
  const t0 = Date.now();
  await s.handlers.session_shutdown({ reason: "quit" }, s.ctx);
  assert.ok(Date.now() - t0 < 500);
  assert.equal(s.spawned.length, 1);
  assert.deepEqual(s.spawned[0].args.slice(1, 7), ["--companion", s.companion, "--id", s.id, "--cwd", s.cwd]);
  assert.equal(s.spawned[0].args.at(-1), join(s.cwd, "s.jsonl"));
});

test("a small session (few replies / tokens / rows) is not checked on quit", async () => {
  const s = setup(["- [ ] still open"], [], "pi001102_7002", false);
  await s.handlers.session_start({ reason: "startup" }, s.ctx);
  await s.handlers.session_shutdown({ reason: "quit" }, s.ctx);
  assert.equal(s.spawned.length, 0);
});

test("reload / new / resume / fork shutdowns do not count as closing the session", async () => {
  for (const reason of ["reload", "new", "resume", "fork"]) {
    const s = setup(["- [ ] still open"]);
    await s.handlers.session_start({ reason: "startup" }, s.ctx);
    await s.handlers.session_shutdown({ reason }, s.ctx);
    assert.equal(s.spawned.length, 0, reason);
  }
});

test("a session that wrote a handover is skipped; so is one with nothing open", async () => {
  const a = setup(["- [ ] still open"], [], "pi001102_7001");
  await a.handlers.session_start({ reason: "startup" }, a.ctx);
  markHandedOver("pi001102_7001");
  await a.handlers.session_shutdown({ reason: "quit" }, a.ctx);
  assert.equal(a.spawned.length, 0);
  const b = setup(["- [x] done", "- [ ] later #handover-intended"]);
  await b.handlers.session_start({ reason: "startup" }, b.ctx);
  await b.handlers.session_shutdown({ reason: "quit" }, b.ctx);
  assert.equal(b.spawned.length, 0);
});

test("idle re-raise: a paused SesPrio+ item comes back as a notice 30 min after the last input, once", async () => {
  const s = setup([], ["- [p] paused thing", "- [ ] open thing"]);
  await s.handlers.session_start({ reason: "startup" }, s.ctx);
  s.advance(29); s.g.tick(); assert.equal(s.notes.length, 0);
  s.advance(2); s.g.tick();
  assert.equal(s.notes.length, 1);
  assert.match(s.notes[0][0], /paused thing/);
  assert.doesNotMatch(s.notes[0][0], /open thing/);
  s.advance(10); s.g.tick(); assert.equal(s.notes.length, 1, "once per idle stretch");
  await s.handlers.input({ source: "interactive", text: "hi" }, s.ctx);
  s.advance(31); s.g.tick(); assert.equal(s.notes.length, 2, "new idle stretch after new input");
});

test("a stale ctx (throws on access) never breaks shutdown or the tick", async () => {
  const s = setup(["- [ ] open"], ["- [p] paused"]);
  await s.handlers.session_start({ reason: "startup" }, s.ctx);
  const bad: any = { get cwd() { throw new Error("stale"); }, get ui() { throw new Error("stale"); }, get sessionManager() { throw new Error("stale"); } };
  s.advance(40);
  assert.doesNotThrow(() => s.g.tick());
  await assert.doesNotReject(async () => s.handlers.session_shutdown({ reason: "quit" }, bad));
  assert.equal(s.spawned.length, 1, "falls back to the values captured at session start");
});
