// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * /handover — LLM-written handover for a fresh session (not a compaction).
 *
 * The session's own model writes <cwd>/HANDOVER-<YYYYMMDD_HHMM>.txt with only what is still OPEN
 * (committed work and created docs become one pointer line each). Stash and roadmap carry over
 * through /clear as they are; rows/drafts the model believes are done get a [k] mark
 * (the user confirms → [x]). The model ends with a HANDOVER_RESULT line; ready=false (it needs
 * the user's input first) hides the ⏎ option.
 *
 * Dialog: ⏎ = /clear, input prefilled with the handover path (only when ready) · c = copy path ·
 * Esc = stay. The path sits alone on its own line, so it can be selected as one line too.
 *
 * Typed while the session works: waits until it is completely quiet (turn, subagents, queued messages), shows
 * "Handing over when done" in the status line plus the pending command above the editor, never interrupts (handover_wait.ts);
 * Alt+Up while waiting cancels the wait and puts the command back into the editor for editing.
 * Usage: /handover [steering text] — everything typed after the command is passed to the writing model as steering
 *        /handover go: <task> — same, but when the handover is ready the new session starts at once (no dialog) and
 *        receives "implement <task> with this context <handover path>".
 *        /handover go: with BLOCKERS: the handover ALWAYS runs. A blocker box
 *        lists them with an input line; ⏎ (empty) or a click on [Start now] starts at once; text + ⏎ hands the text to a Sonnet
 *        runner (headless pi, never the main model) that addresses the blockers and appends BLOCKER RESOLUTION to the file; after
 *        10 min (AFK: 1 min, or AFK switching on while waiting) it starts anyway. The new session opens in a NEW Terminal window
 *        (same model + thinking level) and THIS session stays open; Esc only hides the box. Its window id is recorded in
 *        ~/.cache/pi-handover/launched.jsonl so only that window is ever closed by us.
 *        Writer: the main model writes while its prompt cache is warm (last reply < 5 min, handover_runner.ts CACHE_MINUTES) or it
 *        is itself Sonnet/Haiku; otherwise the Sonnet runner writes from the main session's LAST REPLY (final report) + the
 *        files it names, never the whole log (no main-model tokens). HANDOVER_WRITER=main|runner forces one.
 *        Older HANDOVER-*.txt in cwd get the old_ prefix when a new one is written; references inside the new file follow.
 * Both ways, the new session keeps the model + thinking level of the one that wrote the handover (pid-keyed carry file,
 * re-applied by the fresh extension instance at session_start). The roadmap's SesPrio+ items are appended to the file,
 * and the SesPrio line travels as a SESPRIO line: approved (user-origin) fields verbatim, LLM-origin fields adjusted by
 * the writer; the new session's theonething applies it (sesprio:set) at the first prompt, after its /clear blanking.
 * System-prompt cost: zero (command only; the prompt is sent as a user message on demand).
 */

import { execFile, execFileSync } from "node:child_process";
import { waitUntilQuiet } from "./handover_wait.ts";
import { HISTORY_TYPE, historyLine, historyPathIn, transcriptOf, withoutHistory, type Turn } from "./handover_history.ts";
import { parseGo, parseGoExplicit, resolveTarget, type Tiers } from "./handover_model.ts";
import { typedAhead, PURPLE } from "./handover_typed.ts";
import { isRoadDiv, isStashDiv, readTail, companionPath } from "./roadmap_blocks.ts";
import { importCompanionFiles, companionPathFor, readRoadmapRows } from "./companion_import.ts";
import { markHandedOver } from "./session_close_guard.ts";
import { writerChoice, blockerDeadline, isApproval, mmss, renameOldHandovers, patchRenamedRefs, firstPrompt, launchArgv, launchScriptText, parseLaunched, runnerArgv, runnerWritePrompt, integrateBlock, runnerBlockerPrompt, clickOnStart, handoverPathIn, START_BUTTON, estimateSeconds, fmtDur, type EstKind, type Writer } from "./handover_runner.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text, matchesKey, truncateToWidth, type Component, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

const RESULT_TAG = "HANDOVER_RESULT";
const sessionKey = (id: string): string => /^pi\d{6}/.test(id) ? id : (id || "session").split("-")[0].slice(0, 8);   // same key as theonething/stash
const isTopDiv = (l: string) => /^-{3,}TOP\b/i.test(l.trim());
const isBotDiv = (l: string) => /^-{3,}BOTTOM\b/i.test(l.trim());
const MODEL_LINE_RE = /^MODEL (\{.*\})\s*$/m;   // last line of the handover file: the writer's model, re-applied by the new session
interface ModelCarry { provider: string; id: string; level: string }
const COMPANION_FROM_RE = /^COMPANION_FROM (\S+)\s*$/m;   // the launcher script: the predecessor whose roadmap rows + SesPrio+ + stash this fresh session imports
const PRIO_FROM_RE = /^PRIO_FROM (\S+)\s*$/m;   // the launcher script: the predecessor carried the 1Prio flag, so this session becomes the 1Prio session
const SESPRIO_LINE_RE = /^SESPRIO (\{.*\})\s*$/m;   // the SesPrio line for the new session (approved fields verbatim, LLM fields adjusted by the writer)
type Origin = "llm" | "user";
interface SesPrio { context: string; sub: string; step: string; origins: { context: Origin; sub: Origin; step: Origin } }

/** SesPrio+ items = the bullets of the roadmap's SesPrio+ section (legacy `# active (+)` block read too). */
function plusItems(file: string): string[] {
  if (!existsSync(file)) return [];
  return readTail(readFileSync(file, "utf8")).plus.filter(l => /^\s*- \[.\]/.test(l)).map(l => l.trim());
}

const OPEN_ROW_RE = /^(\s*- \[)\s*(\].*)$/;   // `- [ ] …` (already-[k] and [x] rows are not offered)

interface Result { ready: boolean; blockers: string[]; k_roadmap: number[]; k_stash: number[]; sesprio?: Partial<Record<"context" | "sub" | "step", string>> }

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

/** Open roadmap rows (the roadmap part: below the Roadmap divider, above the archives / trash / stash) as [file line index, text]. */
function openRows(file: string): [number, string][] {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split("\n");
  const top = lines.findIndex(isTopDiv), bot = lines.findIndex(isBotDiv);
  const road = lines.findIndex((l, i) => isRoadDiv(l) && i > top);
  const out: [number, string][] = [];
  for (let i = (road >= 0 ? road : top) + 1; i < (bot > top ? bot : lines.length); i++) {
    if (/^#\s*(trash|archive)\b/i.test(lines[i].trim()) || isStashDiv(lines[i]) || /^-{3,}\s*SesPrio\+/i.test(lines[i])) break;   // rows end at the archives / trash / first older-layout section
    if (OPEN_ROW_RE.test(lines[i])) out.push([i, lines[i].trim().slice(6)]);
  }
  return out;
}

function markRoadmap(file: string, rows: [number, string][], picks: number[]): number {
  const lines = readFileSync(file, "utf8").split("\n");
  let n = 0;
  for (const k of new Set(picks)) {
    const row = rows[k];
    if (!row || !OPEN_ROW_RE.test(lines[row[0]])) continue;
    lines[row[0]] = lines[row[0]].replace(OPEN_ROW_RE, "$1k$2");
    n++;
  }
  if (n) writeFileSync(file, lines.join("\n"), "utf8");
  return n;
}

function parseResult(text: string): Result | undefined {
  const line = text.split("\n").reverse().find(l => l.includes(RESULT_TAG));
  if (!line) return undefined;
  try {
    const j = JSON.parse(line.slice(line.indexOf("{"), line.lastIndexOf("}") + 1));
    const ints = (a: unknown) => Array.isArray(a) ? a.filter((x): x is number => Number.isInteger(x)) : [];
    const blockers = Array.isArray(j.blockers) ? j.blockers.map(String).filter(Boolean) : [];
    const sp = j.sesprio && typeof j.sesprio === "object" ? Object.fromEntries(Object.entries(j.sesprio).filter(([k, v]) => ["context", "sub", "step"].includes(k) && typeof v === "string")) as Result["sesprio"] : undefined;
    return { ready: j.ready === true && !blockers.length, blockers, k_roadmap: ints(j.k_roadmap), k_stash: ints(j.k_stash), sesprio: sp };
  } catch { return undefined; }
}

function buildPrompt(o: { path: string; cwd: string; sessionFile: string; rows: [number, string][]; stash: string[]; note: string; go?: boolean; sesprio?: SesPrio; lastReply?: string }): string {
  const list = (pre: string, a: string[]) => a.length ? a.map((t, i) => `${pre}${i}: ${t.replace(/\s+/g, " ").slice(0, 300)}`).join("\n") : "(none)";
  return [
    `/handover: write an LLM handover for a NEW session (not a compaction summary) to ${o.path} (use the write tool).`,
    o.note ? `\nSTEERING from the user (typed after /handover; it overrides the default emphasis below — follow it for what to include, stress, or leave out${o.go ? "; it is the task the new session starts on and is sent there as its first prompt, so tailor the handover to it but do NOT restate it" : ""}):\n${o.note}` : null,
    "",
    ...(o.go ? ["", "GO TASK RULE: the STEERING above is the new session's first prompt. Read it first, then decide from it what this handover must carry: every fact, path, decision, failed attempt, gotcha and in-flight state of THIS session that the task needs or touches goes in (even if it was finished or only mentioned in passing); anything the task does not need stays out. The user relies on you to judge relevance so they never have to check that one feature has all its context."] : []),
    "Content rules:",
    "- Only what is still OPEN: in-flight work with its exact state (what was tried, what failed and why, the next concrete step), unresolved decisions, gotchas a fresh agent would hit.",
    "- Already committed or created (commits, docs, files): one pointer line each (path or commit hash), never re-described.",
    "- Stash and roadmap carry over to the new session unchanged: do not copy their items; reference one only where an open item depends on it.",
    `- Check this session's log for details your context lost: ${o.sessionFile || "(no session file)"}.`,
    `- Plain text, terse, absolute paths. First line: "HANDOVER ${o.path.match(/HANDOVER-(.*)\.txt$/)?.[1] ?? ""} - ${o.cwd}".`,
    "",
    "Open roadmap rows:",
    list("R", o.rows.map(r => r[1])),
    "",
    "Live stash drafts:",
    list("S", o.stash),
    ...(o.sesprio ? ["", "SesPrio line (context, sub-context, current step; it carries over to the new session):",
      ...(["context", "sub", "step"] as const).map(f => `  ${f} (${o.sesprio!.origins[f] === "user" ? "APPROVED by the user: carried verbatim" : "LLM-written: you may adjust it"}): ${o.sesprio![f] || "(empty)"}`)] : []),
    ...(o.lastReply && integrateBlock(o.lastReply, o.cwd) ? ["", integrateBlock(o.lastReply, o.cwd)] : []),
    "",
    "End your reply with exactly one line:",
    `${RESULT_TAG} {"ready":true|false,"blockers":["…"],"k_roadmap":[R-indices],"k_stash":[S-indices],"sesprio":{"context":"…","sub":"…","step":"…"}}`,
    "- ready=false only when something needs the user's input BEFORE the new session can continue; list each as a one-line question in blockers (and in the handover). A debug loop mid-flight (a failed attempt not yet understood) is a blocker: \"mid-debug: the failed attempts are context you would lose — finish first?\"",
    "- sesprio: the SesPrio line for the new session; it is shown as the statusline, so it carries SUBSTANCE, never process. Approved fields: repeat them verbatim (anything else is ignored). LLM-written fields: rewrite them from what THIS session actually said, found or decided before the handover (the topic and outcome in the session's own words, e.g. 'parser handles nested quotes'). Never name process steps ('implement handover', 'write handover', 'continue', 'next session'). Empty = leave as is.",
    "- k_roadmap / k_stash: indices of rows/drafts you are >0.8 confident are already done; they get a [k] mark for the user to confirm. Empty when unsure.",
  ].filter(l => l !== null).join("\n");
}

const BRIDGE = join(homedir(), ".pi", "agent", "npm", "node_modules", "pi-claude-bridge");
const GUARD = join(homedir(), ".pi", "agent", "extensions", "rm-guard.ts");
const AFK_FLAG = join(homedir(), ".claude", "afk-profile.active");
const LAUNCH_LOG = join(homedir(), ".cache", "pi-handover", "launched.jsonl");
const isAfk = () => existsSync(AFK_FLAG);

/** Headless Sonnet (pi -p); resolves with its stdout text (empty on failure, the error goes to `onError`). */
function runRunner(prompt: string, cwd: string, onError: (m: string) => void, timeoutMs = 20 * 60_000): Promise<string> {
  const dry = process.env.HANDOVER_DRY_RUNNER;   // harness: no Sonnet call; "WRITEFILE" in the value also writes the handover file the prompt names
  if (dry !== undefined) {
    const p = / to (\S+HANDOVER-\S+\.txt)/.exec(prompt)?.[1];
    if (p && dry.includes("WRITEFILE")) writeFileSync(p, "HANDOVER dry\n", "utf8");
    return Promise.resolve(dry);
  }
  return new Promise((res) => {
    const child = execFile("pi", runnerArgv({ prompt, bridge: BRIDGE, guard: GUARD }), { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, PI_HANDOVER_RUNNER: "1" } }, (err, stdout, stderr) => {
      if (err) onError(`handover runner: ${String(err.message ?? err).slice(0, 200)} ${String(stderr ?? "").slice(-200)}`.trim());
      res(String(stdout ?? ""));
    });
    child.stdin?.end();   // `pi -p` waits for piped stdin to close: an open pipe hung the runner for the full 20 min timeout
  });
}

/** Timestamp (ms) of the main session's last assistant message: decides whether its prompt cache is still warm. */
function lastAssistantAt(ctx: any): number | undefined {
  try {
    const entries: any[] = ctx.sessionManager?.getEntries?.() ?? [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e?.type === "message" && e.message?.role === "assistant" && e.timestamp) { const t = Date.parse(e.timestamp); return Number.isFinite(t) ? t : undefined; }
    }
  } catch { /* no entries */ }
  return undefined;
}

/** Text of the main session's last assistant reply (what the runner reads instead of the log). */
function lastReplyText(ctx: any): string {
  try {
    const entries: any[] = ctx.sessionManager?.getEntries?.() ?? [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const m = entries[i]?.type === "message" ? entries[i].message : undefined;
      if (m?.role !== "assistant") continue;
      const c = m.content;
      const t = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n") : "";
      if (t.trim()) return t;
    }
  } catch { /* no entries */ }
  return "";
}

/** Opens the new session in a new Terminal window (this one stays); resolves with the window id, or undefined + the error text (never throws, never blocks the TUI). */
function launchInTerminal(o: { cwd: string; prompt: string; path: string; model?: { provider: string; id: string }; level?: string }): Promise<{ id?: string; error?: string; sh: string }> {
  mkdirSync(join(homedir(), ".cache", "pi-handover"), { recursive: true });
  const promptFile = o.path.replace(/\.txt$/, "-first-prompt.txt");
  writeFileSync(promptFile, o.prompt, "utf8");
  const argv = launchArgv({ model: o.model, level: o.level, promptFile });
  const script = launchScriptText(o.cwd, argv);
  const sh = `cd '${o.cwd}' && ${argv.join(" ")}`;
  const log = (id: string | undefined, error?: string) => { try { appendFileSync(LAUNCH_LOG, JSON.stringify({ at: new Date().toISOString(), windowId: id ?? null, error: error ?? null, handover: o.path, cwd: o.cwd }) + "\n"); } catch { /* no log */ } };
  if (process.env.HANDOVER_DRY_LAUNCH !== undefined) { const id = process.env.HANDOVER_DRY_LAUNCH || undefined; log(id); return Promise.resolve({ id, sh }); }
  const dir = join(homedir(), ".pi", "run", "launch");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `launch-${Date.now()}.command`);
  writeFileSync(file, script, { encoding: "utf8", mode: 0o755 });
  return new Promise((res) => {
    // bg_terminal.py: open -g (no focus), restore the previous front window/app, verify pi runs on the new tty (async: the macOS Automation consent prompt must not freeze pi)
    execFile("python3", ["-I", join(homedir(), ".pi", "scripts", "bg_terminal.py"), file], { encoding: "utf8", timeout: 45_000 }, (err, stdout) => {
      const out = String(stdout ?? "");
      const id = parseLaunched(out);
      const error = id ? undefined : (out.trim() || String(err?.message ?? "launch failed")).slice(0, 400);
      log(id, error);
      res({ id, error, sh });
    });
  });
}

/** Blocker box: blockers + an input line; ⏎ / click = start now, text + ⏎ = Sonnet addresses it, Esc = hide (starts anyway at the deadline). */
class BlockerBox implements Component {
  text = "";
  private lines = 8;
  constructor(private tui: TUI, private theme: any, private done: (r: { action: "start" | "hide" | "answer"; text: string }) => void, private path: string, private blockers: string[], private deadline: () => number, private now: () => number = Date.now) {}
  invalidate(): void {}
  render(width: number): string[] {
    const fg = (c: string, t: string) => this.theme?.fg ? this.theme.fg(c, t) : t;
    const w = Math.max(10, width);
    const out = [fg("accent", truncateToWidth(`Handover written · blockers · the new session starts anyway in ${mmss(this.deadline() - this.now())} (this session stays open)`, w))];
    for (const b of this.blockers) out.push(fg("warning", truncateToWidth(`  • ${b}`, w)));
    out.push("", this.path, "");
    out.push(truncateToWidth(`› ${this.text}▏`, w));
    out.push(fg("muted", truncateToWidth("⏎ empty = start now · text + ⏎ = a Sonnet subagent addresses it, then start · Esc hide (starts anyway)", w)));
    out.push(truncateToWidth(`  ${fg("accent", `\x1b[4m${START_BUTTON}\x1b[24m`)}`, w));
    this.lines = out.length;
    return out;
  }
  handleMouse(e: TuiMouseEvent): TuiMouseEventResult | undefined {   // pi-tui hands components local click coordinates
    if (!clickOnStart(e, this.lines)) return undefined;
    this.done({ action: "start", text: this.text });
    return { handled: true };
  }
  handleInput(data: string): void {
    if (data.startsWith("\x1b[<") || data.startsWith("\x1b[M")) return;   // raw mouse reports (inline mode): not ours
    if (matchesKey(data, "escape")) { this.done({ action: "hide", text: this.text }); return; }
    if (matchesKey(data, "enter")) { this.done({ action: this.text.trim() && !isApproval(this.text) ? "answer" : "start", text: this.text }); return; }
    if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") { this.text = this.text.slice(0, -1); this.tui.requestRender(); return; }
    if (data.length && !data.startsWith("\x1b") && data >= " ") { this.text += data; this.tui.requestRender(); }
  }
}

/** "Done typing?" box: ⏎ / ↑↓ + ⏎ choose; Esc = Not yet. */
class DoneBox implements Component {
  private sel = 0;
  constructor(private tui: TUI, private theme: any, private done: (r: "start" | "wait") => void) {}
  invalidate(): void {}
  render(width: number): string[] {
    const fg = (c: string, t: string) => this.theme?.fg ? this.theme.fg(c, t) : t;
    const opt = (i: number, t: string) => truncateToWidth(`  ${this.sel === i ? fg("accent", `› \x1b[4m[${t}]\x1b[24m`) : `  [${t}]`}`, Math.max(10, width));
    return [fg("accent", "Done typing?"), opt(0, "Start with my text"), opt(1, "Not yet, keep typing"), fg("muted", truncateToWidth("⏎ choose · ↑↓ switch · Esc = not yet", Math.max(10, width)))];
  }
  handleInput(data: string): void {
    if (data.startsWith("\x1b[<") || data.startsWith("\x1b[M")) return;
    if (matchesKey(data, "escape")) { this.done("wait"); return; }
    if (matchesKey(data, "enter")) { this.done(this.sel ? "wait" : "start"); return; }
    if (matchesKey(data, "up") || matchesKey(data, "down")) { this.sel = 1 - this.sel; this.tui.requestRender(); }
  }
}

class HandoverDialog implements Component {
  private copied = false;
  constructor(private tui: TUI, private theme: any, private done: (r: "clear" | "stay") => void, private path: string, private res: Result, private summary: string) {}
  invalidate(): void {}
  render(width: number): string[] {
    const fg = (c: string, t: string) => this.theme?.fg ? this.theme.fg(c, t) : t;
    const w = Math.max(10, width);
    const out = [fg("accent", this.res.ready ? `Handover ready · ${this.summary}` : `Handover written · needs your input first · ${this.summary}`)];
    for (const b of this.res.blockers) out.push(fg("warning", truncateToWidth(`  • ${b}`, w)));
    out.push("", this.path, "");   // path alone on its line: selectable as one line
    const keys = [this.res.ready ? "⏎ /clear (stash + roadmap carry over)" : "⏎ /clear anyway (blockers stay in the handover)", this.copied ? "c copied ✓" : "c copy path", "Esc dismiss"].filter(Boolean);
    out.push(fg("muted", truncateToWidth(keys.join(" · "), w)));
    return out;
  }
  handleInput(data: string): void {
    if (matchesKey(data, "escape")) { this.done("stay"); return; }
    if (matchesKey(data, "enter")) { this.done("clear"); return; }
    if (data === "c" || data === "C") {
      try { execFileSync("pbcopy", { input: this.path }); this.copied = true; } catch { /* no clipboard */ }
      this.tui.requestRender();
    }
  }
}

export default function (pi: ExtensionAPI) {
  // The old `pi` goes stale once the session is replaced, so the model is re-applied from THIS (fresh) instance, at the
  // new session's first prompt: it names the handover file, whose MODEL line says what to switch to.
  let armed = false;
  const own = new Set<string>();   // handovers this session wrote or was started from: only those get the old_ prefix later (other sessions share the cwd)
  let pendingStart: (() => Promise<void>) | undefined;   // a blocked go-launch not yet done: fired on shutdown too (a handover ALWAYS runs)
  pi.on("session_start", async (e) => { armed = e.reason === "new" || e.reason === "startup"; });   // startup: the session launched in a new Terminal window
  pi.on("context", async (e) => ({ messages: withoutHistory(e.messages as any) as any }));   // history is display-only: never reaches the model
  pi.registerMessageRenderer<{ turns: Turn[] }>(HISTORY_TYPE, (msg, _o, theme) => {
    const turns = msg.details?.turns ?? [];
    const body = turns.map(t => t.role === "user" ? theme.fg("accent", "▌ ") + theme.fg("dim", t.text) : theme.fg("dim", t.text)).join("\n\n");
    return new Text(`${theme.fg("dim", "── previous session (display only, not sent to the model) ──")}\n\n${body}\n\n${theme.fg("dim", "── handover starts here ──")}`, 0, 0);
  });
  pi.on("session_shutdown", async () => { const s = pendingStart; pendingStart = undefined; if (s) await s(); });
  pi.on("before_agent_start", async (e, ctx) => {
    if (!armed) return;
    const file = handoverPathIn((e as any).prompt ?? "");
    if (!file) { armed = false; return; }
    armed = false;
    own.add(file);
    let raw = ""; try { raw = readFileSync(file, "utf8"); } catch { return; }
    try { const sp = SESPRIO_LINE_RE.exec(raw)?.[1]; if (sp) pi.events.emit("sesprio:set", JSON.parse(sp)); } catch { /* no SESPRIO line */ }
    try {
      const c = JSON.parse(MODEL_LINE_RE.exec(raw)?.[1] ?? "") as ModelCarry;
      const m = (ctx as any).modelRegistry?.find?.(c.provider, c.id);
      if (m && ((ctx as any).model?.provider !== c.provider || (ctx as any).model?.id !== c.id)) await pi.setModel(m);
      pi.setThinkingLevel(c.level as any);
    } catch { /* no MODEL line / unknown model: keep the default */ }
    try {   // visual continuation: the predecessor's conversation, shown but filtered out of the model context
      const hf = historyPathIn(raw);
      const turns = hf ? transcriptOf(readFileSync(hf, "utf8")) : [];
      if (turns.length) await pi.sendMessage({ customType: HISTORY_TYPE, content: `(display-only history of ${hf})`, display: true, details: { turns } }, { triggerTurn: false });
    } catch { /* predecessor log unreadable: no history shown */ }
    const from = COMPANION_FROM_RE.exec(raw)?.[1];
    if (from) {
      try {
        const dst = companionPathFor(ctx.cwd, ctx.sessionManager.getSessionId() ?? "");
        let cur = ""; try { cur = readFileSync(dst, "utf8"); } catch { /* no companion yet */ }
        if (!readRoadmapRows(cur).some(r => r.line.startsWith("- [ ]"))) {   // only a session without open rows imports (never twice, never over its own work)
          const { nRoad, stash } = await importCompanionFiles(from, ctx.cwd, dst);
          let nStash = 0;
          if (stash.length) pi.events.emit("stash:import", { items: stash, reply: (n: number) => { nStash = n; } });
          ctx.ui.notify(`companion of ${from} imported: ${nRoad} roadmap + ${nStash} stash`, "info");
        }
      } catch (err: any) { ctx.ui.notify(`companion of ${from}: import failed, ${err?.message || err}`, "error"); }
      if (PRIO_FROM_RE.test(raw)) pi.events.emit("prio:set-session", true);
    }
  });

  let resolveReply: ((text: string) => void) | undefined;

  pi.on("agent_end", async (e) => {
    if (!resolveReply) return;
    const last = [...e.messages].reverse().find((m: any) => m.role === "assistant") as any;
    const c = last?.content;
    const text = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n") : "";
    const r = resolveReply; resolveReply = undefined; r(text);
  });

  const gate = (ui: any) => typedAhead({
    getText: () => { try { return String(ui.getEditorText?.() ?? ""); } catch { return ""; } },
    clear: () => { try { ui.setEditorText(""); } catch { /* stale ctx */ } },
    widget: (l) => { try { ui.setWidget("handover", l, { placement: "aboveEditor" }); } catch { /* stale ctx */ } },
    onEnter: (cb) => ui.onTerminalInput?.((d: string) => matchesKey(d, "enter") ? (cb(), { consume: true }) : undefined) ?? (() => {}),
    afk: isAfk,
    ask: (signal) => new Promise<"start" | "wait">((res) => {
      let fin = false;
      void ui.custom((tui: TUI, theme: any, _kb: any, done: (r: "start" | "wait") => void) => {
        signal?.addEventListener("abort", () => { if (!fin) { fin = true; done("wait"); } });
        return new DoneBox(tui, theme, (r) => { fin = true; done(r); });
      }, { overlay: true, overlayOptions: { anchor: "bottom-center", width: "90%", margin: { bottom: 3 } } }).then((r: any) => res(r === "start" ? "start" : "wait"), () => res("wait"));
    }),
    onDone: (cb) => ui.onTerminalInput?.((d: string) => matchesKey(d, "alt+enter") ? (cb(), { consume: true }) : undefined) ?? (() => {}),
  });
  const DURATIONS = join(homedir(), ".cache", "pi-handover", "durations.jsonl");
  const history = (kind: EstKind): number[] => {
    try { return readFileSync(DURATIONS, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as { kind: string; sec: number }).filter(r => r.kind === kind).map(r => r.sec); } catch { return []; }
  };
  let wTimer: ReturnType<typeof setInterval> | undefined, wKind: EstKind | undefined, wStart = 0, barUnsub: (() => void) | undefined;
  /** pi's built-in /reload only refuses while a turn streams; a running handover writer would be torn down with the extension, so Enter on /reload or /rel is swallowed until it ends. */
  const barReload = (ui: any, on: boolean) => {
    barUnsub?.(); barUnsub = undefined;
    if (!on) return;
    try {
      barUnsub = ui.onTerminalInput?.((d: string) => {
        if (!matchesKey(d, "enter") || !/^\/(reload|rel)(\s|$)/.test(String(ui.getEditorText?.() ?? "").trim())) return undefined;
        ui.notify("Wait for the handover to finish before reloading.", "warning");
        return { consume: true };
      });
    } catch { /* stale ctx */ }
  };
  /** Purple ⏳ line above the input box (and ⏳ in the window title) while a writer works, with estimate + elapsed; typing stays possible and joins the next session's first prompt; /reload is barred meanwhile. */
  let wDest = { forText: "", tail: "keep typing, it joins the next prompt" };   // set per run: who the new session runs on + what typed text does
  const writing = (ui: any, label: string | undefined, kind: EstKind = "runner") => {
    if (wTimer) { clearInterval(wTimer); wTimer = undefined; }
    if (wKind && !label) { try { mkdirSync(join(homedir(), ".cache", "pi-handover"), { recursive: true }); appendFileSync(DURATIONS, JSON.stringify({ kind: wKind, sec: Math.round((Date.now() - wStart) / 1000) }) + "\n"); } catch { /* no log */ } wKind = undefined; }
    barReload(ui, !!label);
    if (label) {
      wKind = kind; wStart = Date.now();
      const est = estimateSeconds(history(kind), kind);
      const draw = () => {
        const left = Math.round(est - (Date.now() - wStart) / 1000);
        const eta = left > 0 ? `est. ~${fmtDur(est)}, ${fmtDur(left)} left` : `est. ~${fmtDur(est)}, taking longer`;
        try {
          ui.setStatus("handover", `⏳ ${label} (${eta})`);
          ui.setWidget("handover", [PURPLE("-----------------------------------------------"), PURPLE(`⏳ ${label.toUpperCase()}${wDest.forText} - ${eta} - ${wDest.tail}`)], { placement: "aboveEditor" });
        } catch { /* stale ctx */ }
      };
      draw(); wTimer = setInterval(draw, 1000); wTimer.unref?.();
    } else {
      try { ui.setStatus("handover", undefined); ui.setWidget("handover", undefined, { placement: "aboveEditor" }); } catch { /* stale ctx */ }
    }
    pi.events.emit("handover:state", { writing: !!label });
    if (!label) pi.events.emit("handover:next-model", { name: undefined });
  };

  const run = async (args: string, ctx: any, forced?: string): Promise<void> => {
      {
      // While waiting, the pending command stays visible above the editor; Alt+Up (the queued-message key) takes it back into the editor.
      const take = new AbortController();
      const cmdText = `/handover ${args.trim()}`.trim();
      const unsub = ctx.ui.onTerminalInput?.((d) => matchesKey(d, "alt+up") ? (take.abort(), { consume: true }) : undefined);
      const show = (t: string | undefined) => {
        ctx.ui.setStatus("handover", t);
        ctx.ui.setWidget("handover", t ? [`${t}: ${cmdText}`, "↳ alt+up to edit"] : undefined, { placement: "aboveEditor" });
      };
      let quiet = false;
      try { quiet = await waitUntilQuiet({ waitForIdle: () => ctx.waitForIdle(), isIdle: () => ctx.isIdle(), hasPendingMessages: () => ctx.hasPendingMessages() }, show, take.signal); }
      finally { unsub?.(); }
      if (!quiet) { ctx.ui.setEditorText(cmdText); return; }
      const parsed = parseGo(args, forced);
      const goMatch = parsed.go, task = parsed.task;
      let carry: { provider: string; id: string } | undefined = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;   // the model the new session starts on
      if (parsed.target) {
        let tiers: Tiers = {}; try { tiers = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "tiers.json"), "utf8")); } catch { /* no tiers.json: Claude names still work */ }
        const r = resolveTarget(parsed.target, carry, ctx.modelRegistry.getAvailable().map((m: any) => ({ provider: m.provider, id: m.id })), tiers);
        if (r.ok) {
          carry = r.ref; ctx.ui.notify(`new session starts on ${r.label}`, "info");
          const nm = (ctx as any).modelRegistry?.find?.(r.ref.provider, r.ref.id)?.name ?? r.ref.id;
          pi.events.emit("handover:next-model", { name: nm });   // footer shows the model the new session will use while the writer runs
        }
        else ctx.ui.notify(`${(r as { ok: false; reason: string }).reason}: the new session keeps the current model`, "warning");
      }
      {   // header line: name the model the new session runs on
        const short = (ref?: { provider: string; id: string }) => {
          if (!ref) return "?";
          const fam = /^claude-(haiku|sonnet|opus|fable)/.exec(ref.id)?.[1];
          return fam ? fam[0].toUpperCase() + fam.slice(1) : ((ctx as any).modelRegistry?.find?.(ref.provider, ref.id)?.name ?? ref.id);
        };
        const cur = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
        wDest = carry && cur && (carry.provider !== cur.provider || carry.id !== cur.id)
          ? { forText: ` for ${short(carry)}`, tail: "keep typing, it will ask you if you are done and then append it to the next prompt" }
          : { forText: ` for the same model ([${short(cur)}])`, tail: "keep typing, it joins the next prompt" };
      }
      let path = join(ctx.cwd, `HANDOVER-${stamp()}.txt`);
      if (existsSync(path)) path = path.replace(/\.txt$/, `_${sessionKey(ctx.sessionManager.getSessionId() ?? "").toLowerCase()}.txt`);   // another session wrote one this minute
      const roadFile = companionPath(join(ctx.cwd, "roadmaps"), sessionKey(ctx.sessionManager.getSessionId() ?? ""));
      const rows = openRows(roadFile);
      let stash: string[] = [];
      pi.events.emit("stash:list", { reply: (s: string[]) => { stash = s; } });
      let sesprio: SesPrio | undefined;
      pi.events.emit("sesprio:get", { reply: (v: SesPrio) => { sesprio = v; } });

      const base = buildPrompt({ path, cwd: ctx.cwd, sessionFile: ctx.sessionManager.getSessionFile() ?? "", rows, stash, note: task || args.trim(), go: goMatch, sesprio, lastReply: lastReplyText(ctx) });
      const force = /^(main|runner)$/.test(process.env.HANDOVER_WRITER ?? "") ? process.env.HANDOVER_WRITER as Writer : undefined;
      const writer = writerChoice({ lastAssistantAt: lastAssistantAt(ctx), now: Date.now(), modelId: ctx.model?.id, force });
      let replyText: string;
      if (writer === "runner") {   // cache cold: Sonnet writes from the last reply + the files it names, no main-model tokens
        writing(ctx.ui, "Sonnet writing the handover");
        try { replyText = await runRunner(runnerWritePrompt(base, { lastReply: lastReplyText(ctx), cwd: ctx.cwd, roadFile, sessionFile: ctx.sessionManager.getSessionFile() ?? "" }), ctx.cwd, (m) => ctx.ui.notify(m, "warning")); }
        finally { writing(ctx.ui, undefined); }
        if (!existsSync(path)) {   // the runner failed: the main model writes after all (a handover must always run)
          ctx.ui.notify("handover runner wrote nothing: the main model writes it", "warning");
          await waitUntilQuiet({ waitForIdle: () => ctx.waitForIdle(), isIdle: () => ctx.isIdle(), hasPendingMessages: () => ctx.hasPendingMessages() }, show);   // a turn may have started meanwhile
          const reply = new Promise<string>(res => { resolveReply = res; });
          try { pi.sendUserMessage(base); } catch (e) { resolveReply = undefined; throw e; }
          replyText = await reply;
        }
      } else {
        const reply = new Promise<string>(res => { resolveReply = res; });
        writing(ctx.ui, "Writing the handover", "main");
        try { pi.sendUserMessage(base); replyText = await reply; }
        finally { writing(ctx.ui, undefined); }
      }
      let res = parseResult(replyText);

      if (!existsSync(path)) {
        if (!goMatch) { ctx.ui.notify(`/handover: no file written at ${path}`, "error"); return; }
        writeFileSync(path, `HANDOVER ${stamp()} - ${ctx.cwd}\n(stub: the writer wrote no file; the main session's last reply follows)\n\n${lastReplyText(ctx)}\n`, "utf8");   // go: a handover ALWAYS runs
        res = { ready: false, blockers: ["the handover writer wrote no file: this is a stub from the last reply, read the session log"], k_roadmap: [], k_stash: [] };
      }
      own.add(path);
      markHandedOver(sessionKey(ctx.sessionManager.getSessionId() ?? ""));   // session-close guard: this session's open work travels in the handover, no close check
      const renamed = renameOldHandovers(ctx.cwd, path, own);   // this session's older handovers: old_ prefix, references inside the new file follow
      if (renamed.length) { patchRenamedRefs(path, renamed); ctx.ui.notify(`older handovers marked old_: ${renamed.map(r => r[0]).join(", ")}`, "info"); }
      if (!res) {
        if (!goMatch) { ctx.ui.notify(`/handover: ${path} written, but no ${RESULT_TAG} line — no [k] marks, staying here`, "warning"); return; }
        res = { ready: false, blockers: [`the writer gave no ${RESULT_TAG} line: check the file`], k_roadmap: [], k_stash: [] };
      }
      const plus = plusItems(roadFile);
      if (plus.length) appendFileSync(path, `\n\nSESPRIO+ (active items, copied verbatim from the roadmap; they also carry over through /clear)\n${plus.join("\n")}\n`);
      if (sesprio) {   // approved fields verbatim; LLM-origin fields take the writer's adjustment (when given)
        const next: SesPrio = { ...sesprio, origins: { ...sesprio.origins } };
        for (const f of ["context", "sub", "step"] as const) { const v = res.sesprio?.[f]?.trim(); if (v && sesprio.origins[f] !== "user") next[f] = v; }
        if (next.context || next.sub || next.step) appendFileSync(path, `\nSESPRIO ${JSON.stringify(next)}\n`);
      }
      { const sf = ctx.sessionManager.getSessionFile(); if (sf) appendFileSync(path, `\n${historyLine(sf)}\n`); }   // the new session shows this log as display-only history
      if (carry) appendFileSync(path, `\nMODEL ${JSON.stringify({ provider: carry.provider, id: carry.id, level: pi.getThinkingLevel() })}\n`);   // last line: the new session re-applies it
      const nRoad = rows.length ? markRoadmap(roadFile, rows, res.k_roadmap) : 0;
      const kStash = [...new Set(res.k_stash)].filter(i => i >= 0 && i < stash.length);
      if (kStash.length) pi.events.emit("stash:mark-k", kStash);
      const summary = `[k] roadmap ${nRoad} · stash ${kStash.length}`;

      if (goMatch && !res.ready) {   // blockers: the handover runs anyway (box, Sonnet for the answer, deadline), this session stays open
        const blockers = res.blockers;
        const cwd = ctx.cwd, model = carry, level = pi.getThinkingLevel();   // captured: ctx goes stale after /clear, /new, /resume
        const uiRaw = ctx.ui;
        const ui = { status: (t?: string) => { try { ctx.ui.setStatus("handover", t); } catch { /* stale ctx */ } }, notify: (m: string, l: "info" | "warning" | "error" = "info") => { try { ctx.ui.notify(m, l); } catch { /* stale ctx */ } } };
        let deadline = blockerDeadline(Date.now(), isAfk());
        let answer = "", hidden = false, launched = false, closeBox: (() => void) | undefined;
        const start = async (why: string) => {
          if (launched) return; launched = true; clearInterval(tick); pendingStart = undefined; ui.status(undefined); closeBox?.(); barReload(uiRaw, false);
          const at = new Date().toTimeString().slice(0, 5);
          const typed = await gate(uiRaw);
          const prompt = firstPrompt({ task, path, blockers, answer, overriddenAt: at, typed });
          const r = await launchInTerminal({ cwd, prompt, path, model, level });
          if (r.id) ui.notify(`new session launched (${why}) in Terminal window ${r.id}: ${path}`, "info");
          else ui.notify(`launch failed (${why}): ${r.error ?? "no window id"} — run it yourself: ${r.sh}`, "error");
        };
        pendingStart = () => start("pi exits");
        const tick = setInterval(() => {
          if (isAfk()) deadline = Math.min(deadline, blockerDeadline(Date.now(), true));   // AFK switched on while waiting: short grace, then start
          if (Date.now() >= deadline) { void start("deadline"); return; }
          ui.status(`new session starts in ${mmss(deadline - Date.now())}`);
        }, 1000);
        tick.unref?.();
        const box = async () => {
          while (!launched && !hidden) {
            const r: { action: "start" | "hide" | "answer"; text: string } = await ctx.ui.custom(
              (tui, theme, _kb, done) => { closeBox = () => { closeBox = undefined; done({ action: "start", text: "" }); }; return new BlockerBox(tui, theme, (v) => { closeBox = undefined; done(v); }, path, blockers, () => deadline); },
              { overlay: true, overlayOptions: { anchor: "bottom-center", width: "90%", margin: { bottom: 3 } } },
            );
            if (!r || launched) break;
            if (r.action === "hide") { hidden = true; ui.notify(`blocker box hidden: the new session still starts at ${new Date(deadline).toTimeString().slice(0, 5)}`, "info"); break; }
            answer = r.text;
            if (r.action === "answer") {   // the user's text goes to Sonnet (never the main model); the deadline pauses while it works; its resolution lands in the file, then start
              clearInterval(tick); writing(uiRaw, "Sonnet addressing the blockers", "answer");
              const out = await runRunner(runnerBlockerPrompt({ path, blockers, answer, cwd }), cwd, (m) => ui.notify(m, "warning"));
              writing(uiRaw, undefined);
              try { if (out.trim() && !readFileSync(path, "utf8").includes("BLOCKER RESOLUTION")) appendFileSync(path, `\n\n${out.trim()}\n`); } catch (e) { ui.notify(`could not append the resolution: ${String(e).slice(0, 120)}`, "warning"); }
            }
            await start(r.action === "answer" ? "answered" : "start now");
          }
        };
        barReload(uiRaw, true);   // the countdown lives in this module: a reload would cancel the start
        void box();
        return;
      }

      let choice: "clear" | "stay" = "clear";
      if (!(goMatch && res.ready)) {
        choice = await ctx.ui.custom(
          (tui, theme, _kb, done) => new HandoverDialog(tui, theme, done, path, res, summary),
          { overlay: true, overlayOptions: { anchor: "bottom-center", width: "90%", margin: { bottom: 3 } } },
        );
      }
      if (choice !== "clear") { ctx.ui.notify(path, "info"); return; }
      const typed = await gate(ctx.ui);
      await ctx.newSession({
        withSession: async (c) => {
          const extra = typed ? `\n\nThe user typed this while the handover was being written (part of the task):\n${typed}` : "";
          if (goMatch && task) await c.sendUserMessage(`Implement: ${task}\n\nwith this context: ${path}${extra}`);
          else await c.sendUserMessage(`Continue from the handover: ${path}${extra}`);   // never prefill the input box
        },
      });
      }
  };

  // "/handover [flags]" typed into Ω of a question box: the question tool emits this once the answers are in; run as if typed.
  pi.events.on("handover:request", (d: any) => {
    const c = d?.ctx; if (!c) return;
    const cc = { ...c, ui: c.ui, cwd: c.cwd, model: c.model, modelRegistry: c.modelRegistry, sessionManager: c.sessionManager,
      isIdle: () => c.isIdle(), hasPendingMessages: () => c.hasPendingMessages(),
      waitForIdle: async () => { while (!c.isIdle()) await new Promise((r) => setTimeout(r, 200)); } };
    void run(String(d.args ?? ""), cc).catch((e) => { try { c.ui.notify(`/handover from Ω failed: ${e instanceof Error ? e.message : String(e)}`, "error"); } catch { /* stale ctx */ } });
  });

  // Plain text "handover go[: task]" (no slash) does exactly what "/handover go[: task]" does.
  pi.on("input", async (e: any, ctx: any) => {
    if (e.source === "extension") return { action: "continue" as const };
    const m = /^handover\s+(.+)$/is.exec(String(e.text ?? "").trim());
    if (!m || !parseGoExplicit(m[1]).go) return { action: "continue" as const };
    const cc = { ...ctx, ui: ctx.ui, cwd: ctx.cwd, model: ctx.model, modelRegistry: ctx.modelRegistry, sessionManager: ctx.sessionManager,
      isIdle: () => ctx.isIdle(), hasPendingMessages: () => ctx.hasPendingMessages(),
      waitForIdle: async () => { while (!ctx.isIdle()) await new Promise((r) => setTimeout(r, 200)); } };
    void run(m[1], cc).catch((err) => { try { ctx.ui.notify(`handover go failed: ${err instanceof Error ? err.message : String(err)}`, "error"); } catch { /* stale ctx */ } });
    return { action: "handled" as const };
  });

  pi.registerCommand("handover", {
    description: "LLM handover incl. roadmap, SesPrio+ & stash (is preserved) | /handover = go (default; 'go:' optional) [hai|son|op|fab|v|h|s|o|f|escalate] go: [continuation prompt]",
    handler: (args, ctx) => run(args, ctx),
  });
}
