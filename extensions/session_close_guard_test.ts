// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// node --test session_close_guard_test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOP_DIV, ROAD_DIV, BOT_DIV } from "./roadmap_blocks.ts";
import { markHandedOver, wasHandedOver, onSessionClose, spawnDetached, idleMessage, IDLE_MINUTES } from "./session_close_guard.ts";
import { collectItems } from "./session_close_rows.ts";

delete process.env.PI_SUBAGENT_DEPTH;   // hermetic: run inside a pi subagent, this would turn every onSessionClose into "none"

function companion(rows: string[], plus: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "scg-"));
  mkdirSync(join(dir, "roadmaps"));
  const f = join(dir, "roadmaps", "companion_pi001102_1200.md");
  writeFileSync(f, ["", TOP_DIV, ...plus, ROAD_DIV, "", ...rows, BOT_DIV, ""].join("\n"));
  return { dir, f };
}
const spawnRec = () => { const calls: { cmd: string; args: string[] }[] = []; return { calls, spawn: (cmd: string, args: string[]) => { calls.push({ cmd, args }); } }; };

test("handed over sessions are remembered per key (survives a re-imported module through globalThis)", () => {
  assert.equal(wasHandedOver("pi001102_9999"), false);
  markHandedOver("pi001102_9999");
  assert.equal(wasHandedOver("pi001102_9999"), true);
  assert.equal(wasHandedOver("pi001102_0000"), false);
});

test("onSessionClose: handed over → nothing is spawned", () => {
  const { dir, f } = companion(["- [ ] still open"]);
  const s = spawnRec();
  assert.equal(onSessionClose({ id: "pi001102_1200", cwd: dir, companion: f, handedOver: true, spawn: s.spawn }), "handover");
  assert.deepEqual(s.calls, []);
});

test("onSessionClose: no open rows (all [x]/[k]/#handover-intended) or no file → nothing is spawned", () => {
  const s = spawnRec();
  const a = companion(["- [x] done", "- [k] kept", "- [ ] later #handover-intended"]);
  assert.equal(onSessionClose({ id: "i", cwd: a.dir, companion: a.f, spawn: s.spawn }), "none");
  assert.equal(onSessionClose({ id: "i", cwd: a.dir, companion: join(a.dir, "nope.md"), spawn: s.spawn }), "none");
  assert.deepEqual(s.calls, []);
});

test("onSessionClose: open rows → ONE detached node run of the checker with companion, id, cwd, session file", () => {
  const { dir, f } = companion(["- [ ] still open"]);
  const s = spawnRec();
  assert.equal(onSessionClose({ id: "pi001102_1200", cwd: dir, companion: f, sessionFile: "/x/s.jsonl", spawn: s.spawn, checker: "/chk/session_close_check.ts" }), "spawned");
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].cmd, process.execPath);
  assert.deepEqual(s.calls[0].args, ["/chk/session_close_check.ts", "--companion", f, "--id", "pi001102_1200", "--cwd", dir, "--session-file", "/x/s.jsonl"]);
});

test("onSessionClose never throws (a broken spawn is swallowed)", () => {
  const { dir, f } = companion(["- [ ] open"]);
  assert.doesNotThrow(() => onSessionClose({ id: "i", cwd: dir, companion: f, spawn: () => { throw new Error("EAGAIN"); } }));
});

test("spawnDetached: the child outlives its killed parent and leads its own process group", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scg-det-")), marker = join(dir, "marker"), pgfile = join(dir, "pg");
  const childJs = `setTimeout(()=>{require('fs').writeFileSync(${JSON.stringify(marker)}, 'alive');},1200); require('fs').writeFileSync(${JSON.stringify(pgfile)}, String(process.pid));`;
  const parentJs = `import(${JSON.stringify(new URL("./session_close_guard.ts", import.meta.url).href)}).then(m=>{m.spawnDetached(process.execPath,['-e',${JSON.stringify(childJs)}]); console.log('spawned'); setInterval(()=>{},1000);});`;
  const parent = spawn(process.execPath, ["-e", parentJs], { stdio: ["ignore", "pipe", "inherit"] });
  const until = async (ok: () => boolean, ms = 10_000) => { for (const end = Date.now() + ms; Date.now() < end && !ok(); ) await new Promise(r => setTimeout(r, 50)); };
  try {
    await new Promise<void>((res) => parent.stdout!.on("data", (d) => String(d).includes("spawned") && res()));
    await until(() => existsSync(pgfile));   // the detached node child needs a moment to start
    const childPid = Number(readFileSync(pgfile, "utf8"));
    const pgidOf = (pid: number) => spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    assert.notEqual(pgidOf(childPid), pgidOf(parent.pid!), "child must not share the parent's process group");
    parent.kill("SIGKILL");
    await until(() => existsSync(marker));
    assert.equal(existsSync(marker), true, "child survived the parent");
    assert.equal(readFileSync(marker, "utf8"), "alive");
  } finally { parent.kill("SIGKILL"); parent.stdout!.destroy(); }   // never leave the parent (setInterval) running: it would hang the test run
});

test("idleMessage: paused SesPrio+ items re-raise once, IDLE_MINUTES after the last input", () => {
  const { f } = companion(["- [p] road paused"], ["- [p] plus paused", "- [ ] plus open", "- [p] plus paused handed #handover-intended"]);
  const items = collectItems(readFileSync(f, "utf8"));
  const min = (n: number) => n * 60_000;
  assert.equal(IDLE_MINUTES, 30);
  assert.equal(idleMessage({ lastInputAt: 0, now: min(29), items }), null);
  const m = idleMessage({ lastInputAt: 0, now: min(30), items });
  assert.ok(m && /plus paused/.test(m) && !/plus open|handed|road paused/.test(m), String(m));
  assert.equal(idleMessage({ lastInputAt: 0, now: min(45), raisedFor: 0, items }), null, "already raised for this idle stretch");
  assert.ok(idleMessage({ lastInputAt: min(50), now: min(81), raisedFor: 0, items }), "new input → a new idle stretch");
  assert.equal(idleMessage({ lastInputAt: 0, now: min(60), items: items.filter(i => i.mark !== "p") }), null);
});

test("onSessionClose: no open rows but a pinned prompt in the session log → checker spawned", () => {
  const { dir, f } = companion(["- [x] done"]);
  const sf = join(dir, "s.jsonl");
  writeFileSync(sf, JSON.stringify({ type: "custom", customType: "prompt-sidebar-pins", data: [{ id: "a", text: "q", fullTime: "t" }] }) + "\n");
  const s = spawnRec();
  assert.equal(onSessionClose({ id: "i", cwd: dir, companion: f, sessionFile: sf, spawn: s.spawn }), "spawned");
  assert.ok(s.calls[0].args.includes(sf));
  writeFileSync(sf, JSON.stringify({ type: "custom", customType: "prompt-sidebar-pins", data: [] }) + "\n");
  assert.equal(onSessionClose({ id: "i", cwd: dir, companion: f, sessionFile: sf, spawn: s.spawn }), "none");
});

test("onSessionClose: pins but no companion file → still spawned", () => {
  const dir = mkdtempSync(join(tmpdir(), "scg-"));
  const sf = join(dir, "s.jsonl");
  writeFileSync(sf, JSON.stringify({ type: "custom", customType: "prompt-sidebar-pins", data: [{ id: "a", text: "q", fullTime: "t" }] }) + "\n");
  assert.equal(onSessionClose({ id: "i", cwd: dir, companion: join(dir, "none.md"), sessionFile: sf, spawn: spawnRec().spawn }), "spawned");
});

test("onSessionClose: a subagent process (PI_SUBAGENT_DEPTH > 0, or subagent: true) is never checked", () => {
  const { dir, f } = companion(["- [ ] still open"]);
  const s = spawnRec();
  assert.equal(onSessionClose({ id: "i", cwd: dir, companion: f, subagent: true, spawn: s.spawn }), "none");
  const prev = process.env.PI_SUBAGENT_DEPTH;
  process.env.PI_SUBAGENT_DEPTH = "1";
  try { assert.equal(onSessionClose({ id: "i", cwd: dir, companion: f, spawn: s.spawn }), "none"); }
  finally { if (prev === undefined) delete process.env.PI_SUBAGENT_DEPTH; else process.env.PI_SUBAGENT_DEPTH = prev; }
  assert.deepEqual(s.calls, []);
});

// ---- big-session gate: the close check runs only when ALL three minimums are met ----
import { isBigSession, sessionStats, MIN_REPLIES, MIN_TOKENS, MIN_ITEMS } from "./session_close_guard.ts";

function sessionLog(dir: string, replies: number, peak: number): string {
  const sf = join(dir, "s.jsonl");
  const lines = Array.from({ length: replies }, (_, i) => JSON.stringify({ type: "message", message: { role: "assistant", usage: { totalTokens: i === 0 ? peak : 10 } } }));
  lines.push(JSON.stringify({ type: "message", message: { role: "user" } }));
  writeFileSync(sf, lines.join("\n") + "\n");
  return sf;
}

test("isBigSession: replies > 3 AND tokens >= 150k AND items > 5, all required", () => {
  assert.deepEqual([MIN_REPLIES, MIN_TOKENS, MIN_ITEMS], [3, 150_000, 5]);
  assert.equal(isBigSession({ replies: 4, tokens: 150_000, items: 6 }), true);
  assert.equal(isBigSession({ replies: 3, tokens: 900_000, items: 60 }), false);
  assert.equal(isBigSession({ replies: 40, tokens: 149_999, items: 60 }), false);
  assert.equal(isBigSession({ replies: 40, tokens: 900_000, items: 5 }), false);
});

test("sessionStats: counts assistant replies, peak totalTokens, and every companion row (open or done)", () => {
  const { dir, f } = companion(["- [ ] a", "- [x] b", "- [k] c"], ["- [p] d", "- [x] e", "- [ ] f"]);
  const st = sessionStats(sessionLog(dir, 5, 200_000), readFileSync(f, "utf8"));
  assert.deepEqual(st, { replies: 5, tokens: 200_000, items: 6 });
  assert.deepEqual(sessionStats(undefined, ""), { replies: 0, tokens: 0, items: 0 });
});

test("onSessionClose: a small session with open rows is not checked; a big one is", () => {
  const rows = ["- [ ] o1", "- [ ] o2", "- [ ] o3", "- [ ] o4", "- [ ] o5", "- [ ] o6"];
  const { dir, f } = companion(rows);
  const s = spawnRec();
  assert.equal(onSessionClose({ id: "i", cwd: dir, companion: f, sessionFile: sessionLog(dir, 2, 500_000), spawn: s.spawn, gate: true }), "small");
  assert.equal(onSessionClose({ id: "i", cwd: dir, companion: f, sessionFile: sessionLog(dir, 9, 40_000), spawn: s.spawn, gate: true }), "small");
  assert.deepEqual(s.calls, []);
  assert.equal(onSessionClose({ id: "i", cwd: dir, companion: f, sessionFile: sessionLog(dir, 9, 500_000), spawn: s.spawn, gate: true }), "spawned");
});
