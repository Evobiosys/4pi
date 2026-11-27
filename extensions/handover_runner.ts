// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Pure helpers for /handover go (handover-extension.ts): who writes the handover, when a blocked handover starts anyway,
 * how the new session is launched. No pi imports, so they are unit-testable (handover_runner_test.ts).
 *
 * A handover must always RUN. With blockers the old session stays open,
 * a box gives the user 10 min (AFK: 1 min) to answer; the answer goes to a Sonnet subagent, never to the main model; then the
 * new session starts in a new Terminal window with the same model. The handover text itself is written by Sonnet when
 * the main session's prompt cache has gone cold (older than CACHE_MINUTES), reading only the last reply + the files it names.
 */
import { existsSync, readdirSync, renameSync, readFileSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";

export const RUNNER_MODEL = "claude-bridge/claude-sonnet-5-5";
export const CACHE_MINUTES = 5;          // Anthropic prompt cache TTL: within it the main model re-reads its context for free
export const BLOCKER_MINUTES = 10;       // The user present: time to answer the blockers before the new session starts anyway
export const BLOCKER_MINUTES_AFK = 1;    // The user AFK: a short grace, then start (the handover runs regardless)

export type Writer = "main" | "runner";

/** Main model writes while its cache is warm, it is itself a small model, or no reply time is known; otherwise the Sonnet runner writes (no main-model tokens). */
export function writerChoice(o: { lastAssistantAt?: number; now: number; modelId?: string; force?: Writer }): Writer {
  if (o.force) return o.force;
  if (/sonnet|haiku/i.test(o.modelId ?? "")) return "main";
  if (o.lastAssistantAt === undefined) return "main";   // nothing to judge the cache by: the path that always works
  return o.now - o.lastAssistantAt <= CACHE_MINUTES * 60_000 ? "main" : "runner";
}

/** Deadline (ms epoch) after which a blocked handover launches anyway. */
export const blockerDeadline = (now: number, afk: boolean): number => now + (afk ? BLOCKER_MINUTES_AFK : BLOCKER_MINUTES) * 60_000;

/** "ok" / "good" / "go" … = the user saying the blockers are fine: start at once, no subagent. */
export const isApproval = (text: string): boolean => /^\s*(ok(ay)?|good|go|yes|fine|start|continue|proceed|alright|y)\s*[.!]*\s*$/i.test(text);

export const mmss = (ms: number): string => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

/** THIS session's older handovers (the ones it wrote or was started from) get the old_ prefix (an unused handover is marked old_ in its title); other sessions' files in the same cwd stay (they may still wait on them). Returns the renames. */
export function renameOldHandovers(cwd: string, keep: string, own: Iterable<string>): [string, string][] {
  const out: [string, string][] = [];
  let names: string[] = []; try { names = readdirSync(cwd); } catch { return out; }
  const mine = new Set([...own].map(p => basename(p)));
  for (const n of names) {
    if (!/^HANDOVER-\d{8}_\d{4}(_[a-z0-9]+)?\.txt$/.test(n) || n === basename(keep) || !mine.has(n)) continue;
    const to = join(cwd, `old_${n}`);
    if (existsSync(to)) continue;
    try { renameSync(join(cwd, n), to); out.push([n, `old_${n}`]); } catch { /* keep going */ }
  }
  return out;
}

/** References to renamed handovers inside the new file follow the rename. */
export function patchRenamedRefs(file: string, renames: [string, string][]): number {
  if (!renames.length || !existsSync(file)) return 0;
  let raw = readFileSync(file, "utf8"), n = 0;
  for (const [from, to] of renames) { const parts = raw.split(from); if (parts.length > 1) { n += parts.length - 1; raw = parts.join(to); } }
  if (n) writeFileSync(file, raw, "utf8");
  return n;
}

/** The first prompt of the launched session. */
export function firstPrompt(o: { task: string; path: string; blockers: string[]; answer?: string; overriddenAt?: string; typed?: string }): string {
  const lines = [`Implement: ${o.task}`, "", `with this context: ${o.path}`];
  if (o.blockers.length) {
    const answered = !!o.answer?.trim();
    lines.push("", answered
      ? `Blockers the handover named; the user answered them in the blocker box (see BLOCKER RESOLUTION in the file${o.overriddenAt ? `, start at ${o.overriddenAt}` : ""}):`
      : `Blockers the handover named (not answered by the user before the start${o.overriddenAt ? ` at ${o.overriddenAt}` : ""}; decide on best guesses, list them afterwards as answered-by-guess, he re-answers later):`, ...o.blockers.map(b => `- ${b}`));
    if (answered) lines.push("", `The user's answer in the blocker box: ${o.answer!.trim()}`);
  }
  if (o.typed?.trim()) lines.push("", `The user typed this while the handover was being written (part of the task):`, o.typed.trim());
  return lines.join("\n");
}

/** `pi` argv for the new interactive session: same model (quoted: ids may hold ":") + thinking level via --thinking, the first prompt read from a file (quotes/newlines safe). */
export function launchArgv(o: { model?: { provider: string; id: string }; level?: string; promptFile: string }): string[] {
  const argv = ["pi"];
  if (o.model) argv.push("--model", shq(`${o.model.provider}/${o.model.id}`));
  if (o.level) argv.push("--thinking", shq(o.level));
  argv.push(`"$(cat ${shq(o.promptFile)})"`);
  return argv;
}
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** Content of the executable launch script (`open -g -a Terminal <file>.command` runs it: no activate, no command typed into a prompt). */
export function launchScriptText(cwd: string, argv: string[]): string {
  return `#!/bin/zsh -l\ncd ${shq(cwd)} || exit 1\nexec ${argv.join(" ")}\n`;
}

/** Window id from bg_terminal.py's last output line `LAUNCHED window <id>`; undefined on failure. */
export function parseLaunched(out: string): string | undefined {
  return /LAUNCHED window (\d+)/.exec(out)?.[1];
}

/** Headless Sonnet call (pi -p, no session, only the claude-bridge + rm-guard extensions). */
export function runnerArgv(o: { prompt: string; bridge: string; guard: string; model?: string }): string[] {
  return ["-p", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates", "-e", o.bridge, "-e", o.guard, "--model", o.model ?? RUNNER_MODEL, o.prompt];
}

/** Prompt for the runner that WRITES the handover: the main session's last reply (final report) replaces its context. */
/** "Launcher: new pi session window N from HANDOVER-x.txt" lines of a reply (trailing superscript digits after the filename are not part of it). */
export function launcherLines(text: string): { window: string; file: string }[] {
  return [...text.matchAll(/Launcher: new pi session window (\d+) from (HANDOVER-[^\s]+?\.txt)/g)].map(m => ({ window: m[1], file: m[2] }));
}

/** INTEGRATE instruction for a handover writer when the last reply names launcher lines; "" when none. The file resolves under cwd (also its old_ copy), else stays the bare name. */
export function integrateBlock(lastReply: string, cwd: string): string {
  const ls = launcherLines(lastReply);
  if (!ls.length) return "";
  const at = (f: string) => [join(cwd, f), join(cwd, "old_" + f)].find(existsSync) ?? f;
  return ["INTEGRATE: the last reply says earlier handover(s) started live session(s) in Terminal window(s). Read each file, carry its state and open items into the new handover, merge its open items, and name it as predecessor (never leave two parallel handovers unlinked):",
    ...ls.map(l => `- INTEGRATES ${at(l.file)} (session in Terminal window ${l.window}, started from it)`)].join("\n");
}

export function runnerWritePrompt(base: string, o: { lastReply: string; roadFile: string; sessionFile: string; cwd?: string }): string {
  return [
    "You are the handover runner (Sonnet), not the main session. Write the handover below WITHOUT reading the whole session log: your sources are (1) the main session's LAST REPLY (its final report) quoted at the end, (2) the files, paths, commits and PR links that reply names (read them), (3) the companion file " + o.roadFile + " (SesPrio+/roadmap/stash), (4) for GitHub work: the current PR / merge state via `gh pr list`/`gh pr view` and `git log` of the repo it names. Only when a specific fact the task needs is missing there, grep the session log " + (o.sessionFile || "(none)") + " for it (never read it whole).",
    "",
    base,
    ...(o.cwd && !base.includes("INTEGRATE:") && integrateBlock(o.lastReply, o.cwd) ? ["", integrateBlock(o.lastReply, o.cwd)] : []),
    "",
    "=== LAST REPLY OF THE MAIN SESSION (verbatim) ===",
    o.lastReply.trim() || "(the main session wrote no reply yet)",
    "=== END LAST REPLY ===",
  ].join("\n");
}

/** Prompt for the runner that ADDRESSES the blockers with the user's box text; it appends its resolution to the handover file. */
export function runnerBlockerPrompt(o: { path: string; blockers: string[]; answer: string; cwd: string }): string {
  return [
    `The user answered the blockers of a pi session handover. Handover file: ${o.path} (read it). Working directory: ${o.cwd}.`,
    "Blockers:", ...o.blockers.map(b => `- ${b}`),
    "", `The user's answer (verbatim): ${o.answer.trim()}`,
    "",
    "Do what the answer asks that can be done in files or git now (small, reversible; never delete, never push, never merge). Then APPEND to the handover file a section",
    `"BLOCKER RESOLUTION (${new Date().toISOString().slice(0, 16).replace("T", " ")})" with: each blocker -> what the user answered / what you did / what the new session must still do. Reply with that section only.`,
  ].join("\n");
}

/** pi-tui gives components local click coordinates (0-based line, column): the [ ⏎ Start now ] button sits on the last line, columns 2..2+width. */
export const START_BUTTON = "[ ⏎ Start now ]";
export function clickOnStart(e: { type: string; x: number; y: number }, lines: number): boolean {
  return e.type === "click" && e.y === lines - 1 && e.x >= 2 && e.x < 2 + START_BUTTON.length;
}

/** The handover path in a first prompt (any HANDOVER-*.txt, not just the stamped names): the "with this context:" marker first (paths with spaces), else the first bare token. */
export function handoverPathIn(prompt: string): string | undefined {
  const file = String.raw`HANDOVER-[^\s/]+?(?<!-first-prompt)\.txt`;   // any basename starting HANDOVER- (old_ copies never match: the prefix blocks it)
  return new RegExp(`with this context: ((?:[^\\n]*?/)?${file})`).exec(prompt)?.[1] ?? new RegExp(`(?<!\\S)(?:\\S*/)?${file}`).exec(prompt)?.[0];
}

/** Seconds a handover writer usually takes (first guess before any run is logged). */
export const DEFAULT_EST_SEC = { runner: 180, main: 120, answer: 60 } as const;
export type EstKind = keyof typeof DEFAULT_EST_SEC;

/** Median of the last 9 logged durations of one writer kind (floor 10 s); the default when nothing is logged yet. */
export function estimateSeconds(history: number[], kind: EstKind): number {
  const h = history.slice(-9).filter(n => Number.isFinite(n)).sort((a, b) => a - b);
  return h.length ? Math.max(10, h[Math.floor(h.length / 2)]) : DEFAULT_EST_SEC[kind];
}

export const fmtDur = (s: number): string => `${Math.floor(Math.max(0, s) / 60)}:${String(Math.floor(Math.max(0, s)) % 60).padStart(2, "0")}`;
