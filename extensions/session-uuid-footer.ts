// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Session UUID Footer + Subagent worker view (Claude-Code-style agent bar).
 *
 * Layout (footer = last layout element):
 *   pi00000862  sand. 1.8%/524k 🇸🇪                            GLM-5.2
 *   ⏺ main
 *   ◯ worker  no sand. Ling-3.0 Fla  12.3%/256k
 *   ◯ scout   sand.   Haiku-4.5     5.0%/200k
 *
 * - Statusline (row 0): always MAIN's info (model + context) — even while a worker
 *   view is open. The viewed worker is marked by the ⏺/◯ flip in the agent bar, not by
 *   swapping the statusline. `sand.` is prepended ONLY when main's provider is sandboxed.
 * - Agent bar (below statusline): shown while subagents are running, and also while a
 *   worker view is open so the viewed row stays listed even after it ends — a `main` line,
 *   then one row per running/viewed subagent with aligned columns (name · sand. · model · ctx).
 *   ⏺ = the session you're currently viewing; ◯ = the others.
 *
 * Interaction:
 *   - Click a subagent row (or /worker [n]) → open its live stream view. Clicking the
 *     viewed worker's row again toggles its provider-detail expansion (same as the view's
 *     own statusbar row); clicking a different subagent row closes the current view.
 *   - Click `main` (or the statusline) → back to main / pin the main statusline.
 *   - Inside a worker view: click `main` or ← back / q / Esc / Ctrl+C → return to main.
 *   - Click the worker view's statusbar row (or the footer's `⏺ worker` row) → expand the provider detail:
 *       🇸🇪 Server: Sweden, France, Germany — Stockholm, Paris, Frankfurt
 *       🇸🇪 Incorporation: Sweden
 *       🇺🇸 Majority owner: USA — [investors]   (only when ≠ incorporation)
 *       EU/sovereign: yes
 *
 * For providers not in the curated registry, an anonymous public-web fetch fills in
 * fast, then a free sandboxed model (mimo agent) researches and overwrites it.
 * Curated entries are re-verified quarterly by the same sandboxed agent (provider-research.json).
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdtempSync, rmdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import type { NestNode } from "./subagent/index.ts";
import { stepOf, titleOf } from "./subagent/nest_util.ts";
import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { Markdown, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { linkedPath } from "./subagent/short_path.ts";

type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };

interface TierTarget { provider: string; model: string }
interface Tier { provider: string; model: string | null; active: boolean; fallback?: TierTarget; nonConfidential?: TierTarget }

const TIERS_FILE = join(homedir(), ".pi", "agent", "tiers.json");
const RESEARCH_FILE = join(homedir(), ".pi", "agent", "extensions", "provider-research.json");
const SANDBOX_PROVIDERS = new Set(["nvidia", "openrouter"]);
const QUARTER_MS = 90 * 24 * 60 * 60 * 1000;

interface ProviderInfo {
	company: string;
	incorporationCountry: string;
	incorporationFlag: string;
	majorityOwnerCountry?: string; // when different from incorporation
	majorityOwnerFlag?: string;
	majorityOwnerNote?: string;
	serverCountry: string;
	serverFlag: string;
	serverExact: string;
	eu: boolean;
}
const PROVIDERS: Record<string, ProviderInfo> = {
	evroc: { company: "evroc AB", incorporationCountry: "Sweden", incorporationFlag: "🇸🇪", serverCountry: "Sweden, France, Germany", serverFlag: "🇸🇪🇫🇷🇩🇪", serverExact: "Stockholm (Arlandastad), Paris, Frankfurt", eu: true },
	berget: { company: "Berget AI", incorporationCountry: "Sweden", incorporationFlag: "🇸🇪", serverCountry: "Sweden", serverFlag: "🇸🇪", serverExact: "Stockholm (own hardware, sthlm-1/2)", eu: true },
	greenpt: { company: "GreenPT BV", incorporationCountry: "Netherlands", incorporationFlag: "🇳🇱", serverCountry: "France, Finland", serverFlag: "🇫🇷🇫🇮", serverExact: "Scaleway Paris; Verda Helsinki", eu: true },
	nvidia: { company: "NVIDIA Corporation", incorporationCountry: "USA", incorporationFlag: "🇺🇸", serverCountry: "Global (US-default)", serverFlag: "🇺🇸", serverExact: "Global build endpoints", eu: false },
	openrouter: { company: "OpenRouter Inc. (aggregator)", incorporationCountry: "USA", incorporationFlag: "🇺🇸", serverCountry: "Varies (often US)", serverFlag: "🇺🇸", serverExact: "Varies by upstream provider", eu: false },
	"claude-bridge": { company: "Anthropic PBC (via pi-claude-bridge)", incorporationCountry: "USA", incorporationFlag: "🇺🇸", serverCountry: "USA", serverFlag: "🇺🇸", serverExact: "Anthropic infrastructure", eu: false },
	"kimi-coding": { company: "Moonshot AI (subscription)", incorporationCountry: "China", incorporationFlag: "🇨🇳", serverCountry: "China / global", serverFlag: "🇨🇳", serverExact: "China / global", eu: false },
	infomaniak: { company: "Infomaniak (foundation-owned)", incorporationCountry: "Switzerland", incorporationFlag: "🇨🇭", serverCountry: "Switzerland", serverFlag: "🇨🇭", serverExact: "Switzerland", eu: false },
};

interface ResearchedProvider { researching: boolean; company?: string; raw?: string; verifiedAt?: number }
const researchedProviders = new Map<string, ResearchedProvider>();
let researchRenderHook: (() => void) | null = null;

function stripHtml(html: string): string {
	return html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

function loadResearchCache(): void {
	try {
		const raw = JSON.parse(readFileSync(RESEARCH_FILE, "utf8")) as Record<string, ResearchedProvider>;
		for (const [k, v] of Object.entries(raw)) if (v && typeof v === "object") researchedProviders.set(k, { ...v, researching: false });
	} catch { /* no cache yet */ }
}

function saveResearchCache(): void {
	try {
		const out: Record<string, ResearchedProvider> = {};
		for (const [k, v] of researchedProviders) if (!v.researching) out[k] = v;
		writeFileSync(RESEARCH_FILE, JSON.stringify(out, null, 2));
	} catch { /* ignore write errors */ }
}

async function ddgResearch(name: string): Promise<{ company: string; raw: string } | null> {
	const q = encodeURIComponent(`${name} AI inference provider company headquarters owner data center region`);
	const res = await fetch(`https://html.duckduckgo.com/html/?q=${q}`, { signal: AbortSignal.timeout(20000), headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", accept: "text/html,*/*" }, redirect: "follow" });
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const html = await res.text();
	const titles: string[] = [];
	let m: RegExpExecArray | null;
	const reT = /<a[^>]*class="result__a"[^>]*>([\s\S]*?)<\/a>/g;
	while ((m = reT.exec(html)) && titles.length < 3) titles.push(stripHtml(m[1]));
	const snips: string[] = [];
	const reS = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
	while ((m = reS.exec(html)) && snips.length < 3) snips.push(stripHtml(m[1]));
	const raw = [titles, snips].flat().filter(Boolean).slice(0, 4).join(" | ");
	return raw ? { company: titles[0] || snips[0] || "no results", raw } : null;
}

function readAgentModel(name: string): string | undefined {
	try { return readFileSync(join(homedir(), ".pi", "agent", "agents", `${name}.md`), "utf8").match(/^model:\s*(.+)$/m)?.[1].trim() || undefined; } catch { return undefined; }
}

function readAgentConfig(name: string): { model?: string; tools?: string; systemPrompt?: string } {
	try {
		const content = readFileSync(join(homedir(), ".pi", "agent", "agents", `${name}.md`), "utf8");
		const m = content.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
		if (!m) return { model: readAgentModel(name) };
		return { model: m[1].match(/^model:\s*(.+)$/m)?.[1].trim(), tools: m[1].match(/^tools:\s*(.+)$/m)?.[1].trim(), systemPrompt: m[2].trim() || undefined };
	} catch { return {}; }
}

function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	if (script && !script.startsWith("/$bunfs/root/") && existsSync(script)) return { command: process.execPath, args: [script, ...args] };
	const exec = basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(exec)) return { command: process.execPath, args };
	return { command: "pi", args };
}

async function researchViaFreeModel(providerName: string): Promise<string | null> {
	const cfg = readAgentConfig("mimo");
	const model = cfg.model || readAgentModel("worker");
	if (!model) return null;
	const args = ["--mode", "json", "-p", "--no-session", "--model", model];
	let tmpDir: string | null = null;
	let tmpFile: string | null = null;
	if (cfg.tools) args.push("--tools", cfg.tools);
	if (cfg.systemPrompt) { tmpDir = mkdtempSync(join(tmpdir(), "pi-research-")); tmpFile = join(tmpDir, "sys.md"); writeFileSync(tmpFile, cfg.systemPrompt, { mode: 0o600 }); args.push("--append-system-prompt", tmpFile); }
	args.push(`Task (mode: research): Identify the company that operates the "${providerName}" AI inference provider/API. Give: company name, incorporation country, majority-owner country (if different from incorporation), and server/data-center countries/locations. Use public_search/public_fetch. Reply in exactly 4 lines: COMPANY: <name> | INC: <country> | OWNER: <country or =inc> | SERVERS: <locations>`);
	try {
		return await new Promise<string | null>((resolve) => {
			const inv = piInvocation(args);
			const proc = spawn(inv.command, inv.args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
			let buf = "";
			let last = "";
			const timer = setTimeout(() => { try { proc.kill("SIGTERM"); } catch { /* noop */ } resolve(last || null); }, 45000);
			proc.stdout.on("data", (d) => {
				buf += d.toString();
				const lines = buf.split("\n");
				buf = lines.pop() || "";
				for (const line of lines) {
					if (!line.trim()) continue;
					try {
						const ev = JSON.parse(line);
						if (ev.type === "message_end" && ev.message?.role === "assistant") for (const p of ev.message.content ?? []) if (p.type === "text" && p.text) last += p.text;
					} catch { /* not JSON */ }
				}
			});
			proc.on("close", () => { clearTimeout(timer); resolve(last || null); });
			proc.on("error", () => { clearTimeout(timer); resolve(null); });
		});
	} finally {
		if (tmpFile) try { unlinkSync(tmpFile); } catch { /* noop */ }
		if (tmpDir) try { rmdirSync(tmpDir); } catch { /* noop */ }
	}
}

async function researchProvider(name: string, quarterly = false): Promise<void> {
	const existing = researchedProviders.get(name);
	if (existing && existing.researching) return;
	if (!quarterly && existing && existing.company) return; // already have a result
	researchedProviders.set(name, { researching: true, ...(existing ?? {}) });
	try {
		const d = await ddgResearch(name);
		if (d) researchedProviders.set(name, { researching: true, company: d.company, raw: d.raw });
		researchRenderHook?.();
	} catch { /* DDG failed; try model */ }
	try {
		const text = await researchViaFreeModel(name);
		if (text && text.trim()) researchedProviders.set(name, { researching: false, company: text.trim(), raw: text.trim(), verifiedAt: Date.now() });
		researchRenderHook?.();
	} catch { /* model failed */ }
	const cur = researchedProviders.get(name);
	if (cur && cur.researching) { cur.researching = false; researchRenderHook?.(); }
	saveResearchCache();
}

function sanitize(text: string): string { return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim(); }
// formatTokens: as in pi examples/extensions/subagent (MIT)
function fmtTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}
function fmtCwd(cwd: string, home: string | undefined): string {
	if (!home) return cwd;
	if (cwd === home) return "~";
	if (cwd.startsWith(home + "/")) return "~" + cwd.slice(home.length);
	return cwd;
}

let tiersCache: Record<string, Tier> | null = null;
function getTiers(): Record<string, Tier> {
	if (tiersCache) return tiersCache;
	try {
		const raw = JSON.parse(readFileSync(TIERS_FILE, "utf8")) as Record<string, unknown>;
		const out: Record<string, Tier> = {};
		for (const [k, v] of Object.entries(raw)) { if (k.startsWith("_")) continue; if (v && typeof v === "object") out[k] = v as Tier; }
		tiersCache = out;
		return out;
	} catch { tiersCache = {}; return tiersCache; }
}
function findTier(provider: string | undefined, modelId: string | undefined): string | undefined {
	if (!provider || !modelId) return undefined;
	for (const [key, t] of Object.entries(getTiers())) {
		if (!t.active || !t.model) continue;
		if (t.provider === provider && t.model === modelId) return key;
		if (t.fallback && t.fallback.provider === provider && t.fallback.model === modelId) return key;
		if (t.nonConfidential && t.nonConfidential.provider === provider && t.nonConfidential.model === modelId) return key;
	}
	return undefined;
}

function computeStats(ctx: ExtensionContext): string {
	const acc = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	let chRate: number | undefined;
	const add = (u: Usage | undefined) => { if (!u) return; acc.input += u.input ?? 0; acc.output += u.output ?? 0; acc.cacheRead += u.cacheRead ?? 0; acc.cacheWrite += u.cacheWrite ?? 0; acc.cost += u.cost?.total ?? 0; };
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type === "usage") add((entry as { usage?: Usage }).usage);
		else if (entry.type === "message" && "message" in entry) {
			const msg = entry.message as { role: string; usage?: Usage };
			if (msg.role === "assistant") { add(msg.usage); const u = msg.usage; if (u) { const p = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0); if (p > 0) chRate = ((u.cacheRead ?? 0) / p) * 100; } }
			else if (msg.role === "toolResult") add(msg.usage);
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && "usage" in entry) add((entry as { usage?: Usage }).usage);
	}
	const parts: string[] = [];
	if (acc.input) parts.push(`↑${fmtTokens(acc.input)}`);
	if (acc.output) parts.push(`↓${fmtTokens(acc.output)}`);
	if (acc.cacheRead) parts.push(`R${fmtTokens(acc.cacheRead)}`);
	if (acc.cacheWrite) parts.push(`W${fmtTokens(acc.cacheWrite)}`);
	if ((acc.cacheRead > 0 || acc.cacheWrite > 0) && chRate !== undefined) parts.push(`CH${chRate.toFixed(1)}%`);
	if (acc.cost) parts.push(`$${acc.cost.toFixed(3)}`);
	return parts.join(" ");
}

function contextDisplay(ctx: ExtensionContext, theme: any, withAuto: boolean): string {
	const cu = ctx.getContextUsage();
	const window = cu?.contextWindow ?? ctx.model?.contextWindow ?? 0;
	const pctVal = cu?.percent ?? 0;
	const pct = cu?.percent !== null && cu?.percent !== undefined ? pctVal.toFixed(1) : "?";
	const auto = withAuto ? " (auto)" : "";
	const display = pct === "?" ? `?/${fmtTokens(window)}${auto}` : `${pct}%/${fmtTokens(window)}${auto}`;
	if (pctVal > 90) return theme.fg("error", display);
	if (pctVal > 70) return theme.fg("warning", display);
	return display;
}

function resolveProvider(ctx: ExtensionContext, modelStr: string | undefined): { provider: string; modelId: string } {
	if (!modelStr) return { provider: "unknown", modelId: "starting…" };
	const slash = modelStr.indexOf("/");
	const prefix = slash > 0 ? modelStr.slice(0, slash) : "";
	let knownPrefix = Boolean(prefix) && (prefix in PROVIDERS || SANDBOX_PROVIDERS.has(prefix));
	try {
		const ids = ctx.modelRegistry.getRegisteredProviderIds();
		if (ids.includes(prefix)) knownPrefix = true;
		if (!knownPrefix && prefix) for (const m of ctx.modelRegistry.getAll()) if (m.provider === prefix) { knownPrefix = true; break; }
	} catch { /* registry unavailable */ }
	if (knownPrefix) return { provider: prefix, modelId: modelStr.slice(slash + 1) };
	try {
		const matches = ctx.modelRegistry.getAll().filter((m) => m.id === modelStr);
		if (matches.length > 0) { const mainP = ctx.model?.provider; const pref = matches.find((m) => m.provider === mainP) ?? matches[0]; return { provider: pref.provider, modelId: modelStr }; }
	} catch { /* registry unavailable */ }
	return { provider: "unknown", modelId: modelStr };
}

// "Claude Sonnet 5.5 1M" -> "Sonnet 5.5"; "Anthropic: Claude Fable 5 (batch)" -> "Fable 5".
// Context size already shows in the gauge; trailing (latest)/(batch) and 1M are noise here.
function shortModelName(name: string): string {
	const s = name
		.replace(/^Anthropic:\s*/i, "")
		.replace(/^Claude\s+/i, "")
		.replace(/\s*\([^)]*\)\s*$/, "")
		.replace(/\s+1M$/i, "")
		.trim();
	return s || name;
}

function modelDisplayName(ctx: ExtensionContext, modelStr: string | undefined): string {
	if (!modelStr) return "…";
	const { modelId } = resolveProvider(ctx, modelStr);
	let name = modelId;
	try { const m = ctx.modelRegistry.getAll().find((mm) => mm.id === modelId); if (m?.name) name = m.name; } catch { /* */ }
	return shortModelName(name) || modelId;
}

function mainContextStr(ctx: ExtensionContext, theme: any): string {
	const cu = ctx.getContextUsage();
	const win = cu?.contextWindow ?? ctx.model?.contextWindow ?? 0;
	const pctVal = cu?.percent ?? 0;
	const pct = cu?.percent != null ? pctVal.toFixed(1) : "?";
	const disp = win ? `${pct}%/${fmtTokens(win)}` : "?";
	if (pctVal > 90) return theme.fg("error", disp);
	if (pctVal > 70) return theme.fg("warning", disp);
	return theme.fg("dim", disp);
}

function workerContextStr(row: WorkerRow, ctx: ExtensionContext, theme: any): string {
	const { modelId } = resolveProvider(ctx, row.model);
	let window = 0;
	try { const m = ctx.modelRegistry.getAll().find((mm) => mm.id === modelId); window = m?.contextWindow ?? 0; } catch { /* */ }
	const used = row.promptTokens ?? 0;
	const win = window ? fmtTokens(window) : "?";
	if (!window || !used) return theme.fg("dim", `?/${win}`);
	const pct = (used / window) * 100;
	const disp = `${pct.toFixed(1)}%/${win}`;
	if (pct > 90) return theme.fg("error", disp);
	if (pct > 70) return theme.fg("warning", disp);
	return theme.fg("dim", disp);
}

function ensureResearched(ctx: ExtensionContext, modelStr: string | undefined): void {
	const { provider } = resolveProvider(ctx, modelStr);
	if (provider === "unknown" || PROVIDERS[provider] || researchedProviders.has(provider)) return;
	void researchProvider(provider);
}

/** Quarterly re-verify a curated provider if the cached research is older than 90 days. */
function maybeQuarterlyReview(ctx: ExtensionContext, provider: string): void {
	if (provider === "unknown" || !PROVIDERS[provider]) return;
	const r = researchedProviders.get(provider);
	const age = r?.verifiedAt ? Date.now() - r.verifiedAt : Infinity;
	if (age < QUARTER_MS) return;
	void researchProvider(provider, true);
}

function formatToolCall(name: string, args: Record<string, unknown>, theme: any): string {
	const fg = (c: string, t: string) => theme.fg(c, t);
	const shorten = (p: string): string => linkedPath(p);
	switch (name) {
		case "bash": { const cmd = (args.command as string) || "..."; return fg("muted", "$ ") + fg("toolOutput", cmd.length > 60 ? `${cmd.slice(0, 60)}…` : cmd); }
		case "read": { const p = shorten((args.file_path || args.path || "...") as string); let t = fg("accent", p); const o = args.offset as number | undefined; const l = args.limit as number | undefined; if (o != null || l != null) { const s = o ?? 1; const e = l != null ? s + l - 1 : ""; t += fg("warning", `:${s}${e ? `-${e}` : ""}`); } return fg("muted", "read ") + t; }
		case "write": { const p = shorten((args.file_path || args.path || "...") as string); const n = ((args.content as string) || "").split("\n").length; let t = fg("muted", "write ") + fg("accent", p); if (n > 1) t += fg("dim", ` (${n} lines)`); return t; }
		case "edit": return fg("muted", "edit ") + fg("accent", shorten((args.file_path || args.path || "...") as string));
		case "ls": return fg("muted", "ls ") + fg("accent", shorten((args.path || ".") as string));
		case "find": return fg("muted", "find ") + fg("accent", (args.pattern as string) || "*") + fg("dim", ` in ${shorten((args.path || ".") as string)}`);
		case "grep": return fg("muted", "grep ") + fg("accent", `/${(args.pattern as string) || ""}/`) + fg("dim", ` in ${shorten((args.path || ".") as string)}`);
		default: { const s = JSON.stringify(args); return fg("accent", name) + fg("dim", ` ${s.length > 50 ? `${s.slice(0, 50)}…` : s}`); }
	}
}

interface WorkerRow { nested?: NestNode[]; idx?: number; title?: string; nestOf?: WorkerRow; nestPath?: number[]; toolCallId: string; agent: string; task: string; started: number; tokens?: number; promptTokens?: number; messages?: Message[]; model?: string; ended?: boolean; endedAt?: number; exitCode?: number; stopReason?: string }

/** Nesting tags (`L2/5B`): shown only on a great-grandchild of the main session or deeper (level 3+). x = current limit (`5+2` after two approved extra levels), letter = which first-level subagent the tree belongs to. */
const treeLetterOf = (r: WorkerRow): string => ((globalThis as any).__piTreeLetters as Map<string, string> | undefined)?.get(`${r.toolCallId}:${r.idx ?? 0}`) ?? "";
let tagState = { show: false, limit: 5, letters: false };
function computeTagState(active: WorkerRow[]): void {
	const BASE = 5;
	const depthOf = (ns: NestNode[] | undefined): number => (ns && ns.length ? 1 + Math.max(...ns.map((n) => depthOf(n.nested))) : 0);
	const sizeOf = (ns: NestNode[] | undefined): number => (ns ?? []).reduce((n, x) => n + 1 + sizeOf(x.nested), 0);
	const limitOf = (ns: NestNode[] | undefined): number => (ns ?? []).reduce((m, x) => Math.max(m, x.limit ?? 0, limitOf(x.nested)), 0);
	const limit = Math.max(Number(process.env.PI_SUBAGENT_MAX_DEPTH || BASE), ...active.map((r) => limitOf(r.nested)));
	const maxDepth = 1 + Math.max(0, ...active.map((r) => depthOf(r.nested)));
	const total = active.length + active.reduce((n, r) => n + sizeOf(r.nested), 0);
	tagState = { show: maxDepth > 3 || (active.length >= 2 && total > 4) || limit > BASE, limit, letters: active.length >= 2 };
}
const nestTag = (level: number, r?: WorkerRow): string => {
	if (level < 3) return "";
	return ` L${level}/${tagState.limit}${tagState.letters && r ? treeLetterOf(r) : ""}`;
};
/** Outliner under a subagent bar: `├─`/`└─` per nested subagent (any depth); clicking a connector hides/shows the list it belongs to. */
interface NestEntry { head?: string; rest?: string; text: string; key: string; hidden?: number; connEnd: number; model?: string; ctxStr?: string; path?: number[]; lists?: string[]; col0?: number }   // lists[j]: fold key of the list drawn by the connector column j
const collapsedNests = new Set<string>();
let viewedNestKey = "";   // outliner key of the nested subagent whose log is open: only that node shows a filled ⏺
const rowKey = (r: WorkerRow): string => `${r.toolCallId}|${r.idx ?? 0}|${r.agent}|${r.started}`;   // idx: parallel rows of one call share id, agent and start ms
const nestCount = (ns: NestNode[] | undefined): number => (ns ?? []).reduce((n, x) => n + 1 + nestCount(x.nested), 0);
/** Outliner lines, Tana style: every node with children carries its own ▾/▸ toggle (`├▾`, `└▸`); a collapsed node hides only its own subtree, all other nodes keep their state. */
function nestEntries(nodes: NestNode[] | undefined, key: string, prefix: string, level: number, r: WorkerRow, ctx: ExtensionContext, path: number[] = [], lists: string[] = [key]): NestEntry[] {
	const out: NestEntry[] = [];
	(nodes ?? []).forEach((n, i) => {
		const p = [...path, i], nk = `${key}/${p.join(".")}`, has = n.nested.length > 0, closed = has && collapsedNests.has(nk);
		const last = i === (nodes?.length ?? 0) - 1, conn = (last ? "└" : "├") + (has ? (closed ? "▸" : "▾") : "─"), mark = nk === viewedNestKey ? "⏺" : n.running ? "◯" : n.failed ? "✗" : "✓";
		const more = closed ? `  (+${nestCount(n.nested)})` : "";
		out.push({ head: `${prefix}${conn} ${mark} ${n.agent}`, rest: `${nestTag(level + 1, r).trim()}  ${n.title ?? n.task}: ${n.step ?? ""}${more}`, text: "", key: has ? nk : "", connEnd: prefix.length + 2, model: modelDisplayName(ctx, n.model ?? readAgentModel(n.agent)), ctxStr: nestCtxStr(n, ctx), path: p, lists, col0: prefix.length - 3 * path.length });
		if (!closed) out.push(...nestEntries(n.nested, key, prefix + (last ? "   " : "│  "), level + 1, r, ctx, p, [...lists, nk]));
	});
	return out;
}
/** `%/window` for a nested subagent, via the same formatter the first-level bars use. */
const nestCtxStr = (n: NestNode, ctx: ExtensionContext): string => workerContextStr({ promptTokens: n.tokens, model: n.model ?? readAgentModel(n.agent) } as WorkerRow, ctx, { fg: (_c: string, t: string) => t });
/** Readable view rows for nested subagents: one stable WorkerRow per outliner node, re-synced from the live tree on every update. */
const nestRows = new Map<string, WorkerRow>();
function nodeAt(root: WorkerRow, path: number[]): NestNode | undefined {
	let list = root.nested, node: NestNode | undefined;
	for (const i of path) { node = list?.[i]; list = node?.nested; }
	return node;
}
function syncNestRow(row: WorkerRow): void {
	const node = row.nestOf && row.nestPath ? nodeAt(row.nestOf, row.nestPath) : undefined;
	if (!node) return;
	row.messages = node.messages as any; row.promptTokens = node.tokens; row.model = node.model ?? row.model; row.ended = !node.running; row.exitCode = node.failed ? 1 : 0; row.title = node.title; row.nested = node.nested;
}
function nestRowFor(root: WorkerRow, path: number[]): WorkerRow | undefined {
	const node = nodeAt(root, path);
	if (!node) return undefined;
	const key = `${rowKey(root)}/${path.join(".")}`;
	let row = nestRows.get(key);
	if (!row) { row = { toolCallId: key, agent: node.agent, task: node.title ?? node.task, started: root.started, nestOf: root, nestPath: path } as WorkerRow; nestRows.set(key, row); }
	syncNestRow(row);
	return row;
}
const nestLines = (r: WorkerRow, ctx: ExtensionContext, last = true): NestEntry[] => {   // names pad to one width, so every Ln/x tag stands in the same column
	const base = last ? "        " : "  │     ";   // the first-level connector `├─`/`└─` sits at column 2; its `│` runs on while later siblings follow
	if (collapsedNests.has(rowKey(r)) && (r.nested?.length ?? 0) > 0) return [{ text: `${base}▸ ${nestCount(r.nested)} nested`, key: rowKey(r), hidden: nestCount(r.nested), connEnd: base.length + 2 }];
	const list = nestEntries(r.nested, rowKey(r), base, Number(process.env.PI_SUBAGENT_DEPTH || 0) + 1, r, ctx);
	const w = Math.max(0, ...list.map((e) => visibleWidth(e.head ?? "")));
	for (const e of list) if (e.head !== undefined) e.text = e.head + " ".repeat(w - visibleWidth(e.head) + 1) + (e.rest ?? "");
	return list;
};

/** "context, sub: step" for a bar; the step follows the agent's latest tool call. */
const rowInfo = (r: WorkerRow): string => `${r.title ?? ""}${r.title ? ": " : ""}${stepOf(r.messages, !r.ended, (r.exitCode ?? 0) > 0)}`;
function wrapText(t: string, w: number): string[] { const out: string[] = []; let line = ""; for (const word of t.split(" ")) { if ((line + " " + word).trim().length > w && line) { out.push(line); line = word; } else line = (line + " " + word).trim(); } if (line) out.push(line); return out; }
function renderStream(row: WorkerRow, theme: any, width: number): string[] {
	if (!row.messages || row.messages.length === 0) return [theme.fg("muted", "(waiting for first token…)")];
	const md = getMarkdownTheme();
	const M = "  ", inner = Math.max(20, width - M.length * 2);   // side margins; thinking is hidden; a blank line separates every step
	const out: string[] = [];
	const gap = (): void => { if (out.length && out[out.length - 1] !== "") out.push(""); };
	for (const msg of row.messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content ?? []) {
				if (part.type === "text" && part.text && part.text.trim()) { gap(); out.push(...new Markdown(part.text, 0, 0, md).render(inner).map((l) => M + l)); }
				else if (part.type === "toolCall") { gap(); out.push(M + truncateToWidth(theme.fg("accent", "→ ") + formatToolCall(part.name, (part.arguments ?? {}) as Record<string, unknown>, theme), inner, "…")); }
			}
		} else if (msg.role === "toolResult") {   // keep the output's own lines; long output shows its line count and only the tail
			const lines = (msg.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n").split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
			const col = msg.isError ? "error" : "dim", keep = msg.isError ? 5 : 3, tail = lines.slice(-keep);
			const head = (msg.isError ? theme.fg("error", "✗") : theme.fg("success", "✓")) + theme.fg("muted", lines.length === 0 ? " (no output)" : lines.length > keep ? ` ${lines.length} lines, last ${keep}:` : "");
			if (lines.length === 1) { out.push(M + "  " + head + " " + theme.fg(col, truncateToWidth(lines[0], Math.max(10, inner - 6), "…"))); continue; }
			out.push(M + "  " + head);
			for (const l of tail) out.push(M + "  " + theme.fg("muted", "│ ") + theme.fg(col, truncateToWidth(l, Math.max(10, inner - 6), "…")));
		}
	}
	return out;
}

const NAME_W = 10;
const SAND_W = 9;
const MODEL_W = 16;
const ALIGNED_NAME_W = 18;
let alignNameW = 0, alignCtxW = 0, alignModelW = 0;   // shared column widths, set per render: the longest name / `%` / model so every row lines up
/** Footer layout: `% model` flush right on the statusline and on every subagent row (true); false = the older columns. Edit, then /reload. */
const footerAligned = true;
const agentRowTextW = (): number => 7 + (footerAligned ? alignNameW + 2 + 8 : NAME_W + MODEL_W + SAND_W);   // `  ⏺ ` + name · model · sand. columns; clicks right of this are the row's empty space

let rowNameW = 0;   // widest agent name among the bars: names pad to it, so the Ln/x tags stand in one column
const rowName = (r: WorkerRow): string => padFit(truncName(r.agent), Math.max(rowNameW, visibleWidth(truncName(r.agent)))) + nestTag(Number(process.env.PI_SUBAGENT_DEPTH || 0) + 1, r);
function padFit(s: string, w: number): string { const vw = visibleWidth(s); return vw > w ? truncateToWidth(s, w, "") : s + " ".repeat(w - vw); }
function padLeft(s: string, w: number): string { return " ".repeat(Math.max(0, w - visibleWidth(s))) + s; }
function truncName(name: string): string { const w = footerAligned ? ALIGNED_NAME_W : NAME_W; return name.length > w ? `${name.slice(0, w - 1)}…` : name; }

function agentRow(theme: any, ind: "⏺" | "◯", name: string, sand: "sand." | "no sand." | undefined, model: string, ctxStr: string, width: number, extra = "", conn = ""): string {
	const indS = ind === "⏺" ? theme.fg("accent", "⏺") : theme.fg("muted", "◯");
	if (footerAligned) {   // name · sand. on the left, `% model` flush right (matches the statusline)
		const left = `  ${conn ? theme.fg("muted", conn) + " " : ""}${indS} ${padFit(theme.fg("accent", name), alignNameW)}${sand === "sand." ? "  " + theme.fg("warning", "sand.") : ""}${extra ? "  " + theme.fg("dim", extra) : ""}`;   // "no sand." is not shown (design decision)
		const right = `${padLeft(ctxStr, alignCtxW)}  ${padLeft(theme.fg("muted", model), alignModelW)}`;
		const rw = visibleWidth(right), lw = visibleWidth(left);
		if (lw + 1 + rw <= width) return left + " ".repeat(width - lw - rw) + right;
		return truncateToWidth(left, Math.max(0, width - rw - 1), "…") + " " + right;
	}
	const nameS = padFit(theme.fg("accent", name), NAME_W);
	const sandS = sand === "sand." ? padFit(theme.fg("warning", "sand."), SAND_W) : " ".repeat(SAND_W);   // "no sand." is not shown; the column stays for alignment
	const modelS = padFit(theme.fg("muted", model), MODEL_W);
	const left = `  ${indS} ${nameS}${modelS}${sandS}`;   // model first, then sand./no sand.
	const lw = visibleWidth(left);
	const rw = visibleWidth(ctxStr);
	if (lw + 1 + rw <= width) return left + " ".repeat(width - lw - rw) + ctxStr;
	return truncateToWidth(`${left} ${ctxStr}`, width, "…");
}

function providerDetailLines(theme: any, ctx: ExtensionContext, model: string | undefined, width: number): string[] {
	const { provider } = resolveProvider(ctx, model);
	const kv = (k: string, v: string): string => theme.fg("muted", `${k} `) + theme.fg("dim", v);
	const collapse = theme.fg("dim", "    (click to collapse)");
	const info = PROVIDERS[provider];
	if (info) {
		const lines = [
			`${info.serverFlag} ` + kv("Server:", `${info.serverCountry} — ${info.serverExact}`),
			`${info.incorporationFlag} ` + kv("Incorporation:", info.incorporationCountry),
		];
		if (info.majorityOwnerCountry && info.majorityOwnerCountry !== info.incorporationCountry)
			lines.push(`${info.majorityOwnerFlag ?? info.incorporationFlag} ` + kv("Majority owner:", `${info.majorityOwnerCountry}${info.majorityOwnerNote ? ` — ${info.majorityOwnerNote}` : ""}`));
		lines.push(kv("EU/sovereign:", info.eu ? "yes" : "no") + collapse);
		return lines;
	}
	ensureResearched(ctx, model);
	const r = researchedProviders.get(provider);
	const researching = !r || r.researching;
	const wait = researching ? "researching… (free sandboxed model + public web)" : "unknown";
	const lines = [kv("Server:", researching ? "researching…" : "see research below"), kv("Incorporation:", researching ? wait : r?.company ?? "unknown")];
	if (r?.raw) for (const line of r.raw.split("\n").filter(Boolean).slice(0, 3)) lines.push(theme.fg("dim", truncateToWidth(line, width, "…")));
	lines[lines.length - 1] += collapse;
	return lines;
}

/** Inline footer detail: the full model id on top, then the provider facts. */
function rowDetailLines(theme: any, ctx: ExtensionContext, model: string | undefined, width: number): string[] {
	const { provider } = resolveProvider(ctx, model);
	const rawId: string = ctx.sessionManager.getSessionId() ?? "";
	const sid = /^pi\d{6}/.test(rawId) ? rawId : "pi" + rawId.slice(0, 8);   // the session that started this subagent: the same id the "Testing" popup names
	return [theme.fg("muted", "session ") + theme.fg("text", sid), theme.fg("muted", "model ") + theme.fg("text", truncateToWidth(`${provider}/${model}`, Math.max(10, width - 8), "…")), ...providerDetailLines(theme, ctx, model, width)];
}

class WorkerViewComponent implements Component {
	private readonly tui: TUI;
	private readonly theme: any;
	private readonly ctx: ExtensionContext;
	readonly row: WorkerRow;
	private readonly back: () => void;
	private readonly footerLineCount: () => number;
	private closed = false;
	private expanded = false;
	private scrollTop = 0;
	private followingEnd = true;
	private width = 80;

	constructor(tui: TUI, theme: any, row: WorkerRow, ctx: ExtensionContext, back: () => void, footerLineCount: () => number) {
		this.tui = tui; this.theme = theme; this.ctx = ctx; this.row = row; this.back = back; this.footerLineCount = footerLineCount;
		ensureResearched(ctx, row.model);
	}
	invalidate(): void { /* stateless */ }
	dispose(): void { this.closed = true; }
	requestRender(): void { this.tui.requestRender(); }
	close(): void { this.goBack(); }
	toggleExpand(): void { this.expanded = !this.expanded; this.tui.requestRender(); }
	private goBack(): void { if (this.closed) return; this.closed = true; this.back(); }

	private sandTag(): "sand." | "no sand." { const { provider } = resolveProvider(this.ctx, this.row.model); return SANDBOX_PROVIDERS.has(provider) ? "sand." : "no sand."; }

	private statusbarRow(width: number): string {
		return agentRow(this.theme, "⏺", rowName(this.row), this.sandTag(), modelDisplayName(this.ctx, this.row.model), workerContextStr(this.row, this.ctx, this.theme), width, rowInfo(this.row));
	}

	private detailLines(width: number): string[] { return providerDetailLines(this.theme, this.ctx, this.row.model, width); }

	private bottomHeight(): number { return 1 + (this.expanded ? this.detailLines(this.width).length : 0); }
	private streamHeight(): number {
		// Reserve the footer's line count so the worker view's intrinsic height shrinks by
		// exactly that much. The dock's shrink deficit is then absorbed by the status + editor
		// (which precede the footer as shrink candidates), and the footer keeps all its lines —
		// otherwise the `⏺ worker` row is truncated by the layout's shrink pass.
		return Math.max(0, this.tui.terminal.rows - 1 - 1 - this.bottomHeight() - this.footerLineCount());
	}

	render(width: number): string[] {
		if (this.row.nestOf) syncNestRow(this.row);   // a nested subagent's view follows the live tree
		this.width = width;
		const stream = renderStream(this.row, this.theme, width);
		const streamH = this.streamHeight();
		const maxScroll = Math.max(0, stream.length - Math.max(1, streamH));
		if (this.followingEnd) this.scrollTop = maxScroll;
		else this.scrollTop = Math.max(0, Math.min(this.scrollTop, maxScroll));
		const slice = stream.slice(this.scrollTop, this.scrollTop + streamH);
		while (slice.length < streamH) slice.push("");
		const lines: string[] = [this.headerLine(width), ...slice];
		lines.push(this.theme.fg("dim", "─".repeat(width)));
		lines.push(this.statusbarRow(width));
		if (this.expanded) lines.push(...this.detailLines(width));
		const total = this.tui.terminal.rows;
		return lines.length > total ? lines.slice(0, total) : lines;
	}

	private headerLine(width: number): string {
		const back = this.theme.fg("accent", "← back");
		const hint = this.theme.fg("dim", " (q/Esc to exit · click main to return)");
		const status = this.row.ended ? (this.row.exitCode === 0 ? this.theme.fg("success", "✓ done") : this.theme.fg("error", "✗ failed")) : this.theme.fg("warning", "running");
		const label = this.theme.fg("muted", "◯ ") + this.theme.fg("accent", this.row.agent) + "  " + this.theme.fg("dim", truncateToWidth(this.row.task, Math.max(10, width - 48), "…"));
		const left = `${back}${hint}  ${label}`;
		const lw = visibleWidth(left);
		const rw = visibleWidth(status);
		if (lw + 2 + rw <= width) return left + " ".repeat(width - lw - rw) + status;
		return truncateToWidth(`${left}  ${status}`, width, "…");
	}

	handleInput(data: string): void {
		if (data === "q" || data === "Q" || data === "\x1b" || data === "\x03") { this.goBack(); return; }
		if (data === "e" || data === "E") { this.expanded = !this.expanded; this.tui.requestRender(); return; }
		const streamH = this.streamHeight();
		const stream = renderStream(this.row, this.theme, this.width);
		const maxScroll = Math.max(0, stream.length - Math.max(1, streamH));
		const move = (d: number): void => { this.followingEnd = false; this.scrollTop = Math.max(0, Math.min(this.scrollTop + d, maxScroll)); if (this.scrollTop >= maxScroll) this.followingEnd = true; this.tui.requestRender(); };
		if (data === "k" || data === "\x1b[A") move(-1);
		else if (data === "j" || data === "\x1b[B") move(1);
		else if (data === "\x1b[5~" || data === "u") move(-streamH);
		else if (data === "\x1b[6~" || data === " " || data === "d") move(streamH);
		else if (data === "g") { this.followingEnd = false; this.scrollTop = 0; this.tui.requestRender(); }
		else if (data === "G") { this.followingEnd = true; this.tui.requestRender(); }
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.wheelDelta != null && event.wheelDelta !== 0) {
			const streamH = this.streamHeight();
			const stream = renderStream(this.row, this.theme, this.width);
			const maxScroll = Math.max(0, stream.length - Math.max(1, streamH));
			this.followingEnd = false;
			this.scrollTop = Math.max(0, Math.min(this.scrollTop + event.wheelDelta, maxScroll));
			if (this.scrollTop >= maxScroll) this.followingEnd = true;
			return { handled: true, render: true };
		}
		if (event.type === "click") {
			// event.y is component-relative (0 = our header). Our height is the terminal minus
			// the footer's reserved lines, so the statusbar sits at (height - detailH - 1) — not
			// (terminal.rows - detailH - 1), which would point into the footer after the
			// footer-reservation change and miss the real statusbar.
			const total = this.tui.terminal.rows - this.footerLineCount();
			const detailH = this.expanded ? this.detailLines(this.width).length : 0;
			const statusbarY = total - detailH - 1;
			if (event.y === 0) { this.goBack(); return { handled: true, render: true }; }
			if (event.y === statusbarY) { this.expanded = !this.expanded; this.tui.requestRender(); return { handled: true, render: true }; }
			if (this.expanded && event.y > statusbarY) { this.expanded = false; this.tui.requestRender(); return { handled: true, render: true }; }
		}
		return undefined;
	}
}


// ---- info panels: click the model name (model facts) or the context percentage (prompt-cache analysis) in the statusline ----
interface UsageSummary { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; turns: number; last?: Usage & { at?: number } }
function usageSummary(ctx: ExtensionContext): UsageSummary {
	const acc: UsageSummary = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
	const add = (u: Usage | undefined) => { if (!u) return; acc.input += u.input ?? 0; acc.output += u.output ?? 0; acc.cacheRead += u.cacheRead ?? 0; acc.cacheWrite += u.cacheWrite ?? 0; acc.cost += u.cost?.total ?? 0; };
	for (const entry of ctx.sessionManager.getEntries()) {
		const e = entry as { type: string; timestamp?: string | number; message?: { role: string; usage?: Usage; timestamp?: number }; usage?: Usage };
		if (e.type === "usage") add(e.usage);
		else if (e.type === "message" && e.message) {
			if (e.message.role === "assistant") {
				add(e.message.usage);
				if (e.message.usage) { acc.turns++; const at = typeof e.message.timestamp === "number" ? e.message.timestamp : e.timestamp ? new Date(e.timestamp).getTime() : undefined; acc.last = { ...e.message.usage, at }; }
			} else if (e.message.role === "toolResult") add(e.message.usage);
		}
	}
	return acc;
}
const money = (n: number | undefined) => (n === undefined ? "?" : `$${n < 1 ? n.toFixed(3) : n.toFixed(2)}`);
const ago = (ms: number) => { const s = Math.round(ms / 1000); return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`; };

// ---- remaining tokens: Anthropic windows (5h / weekly / Fable weekly, via a usage script, env PI_USAGE_SCRIPT / PI_USAGE_FILE) or the provider's balance ----
const ANTHROPIC_USAGE = process.env.PI_USAGE_FILE ?? join(homedir(), ".pi/usage/anthropic_usage.json");
function refreshAnthropicUsage(): Promise<void> {
	return new Promise((resolve) => {
		const cp = spawn("python3", ["-I", process.env.PI_USAGE_SCRIPT ?? join(homedir(), ".pi/scripts/anthropic_usage.py"), "--max-age", "60"], { stdio: "ignore" });
		const t = setTimeout(() => { cp.kill(); resolve(); }, 9000);
		cp.on("error", () => { clearTimeout(t); resolve(); });
		cp.on("close", () => { clearTimeout(t); resolve(); });
	});
}
function remainingLines(provider: string): string[] {
	const heat = (used: number, text: string) => `\x1b[38;5;${used < 50 ? 34 : used < 70 ? 220 : used < 90 ? 208 : 196}m${text}\x1b[39m`;   // green <50, yellow <70, orange <90, red
	const reset = (ts: number) => new Date(ts * 1000).toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" });
	if (provider === "claude-bridge" || provider === "anthropic") {
		try {
			const d = JSON.parse(readFileSync(ANTHROPIC_USAGE, "utf8")) as { seen: number; windows: { label: string; used: number; resets_at: number }[] };
			const age = Date.now() / 1000 - d.seen;
			const L = ["used on the Anthropic subscription:"];
			for (const w of d.windows) L.push(`  ${w.label.padEnd(13)} ${heat(w.used, `${String(Math.round(w.used)).padStart(3)}% used`)} · resets ${reset(w.resets_at)}`);
			if (age > 300) L.push(`  ⚠️ numbers ${Math.round(age / 60)} min old (refresh failed)`);
			return L;
		} catch { return ["used on the Anthropic subscription: unknown (usage query failed)"]; }
	}
	try {
		const b = (JSON.parse(readFileSync(process.env.PI_PROVIDER_BALANCES ?? join(homedir(), ".pi/agent/provider-balances.json"), "utf8")) as Record<string, { hasTokens: boolean; balance: number | null; currency: string | null; kind?: string; note?: string; lastChecked?: string }>)[provider];
		if (!b) return ["tokens left: unknown (provider not tracked)"];
		if (b.balance != null) return [`tokens left: ${b.balance.toFixed(2)} ${b.currency ?? ""}${b.hasTokens ? "" : " — EMPTY"} (checked ${b.lastChecked ?? "?"})`];
		if (b.kind === "local" || b.kind === "free") return [`tokens left: no limit (${b.kind})`];
		return [`tokens left: ${b.hasTokens ? "yes" : "NO — empty"}${b.note ? ` (${b.note})` : ""} · checked ${b.lastChecked ?? "?"}`];
	} catch { return ["tokens left: unknown"]; }
}

function modelPanelLines(ctx: ExtensionContext): string[] {
	const m = ctx.model as undefined | { id: string; name?: string; provider: string; api?: string; reasoning?: boolean; input?: string[]; contextWindow?: number; maxTokens?: number; cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } };
	if (!m) return ["no model selected"];
	const info = PROVIDERS[m.provider], researched = researchedProviders.get(m.provider);
	const tier = findTier(m.provider, m.id);
	const u = usageSummary(ctx), c = m.cost ?? {};
	const L: string[] = [];
	L.push(`${m.name ?? m.id}  (${m.provider}/${m.id})`);
	L.push(`tier ${tier ?? "—"} · ${ctx.thinkingLevel ? `thinking ${ctx.thinkingLevel}` : m.reasoning ? "reasoning model" : "no reasoning"} · input ${(m.input ?? ["text"]).join("+")}${m.api ? ` · api ${m.api}` : ""}`);
	L.push(`context ${fmtTokens(m.contextWindow ?? 0)} · max output ${fmtTokens(m.maxTokens ?? 0)}`);
	L.push(`price per 1M tokens: in ${money(c.input)} · out ${money(c.output)} · cache read ${money(c.cacheRead)} · cache write ${money(c.cacheWrite)}`);
	L.push("");
	if (info) {
		L.push(`${info.incorporationFlag} ${info.company} — incorporated ${info.incorporationCountry}${info.majorityOwnerCountry ? `, majority owner ${info.majorityOwnerCountry}` : ""}`);
		L.push(`${info.serverFlag} servers: ${info.serverCountry} (${info.serverExact}) · EU/sovereign: ${info.eu ? "yes" : "no"}`);
	} else if (researched?.company) L.push(`provider (researched): ${researched.company}`);
	else L.push(`provider ${m.provider}: not in the curated registry`);
	if (SANDBOX_PROVIDERS.has(m.provider)) L.push("sandboxed provider: use for public data only");
	L.push("");
	L.push(...remainingLines(m.provider));
	L.push("");
	L.push(`this session: ${u.turns} model turns · ↑${fmtTokens(u.input)} ↓${fmtTokens(u.output)} · cache R${fmtTokens(u.cacheRead)} W${fmtTokens(u.cacheWrite)} · ${money(u.cost)}`);
	L.push("click the context % for the cache analysis · /models switches the model");
	return L;
}

function cachePanelLines(ctx: ExtensionContext): string[] {
	const m = ctx.model as undefined | { provider: string; id: string; cost?: { input?: number; cacheRead?: number; cacheWrite?: number } };
	const u = usageSummary(ctx), cu = ctx.getContextUsage();
	const L: string[] = [];
	const total = u.input + u.cacheRead + u.cacheWrite;
	L.push(`context now: ${cu?.percent != null ? cu.percent.toFixed(1) + "%" : "?"} of ${fmtTokens(cu?.contextWindow ?? ctx.model?.contextWindow ?? 0)} tokens${cu?.tokens != null ? ` (${fmtTokens(cu.tokens)} used)` : ""}`);
	const cr = m?.cost?.cacheRead, ci = m?.cost?.input;
	L.push(m?.cost && (cr || m.cost.cacheWrite) ? `caching: priced — a cache read costs ${cr !== undefined && ci ? Math.round((cr / ci) * 100) + "% of a fresh input token" : "less than a fresh input token"}` : "caching: no cache prices known for this model (the provider may still cache silently)");
	L.push("");
	if (!u.last) { L.push("no model answer in this session yet: nothing cached so far"); }
	else {
		const l = u.last, p = (l.input ?? 0) + (l.cacheRead ?? 0) + (l.cacheWrite ?? 0), hit = p ? Math.round(((l.cacheRead ?? 0) / p) * 100) : 0;
		L.push(`last request: ${fmtTokens(p)} prompt tokens = ${fmtTokens(l.cacheRead ?? 0)} read from cache · ${fmtTokens(l.cacheWrite ?? 0)} written to cache · ${fmtTokens(l.input ?? 0)} fresh`);
		L.push(`cache hit ${hit}% · ${(l.cacheWrite ?? 0) > 0 ? "the prompt was KEPT in cache for the next turn" : (l.cacheRead ?? 0) > 0 ? "served from cache, nothing new stored" : "cold: nothing read, nothing stored (first request, other model, or cache expired)"}`);
		if (l.at) { const age = Date.now() - l.at, ttl = 5 * 60_000; L.push(`last answer ${ago(age)} ago · ${m?.provider === "claude-bridge" || /anthropic|claude/i.test(m?.provider ?? "") ? (age < ttl ? `cache (5 min TTL) still warm for ~${ago(ttl - age)}` : "5 min TTL passed: the next prompt re-reads the whole context at input price") : "cache lifetime depends on the provider"}`); }
	}
	L.push(`streaming: ${ctx.isIdle() ? "idle — no response in flight" : "a response is streaming now; its cache numbers land when it finishes"}`);
	let warm = "streaming"; try { warm = String((JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "settings.json"), "utf8")) as { cacheWarming?: string }).cacheWarming ?? "streaming"); } catch { /* pi default */ }
	const warmText: Record<string, string> = { off: "no cache warming", streaming: "the cache is kept warm while a response streams", idle: "the cache is kept warm while streaming AND between agent runs (each refresh costs money)" };
	L.push(`cache warming (pi setting "${warm}"): ${warmText[warm] ?? "see pi settings"}`);
	L.push("");
	L.push(`whole session: ${fmtTokens(total)} prompt tokens in ${u.turns} turns · cache R${fmtTokens(u.cacheRead)} W${fmtTokens(u.cacheWrite)} fresh ${fmtTokens(u.input)} · hit ${total ? Math.round((u.cacheRead / total) * 100) : 0}%`);
	if (cr !== undefined && ci && u.cacheRead) L.push(`saved by reads ≈ ${money((u.cacheRead / 1e6) * (ci - cr))} (vs fresh input price) · spent ${money(u.cost)}`);
	return L;
}

/** Small read-only overlay: lines in a box, Esc / Enter / q / click closes. */
class InfoPanel implements Component {
	constructor(private title: string, private lines: string[], private theme: any, private done: () => void) {}
	invalidate(): void {}
	render(width: number): string[] {
		const th = this.theme, inner = Math.max(1, width - 2), bar = th.fg("border", "│");
		const t = truncateToWidth(` ${this.title} `, inner), tw = visibleWidth(t);
		const a = "─".repeat(Math.floor((inner - tw) / 2)), b = "─".repeat(Math.max(0, inner - tw - a.length));
		const out = [th.fg("border", `╭${a}`) + th.fg("accent", t) + th.fg("border", `${b}╮`)];
		for (const l of this.lines) for (const part of wrapLine(l, inner - 2)) out.push(bar + " " + truncateToWidth(part, inner - 1, "…", true) + bar);
		out.push(th.fg("border", `╰${"─".repeat(inner)}╯`), th.fg("muted", " esc / click closes"));
		return out;
	}
	handleInput(data: string): void { if (data === "\x1b" || data === "\r" || data === "\n" || data === "q" || data === "Q" || data === "\x03") this.done(); }
	handleMouse(e: TuiMouseEvent): TuiMouseEventResult | undefined { if (e.type === "click") { this.done(); return { handled: true }; } return undefined; }
}
function wrapLine(text: string, width: number): string[] {
	if (visibleWidth(text) <= width) return [text];
	const words = text.split(" "), out: string[] = []; let cur = "";
	for (const w of words) { if (cur && visibleWidth(cur + " " + w) > width) { out.push(cur); cur = "  " + w; } else cur = cur ? cur + " " + w : w; }
	if (cur) out.push(cur);
	return out;
}

export default function (pi: ExtensionAPI) {
	let enabled = false;
	let extCtx: ExtensionContext | undefined;
	let pinned = false;
	let agentsCollapsed = false;   // all subagent rows folded under `main`; default expanded
	let tuiRef: { requestRender: () => void } | null = null;
	let renderWidth = 0;
	let inputListenerRegistered = false;
	let rows: WorkerRow[] = [];
	let ticker: ReturnType<typeof setInterval> | null = null;
	const subagentTools = new Set(["subagent"]);
	let activeWorkerView: WorkerViewComponent | null = null;
	let viewedRow: WorkerRow | null = null;
	const expandedRows = new Set<WorkerRow>();   // rows whose provider detail is open inline (click the empty space right of the row)
	let prioShown = false;   // the focus extension tells whether the priority line is visible: the white dot left of the pi-uuid toggles it
	let nextModel: string | undefined;   // handover writer running: the model the NEW session will start on (right edge shows it instead of the writer's)
	pi.events.on("handover:next-model", (d: any) => { nextModel = d?.name || undefined; tuiRef?.requestRender?.(); });
	pi.events.on("prio:visible", (d: any) => { prioShown = !!d?.visible; tuiRef?.requestRender?.(); });
	let zones: { id: [number, number]; dot: [number, number]; ctx: [number, number]; model: [number, number] } = { id: [0, 0], dot: [0, 0], ctx: [0, 0], model: [0, 0] };   // x-ranges on statusline row 0, set by render
	let panelOpen = false;
	function openPanel(title: string, lines: () => string[]): void {
		const ctx = extCtx;
		if (!ctx || ctx.mode !== "tui" || panelOpen) return;
		panelOpen = true;
		pi.events.emit("overlay:state", { open: true, name: "info-panel" });   // interrupt-hint: Esc belongs to the panel
		const closed = () => { panelOpen = false; pi.events.emit("overlay:state", { open: false, name: "info-panel" }); };
		ctx.ui.custom<void>((_tui, theme, _kb, done) => new InfoPanel(title, lines(), theme, () => done(undefined)), { overlay: true, overlayOptions: { anchor: "bottom-right", width: 78, maxHeight: "70%", margin: { bottom: 3, right: 1 } } })
			.then(closed).catch(closed);
	}

	function requestRender(): void { if (activeWorkerView) activeWorkerView.requestRender(); else tuiRef?.requestRender(); }
	function collapse(): void { if (!pinned) return; pinned = false; requestRender(); }

	let pendingRow: WorkerRow | null = null;   // a click on another subagent while a view is open: close this view, then open that one
	function switchTo(row: WorkerRow): void {
		if (!activeWorkerView) { openWorkerView(row); return; }
		if (row === viewedRow) return;
		pendingRow = row; activeWorkerView.close();
	}
	const toggleFold = (k: string): void => { if (collapsedNests.has(k)) collapsedNests.delete(k); else collapsedNests.add(k); requestRender(); };

	function openWorkerView(row: WorkerRow): void {
		const ctx = extCtx;
		if (activeWorkerView || !ctx || ctx.mode !== "tui") return;
		viewedRow = row; viewedNestKey = row.nestOf ? row.toolCallId : "";
		pi.events.emit("overlay:state", { open: true, name: "worker-view" });
		const footerLineCount = (): number => {   // the footer's real height incl. nested outliner and detail lines, as last drawn
			const drawn = (globalThis as any).__piFooterRows;
			if (typeof drawn === "number" && drawn > 0) return drawn;
			const active = rows.filter((r) => !r.ended || r === viewedRow);
			return 1 + (active.length > 0 ? 1 + active.length : 0);
		};
		ctx.ui.custom<void>((tui, theme, _kb, done) => { const view = new WorkerViewComponent(tui, theme, row, ctx, () => done(undefined), footerLineCount); activeWorkerView = view; return view; })
			.then(() => { activeWorkerView = null; viewedNestKey = ""; if (viewedRow && viewedRow.ended) rows = rows.filter((r) => r !== viewedRow); viewedRow = null; const next = pendingRow; pendingRow = null; if (next) openWorkerView(next); else requestRender(); })
			.catch(() => { activeWorkerView = null; viewedNestKey = ""; viewedRow = null; pendingRow = null; requestRender(); })
			.finally(() => pi.events.emit("overlay:state", { open: false, name: "worker-view" }));
	}

	function apply() {
		const ctx = extCtx;
		if (!ctx || ctx.mode !== "tui") return;
		ctx.ui.setFooter((tui, theme, footerData) => {
			tuiRef = tui;
			const render = (width: number): string[] => {
				renderWidth = width;
				const rawId: string = ctx.sessionManager.getSessionId() ?? "no-session";
				const sessionId = /^pi\d{6}/.test(rawId) ? rawId : "pi" + rawId.slice(0, 8);   // time ids already carry the pi prefix
				shownId = sessionId;

				// Statusline (row 0): always MAIN's info — even while a worker view is open. The
				// viewed worker is indicated by the ⏺/◯ flip in the agent bar below, not by swapping
				// the statusline to the worker's model/context.
				const viewing = !!activeWorkerView && !!viewedRow;
				const activeProvider = ctx.model?.provider;
				const railDot = !!(globalThis as any).__piRailDot;   // the prompt rail (prompt-sidebar-extension) draws the point left of the footer; without the rail it sits inline
				const dot = railDot ? "" : (prioShown ? theme.fg("dim", "·") : theme.fg("text", "·")) + " ";   // white · = priority line hidden (click shows it) · dim = shown (click hides it)
				const sandActive = SANDBOX_PROVIDERS.has(activeProvider ?? "");
				const sandPrefix = sandActive ? theme.fg("warning", "sand. ") + theme.fg("dim", "· ") : "";

				let left: string, ctxMain = "";
				if (pinned) {
					const cwd = fmtCwd(ctx.sessionManager.getCwd(), process.env.HOME || process.env.USERPROFILE);
					const stats = computeStats(ctx);
					const ctxStr = contextDisplay(ctx, theme, true);
					const pre = dot + theme.fg("dim", sessionId) + "  " + sandPrefix + theme.fg("dim", cwd) + (stats ? " " + theme.fg("dim", stats) : "") + " ";
					ctxMain = ctxStr;
					left = footerAligned ? pre.trimEnd() : pre + ctxStr;
					zones.ctx = [visibleWidth(pre), visibleWidth(pre) + visibleWidth(ctxStr)];
				} else {
					const pre = dot + theme.fg("dim", sessionId) + "  " + sandPrefix, ctxStr = contextDisplay(ctx, theme, false);
					ctxMain = ctxStr;
					left = footerAligned ? pre.trimEnd() : pre + ctxStr;
					zones.ctx = [visibleWidth(pre), visibleWidth(pre) + visibleWidth(ctxStr)];
				}
				const dw = visibleWidth(dot); zones.dot = [0, dw]; zones.id = [dw, dw + visibleWidth(sessionId)];

				const ext = footerData.getExtensionStatuses();
				const draftSaved = ext.get("draft") === "saved";
				if (ext.size > 0 && !viewing) {
					const joined = Array.from(ext.entries()).filter(([k]) => k !== "draft").sort(([a], [b]) => a.localeCompare(b)).map(([, t]) => sanitize(t)).join(" ");
					if (joined) left += "  " + theme.fg("dim", joined);
				}
				// Draft-saved chip: shown only in the expanded (pinned) statusline.
				if (pinned && draftSaved && !viewing) left += " " + theme.fg("dim", "|saved|");

				let right: string;
				if (pinned) {
					const provider = ctx.model?.provider;
					const id = ctx.model?.id || "no-model";
					const tier = findTier(provider, id);
					let effort = "";
					if (ctx.model?.reasoning) effort = ` • ${ctx.thinkingLevel || "off"}`;
					const flag = PROVIDERS[provider ?? ""]?.incorporationFlag ? PROVIDERS[provider ?? ""].incorporationFlag + " " : "";
					const body = theme.fg("dim", `(${provider ?? "?"}) ${id}${effort}`);
					right = flag + (tier ? theme.fg("accent", `${tier}:`) + " " + body : body);
				} else {
					right = theme.fg("accent", shortModelName(ctx.model?.name || ctx.model?.id || "no-model"));
				}

				if (nextModel) right = theme.fg("accent", "→ " + shortModelName(nextModel));
				const modelWidth = visibleWidth(right);
				const activeRows = rows.filter((r) => !r.ended || r === viewedRow);
				computeTagState(activeRows);
				for (const nr of nestRows.values()) syncNestRow(nr);
				if (footerAligned) {   // one shared grid: `%` column and model column are as wide as the longest entry, so all `%` stand in one line
					rowNameW = Math.max(0, ...activeRows.map((r) => visibleWidth(truncName(r.agent))));
					alignNameW = Math.max(0, ...activeRows.map((r) => visibleWidth(rowName(r))));
					alignCtxW = Math.max(visibleWidth(ctxMain), ...activeRows.map((r) => visibleWidth(workerContextStr(r, ctx, theme))), ...activeRows.flatMap((r) => nestLines(r, ctx)).map((e) => visibleWidth(e.ctxStr ?? "")));
					alignModelW = Math.max(modelWidth, ...activeRows.map((r) => visibleWidth(modelDisplayName(ctx, r.model))), ...activeRows.flatMap((r) => nestLines(r, ctx)).map((e) => visibleWidth(e.model ?? "")));
					right = `${padLeft(ctxMain, alignCtxW)}  ${padLeft(right, alignModelW)}`;
				}
				const leftWidth = visibleWidth(left);
				const rightWidth = visibleWidth(right);
				const minPadding = 2;
				let line: string;
				if (leftWidth + minPadding + rightWidth <= width) line = left + " ".repeat(width - leftWidth - rightWidth) + right;
				else {
					const avail = width - leftWidth - minPadding;
					if (avail > 0) { const trRight = truncateToWidth(right, avail, ""); line = left + " ".repeat(Math.max(0, width - leftWidth - visibleWidth(trRight))) + trRight; }
					else line = truncateToWidth(left, width, theme.fg("dim", "..."));
				}
				const shownRight = Math.min(rightWidth, Math.max(0, width - leftWidth - minPadding));
				zones.model = [Math.max(0, width - Math.min(modelWidth, shownRight)), width];   // the right-aligned model name
				if (footerAligned) zones.ctx = [Math.max(0, width - shownRight), Math.max(0, width - alignModelW - 2)];   // the % sits just left of it
				const lines = [line];

				// Agent bar: `main` line + detailed subagent rows — shown while subagents run, and also
				// while a worker view is open so the viewed row stays listed even after it ends.
				const active = activeRows;
				// Tree, not a flat list: every first-level subagent hangs from `main` with `├─`/`└─`, nested ones below it. Claude Code shows subagents in one straight line below the prompt; that misleads when they are independent, because the line reads like a chain.
				if (active.length > 0) {
					const runningNested = (ns: NestNode[] | undefined, lvl: number, acc: number[]): void => { for (const n of ns ?? []) { if (n.running) acc[lvl] = (acc[lvl] ?? 0) + 1; runningNested(n.nested, lvl + 1, acc); } };
					const perLevel: number[] = [active.filter((r) => !r.ended).length];   // [0] = first level (shown as L2: main is L1), then each nested level
					for (const r of active) runningNested(r.nested, 1, perLevel);
					const levelTxt = agentsCollapsed ? theme.fg("dim", ` (${perLevel.map((n, i) => `${n ?? 0} L${i + 2}`).filter((_t, i) => (perLevel[i] ?? 0) > 0).join(", ")})`) : "";
					lines.push(`${theme.fg("muted", agentsCollapsed ? "▸" : "▾")} ${viewing ? theme.fg("muted", "◯") : theme.fg("accent", "⏺")} ${theme.fg("accent", "main")}${levelTxt}`);
					if (!agentsCollapsed) active.forEach((r, ri) => {
						const lastRow = ri === active.length - 1, isActive = viewing && viewedRow === r;
						const { provider } = resolveProvider(ctx, r.model);
						const sand = SANDBOX_PROVIDERS.has(provider) ? "sand." : "no sand.";
						lines.push(agentRow(theme, isActive ? "⏺" : "◯", rowName(r), sand, modelDisplayName(ctx, r.model), workerContextStr(r, ctx, theme), width, rowInfo(r), lastRow ? "└─" : "├─"));
						if (expandedRows.has(r)) lines.push(...rowDetailLines(theme, ctx, r.model, width));
						for (const e of nestLines(r, ctx, lastRow)) {   // model name sits in the same right-hand column as on the first-level bars
							const rightCol = e.model ? `${padLeft(theme.fg("dim", e.ctxStr ?? ""), alignCtxW)}  ${padLeft(theme.fg("muted", e.model), alignModelW)}` : "", rw = visibleWidth(rightCol);
							const leftTxt = truncateToWidth(theme.fg("muted", e.text.slice(0, e.connEnd)) + theme.fg(e.hidden ? "dim" : "muted", e.text.slice(e.connEnd)), Math.max(1, width - rw - 1), "…");
							lines.push(leftTxt + " ".repeat(Math.max(1, width - visibleWidth(leftTxt) - rw)) + rightCol);
						}
					});
				}
				(globalThis as any).__piFooterRows = lines.length;   // the prompt rail puts the priority point on the statusline row (row 0 of the footer)
				return lines;
			};

			let shownId = "";   // the id as drawn in the footer (what a click copies)
			let lastIdClick = 0;   // time of the last single click on the pi-uuid (double-click detection)
			return {
				dispose: () => { if (tuiRef === tui) tuiRef = null; },
				invalidate() {},
				render,
				handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
					if (event.type !== "click" || event.width !== renderWidth) return undefined;
					const active = rows.filter((r) => !r.ended || r === viewedRow);
					// Row 0 = statusline. The `main` row sits at row 1, but only exists while subagents run.
					// Row 0 and the `main` row both return to main if a view is open, else toggle pin.
					const hasMainRow = active.length > 0;
					if (event.y === 0 && !activeWorkerView) {   // statusline zones: pi-uuid → priority line · model name → model facts · context % → cache analysis; the empty space still expands the bar
						if (event.x >= zones.id[0] && event.x < zones.id[1]) {   // pi-uuid: single click copies the session name, DOUBLE click → the conversation's log file in the default app
							const now = Date.now(), dbl = now - lastIdClick < 500; lastIdClick = dbl ? 0 : now;
							if (!dbl) {   // single click: copy the session name; the TUI shows "Copied!" top right, as for a selection
								try { if (shownId) void (tui as any).copyTextToClipboard?.(shownId); } catch { /* stale ctx */ }
								return { handled: true, render: true };
							}
							try {
								const f = (extCtx ?? ctx).sessionManager?.getSessionFile?.();
								if (f && existsSync(f)) { const cp = spawn("open", ["-t", f], { detached: true, stdio: "ignore" }); cp.on("error", () => {}); cp.unref(); }   // -t: the default TEXT app (a .jsonl has no app of its own)
								else (extCtx ?? ctx).ui.notify("no conversation file yet — it is written with the first reply", "info");
							} catch { /* stale ctx */ }
							return { handled: true, render: true };
						}
						if (event.x >= zones.ctx[0] && event.x < zones.ctx[1]) { openPanel("context & prompt cache", () => cachePanelLines(extCtx!)); return { handled: true, render: true }; }
						if (event.x >= zones.model[0] && event.x < zones.model[1]) { void refreshAnthropicUsage().then(() => openPanel("model", () => modelPanelLines(extCtx!))); return { handled: true, render: true }; }
					}
					if (hasMainRow && event.y === 1 && event.x <= 1) { agentsCollapsed = !agentsCollapsed; requestRender(); return { handled: true, render: true }; }   // the ▾/▸ left of `main`: fold or unfold all subagent rows at once
					if (hasMainRow && agentsCollapsed && event.y > 1) return undefined;
					if (event.y === 0 || (hasMainRow && event.y === 1)) {
						if (activeWorkerView) { activeWorkerView.close(); return { handled: true, render: true }; }
						pinned = !pinned; requestRender(); return { handled: true, render: true };
					}
					// Subagent rows start at line 2; an expanded row is followed by its detail lines.
					let y = 2;
					for (const [ri, r] of active.entries()) {
						const lastRow = ri === active.length - 1;
						const detailH = expandedRows.has(r) ? rowDetailLines(theme, ctx, r.model, renderWidth).length : 0;
						if (event.y === y && event.x >= agentRowTextW()) {   // empty space right of the row → inline model/provider detail
							if (expandedRows.has(r)) expandedRows.delete(r); else { expandedRows.add(r); ensureResearched(ctx, r.model); }
							requestRender(); return { handled: true, render: true };
						}
						if (detailH > 0 && event.y > y && event.y <= y + detailH) { expandedRows.delete(r); requestRender(); return { handled: true, render: true }; }
						const nest = nestLines(r, ctx, lastRow), ni = event.y - (y + 1 + detailH);
						if (ni >= 0 && ni < nest.length) {
							const e = nest[ni];
							if (e.hidden) { toggleFold(e.key); return { handled: true, render: true }; }   // `▸ N nested`: unfold
							if (event.x < e.connEnd && e.lists && e.col0 !== undefined) {   // a connector line: fold the list it draws; the node's own ▾/▸ folds its subtree
								const d = e.lists.length - 1, j = Math.floor((event.x - e.col0) / 3);
								toggleFold(j < 0 ? rowKey(r) : j >= d && e.key && event.x >= e.connEnd - 2 ? e.key : e.lists[Math.min(Math.max(j, 0), d)]);
								return { handled: true, render: true };
							}
							const nr = e.path ? nestRowFor(r, e.path) : undefined;   // the line itself → that subagent's session, also straight from another view
							if (nr) switchTo(nr);
							return { handled: true, render: true };
						}
						if (event.y === y && event.x <= 4 && (r.nested?.length ?? 0) > 0) { toggleFold(rowKey(r)); return { handled: true, render: true }; }   // the bar's `├─`/`└─` folds the whole tree under it
						if (event.y === y) {   // the viewed row toggles its provider detail; any other row switches the view to it
							if (activeWorkerView && r === viewedRow) { activeWorkerView.toggleExpand(); return { handled: true, render: true }; }
							switchTo(r);
							return { handled: true, render: true };
						}
						y += 1 + detailH + nestLines(r, ctx, lastRow).length;
					}
					return undefined;
				},
			};
		});
	}

	const startTicker = (): void => { if (ticker !== null) return; ticker = setInterval(() => requestRender(), 1000); };
	const stopTicker = (): void => { if (ticker !== null) { clearInterval(ticker); ticker = null; } };

	pi.on("session_start", (_event, ctx) => {
		extCtx = ctx;
		tiersCache = null;
		loadResearchCache();
		researchRenderHook = () => requestRender();
		if (!enabled && ctx.mode === "tui") enabled = true;
		if (enabled) apply();
		// Quarterly re-verify the main session's provider (sandboxed agent).
		maybeQuarterlyReview(ctx, ctx.model?.provider ?? "unknown");
		if (!inputListenerRegistered) {
			inputListenerRegistered = true;
			ctx.ui.onTerminalInput((data: string) => { if (!pinned || data.startsWith("\x1b[<")) return undefined; collapse(); return undefined; });
		}
	});

	pi.on("model_select", () => { tiersCache = null; if (extCtx) maybeQuarterlyReview(extCtx, extCtx.model?.provider ?? "unknown"); requestRender(); });
	pi.on("thinking_level_select", () => requestRender());
	pi.on("session_info_changed", () => requestRender());
	pi.on("turn_start", () => collapse());

	pi.on("tool_execution_start", async (event) => {
		if (!subagentTools.has(event.toolName)) return;
		const a = event.args ?? {};
		const tasks: { agent: string; task: string; title?: string }[] = Array.isArray(a.tasks) ? a.tasks : Array.isArray(a.chain) ? a.chain : [{ agent: String(a.agent ?? "subagent"), task: String(a.task ?? ""), title: a.title }];
		tasks.forEach((t, idx) => rows.push({ idx, toolCallId: event.toolCallId, agent: String(t.agent ?? "subagent"), task: String(t.task ?? "").replace(/\s+/g, " ").trim().slice(0, 58), started: Date.now(), model: readAgentModel(String(t.agent ?? "subagent")), title: titleOf((t as any).title, String(t.task ?? ""), String(t.agent ?? "subagent")) }));
		startTicker();
		for (const r of rows) if (r.toolCallId === event.toolCallId) ensureResearched(extCtx!, r.model);
		requestRender();
	});
	pi.on("tool_execution_update", async (event) => {
		if (!subagentTools.has(event.toolName)) return;
		const results = event.partialResult?.details?.results;
		if (!Array.isArray(results)) return;
		let i = 0;
		for (const r of rows) {
			if (r.toolCallId !== event.toolCallId) continue;
			const res = results[i]; i += 1;
			if (!res) continue;
			if (Array.isArray(res.messages)) r.messages = res.messages;
			r.nested = res.nested;
			if (res.model) r.model = res.model;
			const u = res.usage;
			if (u) { r.tokens = (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0); r.promptTokens = u.contextTokens || 0; /* last-turn context size; summed input/cache are cumulative */ }
			if (res.model) ensureResearched(extCtx!, r.model);
			if (event.partialResult.details.mode === "parallel" && res.exitCode !== -1 && !r.ended) { r.ended = true; r.endedAt = Date.now(); r.exitCode = res.exitCode; r.stopReason = res.stopReason; }   // parallel: a finished task leaves the bar now, not when the whole tool ends
		}
		requestRender();
	});
	pi.on("tool_execution_end", async (event) => {
		if (!subagentTools.has(event.toolName)) return;
		const results = event.result?.details?.results;
		let i = 0;
		for (const r of rows) {
			if (r.toolCallId !== event.toolCallId) continue;
			const res = Array.isArray(results) ? results[i] : undefined; i += 1;
			r.ended = true; r.endedAt = Date.now();
			if (res) { r.nested = res.nested; if (Array.isArray(res.messages)) r.messages = res.messages; if (res.model) r.model = res.model; r.exitCode = res.exitCode; r.stopReason = res.stopReason; const u = res.usage; if (u && u.contextTokens) r.promptTokens = u.contextTokens; /* res.usage sums all turns; only contextTokens is the last turn's context */ }
		}
		rows = rows.filter((r) => !(r.toolCallId === event.toolCallId && viewedRow !== r));
		if (rows.filter((r) => !r.ended).length === 0) stopTicker();
		requestRender();
	});
	pi.on("session_shutdown", () => stopTicker());

	pi.registerCommand("footer-expand", {
		description: "Toggle the footer's expanded view (stats + tier/model detail)",
		handler: async (_args, ctx) => { if (!tuiRef) { ctx.ui.notify("Footer not active", "warning"); return; } pinned = !pinned; requestRender(); },
	});
	pi.registerCommand("worker", {
		description: "Open a running subagent's live stream view: /worker [n] (1-indexed as listed)",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") { ctx.ui.notify("worker view requires interactive mode", "error"); return; }
			const active = rows.filter((r) => !r.ended);
			if (active.length === 0) { ctx.ui.notify("No subagents running", "info"); return; }
			const n = parseInt((args ?? "").trim(), 10);
			let idx: number;
			if (!Number.isNaN(n) && n >= 1 && n <= active.length) idx = n - 1;
			else if (active.length === 1) idx = 0;
			else { ctx.ui.notify(`Multiple subagents running (1-${active.length}). Use /worker <n>.`, "info"); return; }
			extCtx = ctx; openWorkerView(active[idx]);
		},
	});
}
