// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RunLog, StallWatch, digestOf, findSessionFile, mediumLine, newRunId, prune } from "./run_store.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "run-store-"));
const meta = (root: string) => ({ runId: "20261102T203000_opus_ab12", agent: "opus", task: "Task: build the thing\nmore", parentSession: "pi000000", depth: 1, tree: "A", agentPath: "lead › opus", cwd: "/w", model: "claude-opus-5-5", startedAt: "2026-11-02T20:30:00.000Z", root });

test("newRunId: sortable timestamp + agent + suffix", () => {
	const id = newRunId("builder-opus", new Date("2026-11-02T20:30:00Z"));
	assert.match(id, /^20261102T203000_builder-opus_[a-z0-9]{4}$/);
});

test("mediumLine: truncates text, keeps tool names and paths, drops huge results", () => {
	const long = "x".repeat(5000);
	const m = JSON.parse(mediumLine({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: long }, { type: "toolCall", name: "bash", arguments: { command: "git commit -m 'feat: parser'" } }] } })!);
	assert.equal(m.t, "assistant");
	assert.ok(m.text.length <= 2000 + 20);
	assert.deepEqual(m.calls, [{ name: "bash", args: "git commit -m 'feat: parser'" }]);
	const r = JSON.parse(mediumLine({ type: "tool_execution_end", toolName: "write", toolCallId: "c1", result: { content: [{ type: "text", text: long }] } })!);
	assert.equal(r.t, "tool_end");
	assert.ok(r.result.length <= 500 + 20);
	assert.equal(mediumLine({ type: "message_start" }), null);
});

test("RunLog: writes medium log, status heartbeat, and a digest with commits, files, open points", () => {
	const root = tmp();
	const statusDir = path.join(root, "status");
	const log = new RunLog(meta(root), { statusDir, childPid: 4242, statusThrottleMs: 0 });
	log.onEvent({ type: "tool_execution_start", toolName: "write", toolCallId: "w1", args: { path: "/w/src/a.ts", content: "..." } });
	log.onEvent({ type: "tool_execution_start", toolName: "bash", toolCallId: "b1", args: { command: "cd /w && git commit -m 'feat: add parser'" } });
	log.onEvent({ type: "tool_execution_end", toolName: "bash", toolCallId: "b1", result: { content: [{ type: "text", text: "[feat 04467f0] feat: add parser" }] } });
	log.onEvent({ type: "tool_execution_start", toolName: "write", toolCallId: "w2", args: { path: "/w/notes/parser_result-report.txt", content: "..." } });
	const status = JSON.parse(fs.readFileSync(path.join(statusDir, "4242.json"), "utf8"));
	assert.equal(status.agent, "opus");
	assert.equal(status.lastEvent, "write notes/parser_result-report.txt");
	assert.equal(status.stalled, false);
	log.close(0, "Built it.\n❗ dependency upgrade: owner decides\nOPEN: e2e not run red", new Date("2026-11-02T21:00:00Z"));
	assert.ok(!fs.existsSync(path.join(statusDir, "4242.json")), "status file removed on close");
	const digest = fs.readFileSync(log.digestPath, "utf8");
	assert.match(digest, /opus .*lead › opus/);
	assert.match(digest, /duration 30 min/);
	assert.match(digest, /exit 0/);
	assert.match(digest, /COMMITS\n- 04467f0 feat: add parser/);
	assert.match(digest, /FILES WRITTEN \(2\)\n- \/w\/src\/a.ts\n- \/w\/notes\/parser_result-report.txt/);
	assert.match(digest, /REPORTS\n- \/w\/notes\/parser_result-report.txt/);
	assert.match(digest, /OPEN\n- ❗ dependency upgrade: owner decides\n- OPEN: e2e not run red/);
	assert.match(digest, /CONCLUSION\nBuilt it\./);
	const lines = fs.readFileSync(log.logPath, "utf8").trim().split("\n");
	assert.equal(JSON.parse(lines[0]).t, "meta");
	assert.equal(lines.length, 1 + 4 + 1);
});

test("findSessionFile: nested lookup by run id, null when absent", () => {
	const root = tmp();
	fs.mkdirSync(path.join(root, "--w--"), { recursive: true });
	fs.writeFileSync(path.join(root, "--w--", "2026-11-02T20-30-00-000Z_20261102T203000_opus_ab12.jsonl"), "");
	assert.equal(findSessionFile(root, "20261102T203000_opus_ab12"), path.join(root, "--w--", "2026-11-02T20-30-00-000Z_20261102T203000_opus_ab12.jsonl"));
	assert.equal(findSessionFile(root, "nope"), null);
	assert.equal(findSessionFile(path.join(root, "missing"), "x"), null);
});

test("digestOf: merge/push lines land under MERGE", () => {
	const d = digestOf(meta("/r"), { commits: [], merges: ["git push origin feat/x", "gh pr create --title X"], files: [], reports: [], open: [], conclusion: "ok", exitCode: 0, endedAt: new Date("2026-11-02T20:31:00Z") });
	assert.match(d, /MERGE \/ PUSH\n- git push origin feat\/x\n- gh pr create --title X/);
});

test("prune: native sessions after 2 days, medium logs after 30, digests never", () => {
	const root = tmp();
	const day = (d: number) => new Date(Date.UTC(2026, 10, 2 - d)).toISOString().slice(0, 10);
	const mk = (rel: string, ageDays: number) => {
		const p = path.join(root, rel);
		fs.mkdirSync(path.dirname(p), { recursive: true });
		fs.writeFileSync(p, "x");
		const t = Date.UTC(2026, 10, 2) / 1000 - ageDays * 86400;
		fs.utimesSync(p, t, t);
		return p;
	};
	const keepNative = mk(`${day(1)}/sessions/x/a.jsonl`, 1);
	const oldNative = mk(`${day(3)}/sessions/x/b.jsonl`, 3);
	const keepLog = mk(`${day(29)}/r1.jsonl`, 29);
	const oldLog = mk(`${day(31)}/r2.jsonl`, 31);
	const digest = mk(`${day(31)}/r2.digest.txt`, 31);
	const r = prune(root, new Date(Date.UTC(2026, 10, 2)));
	assert.deepEqual(r.deleted.sort(), [oldNative, oldLog].sort());
	for (const p of [keepNative, keepLog, digest]) assert.ok(fs.existsSync(p), p);
	assert.ok(!fs.existsSync(oldNative) && !fs.existsSync(oldLog));
});

test("StallWatch: fires once after the threshold, resets on touch, stops cleanly", async () => {
	const fired: string[] = [];
	let t = 0;   // fake clock: only the interval ticks are real, so load cannot change what the watch sees
	const w = new StallWatch((min, last) => fired.push(`${min}:${last}`), { thresholdMs: 40, intervalMs: 10, now: () => t });
	w.touch("bash");
	t = 25;
	w.touch("write");
	t = 50;
	await new Promise((r) => setTimeout(r, 40));
	assert.deepEqual(fired, []);
	t = 100;
	await new Promise((r) => setTimeout(r, 60));
	assert.equal(fired.length, 1);
	assert.match(fired[0], /:write$/);
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(fired.length, 1, "fires once per stall, not every tick");
	w.stop();
});

test("review: commits come from git's own output (heredoc, -am, -F), failed commits and look-alike merges are ignored", () => {
	const root = tmp();
	const log = new RunLog(meta(root), {});
	const bash = (id: string, command: string, out: string, isError = false) => {
		log.onEvent({ type: "tool_execution_start", toolName: "bash", toolCallId: id, args: { command } });
		log.onEvent({ type: "tool_execution_end", toolName: "bash", toolCallId: id, isError, result: { content: [{ type: "text", text: out }] } });
	};
	bash("1", "git commit -m \"$(cat <<'EOF'\nfix: heredoc subject\n\nbody\nEOF\n)\"", "[main 1a2b3c4] fix: heredoc subject\n 1 file changed");
	bash("2", "git commit -am \"say \\\"hi\\\"\"", "[feat/x (root-commit) 9f8e7d6] say \"hi\"");
	bash("3", "git commit -m 'rejected'", "pre-commit hook failed", true);
	bash("4", "git merge-base main HEAD && grep -n 'git push' notes.txt", "abc");
	bash("5", "git push --dry-run origin x", "");
	bash("6", "cd /w && git -C /w push origin feat/x", "");
	bash("7", "git push origin y", "rejected", true);
	log.close(0, "ok");
	const d = fs.readFileSync(log.digestPath, "utf8");
	assert.match(d, /COMMITS\n- 1a2b3c4 fix: heredoc subject\n- 9f8e7d6 say "hi"\n\n/);
	assert.match(d, /MERGE \/ PUSH\n- git -C \/w push origin feat\/x\n\n/);
});

// synthetic secrets, built at runtime so repository secret scanners stay quiet
const ANT_KEY = "sk-" + "ant-api03-" + "AAAABBBBCCCCDDDD";
const GH_TOKEN = "gh" + "p_" + "0123456789abcdefABCDEF";
test("review: secrets are redacted in the medium log; heartbeat never carries bash command text", () => {
	const root = tmp();
	const statusDir = path.join(root, "status");
	const log = new RunLog(meta(root), { statusDir, childPid: 7, statusThrottleMs: 0 });
	log.onEvent({ type: "tool_execution_start", toolName: "bash", toolCallId: "b", args: { command: `curl -H 'Authorization: Bearer abcdef0123456789xyz' https://x --data token=s3cr3tvalue123 ${ANT_KEY} ${GH_TOKEN}` } });
	const raw = fs.readFileSync(log.logPath, "utf8");
	for (const s of ["abcdef0123456789xyz", "s3cr3tvalue123", ANT_KEY, GH_TOKEN]) assert.ok(!raw.includes(s), s);
	assert.match(raw, /curl/);
	const status = JSON.parse(fs.readFileSync(path.join(statusDir, "7.json"), "utf8"));
	assert.equal(status.lastEvent, "bash");
	log.close(0, "ok");
});

test("review: streaming and tool progress events count as liveness", () => {
	const root = tmp();
	const log = new RunLog(meta(root), {});
	(log as any).lastEventAt = 0;
	log.onEvent({ type: "tool_execution_update", toolName: "subagent", toolCallId: "s" });
	assert.ok(log.idleMs < 1000, "tool_execution_update");
	(log as any).lastEventAt = 0;
	log.onEvent({ type: "message_update" });
	assert.ok(log.idleMs < 1000, "message_update");
	log.close(0, "ok");
});

test("review: digest names the resumable native session file", () => {
	const root = tmp();
	const log = new RunLog(meta(root), {});
	log.sessionFile = "/r/sessions/x_20261102T203000_opus_ab12.jsonl";
	log.close(0, "ok");
	assert.match(fs.readFileSync(log.digestPath, "utf8"), /SESSION \/r\/sessions\/x_20261102T203000_opus_ab12\.jsonl \(resume: pi --session <file>, kept 2 days\)/);
});

test("review: prune keeps fresh empty dirs, never follows symlinks out of root, survives vanished files", () => {
	const root = tmp();
	const outside = tmp();
	const victim = path.join(outside, "keep.txt");
	fs.writeFileSync(victim, "x");
	const old = Date.UTC(2026, 9, 1) / 1000;
	fs.utimesSync(victim, old, old);
	fs.mkdirSync(path.join(root, "2026-11-02", "sessions"), { recursive: true });
	fs.mkdirSync(path.join(root, "2026-10-01"), { recursive: true });
	fs.symlinkSync(outside, path.join(root, "2026-10-01", "link"));
	const oldDir = path.join(root, "2026-09-01");
	fs.mkdirSync(oldDir);
	fs.utimesSync(oldDir, old, old);
	prune(root, new Date(Date.UTC(2026, 10, 2, 12)));
	assert.ok(fs.existsSync(victim), "file outside root untouched");
	assert.ok(fs.existsSync(path.join(root, "2026-11-02", "sessions")), "fresh empty dir kept (a dispatch may be about to write)");
	assert.ok(!fs.existsSync(oldDir), "old empty dir removed");
});

test("review: StallWatch.touch uses the injected clock", async () => {
	let t = 0;
	const fired: number[] = [];
	const w = new StallWatch((min) => fired.push(min), { thresholdMs: 100, intervalMs: 5, now: () => t });
	t = 90; w.touch("x");
	t = 250;
	await new Promise((r) => setTimeout(r, 20));
	assert.deepEqual(fired, [0], "touch at t=90 means idle 160 >= 100 at t=250");
	w.stop();
});

test("review: child sessions (now with a session file) never count as main in tier_models' sandbox jail", () => {
	// tier_models.ts pulls in pi packages and cannot load under node --test; the guard is asserted on its source.
	const src = fs.readFileSync(new URL("../tier_models.ts", import.meta.url), "utf8");
	const line = src.split("\n").find((l) => /const isMain =/.test(l)) ?? "";
	assert.match(line, /PI_SUBAGENT_DEPTH/);
});
