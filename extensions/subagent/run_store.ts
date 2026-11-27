// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Per-dispatch records for subagent runs (after a lead agent ran 8.5 h unseen):
//   <root>/<YYYY-MM-DD>/sessions/…      native pi session of the child (resumable with `pi --session <file>`), kept 2 days
//   <root>/<YYYY-MM-DD>/<runId>.jsonl    medium-verbosity event log (truncated text, tool names, paths), kept 30 days
//   <root>/<YYYY-MM-DD>/<runId>.digest.txt  conclusion, commits, merge/push, files, reports, open points — kept forever
//   ~/.pi/run/subagents/<childPid>.json  live heartbeat (lastEvent, stalled) for a session-status tool; removed on close
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const RUN_ROOT = path.join(os.homedir(), ".pi", "agent", "subagent-runs");
export const STATUS_DIR = process.env.PI_SUBAGENT_STATUS_DIR ?? path.join(os.homedir(), ".pi", "run", "subagents");
export const NATIVE_DAYS = Number(process.env.PI_SUBAGENT_NATIVE_DAYS || 2);
export const LOG_DAYS = Number(process.env.PI_SUBAGENT_LOG_DAYS || 30);
export const STALL_MS = Number(process.env.PI_SUBAGENT_STALL_MIN || 15) * 60_000;
const TEXT_MAX = 2000;
const RESULT_MAX = 500;
const ARGS_MAX = 300;

export interface RunMeta {
	runId: string;
	agent: string;
	task: string;
	parentSession: string;
	depth: number;
	tree: string;
	agentPath: string;
	cwd: string;
	model?: string;
	startedAt: string;
	root: string;
}

export interface DigestFacts {
	commits: string[];
	merges: string[];
	files: string[];
	reports: string[];
	open: string[];
	conclusion: string;
	exitCode: number;
	endedAt: Date;
	sessionFile?: string | null;
}

// A commit is counted only from git's own "[branch (root-commit) abc1234] subject" line, so heredoc/-am/-F messages
// are caught and rejected commits are not. A merge/push counts only as its own command segment of a bash call that succeeded.
const COMMIT_OUT = /^\[[^\]\s]+(?: \([^)]*\))? ([0-9a-f]{7,40})\] (.+)$/gm;
const MERGE_CMD = /^(?:\w+=\S*\s+)*((?:git(?:\s+-C\s+\S+)?\s+(?:push|merge)|gh\s+pr\s+(?:create|merge))(?![-\w]).*)$/;
export function mergesOf(command: string): string[] {
	return command
		.split(/\n|;|&&|\|\|?/)
		.map((seg) => seg.trim().match(MERGE_CMD)?.[1].trim())
		.filter((m): m is string => Boolean(m) && !/\s--(?:dry-run|abort|help)\b|\s-n\b/.test(m!))
		.map((m) => cut(redact(m), ARGS_MAX));
}

export function newRunId(agent: string, now = new Date()): string {
	const ts = now.toISOString().replace(/[-:]/g, "").slice(0, 15);
	return `${ts}_${agent}_${Math.random().toString(36).slice(2, 6).padEnd(4, "0")}`;
}

export function dayDir(root: string, startedAt: string): string {
	return path.join(root, startedAt.slice(0, 10));
}

// Credentials that tool args, results or replies may carry; the medium log keeps 30 days, so they are masked before writing.
const SECRET_RES: [RegExp, string][] = [
	[/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
	[/\b((?:api[_-]?key|apikey|token|secret|password|passwd|pwd|access[_-]?key|auth)["']?\s*[:=]\s*["']?)[^\s"'&]{6,}/gi, "$1[REDACTED]"],
	[/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})/g, "[REDACTED]"],
];
export const redact = (s: string): string => SECRET_RES.reduce((acc, [re, to]) => acc.replace(re, to), s);
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…[+${s.length - n}]` : s);
const textOf = (content: any): string =>
	Array.isArray(content) ? content.filter((c) => c?.type === "text").map((c) => String(c.text ?? "")).join("\n") : typeof content === "string" ? content : "";
const argSummary = (name: string, args: any): string => {
	if (!args || typeof args !== "object") return "";
	if (typeof args.path === "string") return args.path;
	if (typeof args.command === "string") return cut(redact(args.command), ARGS_MAX);
	if (typeof args.task === "string") return cut(redact(args.task), ARGS_MAX);
	return cut(redact(JSON.stringify(args)), ARGS_MAX);
};

/** One medium-verbosity line per interesting event; null = not logged. */
export function mediumLine(event: any): string | null {
	const at = new Date().toISOString();
	if (event.type === "message_end" && event.message) {
		const m = event.message;
		const calls = Array.isArray(m.content) ? m.content.filter((c: any) => c?.type === "toolCall").map((c: any) => ({ name: c.name, args: argSummary(c.name, c.arguments) })) : [];
		return JSON.stringify({ at, t: m.role, text: cut(redact(textOf(m.content)), TEXT_MAX), calls, stop: m.stopReason, err: m.errorMessage });
	}
	if (event.type === "tool_execution_start") return JSON.stringify({ at, t: "tool_start", id: event.toolCallId, name: event.toolName, args: argSummary(event.toolName, event.args) });
	if (event.type === "tool_execution_end") {
		return JSON.stringify({ at, t: "tool_end", id: event.toolCallId, name: event.toolName, err: Boolean(event.isError), result: cut(redact(textOf(event.result?.content)), RESULT_MAX) });
	}
	return null;
}

export function digestOf(meta: RunMeta, f: DigestFacts): string {
	const mins = Math.round((f.endedAt.getTime() - new Date(meta.startedAt).getTime()) / 60_000);
	const list = (title: string, items: string[]) => (items.length ? `${title}\n${items.map((i) => `- ${i}`).join("\n")}\n\n` : "");
	return (
		`${meta.agent} run ${meta.runId} (${meta.agentPath || meta.agent}, depth ${meta.depth}, parent ${meta.parentSession || "-"}, model ${meta.model || "-"})\n` +
		`${meta.startedAt.slice(0, 16).replace("T", " ")} → ${f.endedAt.toISOString().slice(0, 16).replace("T", " ")} UTC, duration ${mins} min, exit ${f.exitCode}\n` +
		`cwd ${meta.cwd}\nTASK ${cut(meta.task.replace(/^Task:\s*/, "").split("\n")[0], 200)}\n\n` +
		list("COMMITS", f.commits) +
		list("MERGE / PUSH", f.merges) +
		list(`FILES WRITTEN (${f.files.length})`, f.files) +
		list("REPORTS", f.reports) +
		list("OPEN", f.open) +
		(f.sessionFile ? `SESSION ${f.sessionFile} (resume: pi --session <file>, kept ${NATIVE_DAYS} days)\n\n` : "") +
		`CONCLUSION\n${f.conclusion.trim() || "(no final text)"}\n`
	);
}

export class RunLog {
	readonly logPath: string;
	readonly digestPath: string;
	private readonly statusPath: string | null;
	private files: string[] = [];
	private commits: string[] = [];
	private merges: string[] = [];
	private lastEvent = "start";
	private readonly bashCmds = new Map<string, string>();
	private lastEventAt = Date.now();
	private lastStatusWrite = 0;
	private stalled = false;
	sessionFile: string | null = null;
	readonly meta: RunMeta;

	private readonly statusThrottleMs: number;

	constructor(meta: RunMeta, opts: { statusDir?: string; childPid?: number; statusThrottleMs?: number } = {}) {
		this.meta = meta;
		this.statusThrottleMs = opts.statusThrottleMs ?? 2000;
		const dir = dayDir(meta.root, meta.startedAt);
		fs.mkdirSync(dir, { recursive: true });
		this.logPath = path.join(dir, `${meta.runId}.jsonl`);
		this.digestPath = path.join(dir, `${meta.runId}.digest.txt`);
		this.statusPath = opts.childPid ? path.join(opts.statusDir ?? STATUS_DIR, `${opts.childPid}.json`) : null;
		fs.writeFileSync(this.logPath, JSON.stringify({ t: "meta", ...meta }) + "\n");
		this.writeStatus(true);
	}

	onEvent(event: any): void {
		const line = mediumLine(event);
		if (line) fs.appendFileSync(this.logPath, line + "\n");
		if (event.type === "tool_execution_start") {
			const a = event.args ?? {};
			if ((event.toolName === "write" || event.toolName === "edit") && typeof a.path === "string" && !this.files.includes(a.path)) this.files.push(a.path);
			if (event.toolName === "bash" && typeof a.command === "string") this.bashCmds.set(event.toolCallId, a.command);
			// heartbeat text is read by a session-status tool, which must never show command text: tool name + path only
			this.lastEvent = event.toolName === "bash" ? "bash" : `${event.toolName} ${argSummary(event.toolName, a).replace(this.meta.cwd + "/", "")}`.trim();
		} else if (event.type === "tool_execution_end" && event.toolName === "bash") {
			const cmd = this.bashCmds.get(event.toolCallId);
			this.bashCmds.delete(event.toolCallId);
			for (const m of textOf(event.result?.content).matchAll(COMMIT_OUT)) this.commits.push(`${m[1]} ${m[2]}`);
			if (cmd && !event.isError) this.merges.push(...mergesOf(cmd));
		} else if (event.type === "message_end" && event.message?.role === "assistant") this.lastEvent = "assistant turn";
		// any event (streamed tokens, tool progress) proves the child is alive; the label keeps the last meaningful step
		this.lastEventAt = Date.now();
		this.stalled = false;
		this.writeStatus(false);
	}

	markStalled(): void {
		this.stalled = true;
		this.writeStatus(true);
	}

	get idleMs(): number {
		return Date.now() - this.lastEventAt;
	}

	private writeStatus(force: boolean): void {
		if (!this.statusPath) return;
		const now = Date.now();
		if (!force && now - this.lastStatusWrite < this.statusThrottleMs) return;
		this.lastStatusWrite = now;
		fs.mkdirSync(path.dirname(this.statusPath), { recursive: true });
		const s = { runId: this.meta.runId, agent: this.meta.agent, agentPath: this.meta.agentPath, depth: this.meta.depth, tree: this.meta.tree, parentPid: process.pid, parentSession: this.meta.parentSession, cwd: this.meta.cwd, startedAt: this.meta.startedAt, lastEventAt: new Date(this.lastEventAt).toISOString(), lastEvent: this.lastEvent, stalled: this.stalled, logFile: this.logPath, sessionFile: this.sessionFile };
		fs.writeFileSync(this.statusPath, JSON.stringify(s));
	}

	close(exitCode: number, finalText: string, endedAt = new Date()): void {
		const open = finalText.split("\n").map((l) => l.trim()).filter((l) => l.includes("❗") || /^(OPEN|TODO|NOT DONE|BLOCKED)\b/i.test(l));
		const reports = this.files.filter((f) => /result-report|HANDOVER/i.test(f));
		fs.writeFileSync(this.digestPath, digestOf(this.meta, { commits: this.commits, merges: this.merges, files: this.files, reports, open, conclusion: finalText, exitCode, endedAt, sessionFile: this.sessionFile }));
		fs.appendFileSync(this.logPath, JSON.stringify({ at: endedAt.toISOString(), t: "end", exitCode, digest: this.digestPath, session: this.sessionFile }) + "\n");
		if (this.statusPath) try { fs.unlinkSync(this.statusPath); } catch { /* already gone */ }
	}
}

/** The child's native session file under dir (pi names it <ts>_<sessionId>.jsonl); null if pi wrote none. */
export function findSessionFile(dir: string, runId: string): string | null {
	if (!fs.existsSync(dir)) return null;
	const stack = [dir];
	while (stack.length) {
		const d = stack.pop()!;
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const p = path.join(d, e.name);
			if (e.isDirectory()) stack.push(p);
			else if (e.name.endsWith(".jsonl") && e.name.includes(runId)) return p;
		}
	}
	return null;
}

/** Delete native child sessions older than NATIVE_DAYS and medium logs older than LOG_DAYS; digests stay.
 *  Only regular files below root are touched (symlinks are skipped, never followed); an empty dir goes only when it is
 *  older than a day, so a concurrent dispatch that just created today's dir never loses it. Errors skip the entry. */
export function prune(root: string, now = new Date(), nativeDays = NATIVE_DAYS, logDays = LOG_DAYS): { deleted: string[] } {
	const deleted: string[] = [];
	if (!fs.existsSync(root)) return { deleted };
	const olderThan = (p: string, days: number) => now.getTime() - fs.lstatSync(p).mtimeMs > days * 86_400_000;
	const walk = (dir: string, native: boolean) => {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, e.name);
			try {
				if (e.isDirectory()) walk(p, native || e.name === "sessions");
				else if (!e.isFile() || e.name.endsWith(".digest.txt")) continue;
				else if (olderThan(p, native ? nativeDays : logDays)) { fs.unlinkSync(p); deleted.push(p); }
			} catch { /* vanished or unreadable: skip */ }
		}
		if (dir !== root && fs.readdirSync(dir).length === 0 && olderThan(dir, 1)) fs.rmdirSync(dir);
	};
	walk(root, false);
	return { deleted };
}

/** Calls onStall once when no event arrived for thresholdMs; re-arms after the next touch. Never kills anything. */
export class StallWatch {
	private last: number;
	private readonly now: () => number;
	private lastLabel = "start";
	private fired = false;
	private readonly timer: NodeJS.Timeout;
	constructor(onStall: (minutes: number, lastLabel: string) => void, opts: { thresholdMs?: number; intervalMs?: number; now?: () => number } = {}) {
		const now = (this.now = opts.now ?? (() => Date.now()));
		const threshold = opts.thresholdMs ?? STALL_MS;
		this.last = now();
		this.timer = setInterval(() => {
			const idle = now() - this.last;
			if (!this.fired && idle >= threshold) { this.fired = true; onStall(Math.round(idle / 60_000), this.lastLabel); }
		}, opts.intervalMs ?? 60_000);
		this.timer.unref?.();
	}
	touch(label?: string): void {
		this.last = this.now();
		if (label) this.lastLabel = label;
		this.fired = false;
	}
	stop(): void {
		clearInterval(this.timer);
	}
}
