// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Detached checker of the session-close guard (spawned by session_close_guard.ts after a pi session closed with open rows).
//   node session_close_check.ts --companion <file> --id <session id> --cwd <dir> [--session-file <jsonl>]
// Per open row (never #handover-intended ones): the local model host (idle: up and not busy) else Haiku 5.5; whichever cannot
// verify (unsure) escalates to Sonnet 5.5 (also rows tagged #check:sonnet). Evidence includes the same row done in other sessions. Verdict done → the row becomes `- [k]`; anything left open/unsure →
// ONE popup. Companion rows can hold private notes: only your local model host or Anthropic models ever see them.
//
// Local model host (optional rung; every variable unset = the rung is skipped and the ladder starts at Haiku):
//   PI_LOCAL_LLM_HOSTS       comma list of hosts to ssh to for the load check; empty/unset = no local rung at all
//   PI_LOCAL_LLM_SSH_USER    ssh user for those hosts (default: the current ssh config)
//   PI_LOCAL_LLM_SSH_KEY     ssh identity file for those hosts (default: ssh config / agent)
//   PI_LOCAL_LLM_STATUS_CMD  shell command whose first output word-pair must read "<name> up" for the host to count as up
//                            (unset = no up-check; the ssh load check still has to answer)
//   PI_LOCAL_LLM_URL         Ollama-style chat endpoint (default http://localhost:11434/api/chat)
//   PI_LOCAL_LLM_MODEL       model name sent to that endpoint (default qwen3.6:35b; only used when PI_LOCAL_LLM_HOSTS is set)
//   PI_LOCAL_LLM_OFF_FLAG    file whose existence switches the local rung off (default ~/.pi/local-llm-off)
//   PI_LOCAL_LLM_BACKLOG_SSH ssh destination of a host that queues checks (verbs cc-put/cc-get/cc-run); unset = direct calls
//   PI_BUSY_PROBE_CMD        shell command printing "true" while the user is busy in another overlay (popup waits); unset = never busy

import { createHash } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { companionPath } from "./roadmap_blocks.ts";
import { launchScriptText, shq } from "./handover_runner.ts";
import { cleanTitle, markKept, openForClose, pinnedItems, popupLines, type OpenItem, type Verdict } from "./session_close_rows.ts";

export type By = "local" | "haiku" | "sonnet";
export interface Checked { item: OpenItem; verdict: Verdict; why: string; by: By | "none" }
export interface Deps {
  localUp(): Promise<boolean>;
  local(prompt: string): Promise<string>;
  claude(model: string, prompt: string): Promise<string>;
  popup(title: string, body: string, companion: string, details?: string, ctx?: PopupCtx): Promise<void>;
  log(line: string): void;
  backlog?: Backlog;   // the local host's backlog: when set, local verdicts come from there (queued, run when the host is free) instead of a direct call
  sleep?(ms: number): Promise<void>;
  waitIdle?(): Promise<void>;   // resolves once the user is not typing (popup must not steal the keyboard)
  status?(s: StatusEntry): void;   // one line in a menu widget (reads status.json)
}

/** The close-check job on the local host's backlog (verbs cc-put / cc-get / cc-run). */
export interface Backlog {
  submit(jobId: string, prompts: Record<string, string>): Promise<boolean>;   // false = host unreachable (off): retried later
  run(): Promise<void>;                                                         // starts the runner; no-op while one is active
  fetch(jobId: string): Promise<Record<string, string> | undefined>;           // undefined = not finished yet
}
export const BACKLOG_POLL_MS = 60_000, BACKLOG_MAX_MS = 48 * 3_600_000;

const promptKey = (prompt: string): string => createHash("sha1").update(prompt).digest("hex").slice(0, 16);

/** Queues the prompts on the local host's backlog and polls until every answer is there (hours are fine: the host may be off until a nightly run).
 *  Gives up after BACKLOG_MAX_MS and returns what exists; callers escalate the rest to Claude. */
export async function viaBacklog(jobId: string, prompts: string[], deps: Deps, o: { pollMs?: number; maxMs?: number; now?: () => number } = {}): Promise<Record<string, string>> {
  const b = deps.backlog!, now = o.now ?? Date.now, sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const jobs = Object.fromEntries(prompts.map(p => [promptKey(p), p]));
  const start = now();
  let submitted = false, got: Record<string, string> = {};
  for (;;) {
    try {
      if (!submitted) submitted = await b.submit(jobId, jobs);
      if (submitted) {
        await b.run();
        got = (await b.fetch(jobId)) ?? got;
        if (Object.keys(jobs).every(k => k in got)) return got;
      }
    } catch (e) { deps.log(`  backlog: ${String((e as Error)?.message ?? e).slice(0, 120)}`); }
    if (now() - start > (o.maxMs ?? BACKLOG_MAX_MS)) return got;
    await sleep(o.pollMs ?? BACKLOG_POLL_MS);
  }
}

/** What the popup buttons need: restore = `pi --session` in a new Terminal window (no model call until the user types); why = the checkers' reasoning
 *  written to a file and opened in a new pi session he can continue. */
export interface PopupCtx { id: string; cwd: string; sessionFile?: string; why?: string; highlight?: string[]; all?: { body: string; details: string; hidden: number };
  rows?: { title: string; detail: string }[]; tick?: (indices: number[]) => void }   // rows = one checkbox each in the dialog; tick = called with the indices the user ticked (marks them [x])   // highlight = titles of the rows still open: the restored session opens its roadmap with them marked

/** argv of the restored session's `pi`: with open rows the titles go to <dir>/<id>-highlight.json and PI_ROADMAP_HIGHLIGHT points theonething-extension at it. */
export function restorePiArgs(ctx: PopupCtx, dir: string = LOG_DIR()): string[] {
  const pi = ["pi", "--session", shq(ctx.sessionFile || ctx.id)];
  if (!ctx.highlight?.length) return pi;
  const f = join(dir, `${ctx.id}-highlight.json`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(f, JSON.stringify(ctx.highlight), "utf8");
  return ["env", `PI_ROADMAP_HIGHLIGHT=${shq(f)}`, ...pi];
}

export const MODELS = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5" } as const;
const localUrl = (): string => process.env.PI_LOCAL_LLM_URL || "http://localhost:11434/api/chat";
const localModel = (): string => process.env.PI_LOCAL_LLM_MODEL || "qwen3.6:35b";

const VERDICTS: readonly string[] = ["done", "open", "unsure"];

// A "done" whose own reason denies the work (a checker once said done while its reason denied the work) is not trusted.
const DENIES = /\b(no|not|nothing|none|never|only replied|without)\b|n't\b/i;
const guard = (v: { verdict: Verdict; why: string }): { verdict: Verdict; why: string } =>
  v.verdict === "done" && DENIES.test(v.why) ? { verdict: "unsure", why: `(done contradicted by its reason) ${v.why}` } : v;

export function parseVerdict(text: string): { verdict: Verdict; why: string } {
  return guard(parseRaw(text));
}

function parseRaw(text: string): { verdict: Verdict; why: string } {
  const json = /\{[^{}]*\}/.exec(text ?? "")?.[0];
  if (json) {
    try {
      const j = JSON.parse(json);
      const v = String(j.verdict ?? "").toLowerCase();
      if (VERDICTS.includes(v)) return { verdict: v as Verdict, why: String(j.why ?? "").slice(0, 300) };
    } catch { /* fall through to the bare word */ }
  }
  const w = /verdict\W+(done|open|unsure)\b/i.exec(text ?? "")?.[1];
  return { verdict: (w?.toLowerCase() as Verdict) ?? "unsure", why: (text ?? "").trim().slice(0, 300) };
}

/** Checker order for one row: default local host (only when up) → Haiku → Sonnet; #check:haiku skips the local host; #check:sonnet = Sonnet only. */
export function attemptOrder(item: OpenItem, localUp: boolean): By[] {
  if (item.checker === "sonnet") return ["sonnet"];
  if (item.checker === "haiku") return ["haiku", "sonnet"];
  return localUp ? ["local", "haiku", "sonnet"] : ["haiku", "sonnet"];
}

export function buildPrompt(item: OpenItem, evidence: string): string {
  const [first, ...more] = item.text.split("\n");
  return [
    "You verify whether ONE open to-do row of a software work session is already DONE. Judge only from the evidence below.",
    'Reply with exactly one line of JSON, reason first: {"why":"<max 20 words, what the evidence shows>","verdict":"done|open|unsure"}',
    "done = the evidence clearly shows THIS row's work finished. open = not finished, or the evidence never mentions this work. unsure = the evidence cannot decide.",
    "",
    `SECTION: ${item.section}`,
    `ROW: ${first}`,
    ...(more.length ? [`MORE: ${more.join(" / ")}`] : []),
    ...(item.notes.length ? [`NOTES: ${item.notes.map(n => n.trim()).join(" / ")}`] : []),
    "",
    "EVIDENCE:",
    evidence,
  ].join("\n");
}

/** Runs the checkers in order; first sure verdict wins. A checker that cannot verify (unsure) escalates one rung
 *  (local → Haiku → Sonnet, was straight to Sonnet); a checker that fails (error) hands over to the next one. Never throws: all failing → unsure. */
export async function checkItem(item: OpenItem, evidence: string, deps: Deps, localUp: boolean): Promise<Omit<Checked, "item">> {
  const prompt = buildPrompt(item, evidence);
  const errors: string[] = [];
  let last: { verdict: Verdict; why: string; by: By } | undefined;
  const order = attemptOrder(item, localUp);
  for (let i = 0; i < order.length; i++) {
    const by = order[i];
    try {
      const reply = by === "local" ? await deps.local(prompt) : await deps.claude(MODELS[by], prompt);
      const v = parseVerdict(reply);
      last = { ...v, by };
      deps.log(`  ${by}: ${v.verdict} — ${v.why.replace(/\s+/g, " ").slice(0, 160)}`);
      if (v.verdict !== "unsure") return last;
    } catch (e) {
      const m = `${by}: ${String((e as Error)?.message ?? e).slice(0, 160)}`;
      errors.push(m); deps.log(`  ${m}`);
    }
  }
  return last ?? { verdict: "unsure", why: errors.join("; ") || "no checker answered", by: "none" };
}

const SESSION_TAIL_LINES = 40, SESSION_TAIL_CHARS = 6000, FILE_LIMIT = 10;

const OTHER_DAYS = 21, OTHER_MAX = 5;

/** Rows with the same clean title already ticked ([x]) or judged done ([k]) in another session's companion file
 *  ("maybe another session did it"). Companion files untouched for 3 weeks are skipped. */
export function otherSessionsDone(rowText: string, roadmapsDir: string, self: string): string[] {
  const want = cleanTitle(rowText).toLowerCase();
  if (want.length < 6) return [];
  const hits: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(roadmapsDir).filter(n => /^companion_.*\.md$/.test(n)); } catch { return []; }
  for (const n of names) {
    const f = join(roadmapsDir, n);
    if (f === self) continue;
    try {
      if (Date.now() - statSync(f).mtimeMs > OTHER_DAYS * 86_400_000) continue;
      for (const l of readFileSync(f, "utf8").split("\n")) {
        const m = /^\s*- \[([xXkK])\] ?(.*)$/.exec(l);
        if (m && cleanTitle(m[2]).toLowerCase() === want) hits.push(`${n}: [${m[1].toLowerCase()}] ${l.trim().slice(0, 200)}`);
      }
    } catch { /* unreadable */ }
    if (hits.length >= OTHER_MAX) break;
  }
  return hits;
}

/** Evidence the checker may use: files named in the row, the same row done in other sessions, git log of the cwd, the tail of the session log. */
export function gatherEvidence(item: OpenItem, o: { cwd: string; sessionFile?: string; companion?: string }, sh: (cmd: string, args: string[], cwd: string) => string = gitSync): string {
  const parts: string[] = [];
  const hay = [item.text, ...item.notes].join("\n");
  const files = [...new Set((hay.match(/(?<![\w.])(?:~\/|\/)[\w.@+\-\/]+/g) ?? []).map(f => f.replace(/[.,;:)]+$/, "")))].slice(0, FILE_LIMIT);
  // only paths inside the cwd, none with a dot segment (.ssh, .git, .env ...); never file contents: exists + mtime + size
  const root = resolve(o.cwd);
  const inside = files.filter(f => {
    const p = resolve(f.startsWith("~/") ? join(homedir(), f.slice(2)) : f);
    return p.startsWith(root + sep) && !relative(root, p).split(sep).some(seg => seg.startsWith("."));
  });
  if (inside.length) parts.push("FILES NAMED IN THE ROW:", ...inside.map(f => {
    try {
      const st = statSync(resolve(f.startsWith("~/") ? join(homedir(), f.slice(2)) : f));
      return `${f}: exists, modified ${st.mtime.toISOString()}${st.isFile() ? `, ${st.size} bytes` : ""}`;
    } catch { return `${f}: MISSING`; }
  }));
  if (o.companion) {
    const other = otherSessionsDone(item.text, dirname(o.companion), o.companion);
    if (other.length) parts.push("", "THE SAME ROW IN OTHER SESSIONS (ticked [x] by the user, or [k] = judged done by a checker):", ...other);
  }
  try { const g = sh("git", ["log", "--date=short", "--format=%h %ad %s", "-n", "15"], o.cwd).trim(); if (g) parts.push("", `GIT LOG (${o.cwd}):`, g); } catch { /* no git repo */ }
  if (o.sessionFile && existsSync(o.sessionFile)) {
    try {
      const tail = readFileSync(o.sessionFile, "utf8").split("\n").filter(Boolean).slice(-SESSION_TAIL_LINES).map(l => l.slice(0, 300)).join("\n");
      parts.push("", "SESSION LOG TAIL:", tail.slice(-SESSION_TAIL_CHARS));
    } catch { /* unreadable log */ }
  }
  return parts.join("\n") || "(no evidence available)";
}

function gitSync(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, { cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
}

/** The session was merged into another one (/merge appended a compaction entry with details.mergedAt to its log): its work lives there now. */
export function isMerged(sessionFile: string | undefined): boolean {
  if (!sessionFile || !existsSync(sessionFile)) return false;
  try {
    for (const l of readFileSync(sessionFile, "utf8").split("\n")) {
      if (!l.includes('"type":"compaction"') || !l.includes('"mergedAt"')) continue;
      try { if (JSON.parse(l)?.details?.mergedAt) return true; } catch { /* partial line */ }
    }
  } catch { /* unreadable log: treat as not merged */ }
  return false;
}

export interface RunOpts { companion: string; id: string; cwd: string; sessionFile?: string }

/** Whole check: returns what happened (the popup shows when something stays open/unsure). */
export async function runCheck(o: RunOpts, deps: Deps): Promise<{ results: Checked[]; marked: number; popup: boolean }> {
  if (isMerged(o.sessionFile)) { deps.log(`session ${o.id} was merged into another: skipped`); return { results: [], marked: 0, popup: false }; }
  const resolved = companionPath(dirname(o.companion), o.id);   // also selects a connected fork's own section for this process, the way pi did
  const file = existsSync(o.companion) ? o.companion : resolved;
  deps.log(`check ${o.id} · ${file}`);
  const items = existsSync(file) ? openForClose(readFileSync(file, "utf8")) : [];
  const pins = pinnedItems(o.sessionFile);   // unread responses: listed, never verified
  if (!items.length && !pins.length) { deps.log("nothing open"); return { results: [], marked: 0, popup: false }; }
  const up = !deps.backlog && items.length > 0 && items.some(i => attemptOrder(i, true)[0] === "local") ? await deps.localUp().catch(() => false) : false;
  deps.log(`${items.length} open item(s) + ${pins.length} pinned prompt(s) · local host ${deps.backlog ? "via backlog queue" : up ? "idle, used" : "off or busy, not used"}`);
  deps.status?.({ state: "checking", open: items.length + pins.length, by: up ? "local" : "haiku" });
  const results: Checked[] = [];
  const evidence = items.map(item => gatherEvidence(item, { ...o, companion: file }));
  let replies: Record<string, string> | undefined;
  if (deps.backlog) {
    const wantLocal = items.map((item, i) => attemptOrder(item, true)[0] === "local" ? buildPrompt(item, evidence[i]) : undefined).filter((p): p is string => !!p);
    if (wantLocal.length) {
      deps.status?.({ state: "checking", open: items.length + pins.length, by: "local backlog" });
      replies = await viaBacklog(`${o.id}-${Date.now()}`, wantLocal, deps);
      deps.log(`local backlog answered ${Object.keys(replies).length}/${wantLocal.length}`);
    }
  }
  for (const [i, item] of items.entries()) {
    deps.log(`[${item.section}] ${item.text.split("\n")[0].slice(0, 120)}`);
    const reply = replies?.[promptKey(buildPrompt(item, evidence[i]))];
    const d: Deps = replies ? { ...deps, local: async () => { if (reply === undefined) throw new Error("no local answer"); return reply; } } : deps;
    results.push({ item, ...(await checkItem(item, evidence[i], d, replies ? reply !== undefined : up)) });
  }
  const done = results.filter(r => r.verdict === "done").map(r => r.item);
  if (done.length) {
    const raw = readFileSync(file, "utf8"), next = markKept(raw, done);   // re-read: the file may have changed meanwhile
    if (next !== raw) writeFileSync(file, next, "utf8");
  }
  const left = [...results.filter(r => r.verdict !== "done").map(r => ({ item: r.item, verdict: r.verdict })), ...pins.map(item => ({ item, verdict: "open" as const }))];
  results.push(...pins.map(item => ({ item, verdict: "open" as const, why: "pinned: response not read yet", by: "none" as const })));
  const body = popupLines(left);
  deps.status?.({ state: "done", open: left.length, marked: done.length });   // before the popup: the menu line must not wait for a click
  if (left.length) { await deps.waitIdle?.(); await deps.popup(`Session ${o.id} closed with open items`, body.summary.join("\n"), file, body.details.join("\n"), { id: o.id, cwd: o.cwd, sessionFile: o.sessionFile, why: whyText(o.id, results), all: { body: body.all.summary.join("\n"), details: body.all.details.join("\n"), hidden: body.all.hidden }, rows: body.rows.map(r => ({ title: r.title, detail: r.detail })), tick: (idx) => { const f = readFileSync(file, "utf8"), n = markKept(f, idx.map(i => body.rows[i].item), "x"); if (n !== f) writeFileSync(file, n, "utf8"); }, highlight: left.map(l => cleanTitle(l.item.text)).filter(Boolean) }); }
  deps.log(`done: ${done.length} marked [k], ${left.length} left`);
  return { results, marked: done.length, popup: left.length > 0 };
}

const APPLE = 'on run argv\nset r to display dialog (item 2 of argv) with title (item 1 of argv) buttons {(item 3 of argv), "Restore session", "OK"} default button "OK" with icon note giving up after 600\nreturn button returned of r\nend run';
const APPLE_MORE = 'on run argv\nset items_ to rest of argv\nset r to choose from list items_ with title (item 1 of argv) with prompt "More" cancel button name "Back"\nif r is false then return "Back"\nreturn item 1 of r\nend run';
/** Checkbox dialog (NSAlert + scrolling stack of NSButton checkboxes). argv: title, rows JSON [{title, detail}], "1" = show detail lines.
 *  Prints {"button":"OK"|"Restore session"|"More…","checked":[indices]}. */
const APPLE_CHECKS = `ObjC.import("Cocoa");
function run(argv) {
  const rows = JSON.parse(argv[1]), details = argv[2] === "1";
  $.NSApplication.sharedApplication.activateIgnoringOtherApps(true);
  const alert = $.NSAlert.alloc.init;
  alert.messageText = argv[0];
  alert.informativeText = "Tick what is done.";
  const sym = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription("checklist", $());
  if (sym && !sym.isNull) alert.icon = sym;
  ["OK", "Restore session", "More…", "Later (30 min)"].forEach(b => alert.addButtonWithTitle(b));
  const stack = $.NSStackView.alloc.init;
  stack.orientation = 1; stack.alignment = 1; stack.spacing = 10;
  const boxes = rows.map(r => {
    const b = $.NSButton.checkboxWithTitleTargetAction($(details ? r.title + "\\n    " + r.detail : r.title), $(), $());
    b.cell.wraps = true;
    b.translatesAutoresizingMaskIntoConstraints = false;
    b.widthAnchor.constraintEqualToConstant(500).active = true;
    stack.addArrangedSubview(b);
    return b;
  });
  stack.setFrameSize(stack.fittingSize);
  const h = Math.min(stack.fittingSize.height, 320);
  const scroll = $.NSScrollView.alloc.initWithFrame($.NSMakeRect(0, 0, 520, h));
  scroll.hasVerticalScroller = true; scroll.drawsBackground = false;
  scroll.documentView = stack;
  alert.accessoryView = scroll;
  const code = alert.runModal;
  const button = ["OK", "Restore session", "More…", "Later (30 min)"][code - 1000] || "OK";
  return JSON.stringify({ button, checked: boxes.map((b, i) => b.state == 1 ? i : -1).filter(i => i >= 0) });
}`;
const MORE = { companion: "Open companion", why: "Why still open? (new pi session)", later: "Later (30 min)" } as const;
export const LATER_MS = 30 * 60_000;

/** Per open row: what the checkers concluded and why (the "subagents' thinking"), as plain text for the why-session. */
export function whyText(id: string, results: Checked[]): string {
  const rows = results.filter(r => r.verdict !== "done").map(r =>
    `- ${r.item.text.split("\n")[0]}\n    section ${r.item.section} · verdict ${r.verdict} · checked by ${r.by}\n    reason: ${r.why || "(none)"}`);
  return [`Close-check of session ${id}: rows still open or unsure.`, "", ...rows, "", `Full checker log: ${join(LOG_DIR(), `${id}.log`)}`].join("\n");
}

function sh(cmd: string, args: string[], env: NodeJS.ProcessEnv, input?: string): Promise<string> {
  return new Promise((res) => {
    const p = execFile(cmd, args, { env, encoding: "utf8", timeout: 30_000 }, (_e, out) => res(String(out ?? "").trim()));
    p.on("error", () => res(""));
    if (input !== undefined) p.stdin?.end(input); else p.stdin?.end();
  });
}

/** New Terminal window in cwd running argv (pi's own argv, nothing sent to a model until the user types), launched in the background via bg_terminal.py (no focus steal). Never throws. */
function openPi(cwd: string, argv: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const dir = join(homedir(), ".pi", "run", "launch");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `close-check-${Date.now()}.command`);
  writeFileSync(file, launchScriptText(cwd, argv), { encoding: "utf8", mode: 0o755 });
  return sh("python3", ["-I", join(homedir(), ".pi", "scripts", "bg_terminal.py"), file], env);
}

/** One dialog with clean titles. Buttons: "Restore session" (pi --session in a new Terminal window, no tokens), "More…" → list: "▸ Details" (reopens
 *  the dialog with tags/section/verdict, "▾ Hide details" folds back), "Open companion" (opens the file in its default editor), "Why still open?"
 *  (checker reasoning in a fresh pi session he can continue). */
export async function showPopup(title: string, body: string, companion: string, env: NodeJS.ProcessEnv = process.env, details = body, ctx?: PopupCtx): Promise<void> {
  const ask = (text: string) => new Promise<string>((res) =>
    execFile("osascript", ["-e", APPLE, title, text, "More…"], { env, encoding: "utf8", timeout: 620_000 }, (_err, stdout) => res(String(stdout ?? "").trim())));
  const checks = (rows: { title: string; detail: string }[], withDetails: boolean) => new Promise<string>((res) =>
    execFile("osascript", ["-e", APPLE_CHECKS, "-l", "JavaScript", title, JSON.stringify(rows), withDetails ? "1" : "0"], { env, encoding: "utf8", timeout: 620_000 }, (_err, stdout) => res(String(stdout ?? "").trim())));
  const more = (open: boolean, all: boolean) => new Promise<string>((res) =>
    execFile("osascript", ["-e", APPLE_MORE, title, open ? "▾ Hide details" : "▸ Details", ...(ctx?.all?.hidden && !ctx.rows ? [all ? "Show fewer" : `… and ${ctx.all.hidden} more (show all)`] : []), MORE.later, MORE.companion, MORE.why], { env, encoding: "utf8", timeout: 620_000 }, (_err, stdout) => res(String(stdout ?? "").trim())));
  // minimised: the dialog goes away and comes back after 30 min, once the busy probe is clear and the user is idle
  const later = async () => { await new Promise(r => setTimeout(r, LATER_MS)); await waitUntilIdle(); };
  let open = false, all = false;
  let left = ctx?.rows?.map((_, i) => i) ?? [];   // original row indices still listed (ticked rows leave the dialog)
  for (let i = 0; i < 20; i++) {
    let answer: string;
    if (ctx?.rows) {
      let parsed: { button?: string; checked?: number[] } = {};
      try { parsed = JSON.parse(await checks(left.map(i => ctx.rows![i]), open)); } catch { /* dialog gave up or closed: treat as OK */ }
      const ticked = (parsed.checked ?? []).map(i => left[i]);
      if (ticked.length) { ctx.tick?.(ticked); left = left.filter(i => !ticked.includes(i)); }
      answer = parsed.button ?? "OK";
      if (!left.length && !answer.includes("Restore")) return;
    } else answer = await ask(all && ctx?.all ? (open ? ctx.all.details : ctx.all.body) : open ? details : body);
    if (answer.includes("Restore session")) {
      if (ctx) await openPi(ctx.cwd, restorePiArgs(ctx), env);
      return;
    }
    if (answer.includes("Later")) { await later(); continue; }
    if (!answer.includes("More")) return;
    const pick = await more(open, all);
    if (pick === MORE.later) { await later(); continue; }
    if (pick.includes("Details")) { open = !open; continue; }
    if (pick.includes("show all") || pick === "Show fewer") { all = !all; continue; }
    if (pick === MORE.companion) { await sh("open", ["-t", companion], env); continue; }
    if (pick === MORE.why && ctx) {
      const f = join(LOG_DIR(), `${ctx.id}-why.txt`);
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, ctx.why ?? "(no reasoning recorded)", "utf8");
      await openPi(ctx.cwd, ["pi", shq(`Read ${f}: the close-check of session ${ctx.id} judged these rows still open or unsure. Explain, row by row, why each stays open and what evidence is missing; then wait for my decision.`)], env);
      continue;
    }
  }
}

/** ONE close dialog on screen at a time (live 2026-11-10: 12 stacked dialogs when many sessions closed together). The lock file
 *  `<dir>/popup.lock` holds "<pid> <session id>". Another session waits its turn; the same session never stacks a second dialog
 *  (returns false); a dead holder's lock is moved aside to popup.lock.stale and taken over. Returns true when `fn` ran. */
export async function withPopupLock(id: string, dir: string, fn: () => Promise<void>, o: { pollMs?: number; alive?: (pid: number) => boolean } = {}): Promise<boolean> {
  const lock = join(dir, "popup.lock"), poll = o.pollMs ?? 2_000;
  const alive = o.alive ?? ((pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } });
  mkdirSync(dir, { recursive: true });
  for (;;) {
    try { writeFileSync(lock, `${process.pid} ${id}`, { flag: "wx" }); break; }
    catch {
      let held = "";
      try { held = readFileSync(lock, "utf8"); } catch { continue; }   // released meanwhile: try again at once
      const [pid, holder] = [Number(held.split(" ")[0]), held.split(" ").slice(1).join(" ")];
      if (holder === id && alive(pid)) return false;
      if (!alive(pid)) { try { renameSync(lock, `${lock}.stale`); } catch { /* another waiter took it */ } continue; }
      await new Promise(r => setTimeout(r, poll));
    }
  }
  try { await fn(); return true; }
  finally { try { renameSync(lock, `${lock}.released`); } catch { /* already gone */ } }
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((res) => execFile(cmd, args, { encoding: "utf8", timeout: 20_000 }, (_e, out) => res(String(out ?? ""))));
}

/** Menu toggle "local model host off" = flag file (PI_LOCAL_LLM_OFF_FLAG, default ~/.pi/local-llm-off): nothing may use the local host. */
export const localLlmDisabled = (flag: string = process.env.PI_LOCAL_LLM_OFF_FLAG || join(homedir(), ".pi", "local-llm-off")): boolean => existsSync(flag);

const localHosts = (): string[] => (process.env.PI_LOCAL_LLM_HOSTS ?? "").split(",").map(h => h.trim()).filter(Boolean);

/** Never wakes the host. No hosts configured → false (rung skipped). Status command (when set) must report "up"; load comes over ssh (first host that answers). */
export async function localIdle(): Promise<boolean> {
  const hosts = localHosts();
  if (!hosts.length || localLlmDisabled()) return false;
  const statusCmd = process.env.PI_LOCAL_LLM_STATUS_CMD;
  const st = statusCmd ? await run("sh", ["-c", statusCmd]) : "x up";
  const user = process.env.PI_LOCAL_LLM_SSH_USER, key = process.env.PI_LOCAL_LLM_SSH_KEY;
  for (const host of hosts) {
    const load = await run("ssh", [...(key ? ["-i", key, "-o", "IdentitiesOnly=yes"] : []), "-o", "BatchMode=yes", "-o", "ConnectTimeout=6", user ? `${user}@${host}` : host, "cat", "/proc/loadavg"]);
    if (load.trim()) return localIdleFrom(st, load);
  }
  return false;
}

async function localChat(prompt: string): Promise<string> {
  const r = await fetch(localUrl(), {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(180_000),
    body: JSON.stringify({ model: localModel(), stream: false, think: false, format: "json", options: { temperature: 0 }, messages: [{ role: "user", content: prompt }] }),
  });
  if (!r.ok) throw new Error(`local model host HTTP ${r.status}`);
  return String(((await r.json()) as any)?.message?.content ?? "");
}

export const LIMIT_RE = /usage limit|limit reached|rate.?limit|quota|out of (extra )?usage|credit balance|\b429\b|overloaded/i;
const WAIT_MAX_MS = 12 * 3_600_000, WAIT_STEP_MS = 10 * 60_000;

/** Runs `call`; when Claude has no tokens left (limit/quota text in the failure), waits and retries instead of giving up.
 *  Waits until the reset time named in the message when it parses ("resets 3pm", "|<epoch>"), else 10 min steps; gives up after 12 h. */
export async function withTokenWait<T>(call: () => Promise<T>, o: { sleep?: (ms: number) => Promise<void>; now?: () => number; log?: (l: string) => void } = {}): Promise<T> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms))), now = o.now ?? Date.now;
  const start = now();
  for (;;) {
    try { return await call(); }
    catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (!LIMIT_RE.test(msg) || now() - start > WAIT_MAX_MS) throw e;
      const wait = resetDelay(msg, now()) ?? WAIT_STEP_MS;
      o.log?.(`  no Claude tokens (${msg.slice(0, 100)}): waiting ${Math.round(wait / 60_000)} min`);
      await sleep(wait);
    }
  }
}

/** ms until the reset the message names ("|<epoch seconds>" or "resets 3pm" / "resets 15:00"), +1 min; undefined when none. */
export function resetDelay(msg: string, nowMs: number): number | undefined {
  const ep = /\|(\d{10})\b/.exec(msg)?.[1];
  if (ep) return Math.max(60_000, Number(ep) * 1000 - nowMs + 60_000);
  const m = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(msg);
  if (!m) return undefined;
  let h = Number(m[1]); const min = Number(m[2] ?? 0), ap = m[3]?.toLowerCase();
  if (ap === "pm" && h < 12) h += 12; if (ap === "am" && h === 12) h = 0;
  const t = new Date(nowMs); t.setHours(h, min, 0, 0);
  if (t.getTime() <= nowMs) t.setDate(t.getDate() + 1);
  return t.getTime() - nowMs + 60_000;
}

function claudeText(model: string, prompt: string): Promise<string> {
  return new Promise((res, rej) => {
    const p = spawn("claude", ["-p", "--model", model, "--tools", "", "--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands", "--output-format", "text"], { cwd: "/tmp", stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { p.kill("SIGKILL"); rej(new Error(`${model} timed out`)); }, 240_000);
    p.stdout.on("data", d => { out += d; }); p.stderr.on("data", d => { err += d; });
    p.on("error", e => { clearTimeout(timer); rej(e); });
    p.on("close", (code) => { clearTimeout(timer); code === 0 ? res(out) : rej(new Error(`${model} exit ${code}: ${(out + err).slice(-200)}`)); });
    p.stdin.end(prompt);
  });
}

export interface StatusEntry { state: "checking" | "done"; open: number; marked?: number; by?: string; at?: number }

/** status.json = { <session id>: StatusEntry }, rewritten atomically; entries older than a day drop out. */
export function writeStatus(dir: string, id: string, s: StatusEntry): void {
  const f = join(dir, "status.json");
  let all: Record<string, StatusEntry> = {};
  try { all = JSON.parse(readFileSync(f, "utf8")); } catch { /* first write */ }
  const now = Date.now();
  for (const [k, v] of Object.entries(all)) if (now - (v.at ?? 0) > 86_400_000) delete all[k];
  all[id] = { ...s, at: now };
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(all, null, 1)); renameSync(tmp, f);
}

/** Idle compute = the host already up (never woken for a check) and load under 1.5 (a running backlog makes it busy → Haiku). Status reads "<name> up …". */
export function localIdleFrom(statusOut: string, loadOut: string): boolean {
  if (!/^\S+ up\b/i.test(statusOut.trim())) return false;
  const load = parseFloat(loadOut.trim().split(/\s+/)[0]);
  return Number.isFinite(load) && load < 1.5;
}

export const LOG_DIR = () => join(homedir(), ".local", "share", "session-close-guard");

const backlogSsh = (dest: string, verb: string, input?: string): Promise<{ code: number; out: string }> => new Promise((res) => {
  const p = execFile("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", dest, verb],
    { encoding: "utf8", timeout: 3_600_000, maxBuffer: 8 << 20 }, (err, out) => res({ code: err ? Number((err as any).code ?? 1) : 0, out: String(out ?? "") }));
  p.stdin?.end(input ?? "");
});

/** Backlog on the host named by PI_LOCAL_LLM_BACKLOG_SSH (an ssh alias; the host decides what cc-put / cc-run / cc-get do). */
export const realBacklog = (dest: string): Backlog => ({
  submit: async (jobId, prompts) => (await backlogSsh(dest, `cc-put ${jobId}`, JSON.stringify(prompts))).code === 0,
  run: async () => { await backlogSsh(dest, "cc-run"); },
  fetch: async (jobId) => { const r = await backlogSsh(dest, `cc-get ${jobId}`); return r.code === 0 ? JSON.parse(r.out) : undefined; },
});

/** True while PI_BUSY_PROBE_CMD (a shell command) prints "true": the user is busy in another overlay and must not be interrupted. Unset/failing → false. */
export async function focusWindowOpen(): Promise<boolean> {
  const cmd = process.env.PI_BUSY_PROBE_CMD;
  return cmd ? (await run("sh", ["-c", cmd])).trim().endsWith("true") : false;
}

/** Resolves once the busy probe is clear and the keyboard/mouse have been idle ≥ 30 s (HIDIdleTime), at the latest after 30 min. */
export async function waitUntilIdle(): Promise<void> {
  const until = Date.now() + 30 * 60_000;
  while (Date.now() < until) {
    const out = await run("ioreg", ["-c", "IOHIDSystem", "-d", "4"]);
    const ns = Number(/"HIDIdleTime" = (\d+)/.exec(out)?.[1] ?? 0);
    if (ns / 1e9 >= 30 && !(await focusWindowOpen())) return;
    await new Promise(r => setTimeout(r, 10_000));
  }
}

export function realDeps(id: string): Deps {
  mkdirSync(LOG_DIR(), { recursive: true });
  const logFile = join(LOG_DIR(), `${id}.log`);
  const log = (l: string) => { try { appendFileSync(logFile, `${new Date().toISOString()} ${l}\n`); } catch { /* no log */ } };
  return {
    localUp: localIdle, local: localChat, backlog: process.env.PI_LOCAL_LLM_BACKLOG_SSH && !localLlmDisabled() ? realBacklog(process.env.PI_LOCAL_LLM_BACKLOG_SSH) : undefined, waitIdle: waitUntilIdle, claude: (m, p) => withTokenWait(() => claudeText(m, p), { log }), popup: async (t, b, c, d, x) => { await withPopupLock(id, LOG_DIR(), () => showPopup(t, b, c, process.env, d, x)); },
    log,
    status: (st) => { try { writeStatus(LOG_DIR(), id, st); } catch { /* no menu line */ } },
  };
}

function arg(argv: string[], name: string): string | undefined { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; }

export async function main(argv: string[]): Promise<number> {
  const companion = arg(argv, "companion"), id = arg(argv, "id"), cwd = arg(argv, "cwd") ?? process.cwd();
  if (!companion || !id) { console.error("usage: session_close_check.ts --companion <file> --id <session id> [--cwd <dir>] [--session-file <jsonl>]"); return 2; }
  const deps = realDeps(id);
  try { await runCheck({ companion, id, cwd, sessionFile: arg(argv, "session-file") }, deps); return 0; }
  catch (e) { deps.log(`FAILED: ${String((e as Error)?.stack ?? e).slice(0, 600)}`); return 1; }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
