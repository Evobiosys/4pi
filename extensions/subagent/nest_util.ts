// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { linkedPath } from "./short_path.ts";

/** Helpers for nested-subagent display: 3-word titles, the current step, and compact transcripts for the outliner's readable view. */

const words = (s: string, n: number): string => s.replace(/[^\p{L}\p{N}._ -]+/gu, " ").split(/\s+/).filter(Boolean).slice(0, n).join(" ");
const base = (p: unknown): string => String(p ?? "").split("/").filter(Boolean).pop() ?? "";

/** "context, sub" title (each up to 3 words): the caller's `title` when given, else guessed from the task text (a file name beats boilerplate). */
export function titleOf(title: string | undefined, task: string, agent: string): string {
	if (title && title.trim()) {
		const [ctx, ...sub] = title.split(",");
		return [words(ctx, 3), words(sub.join(" "), 3)].filter(Boolean).join(", ");
	}
	const flat = task.replace(/\s+/g, " ").trim();
	const clause = flat.split(/[.:(\n]/)[0].trim();
	if (clause && !/^(task|you are|read and execute|read)\b/i.test(clause)) {   // the opening phrase, e.g. "PUBLIC WEB RESEARCH (...)" -> "public web research"
		const t = words(clause, 3);
		return t === t.toUpperCase() ? t.toLowerCase() : t;
	}
	const file = /\/([\w.-]+?)(?:\.\w{1,4})?(?=[\s"')]|$)/.exec(flat);
	if (file) return words(file[1].replace(/[-_]+/g, " "), 3);
	return words(flat.replace(/^(task|you are|read and execute fully)[: ]*/i, ""), 3) || agent;
}

/** What the agent is doing now (up to 3 words), from its last tool call. */
export function stepOf(messages: any[] | undefined, running: boolean, failed: boolean): string {
	if (!running) return failed ? "failed" : "done";
	const last = [...(messages ?? [])].reverse().find((m) => m.role === "assistant" && Array.isArray(m.content));
	const call = last && [...last.content].reverse().find((c: any) => c.type === "toolCall");
	if (!call) return last ? "answering" : "starting";
	const a = call.arguments ?? {};
	switch (call.name) {
		case "read": return `reading ${linkedPath(String(a.path ?? a.file_path ?? ""))}`;
		case "write": return `writing ${linkedPath(String(a.path ?? a.file_path ?? ""))}`;
		case "edit": return `editing ${linkedPath(String(a.path ?? a.file_path ?? ""))}`;
		case "bash": return words(`running ${String(a.command ?? "").trim().split(/\s+/)[0] ?? "shell"}`, 3);
		case "grep": case "find": case "ls": return "searching files";
		case "subagent": return "delegating";
		default: return words(String(call.name), 2);
	}
}

const clip = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? {}, (_k, x) => (typeof x === "string" && x.length > 300 ? x.slice(0, 300) + "…" : x)));

/** Transcript trimmed for passing up the process chain: no thinking, long text clipped, last 60 messages. */
export function compactMessages(msgs: any[] | undefined): any[] {
	return (msgs ?? []).slice(-60).map((m) => ({
		role: m.role,
		toolName: m.toolName,
		isError: m.isError,
		content: (Array.isArray(m.content) ? m.content : [])
			.filter((c: any) => c.type !== "thinking")
			.map((c: any) => (c.type === "text" ? { type: "text", text: String(c.text ?? "").slice(0, 1200) } : c.type === "toolCall" ? { type: "toolCall", name: c.name, arguments: clip(c.arguments) } : { type: c.type })),
	}));
}
