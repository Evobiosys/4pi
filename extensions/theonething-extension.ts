// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// /theonething + /sesprio — the one thing (1Prio) + session/roadmap (SesPrio).
//
// 1Prio widget (below editor, NOT indented): the one-thing line from
//   ~/.claude/focus.txt line 1, shown verbatim:  1Prio <one-thing>
//   Stable — only manual edits (outliner / /theonething set) change it.
//   Hidden by default after local noon (12:00, standard; astronomical later),
//   and on weekends (Sat/Sun — the one-thing is a workday concept).
//   Click the SesPrio *label* to toggle it back on (reveals 1Prio below SesPrio).
//   - #pending: whole line greyed while the one-thing session runs. Tracks the
//     session set by /1prio-session (default: none, env PI_PRIO_SESSION; static; future pi sessions
//     signal via ~/.claude/session-<id>.pending). /1prio-session local → this pi session.
// SesPrio widget (above 1Prio, 3rd row from bottom, NOT indented): hidden on
//   session_start; revealed after the first user message. Three fields, each re-checked
//   by the LLM every settled turn against a confidence threshold:
//     context      (sesprio line 1) — threshold 0.85 (rarely changes)
//     sub-context  (sesprio line 2) — threshold 0.60; the LLM only EDITS an existing
//       sub-context, never creates one (presence is user-only: edit line 2 to add it)
//     current step (curstep.txt)    — threshold 0.27 (changes freely)
//   Origin coloring: a field the LLM last changed renders grey ("muted"); a field the
//   user last edited renders white ("text"). Flips on each write.
// Click either → an upward outliner overlay (Tana-style hotkeys):
//   ↑↓ nav · ⌥↑↓ move · type=edit · ⌥⏎ done · ⌥⌫ delete · ⌥n add · esc=save
// SesPrio step marks stay ASCII: [] open · [k] llm says done · [x] user declared done ([-] reserved).
// Storage (all local, no Zed):
//   focus    = ~/.claude/1Prio.md        (companion-file layout: rows / archive / # trash; focus.txt = generated mirror of the open rows)
//   session  = the `#active` line + `#archive SesPrio(+)` of the roadmap markdown (see roadmap_blocks.ts)
//   companion = <cwd>/roadmaps/companion_<sid>.md   (per-session companion file: SesPrio line, SesPrio+, roadmap, archives, stash; was roadmap_<sid>.md)
// The roadmap folder + file are created on session_start.
// Model calls (off by default): set PI_GEN_PROVIDER + PI_GEN_MODEL (a provider/model known to pi) to switch on the per-turn field re-check and the
//   plan split. Then the configured provider receives: the last 6 messages (user text cut to 220 chars, assistant to 380), the open roadmap rows,
//   the SesPrio fields, the 1Prio line and the name of the working folder. Unset = nothing is sent anywhere.
// VARIATION, roadmap view (⌥2) vs the file: the current step is NOT listed (the statusline edits it; only ⌥2 after a done-declaration shows it
// for typing); ⌥h hides/shows the agent-written (#aigen) open rows; the legend is a foldable "▸ hotkeys" (click / ⌥h list inside) plus a clickable "esc".
// Dots in the editor border: … your open item · ‥ only agent rows · · only archived · blank clickable gap = empty roadmap.
// Zero model tokens: registerCommand + setWidget + pi.on only, never injected.

import type { ExtensionAPI, ExtensionContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { Component, KeyId, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { matchesKey, decodeKittyPrintable, rgbColor, truncateToWidth, wrapTextWithAnsi, visibleWidth, sliceByColumn, CURSOR_MARKER, Key } from "@earendil-works/pi-tui";
import { readFile, writeFile, mkdir, readdir, unlink, rm, stat, rename } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { watch, readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { isHighlighted, rowKey } from "./session_close_rows.ts";
import { splitSections, withSections, applySections, readTail, emptyTail, notesToLines, noteUnesc, kidsToLines, isKidLine, parseKids, kidsToString, type Kid, orderOpen, insertOpen, isPinRow, isOmegaRow, companionPath, companionPathOf, companionName, forkKey, setForkKey, forkSections, renderSession, markUndo, popUndo, pushRedo, popRedo, hasRedo, setTrashFile, addRows, activeToLine, trashPathFor, TOP_DIV, BOT_DIV, type Tail } from "./roadmap_blocks.ts";
import { caretWindow } from "./caret_window.ts";
import { carveApproval } from "./approve_carve.ts";
const AUTO_CONTEXT = "auto";   // context of rows the agent filed on its own (roadmap_blocks.ts also recognises the `auto:` title)
import { applyOneThing, mayReplaceOneThing, plusToTop, shortLabel, swapLine } from "./prio_set.ts";
import { Type } from "typebox";
import { prioGlyph } from "./prio_glyph.ts";
import { backupBeforeWrite } from "./backup_copy.ts";
import { takeBinRows } from "./bin_marks.ts";
import { splitTyped } from "./typed_fields.ts";
import { roadmapDots } from "./roadmap_dots.ts";
import { buildPrioMd, layoutPrioMd, normalizePrioMd, prioShim, mirrorText, mergeExternalLines } from "./prio_md.ts";
import { aigenPrefix, takeAigenTags, toggleAigen, rankOpen } from "./aigen_tag.ts";
import { paintStamps, strike } from "./row_style.ts";
import { moveKeyDir } from "./move_keys.ts";
import { genModelRef } from "./gen_config.ts";
import { setPrioBackground } from "./prio_background.ts";
const execFileP = promisify(execFile);

const sessionKey = (id: string): string => /^pi\d{6}/.test(id) ? id : (id || "session").split("-")[0].slice(0, 8);   // time ids (pi000000_1227[SS]) are their own key; legacy UUIDs keep the first 8 chars
const HOME = homedir();
const CLAUDE_DIR = join(HOME, ".claude");
// Pid-keyed pointer so an external hotkey tool can open THIS pi session's roadmap file: the
// extension writes roadmap-pid/<pid>.json = {roadmap} at session_start (it knows the session id
// in-process; macOS SIP blocks other processes from reading another process's env to get it).
// The tool reads it by the frontmost tty's foreground pid. Cleaned up on session_shutdown.
const ROADMAP_PID_DIR = join(HOME, ".pi", "agent", "roadmap-pid");
const SOLAR_LON = Number(process.env.PI_SOLAR_LON ?? 0);   // longitude (°E) for the solar-noon cut-off; default 0 (Greenwich), set PI_SOLAR_LON to your own
const FOCUS_FILE = process.env.FOCUS_FILE || join(CLAUDE_DIR, "focus.txt");   // generated mirror of 1Prio.md's open rows: other tools read its line 1 literally
const PRIO_FILE = process.env.PRIO_FILE || join(CLAUDE_DIR, "1Prio.md");   // the 1Prio list, in the companion-file layout
// The session's context / sub-context / current step live in the roadmap markdown (the `- #active  SesPrio …` line, see
// roadmap_blocks.ts); the former per-session sesprio_<sid>.md + curstep_<sid>.txt are migrated into it at session_start.
const ACTIVE_SESSION_FILE = join(CLAUDE_DIR, "1prio-session");
// #pending tracks the session working on the one thing. Set by the 1Prio-view legend checkbox
// (or /1prio-session): ACTIVE_SESSION_FILE = full session id, PRIO_META_FILE = {id, sid8, cwd} for the link.
// That pi session writes ~/.claude/session-<id>.pending = "1" (working) | "done" | "0"; every pi
// session watches it. Legacy: a Claude session can't signal → static pending.
const PRIO_META_FILE = join(CLAUDE_DIR, "1prio-session.json");
// Off-priority flags: an external reflect script judges (slow thinking, on demand) whether a session works on the 1Prio line and writes
// { "<sid>": { flag, reason, step, at, dismissed } }; this file is only READ here (zero model tokens). A dismissed flag stays gone
// until the next judgment re-flags a changed step (that script keeps `dismissed` while the step is unchanged).
const OFFPRIO_FILE = join(homedir(), ".pi", "offprio.json");
async function readOffprio(sid: string): Promise<string> {
  try { const e = JSON.parse(await readFile(OFFPRIO_FILE, "utf8"))[sid]; return e?.flag && !e.dismissed ? String(e.reason || "not the 1Prio work") : ""; } catch { return ""; }
}
async function dismissOffprioFlag(sid: string): Promise<void> {
  try { const all = JSON.parse(await readFile(OFFPRIO_FILE, "utf8")); if (all[sid]) { all[sid].dismissed = true; await writeFile(OFFPRIO_FILE + ".tmp", JSON.stringify(all, null, 1), "utf8"); await rename(OFFPRIO_FILE + ".tmp", OFFPRIO_FILE); } } catch { /* no file: nothing to dismiss */ }
}
const DEFAULT_TRACKED_SESSION = process.env.PI_PRIO_SESSION ?? "";   // "" = nobody; e.g. <session-id>
const GEN = genModelRef();   // undefined (default) = field generation off: no model call, nothing sent
// Confidence thresholds for the LLM re-check per field (apply a proposed change only
// when confidence ≥ threshold AND the value actually differs from current).
const THRESH = { context: 0.93, sub: 0.75, step: 0.27 };   // context / sub change rarely: a stable frame is worth more than a precise one
type Origin = "llm" | "user";
interface FieldProp { change: boolean; value: string; confidence: number }
// SesPrio+ item: st " " open · "x" ticked off by the user · "p" paused. active = the LLM says it is being worked on right now (in-memory).
interface PItem { t: string; st: " " | "x" | "p"; active?: boolean; pinned?: boolean }   // pinned (in-memory): the previous step displaced by #one - kept until the user ticks/pauses it
interface FieldsProposal { roadmapDone: { n: number; confidence: number }[]; context: FieldProp; sub: FieldProp; step: FieldProp; done: FieldProp; prio: { same: boolean; confidence: number }; parallel: { t: string; active: boolean }[] | null }
const parsePItems = (txt: string): PItem[] => txt.split("\n").map(l => l.trim()).filter(Boolean).map(l => { const m = l.match(/^- \[([ xp])\]\s?(.*)$/); return m ? { st: m[1] as PItem["st"], t: m[2] } : { st: " " as const, t: l }; }).filter(i => i.t);
const serializePItems = (a: PItem[]): string => a.map(i => `- [${i.st}] ${i.t}`).join("\n");
// ASCII step-state marks (compact statusline): [] = still open · [k] = llm thinks it's done (like a
// short "k" ack) · [x] = the user declared it done (roadmap style) — the [-] form is reserved.
const ACK_WORDS = new Set(["great", "k", "kk", "ok", "okay", "nice", "good", "awesome", "works", "worked", "that works", "that worked", "perfect"]);   // a BARE one of these = "I consider it done" → move to archive
interface Suggestion { field: "context" | "sub" | "done" | "next" | "prio"; current: string; proposed: string; hidden?: boolean; promote?: { context: string; sub: string; step: string; serialized: string } }   // next = queued roadmap item offered after a done-declaration: renders as the constant ███ [✓] [✗] placeholder while hidden; clicking ███ reveals it; ✓ promotes the item into the (empty) current step, ✗ advances to the next queue candidate
// in-situ statusline edit: click a char in the phrase → cursor lands there (field 0 context · 1 sub · 2 step); orig = value at edit start (save only if changed)
interface InlineEdit { field: 0 | 1 | 2 | 3 | 4; item?: number; buf: string; orig: string; cur: number; sug?: boolean }   // sug: editing the PROPOSED text of the pending suggestion for that field (⏎ accepts it, Esc keeps the edit as the proposal)
const FIELDS_SYSTEM = `You maintain a session-priority line with three fields: context, sub-context, current step.
- context: the broad area of work (at most 3 words, derive it from the user's latest ask and the conversation, reusing their own terminology (project names, topics); NEVER take it from the project folder name unless the ask itself is about that folder's project; the folder is only a last-resort hint when the ask names no topic; changes rarely; high bar on changes: keep the current context unless the work clearly moved to another area, and prefer a broad, minimal wording that can cover everything in the session). Name the SUBJECT the work is about, never the routing, channel or destination of the ask (not "backlog", "roadmap", "handover", "queue", "stash"): "put X on the backlog" → context names X. It must ALWAYS be filled — if it is currently empty, set change=true with your best value.
- sub-context: the specific sub-area (at most 3 words, same terminology rule). OPTIONAL: if it is currently empty, create one only when you are more than 80% confident (>0.8) it genuinely helps; otherwise set change=false. When one already exists, edit it as usual.
- current step: what is happening right now (2-4 words; no "and", no past tense, lowercase unless a proper noun, no trailing punctuation). It must ALWAYS be filled — if it is currently empty, set change=true with your best value.
- done: confidence (0-1) that the current step's work has ALREADY BEEN COMPLETED based on the latest user ask and the conversation. change=true only when the task the step describes is finished (not merely superseded); otherwise change=false with your confidence it is still in progress.
- prio: whether the session's current work serves the 1Prio (the user's one overriding thing, given below). same=true only if it clearly does; confidence 0-1.
- roadmap_done: the numbered open roadmap items (planned work, listed below the values) whose work the conversation shows is COMPLETE; [] if none. Never mark an item merely started.
- parallel: the SECONDARY objectives (SesPrio+) next to the session priority, in progress (never plain plans - planned work lives in the roadmap list) running in parallel right now besides the current step; anything active that is not in the roadmap list belongs here — take them from your own orientation (the plan / to-do list you keep, threads you juggle). At most 4, each 2-4 words, same style as the step; reuse the exact wording of the shown items so they keep their state. Set active=true on those you are working on right now. Use [] when it is one thing only, and null when you cannot tell.
For each field decide whether to change it and how confident you are (0 to 1) that the change improves the line.
Reply with ONLY this JSON, no prose:
{"context":{"change":bool,"value":string,"confidence":number},"sub":{"change":bool,"value":string,"confidence":number},"step":{"change":bool,"value":string,"confidence":number},"done":{"change":bool,"value":"","confidence":number},"prio":{"same":bool,"confidence":number},"parallel":[{"t":string,"active":bool}],"roadmap_done":[{"n":number,"confidence":number}]}
If a field should stay unchanged, set change=false and value to the current value. confidence is your confidence that changing improves it (0 to 1).`;

type Fmt = "plain" | "checklist";
type Section = "focus" | "session" | "roadmap";
const isStruct = (s: Section) => s === "roadmap" || s === "focus";   // sections stored in the TOP / rows / archive / # trash / BOTTOM layout
interface Item { id: string; text: string; done: boolean; section: Section; ghost?: boolean; field?: "context" | "sub" | "step" | "composite"; origin?: Origin; fields?: { context: string; sub: string; step: string }; activeField?: 0 | 1 | 2 | 3; fieldOrigins?: { context: Origin; sub: Origin; step: Origin }; date?: string; verbatim?: string; suggested?: boolean; pin?: boolean; fork?: string; sess?: string; loose?: boolean; llm?: boolean; notes?: string; kids?: string; isHeader?: "trash" | "archive"; trashed?: boolean }   // activeField 3 = verbatim (read-only); verbatim = roadmap item's quoted source; isHeader = collapsible section divider row; trashed = lives in the # trash block (display-only, excluded from live persist)
interface SecCfg { file: string; fmt: Fmt; section: Section }

// Roadmap file structure: TOP and BOTTOM sentinel dividers bracket the live roadmap. Above the TOP
// divider and below the BOTTOM divider are scratch zones (auto-ordered + emptied each prompt by
// normalizeFreewriteRoadmap). Between them, top→bottom: the ACTIVE item (first open item, directly
// below TOP — the roadmap's current focus) → other open roadmap items → archive (done items) → trash.
// Writing prose directly below TOP (or in the above-top scratch) makes it the new active item; the
// former active moves down into the roadmap. These divider lines + `# trash` are meta — never
// converted to items, never shown. (1Prio widget still reads focus.txt; the active roadmap slot is a
// separate, positional concept — option "roadmap active slot only".)
// Dividers use a literal arrow glyph in a box-drawing dashed line (↑ = TOP scratch boundary, ↓ = BOTTOM).
// Detection: the `TOP`/`BOTTOM` keyword on a dash-led line (matches this form + the original text
// form), OR the arrow form `─ ↑ ─` / `─ ↓ ─` (so files from the brief arrow-form window still parse +
// get rewritten to this form on the next normalizer pass). Prose/checklist items don't false-match either.
const isTopDiv = (l: string) => { const t = l.trim(); return /^-{3,}TOP\b/i.test(t) || /^[-─]+\s*↑\s*[-─]*$/.test(t); };
const isBotDiv = (l: string) => { const t = l.trim(); return /^-{3,}BOTTOM\b/i.test(t) || /^[-─]+\s*↓\s*[-─]*$/.test(t); };
const isTrashMark = (l: string) => /^#\s*trash\s*$/i.test(l.trim());
// The SesPrio+ items and the stash sit in their own sections between the roadmap rows and BOTTOM (layout + helpers in
// roadmap_blocks.ts). Every reader works on the lines WITHOUT the sections (splitSections().rest); every writer
// re-inserts them (withSections). theonething owns SesPrio+, stash-extension.ts owns the stash.
/** Open the session's roadmap markdown in the editor (user-initiated by the legend button): env PI_EDITOR_APP = a scriptable macOS editor (caret placement via AppleScript), unset = default text editor. */
function openRoadmapFile(ctx: any, file: string | undefined, line?: number): void {
  if (!file) return;
  try {
    if (line && line > 0 && process.env.PI_EDITOR_APP) {   // no URL scheme: AppleScript puts the caret at the start of that (1-based) line
      let loc = 0; const L = readFileSync(file, "utf8").split("\n");
      for (let k = 0; k < Math.min(line - 1, L.length); k++) loc += [...L[k]].length + 1;   // the editor counts characters (code points)
      const q = file.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const cp = spawn("osascript", ["-e", `tell application "${process.env.PI_EDITOR_APP}"`, "-e", "activate", "-e", `open POSIX file "${q}"`, "-e", `tell front document to set range of selection to {${loc}, 0}`, "-e", "end tell"], { detached: true, stdio: "ignore" });
      cp.on("error", (e: Error) => ctx?.ui?.notify?.(`Editor open failed: ${e.message}`, "warning"));
      cp.unref();
      return;
    }
    const cp = spawn("open", process.env.PI_EDITOR_APP ? ["-a", process.env.PI_EDITOR_APP, file] : ["-t", file], { detached: true, stdio: "ignore" });
    cp.on("error", (e: Error) => ctx?.ui?.notify?.(`Editor open failed: ${e.message}`, "warning"));
    cp.unref();
  } catch (e) { ctx?.ui?.notify?.(`Editor open failed: ${e instanceof Error ? e.message : String(e)}`, "warning"); }
}
/** The file's TRUE tail (all fork sections), whatever fork this process is. */
function readTailTrue(raw: string): Tail { const k = forkKey(); setForkKey(""); try { return readTail(raw); } finally { setForkKey(k); } }
async function readTailOf(file: string): Promise<Tail> {
  try { return readTail(await readFile(file, "utf8")); } catch { return emptyTail(); }
}
/** Write the roadmap `parts` ([TOP_DIV, body?, BOT_DIV]) with the sections as they are on disk RIGHT NOW (read + write in one
 *  tick, so a concurrent stash write between an earlier read and this write is never lost). false = file already identical. */
function writeRoadmapSync(file: string, parts: string[]): boolean {
  let raw = ""; try { raw = readFileSync(file, "utf8"); } catch { /* new file */ }
  const next = file === PRIO_FILE ? layoutPrioMd(parts.slice(1, -1).join("\n").split("\n")) : withSections(parts, readTail(raw));   // 1Prio.md: own divider-free layout, keeps its own # trash block
  if (next === raw) return false;
  if (file === PRIO_FILE) prioBackup();
  writeFileSync(file, next, "utf8");
  return true;
}
// Tolerant checkbox: `- [x]`, `- [ ]`, `- [x ]`, `- [ x]`, `- [ x ]`, `- [X]` (any spacing/case around the
// mark). A manual `x`/`X` in the file = done → on the next normalize pass the line is reformatted to the
// canonical `- [x]` and moved to the archive (done) group. Text + @stamp are preserved verbatim.
// `- [k]` = still open, but an LLM (e.g. /handover) thinks it is done; the user confirms with ⌥⏎ → [x].
const CHECKBOX_RE = /^- \[\s*([xXkK]?)\s*\]\s?(.*)$/;
const isDoneMark = (mark: string) => mark === "x" || mark === "X";
const isSuggestMark = (mark: string) => mark === "k" || mark === "K";
const boxMark = (i: { done: boolean; suggested?: boolean }) => i.done ? "x" : i.suggested ? "k" : " ";
/** The markdown line of a roadmap row: `- [ ] #pin text @stamp` (the #pin tag only on open rows). */
const rowLine = (i: Item) => `- [${boxMark(i)}] ${i.pin && !i.done && !i.suggested ? "#pin " : ""}${i.fork ? `🔗${i.fork} ` : ""}${i.sess ? `⇢${i.sess} ` : ""}${aigenPrefix(i)}${i.date ? `${i.text} @${i.date}` : i.text}${i.notes?.trim() ? "\n" + notesToLines(i.notes).join("\n") : ""}${i.kids?.trim() ? "\n" + kidsToLines(i.kids).join("\n") : ""}`;
// normalize only the `[...]` of a checklist line (preserve leading ws + the text after `]` verbatim).
const normalizeCheckbox = (line: string, mark: string) =>
  line.replace(/^(\s*- \[)\s*[xXkK]?\s*(\])/, `$1${mark}$2`);

// ---- file IO per format ----
async function readPlain(file: string): Promise<Item[]> {
  try { return (await readFile(file, "utf8")).split("\n").filter(l => l.trim() !== "").map((l, i) => ({ id: `p${i}`, text: l, done: false, section: "focus" as Section })); }
  catch { return []; }
}
// Pin / Notes / fork link of the lines of a plain-list file (1Prio's focus.txt, whose line 1 other tools read literally): kept in a sidecar
// <file>.meta.json keyed by the line's text, so the list file itself stays plain. Generic: works for any plain list file.
type Meta = Record<string, { pin?: boolean; notes?: string; fork?: string }>;
const metaFile = (f: string) => f + ".meta.json";
function readMeta(f: string): Meta { try { return JSON.parse(readFileSync(metaFile(f), "utf8")); } catch { return {}; } }
function writeMeta(f: string, items: Item[]): void {
  const m: Meta = {};
  for (const i of items) if (i.text && (i.pin || i.notes?.trim() || i.fork)) m[i.text] = { ...(i.pin ? { pin: true } : {}), ...(i.notes?.trim() ? { notes: i.notes.trim() } : {}), ...(i.fork ? { fork: i.fork } : {}) };
  try { if (Object.keys(m).length) writeFileSync(metaFile(f), JSON.stringify(m, null, 1), "utf8"); else if (existsSync(metaFile(f))) unlinkSync(metaFile(f)); } catch { /* best-effort */ }
}
const FOCUS_CFG: SecCfg = { file: PRIO_FILE, fmt: "checklist", section: "focus" };
function writeMirror(rows: { text: string; done: boolean; suggested?: boolean }[]): void {
  try { writeFileSync(FOCUS_FILE, mirrorText(rows), "utf8"); } catch { /* best-effort */ }
}
const isOmegaItem = (i: Item) => /#omega\b/i.test(i.text) || /#omega\b/i.test(i.notes ?? "") || (!!i.fields && /#omega\b/i.test(`${i.fields.context} ${i.fields.sub} ${i.fields.step}`));
/** 1Prio.md is the source; focus.txt its mirror. First run: build 1Prio.md from focus.txt (+ pin/notes sidecar, done/trash logs). Later: lines added to focus.txt from outside come in on top; otherwise the mirror follows the md. */
async function syncPrioMd(): Promise<void> {
  try {
    const mirrorLines = (await readFile(FOCUS_FILE, "utf8").catch(() => "")).split("\n").filter(l => l.trim());
    if (!existsSync(PRIO_FILE)) {
      const log = (n: string) => { try { return readFileSync(join(CLAUDE_DIR, n), "utf8").split("\n"); } catch { return [] as string[]; } };
      await mkdir(CLAUDE_DIR, { recursive: true });
      await writeFile(PRIO_FILE, buildPrioMd(mirrorLines, readMeta(FOCUS_FILE), log("focus-done.txt"), log("focus-trash.txt")), "utf8");
      return;
    }
    const rows = await readChecklist(PRIO_FILE, "focus");
    const fresh = mergeExternalLines(mirrorLines, rows.filter(r => !r.done && !r.suggested).map(r => r.text));
    if (fresh.length) await writeSec(FOCUS_CFG, [...fresh.map((text, k) => ({ id: `x${Date.now()}${k}`, text, done: false, section: "focus" as Section })), ...rows]);
    else if (mirrorLines.join("\n") !== mirrorText(rows)) writeMirror(rows);
  } catch { /* best-effort: the next read retries */ }
}
const prioBackup = () => backupBeforeWrite(PRIO_FILE, process.env.PI_PRIO_BACKUP_DIR ?? join(homedir(), ".pi", "backup", "1prio"), nowStamp().replace(/[-: ]/g, "").replace(/^(\d{8})(\d+)/, "$1_$2"));   // every rewrite keeps the previous text under env PI_PRIO_BACKUP_DIR (default ~/.pi/backup/1prio)
/** Per-prompt tidy of a hand-edited 1Prio.md (no watcher): typed prose → open row, [x] → archive, [\\] → trash, canonical layout back. */
async function normalizePrio(): Promise<void> {
  try {
    const raw = await readFile(PRIO_FILE, "utf8"), out = normalizePrioMd(raw, nowStamp());
    if (out === raw) return;
    prioBackup();
    await writeFile(PRIO_FILE, out, "utf8");
    writeMirror(await readChecklist(PRIO_FILE, "focus"));
  } catch { /* no 1Prio.md yet / best-effort: the next prompt retries */ }
}
async function readChecklist(file: string, section: Section): Promise<Item[]> {
  let raw: string;
  try { raw = await readFile(file, "utf8"); } catch { return []; }
  if (file === PRIO_FILE) raw = prioShim(raw);
  const S = isStruct(section);
  let lines = S ? splitSections(raw.split("\n")).rest : raw.split("\n");   // SesPrio+ / stash sections are not roadmap rows
  // roadmap: only parse BETWEEN the TOP and BOTTOM dividers (ignore the scratch zones above TOP / below
  // BOTTOM, and the divider meta lines themselves). Other sections have no dividers → parse the whole file.
  if (S) {
    const top = lines.findIndex(isTopDiv);
    const bot = lines.findIndex(isBotDiv);
    const start = top >= 0 ? top + 1 : 0;
    const end = bot >= 0 && (top < 0 || bot > top) ? bot : lines.length;
    lines = lines.slice(start, end);
  }
  const out: Item[] = [];
  let hitTrash = false, tail: Item | null = null;   // tail = the row an indented continuation line (its Notes) would belong to
  lines.forEach((l, i) => {
    if (isTrashMark(l)) { hitTrash = true; return; }   // trashed items live below # trash — not shown
    if (hitTrash) return;   // skip everything after the trash marker
    const t = l.trim();
    if (S && tail && isKidLine(l)) {   // "  - sub-row" (two more spaces per level): the row's outline
      tail.kids = (tail.kids ? tail.kids + "\n" : "") + l.replace(/^ {2}/, "");
      return;
    }
    if (S && tail && /^\s+\S/.test(l) && !CHECKBOX_RE.test(t)) {   // "  Notes: …" / "  more": notes of the row above
      tail.notes = (tail.notes ? tail.notes + "\n" : "") + noteUnesc(t.replace(tail.notes ? /^$/ : /^notes:\s*/i, ""));
      return;
    }
    tail = null;
    if (isTopDiv(t) || isBotDiv(t)) return;   // stray divider meta inside the slice — not an item
    const m = CHECKBOX_RE.exec(t);
    if (m) {
      let text = m[2];
      let date: string | undefined;
      const dm = STAMP_RE.exec(text);   // trailing @stamp (date or date+time) → stored, stripped from display
      if (dm) { date = dm[1]; text = text.slice(0, dm.index).trimEnd(); }
      const pm = S && !isDoneMark(m[1]) && !isSuggestMark(m[1]) ? /^#pin\s+/i.exec(text) : null;   // `- [ ] #pin title`: pinned open row (the tag is not part of the title)
      if (pm) text = text.slice(pm[0].length);
      const fm = S ? /^🔗(\S+)\s+/.exec(text) : null;   // `- [ ] 🔗<fork id> title`: a parked fork (/park) is bound to this row
      if (fm) text = text.slice(fm[0].length);
      const sm = S ? /^⇢(\S+)\s+/.exec(text) : null;   // `- [ ] ⇢pi000000a title`: a session associated with this row
      if (sm) text = text.slice(sm[0].length);
      // `#loose`: its context / sub were never confirmed by you (inherited or LLM-made): shown grey.
      // `#aigen` (legacy `#llm`): the agent wrote the step (a tool write into this file): the step is grey too, until you edit it. Either order.
      let lm = false, am = false;
      if (S) { const g = takeAigenTags(text); text = g.text; lm = g.loose; am = g.llm; }
      out.push({ id: `c${i}`, text, done: isDoneMark(m[1]), suggested: isSuggestMark(m[1]) || undefined, section, date, pin: pm ? true : undefined, fork: fm ? fm[1] : undefined, sess: sm ? sm[1] : undefined, loose: lm || undefined, llm: am || undefined });
      tail = out[out.length - 1];
    } else if (t) out.push({ id: `c${i}`, text: t, done: false, section });
  });
  return out;
}

// Freewrite → roadmap item, with the TOP/BOTTOM-divider structure. On each prompt (input event):
//   • prose in the ABOVE-TOP scratch zone → new ACTIVE items (top of the open group, first = active);
//   • prose directly below the TOP divider (before the first checklist item) → also new active items;
//   • prose elsewhere between the dividers (after the first item) → an in-place open item at its spot;
//   • prose in the BELOW-BOTTOM scratch zone → new open items appended at the end of the open group.
// Then the live region is reassembled top→bottom: active/first open → open items → archive (done) →
// `# trash` block (verbatim) — and the scratch zones are emptied. No-op when nothing changes (avoids
// write + file-watch churn). Prose lines join per contiguous block (blank/checklist/meta break a block);
// newlines collapse to spaces (reader is line-based); internal double-quotes → single.
async function normalizeFreewriteRoadmap(roadFile: string): Promise<boolean> {
  if (!roadFile) return false;
  let raw: string;
  try { raw = await readFile(roadFile, "utf8"); } catch { return false; }
  const lines = splitSections(raw.split("\n")).rest;   // the sections ride along untouched (writeRoadmapSync re-reads them)
  let top = lines.findIndex(isTopDiv);
  let bot = lines.findIndex(isBotDiv);
  if (top >= 0 && bot >= 0 && bot <= top) bot = -1;   // malformed (BOTTOM at/above TOP) → treat BOTTOM as absent
  const aboveTop = top >= 0 ? lines.slice(0, top) : [];
  const betweenRaw = (top >= 0 && bot >= 0) ? lines.slice(top + 1, bot)
                   : (top >= 0) ? lines.slice(top + 1)
                   : (bot >= 0) ? lines.slice(0, bot)
                   : lines.slice();
  const belowBot = bot >= 0 ? lines.slice(bot + 1) : [];
  // split `between` at `# trash` → live (parse) + trashBlock (verbatim, to re-append).
  const tIdx = betweenRaw.findIndex(isTrashMark);
  const bin = takeBinRows(tIdx >= 0 ? betweenRaw.slice(0, tIdx) : betweenRaw, nowStamp());   // `[\]` rows → trash
  const liveRaw = bin.kept;
  const oldTrash = tIdx >= 0 ? betweenRaw.slice(tIdx).join("\n").replace(/\n+$/, "") : "";
  const trashBlock = bin.trash.length ? `${oldTrash || "# trash"}\n${bin.trash.join("\n")}` : oldTrash;

  // tokenize live: "item" (keep raw line + done state) | "prose" (one block joined). blanks/meta break blocks.
  type Tok = { k: "item"; line: string; done: boolean } | { k: "prose"; text: string };   // item.line may hold the row's indented Notes lines after a "\n"
  const toks: Tok[] = [];
  let buf: string[] = [];
  const flush = () => {
    if (!buf.length) return;
    const text = buf.join(" ").replace(/\s+/g, " ").replace(/"/g, "'").trim();
    if (text) toks.push({ k: "prose", text });
    buf = [];
  };
  let afterItem = false;   // the previous line was a row (or one of its Notes lines)
  for (const l of liveRaw) {
    const t = l.trim();
    if (t === "" || isTopDiv(t) || isBotDiv(t) || isTrashMark(t)) { flush(); afterItem = false; continue; }   // break block
    const m = CHECKBOX_RE.exec(t);
    if (!m && afterItem && /^\s/.test(l)) { const last = toks[toks.length - 1]; if (last?.k === "item") { last.line += "\n" + l.trimEnd(); continue; } }   // indented line right under a row = its Notes
    afterItem = !!m;
    if (m) { const done = isDoneMark(m[1]); flush(); toks.push({ k: "item", line: normalizeCheckbox(l, done ? "x" : isSuggestMark(m[1]) ? "k" : " "), done: done || isSuggestMark(m[1]) }); continue; }   // [k] belongs to the archive group too   // tolerant checkbox → done if x/X; normalize `[x ]`→`[x]` (text verbatim)
    buf.push(t);
  }
  flush();

  // scratch-zone prose (above-top / below-bottom): collect contiguous prose blocks (also unwrap stray
  // checklist lines in scratch to their text, so nothing in scratch is lost when the zone is emptied).
  const scratchToProse = (region: string[]): string[] => {
    const out: string[] = []; let b: string[] = [];
    const fl = () => { if (b.length) { const s = b.join(" ").replace(/\s+/g, " ").replace(/"/g, "'").trim(); if (s) out.push(s); b = []; } };
    for (const l of region) {
      const t = l.trim();
      if (t === "" || isTopDiv(t) || isBotDiv(t) || isTrashMark(t)) { fl(); continue; }
      const m = CHECKBOX_RE.exec(t);
      if (m) { fl(); out.push(m[2].replace(STAMP_RE, "").trim()); continue; }   // stray checklist → keep text
      b.push(t);
    }
    fl();
    return out;
  };
  const aboveProse = scratchToProse(aboveTop);
  const belowProse = scratchToProse(belowBot);

  const stamp = nowStamp();
  const freeline = (text: string) => `- [ ] #upgrade, pi: freewrite - "${text}" @${stamp}`;

  // prose BEFORE the first item in `live` = directly-below-TOP → new active (top). With no items at all,
  // ALL live prose is pre-first-item (top).
  const firstItemIdx = toks.findIndex(t => t.k === "item");
  const liveTopProse: string[] = firstItemIdx < 0
    ? toks.filter(t => t.k === "prose").map(t => (t as { text: string }).text)
    : toks.slice(0, firstItemIdx).filter(t => t.k === "prose").map(t => (t as { text: string }).text);
  const topItemLines = [...aboveProse, ...liveTopProse].map(freeline);   // above-top first (higher), then directly-below-TOP

  // after the first item: existing items keep their raw lines (open vs done by state); in-place prose → open item.
  const openLines: string[] = [];
  const doneLines: string[] = [];
  if (firstItemIdx >= 0) {
    for (let i = firstItemIdx; i < toks.length; i++) {
      const tk = toks[i];
      if (tk.k === "item") (tk.done ? doneLines : openLines).push(tk.line);
      else openLines.push(freeline((tk as { text: string }).text));
    }
  }
  const bottomItemLines = belowProse.map(freeline);   // below-bottom scratch → appended open items

  // reassemble: TOP, [topItems + openLines + bottomItems] (open group), doneLines (archive), trash, BOTTOM.
  // new rows go AFTER the pinned rows (pins keep their index), #omega rows stay at the end.
  const allOpen = orderOpen(openLines, topItemLines, bottomItemLines);
  const groups: string[] = [];
  if (allOpen.length) groups.push(allOpen.join("\n\n"));
  if (doneLines.length) groups.push(doneLines.join("\n\n"));
  if (trashBlock) groups.push(trashBlock);
  const body = groups.filter(Boolean).join("\n\n");
  const parts = body ? [TOP_DIV, body, BOT_DIV] : [TOP_DIV, BOT_DIV];
  return writeRoadmapSync(roadFile, parts);
}
// read the raw trashed block (from `# trash` up to the BOTTOM divider) so persist can re-append it
// verbatim. Returns "" if none. (Stops at BOTTOM so the divider + below-bottom scratch stay out of it.)
async function readTrashBlock(file: string): Promise<string> {
  try {
    const raw = file === PRIO_FILE ? prioShim(await readFile(file, "utf8")) : await readFile(file, "utf8");
    const lines = splitSections(raw.split("\n")).rest;
    const t = lines.findIndex(isTrashMark);
    if (t < 0) return "";
    const b = lines.findIndex(isBotDiv);
    const end = b >= 0 && b > t ? b : lines.length;
    return lines.slice(t, end).join("\n").replace(/\n+$/, "");
  } catch { return ""; }
}
// Parse the `# trash` block into display Items (composite, trashed, done). Read-only in the outliner
// (excluded from live persist; the trash block persists verbatim on disk via readTrashBlock/writeSec).
async function readTrashedItems(file: string, section: Section = "roadmap"): Promise<Item[]> {
  const tb = await readTrashBlock(file);
  if (!tb) return [];
  const out: Item[] = [];
  tb.split("\n").forEach((l, i) => {
    const t = l.trim();
    if (t === "" || isTrashMark(t) || isTopDiv(t) || isBotDiv(t)) return;
    const m = CHECKBOX_RE.exec(t);
    if (!m) return;
    let text = m[2]; let date: string | undefined;
    const dm = STAMP_RE.exec(text);
    if (dm) { date = dm[1]; text = text.slice(0, dm.index).trimEnd(); }
    if (section === "focus") { out.push({ id: `tr${i}`, text, done: true, section, trashed: true, date }); return; }
    const p = parseRoadmapLine(text);
    out.push({ id: `tr${i}`, text, done: true, section: "roadmap", trashed: true, field: "composite", fields: { context: p.context, sub: p.sub, step: p.step }, verbatim: p.verbatim, fieldOrigins: { context: "user" as Origin, sub: "user" as Origin, step: "user" as Origin }, activeField: 2 as 0 | 1 | 2, date });
  });
  return out;
}
// Display group of an item (for move guards + ordering). Open items, archive (done), trash, headers,
// the session row, and non-roadmap each form a group; move is allowed only within the same group.
function groupOf(it: Item): string {
  if (it.isHeader) return "hdr";
  if (it.trashed) return "trash";
  if (it.id === "field-row") return "session";
  if (isStruct(it.section)) return (it.done || it.suggested) ? "archive" : it.llm ? "open-ai" : "open";   // the agent's rows stay above yours: no move across   // [k] = suggested done → archive group, marked k until confirmed ([x])
  return "other";
}
// Reorder the flat item list into display order (top→bottom): trash-header + trashed, archive-header +
// done (archive), open roadmap items, then the session row. Headers are reused if present (by id) or
// created. Within each group the existing relative order is preserved (stable filter). Pure — returns
// a new array; item object identity is preserved so cursor-by-id survives.
function reorderItems(items: Item[]): Item[] {
  const trashed = items.filter(i => i.trashed);
  const done = items.filter(i => !i.trashed && !i.isHeader && isStruct(i.section) && i.done && i.id !== "field-row");
  const open = rankOpen(items.filter(i => !i.trashed && !i.isHeader && !i.done && i.id !== "field-row"), i => !!i.pin, isOmegaItem);   // any non-done non-trashed non-header item (roadmap open + focus plain items — focus has no done state)
  const sess = items.find(i => i.id === "field-row");
  const trashHdr = items.find(i => i.isHeader === "trash") ?? (trashed.length ? { id: "trash-header", text: "", done: false, section: "roadmap" as Section, isHeader: "trash" as const } : undefined);
  const archHdr = items.find(i => i.isHeader === "archive") ?? (done.length ? { id: "archive-header", text: "", done: false, section: "roadmap" as Section, isHeader: "archive" as const } : undefined);
  const out: Item[] = [];
  if (trashed.length && trashHdr) { out.push(trashHdr); out.push(...trashed); }
  if (done.length && archHdr) { out.push(archHdr); out.push(...done); }
  out.push(...open);
  if (sess) out.push(sess);
  return out;
}
async function writeSec(cfg: SecCfg, items: Item[]) {
  await mkdir(join(cfg.file, ".."), { recursive: true });
  // roadmap: structured file — TOP divider, open items (active/first → rest), archive (done), `# trash`
  // block (read verbatim from disk so trashed items persist), BOTTOM divider. One blank line between
  // items/groups for human readability (reader skips blank lines).
  if (isStruct(cfg.section)) {
    const trashBlock = await readTrashBlock(cfg.file);
    const line = rowLine;
    const open = rankOpen(items.filter(i => !i.done && !i.suggested), i => !!i.pin, isOmegaItem).map(line);   // the agent's rows above yours
    const done = items.filter(i => i.done || i.suggested).map(line);   // archive: [x] confirmed, [k] suggested
    const groups: string[] = [];
    if (open.length) groups.push(open.join("\n\n"));
    if (done.length) groups.push(done.join("\n\n"));
    if (trashBlock) groups.push(trashBlock);
    const body = groups.filter(Boolean).join("\n\n");
    const parts = body ? [TOP_DIV, body, BOT_DIV] : [TOP_DIV, BOT_DIV];
    writeRoadmapSync(cfg.file, parts);
    if (cfg.section === "focus") writeMirror(items);
    return;
  }
  const lines = items.map(i => {
    let t = i.date ? `${i.text} @${i.date}` : i.text;   // re-append stored date so it round-trips
    return cfg.fmt === "checklist" ? `- [${boxMark(i)}] ${t}` : t;
  });
  await writeFile(cfg.file, lines.join("\n"), "utf8");   // non-roadmap (focus/session): one line each, no blank separators
}

async function readSec(cfg: SecCfg): Promise<Item[]> {
  return cfg.fmt === "plain" ? readPlain(cfg.file) : readChecklist(cfg.file, cfg.section);
}

// Parse a roadmap line "context, sub: step - \"verbatim\"" into its 3 editable fields + verbatim.
// Tolerant: missing separators → the whole text becomes the step.
function parseRoadmapLine(text: string): { context: string; sub: string; step: string; verbatim: string } {
  let context = "", sub = "", step = text, verbatim = "";
  // strip a trailing verbatim ( - "…") first so it doesn't confuse the separator search
  let body = text; const dq = text.indexOf(' - "');
  if (dq >= 0 && text.endsWith('"')) { body = text.slice(0, dq); verbatim = text.slice(dq + 4, -1); }
  const cm = body.indexOf(", ");
  if (cm >= 0) {
    context = body.slice(0, cm);
    const rest = body.slice(cm + 2);
    const co = rest.indexOf(": ");
    if (co >= 0) { sub = rest.slice(0, co); step = rest.slice(co + 2); }
    else step = rest;
  } else {
    // no sub ("context: step") — split on the first ": "
    const co = body.indexOf(": ");
    if (co >= 0) { context = body.slice(0, co); step = body.slice(co + 2); }
    else step = body;
  }
  return { context, sub, step, verbatim };
}
// context and sub-context the AGENT writes are capped to three words; what you type stays as long as you like.
const FRAME_MAX_WORDS = 3;
function capWords(t: string, n = FRAME_MAX_WORDS): string {
  const m = [...t.matchAll(/\S+/g)];
  return m.length <= n ? t : t.slice(0, m[n - 1].index! + m[n - 1][0].length);
}
// Re-serialize a roadmap composite item back to "context, sub: step - \"verbatim\"" (without @date; writeSec appends date).
function serializeRoadmapItem(it: Item): string {
  const f = it.fields!;
  // sub is optional: omit the ", sub: " segment when empty (matches the sesprio presence rule).
  // context empty too → just the step (no ": " prefix), so context-less items render as plain text, not ": step".
  const head = f.sub ? `${f.context}, ${f.sub}: ${f.step}` : f.context ? `${f.context}: ${f.step}` : f.step;
  return head + (it.verbatim ? ` - "${it.verbatim}"` : "");
}

// ---- roadmap timestamps ----
// Stored on items as `date` and written to the file as `@<stamp>`. Stamp = local-time
// "YYYY-MM-DD HH:MM:SS" (matches the prompt-sidebar full-timestamp format). LOCAL time so the
// "is it today" check agrees with what the user sees as today (toISOString would drift a day).
// Old files carry date-only `@YYYY-MM-DD`; parseStampMs accepts that too (midnight, local).
const KIDS_FOLD_AT = 8;   // a row with more sub-rows than this starts folded (merged sessions bring dozens)
const STAMP_RE = /@(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?)\s*$/;
function nowStamp(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
// Parse a stamp (date-only, date+time, or T-separated) to LOCAL epoch ms. null if unparseable.
function parseStampMs(stamp: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(stamp);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] ?? "0"), +(m[5] ?? "0"), +(m[6] ?? "0")).getTime();
}
function isSameLocalDay(t: number, now: number): boolean {
  const a = new Date(t), b = new Date(now);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
// Short date for not-today items: "Oct 9" (this year) / "Oct 9, 2024" (prior year).
function shortStampDate(t: number): string {
  const d = new Date(t);
  const mo = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getMonth()];
  const md = `${mo} ${d.getDate()}`;
  return d.getFullYear() === new Date().getFullYear() ? md : `${md}, ${d.getFullYear()}`;
}
// Inline age label for a roadmap item's stamp. Today → relative ("just now" / "Xm ago" / "Xh ago");
// not today → short date. "" when no/invalid stamp (renders nothing).
function ageStamp(stamp: string | undefined, now: number = Date.now()): string {
  if (!stamp) return "";
  const t = parseStampMs(stamp);
  if (t === null) return "";
  const diff = now - t;
  if (diff < 45_000) return "just now";   // <45s incl. clock-skew/future
  const m = Math.floor(diff / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (isSameLocalDay(t, now)) return `${h}h ago`;
  return shortStampDate(t);   // not today → date only
}

// ---- outliner ----
interface Ops {
  move: (items: Item[], it: Item, dir: -1 | 1) => Promise<Item[]>;
  edit: (items: Item[], it: Item, text: string) => Promise<Item[]>;
  toggle: (items: Item[], it: Item) => Promise<Item[]>;
  pin: (items: Item[], it: Item) => Promise<Item[]>;
  notes: (items: Item[], it: Item, notes: string) => Promise<Item[]>;
  kids: (items: Item[], it: Item, kids: string) => Promise<Item[]>;
  trash: (items: Item[], it: Item) => Promise<Item[]>;
  setSess: (items: Item[], it: Item, sess: string) => Promise<Item[]>;
  aigen: (items: Item[], it: Item) => Promise<Item[]>;
  add: (items: Item[], after: Item | null, text: string, target?: Section, inheritedFields?: { context: string; sub: string }) => Promise<Item[]>;
}
// Hints kept ≤44 cols so the full hotkey list (incl. ⌥⌫ del) survives the overlay width clamp
// (width = min(declared, termWidth-1)); the old 65-col form truncated to "e..." in panes <67 wide.
const ROW_NOTE = "📝", ROW_PIN = "📌", ROW_SEND = "→", ROW_LINK = "🔗";   // (✎ "open the file at this row" was taken out again: the ⌘⌃N caret was meant, not a row button)
const NEG = (g: string) => `\x1b[7m${g}\x1b[27m`;   // "negative" button (inverse video): active = white, default = dark/muted   // OUTSIDE the right border of every open roadmap row: 📝 notes · 📌 pin (yellow = pinned) · → input box + current step
const SESS_W = 12;   // 1Prio view only: " pi000000a" (space + up to 11): the session associated with the row, right of the buttons
const SIDE_W = 11;   // " 📝 📌 → ✎ [🔗]" (space + 2 + space + 2 + space + 1 + space + 1 [+ space + 2]); ✎ = open the companion file in the editor with the caret on this row; 🔗 (only on a row with a parked fork) = resume that fork in a new Terminal
const SENT = "\uE000";   // zero-content marker: column of the edit cursor / active field inside the cursor row (stripped by fitRow)
const H_STEP = 4;   // columns a plain ←/→ scrolls an overflowing cursor row
const HINT = "↑↓ nav ←→scroll ⌥↑↓move type=edit ⌥⏎done ⌥⌫del ⌥n add esc=save";
const HINT_SESPRIO = "↑↓ nav ←→field type=edit ⏎make current ⌥⏎done ⌥⌫del ⌥n add ⌥g aigen ⌥f find ⌥h hide/show agent rows ⌥2 or esc=save";

// Bracketed paste (⌘V / ⌥V in the terminal) arrives as one chunk "\x1b[200~…\x1b[201~". Returns the pasted text
// flattened to a single line (fields are single-line: newlines/tabs → one space, other control chars dropped), or
// null when `data` is not a paste.
function pastedText(data: string): string | null {
  const m = /^\x1b\[200~([\s\S]*?)(?:\x1b\[201~)?$/.exec(data);
  if (!m) return null;
  return m[1].replace(/\s*[\r\n]+\s*/g, " ").replace(/\t/g, " ").replace(/[\x00-\x1f\x7f]/g, "");
}
class Outliner implements Component {
  focused = false;   // Focusable: TUI sets true when focused → emit CURSOR_MARKER for the native hardware cursor
  onShow?: (text: string) => void; shownText = "";   // 1Prio view: the item currently shown on the 1Prio statusline (●)
  prioBar?: { checked: () => boolean; label: () => string; toggle: () => void; open: () => void };   // 1Prio view only: legend checkbox + session link
  // plan from the input box: atomic SesPrio+ candidates shown under the rows; ✓ adds one to SesPrio+, ✗ strikes it through
  plan: { text: string; state: "open" | "denied" | "added" }[] = [];
  planNote = "";
  onPlanRefresh?: (allowLLM: boolean) => Promise<string[]>;
  onPlanAdd?: (text: string) => Promise<void>;
  private planBusy = false;
  private planHit?: { y: number; x0: number; x1: number };
  async refreshPlan(allowLLM: boolean): Promise<void> {
    if (!this.onPlanRefresh || this.planBusy) return;
    this.planBusy = true; this.planNote = allowLLM ? "planning…" : ""; this.tui.requestRender();
    try {
      const got = await this.onPlanRefresh(allowLLM);
      const keep = new Map(this.plan.map(p => [p.text.toLowerCase(), p.state]));
      this.plan = got.map(t => ({ text: t, state: keep.get(t.toLowerCase()) ?? "open" }));   // denied / added stay marked across a refresh
      this.planNote = got.length ? "" : (allowLLM ? "nothing to plan" : "");
    } catch (e) { this.planNote = e instanceof Error ? e.message : String(e); }
    this.planBusy = false; this.tui.requestRender();
  }
  onSend?: (it: Item) => void;   // roadmap row "→": append the row (+ "Notes: …") to the input box; the row then becomes the current step
  mySess = ""; onOpenSess?: (sess: string, here: boolean) => void;   // 1Prio view: this session's key; click on another row session opens its tab
  private get sessW() { return this.allowRoadmap ? 0 : SESS_W; }
  private pageHit: { above?: number; below?: number } = {}; private pageSize = 8;   // the "N more above / below" rows: click = one page
  private boxW = 0;   // width of the box (the overlay is SIDE_W wider in the roadmap view: the buttons sit right of the border)
  // Sub-rows (outline) under a roadmap row, edited like Tana's Quick add: ⏎ new line (same level, first child when the line has children; on an empty line it
  // outdents, at the top level it ends), Tab / ⇧Tab indent / outdent (children move along), ⌫ at the start joins the line above or removes an empty one,
  // ↑↓ line to line, ⌃t checkbox (none → ☐ → ☑ → none), Esc leaves. Saved ~400 ms after typing pauses.
  private kidsEdit: { id: string; rows: Kid[]; r: number; c: number } | null = null;
  private kidsFlip = new Set<string>();   // rows whose sub-row fold differs from the default (folded when more than KIDS_FOLD_AT sub-rows)
  private kidsFolded(id: string, n: number): boolean { return n > 0 && this.kidsFlip.has(id) !== n > KIDS_FOLD_AT; }
  private toggleKidsFold(id: string) { if (!this.kidsFlip.delete(id)) this.kidsFlip.add(id); }
  private kidsTimer: any = null;
  private collapsedNotes = new Set<string>();   // rows whose Notes line is folded away (↳ click); the 📝 stays white
  private sentIds = new Set<string>();   // rows already sent with → (the arrow turns negative)
  private notesId: string | null = null;   // the row whose Notes are being edited (valid only while `editing`)
  onOpenFork?: (forkId: string, here?: boolean) => void;   // alt-click: continue the fork in THIS terminal   // 🔗: resume a parked fork in a new Terminal
  onOpenFile?: () => void;   // roadmap view: legend button "↗ file" opens the session markdown in the editor
  private fileHit?: { y: number; x0: number; x1: number };
  private legendHit?: { y: number; boxEnd: number; linkStart: number; linkEnd: number };
  private items: Item[];
  private cursor = 0;
  private editing = false;
  private buf = "";
  private bufCursor = 0;   // position within buf (0..len); native cursor renders here, typing inserts here
  private mode: "edit" | "add-after" | "add-roadmap" = "edit";
  private placeholder: Item | null = null;   // visual row while adding; persisted on Enter, dropped on Escape
  private addAfterRef: Item | null = null;    // item to insert after (captured at startAdd)
  private ghostBackup: Item | null = null;    // ghost removed for editing; restored if Escape cancels
  private blockedMsg: string | null = null;   // transient write-safety / error message shown below the box
  private blockedTimer: any = null;           // auto-clears blockedMsg after a few seconds
  private saveTimer: any = null;              // autosave debounce: persists the edited field ~400ms after typing pauses
  private hideOpen = false;               // ⌥h (roadmap view): hide the agent-written (#aigen) open rows
  private showCurrent = false;            // the roadmap view hides the current step (the statusline edits it); only an explicit "edit current" (⌥2 after done) shows it
  private hotOpen = false;                 // roadmap legend: hotkeys line unfolded (Tab / click on "hotkeys")
  private hotHit?: { y: number; x1: number; escX0: number };
  private archiveExpanded = false;           // archive (done) section expanded? collapsed by default (this-turn items still show; older hidden behind ··· more)
  private trashExpanded = false;             // trash section expanded? collapsed by default (this-turn items still show; older hidden behind ··· more)
  private doneThisTurn = new Set<string>();   // roadmap item ids toggled done this view session (shown even when archive collapsed)
  private trashedThisTurn = new Set<string>(); // roadmap item ids trashed this view session (shown even when trash collapsed)
  private searchMode = false;   // `#` quick-promote: type a case-insensitive substring to filter roadmap items, ⏎ promotes the match to the current step (demoting the old step into the roadmap, grey)
  private searchBuf = "";
  // Undo (ctrl+shift+-): snapshots of the backing files (roadmap + sesprio + curstep, or focus.txt) taken just
  // before each mutation. Undo restores the newest snapshot that differs from the files' current state.
  undoHooks?: { snap: () => Promise<string[]>; write: (s: string[]) => Promise<void>; reload: () => Promise<Item[]> };
  private undoStack: Promise<string[]>[] = [];
  // horizontal scroll of the cursor row when its text exceeds the box width (scrollbar line above the bottom border)
  onSessionAigen?: () => Origin;   // ⌥g on the current step: flips who owns it, returns the new origin
  private hOff = 0;
  private hKey = "";
  private hbar: { total: number; off: number; width: number } | null = null;
  private pushUndo() {
    if (!this.undoHooks) return;
    const p = this.undoHooks.snap(); p.catch(() => {});
    this.undoStack.push(p); if (this.undoStack.length > 50) this.undoStack.shift();
  }
  private kidsOf(id: string): Item | undefined { return this.items.find(i => i.id === id); }
  private startKids(it: Item, at?: number, col?: number) {
    if (it.section !== "roadmap" || it.id === "field-row" || it.trashed || it.done || it.suggested) return;
    this.flushSave(); this.pushUndo();
    this.cursor = this.items.indexOf(it) >= 0 ? this.items.indexOf(it) : this.cursor;
    this.notesId = null; this.editing = false; this.buf = "";
    const rows = parseKids(it.kids);
    if (this.kidsFolded(it.id, rows.length)) this.toggleKidsFold(it.id);   // editing needs the rows in view
    if (!rows.length) rows.push({ d: 0, t: "", mark: "" });
    const r = Math.max(0, Math.min(at ?? rows.length - 1, rows.length - 1));
    this.kidsEdit = { id: it.id, rows, r, c: Math.min(col ?? Infinity, [...rows[r].t].length) };
    this.tui.requestRender();
  }
  private scheduleKidsSave() { if (this.kidsTimer) clearTimeout(this.kidsTimer); this.kidsTimer = setTimeout(() => { this.kidsTimer = null; void this.commitKids(); }, 400); }
  private async commitKids() {
    const k = this.kidsEdit; if (!k) return;
    const it = this.kidsOf(k.id); if (!it) return;
    const text = kidsToString(k.rows);
    it.kids = text || undefined;
    try { await this.ops.kids(this.items, it, text); } catch (e) { this.flashBlocked(e instanceof Error ? e.message : String(e)); }
  }
  private finishKids() {
    if (!this.kidsEdit) return;
    if (this.kidsTimer) { clearTimeout(this.kidsTimer); this.kidsTimer = null; }
    const it = this.kidsOf(this.kidsEdit.id), text = kidsToString(this.kidsEdit.rows);
    void this.commitKids(); if (it) it.kids = text || undefined;
    this.kidsEdit = null; this.tui.requestRender();
  }
  private kidsShift(r: number, delta: number) {   // the row and its children (the following deeper rows) one level in / out
    const k = this.kidsEdit!, d0 = k.rows[r].d;
    k.rows[r].d += delta;
    for (let j = r + 1; j < k.rows.length && k.rows[j].d > d0; j++) k.rows[j].d += delta;
  }
  private handleKidsInput(data: string) {
    const k = this.kidsEdit!, mk = (key: string) => matchesKey(data, key as any);
    const row = k.rows[k.r], chars = [...row.t];
    const done = () => { this.scheduleKidsSave(); this.tui.requestRender(); };
    if (mk("escape") || mk("ctrl+c")) { this.finishKids(); return; }
    if (mk("up")) { if (k.r > 0) { k.r--; k.c = Math.min(k.c, [...k.rows[k.r].t].length); } this.tui.requestRender(); return; }
    if (mk("down")) { if (k.r < k.rows.length - 1) { k.r++; k.c = Math.min(k.c, [...k.rows[k.r].t].length); } this.tui.requestRender(); return; }
    if (mk("left")) { if (k.c > 0) k.c--; this.tui.requestRender(); return; }
    if (mk("right")) { if (k.c < chars.length) k.c++; this.tui.requestRender(); return; }
    if (mk("home") || mk("ctrl+a")) { k.c = 0; this.tui.requestRender(); return; }
    if (mk("end") || mk("ctrl+e")) { k.c = chars.length; this.tui.requestRender(); return; }
    if (mk("shift+tab")) { if (row.d > 0) { this.kidsShift(k.r, -1); done(); } return; }
    if (mk("tab")) { if (k.r > 0 && row.d <= k.rows[k.r - 1].d) { this.kidsShift(k.r, 1); done(); } return; }
    if (mk("ctrl+t")) { row.mark = row.mark === "" ? "☐" : row.mark === "☐" ? "☑" : ""; done(); return; }
    if (mk("return") || mk("enter")) {
      if (!row.t.trim()) {   // empty line: outdent; at the top level it ends the list
        if (row.d > 0) { this.kidsShift(k.r, -1); done(); return; }
        k.rows.splice(k.r, 1); this.finishKids(); return;
      }
      const hasKids = k.r + 1 < k.rows.length && k.rows[k.r + 1].d > row.d;
      row.t = chars.slice(0, k.c).join("");
      k.rows.splice(k.r + 1, 0, { d: row.d + (hasKids ? 1 : 0), t: chars.slice(k.c).join(""), mark: row.mark ? "☐" : "" });
      k.r++; k.c = 0; done(); return;
    }
    if (mk("backspace")) {
      if (k.c > 0) { chars.splice(k.c - 1, 1); row.t = chars.join(""); k.c--; done(); return; }
      if (row.mark && !row.t) { row.mark = ""; done(); return; }
      if (!row.t) {
        if (k.rows.length === 1) { this.finishKids(); return; }
        k.rows.splice(k.r, 1); k.r = Math.max(0, k.r - 1); k.c = [...k.rows[k.r].t].length; done(); return;
      }
      if (k.r > 0) { const prev = k.rows[k.r - 1]; k.c = [...prev.t].length; prev.t += row.t; k.rows.splice(k.r, 1); k.r--; done(); return; }
      if (row.d > 0) { this.kidsShift(k.r, -1); done(); }
      return;
    }
    if (mk("delete") || mk("ctrl+d")) { if (k.c < chars.length) { chars.splice(k.c, 1); row.t = chars.join(""); done(); } return; }
    if (mk("ctrl+k")) { if (k.c < chars.length) { row.t = chars.slice(0, k.c).join(""); done(); } return; }   // kill to end of line
    const printable = decodeKittyPrintable(data) ?? (data.length >= 1 && !data.startsWith("\x1b") && data >= " " ? data.replace(/\x1b\[20[01]~/g, "").replace(/[\r\n\t]+/g, " ") : undefined);
    if (printable) { const ins = [...printable]; chars.splice(k.c, 0, ...ins); row.t = chars.join(""); k.c += ins.length; done(); }
  }
  private async undo() {
    const h = this.undoHooks; if (!h) return;
    this.finishKids();
    try {
      if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; await this.commitField(); }   // land a pending autosave so the undo steps back over it
      this.editing = false; this.buf = ""; this.mode = "edit"; this.placeholder = null; this.addAfterRef = null;
      const cur = JSON.stringify(await h.snap());
      let target: string[] | undefined;
      while (this.undoStack.length) { const s = await this.undoStack.pop()!; if (JSON.stringify(s) !== cur) { target = s; break; } }
      if (!target) { this.flashBlocked("nothing to undo"); this.tui.requestRender(); return; }
      await h.write(target);
      this.items = reorderItems(await h.reload());
      this.clampCursorToVisible();
    } catch (e) { this.flashBlocked(e instanceof Error ? e.message : String(e)); }
    this.tui.requestRender();
  }
  constructor(private tui: TUI, private theme: any, items: Item[], private title: string, private ops: Ops, private done: (r: Item[]) => void, private allowRoadmap: boolean, private defaultSection: Section, private onSessionAdd?: (item: Item) => void, private onSessionEdit?: (item: Item, newText: string) => void, private onPromote?: (matched: Item, oldStep: { context: string; sub: string; step: string; origins: { context: Origin; sub: Origin; step: Origin } }, archiveOld?: boolean) => Promise<void>, private onSessionClear?: (kind: "trash" | "done") => void) { this.items = reorderItems(items); this.cursor = Math.max(0, this.items.findIndex(i => i.id === "field-row")); this.clampCursorToVisible(); }   // open on the session composite row; reorder into display order (trash, archive, open, session) with headers; onSessionClear = ⌫/⌥⏎ on the current step (roadmap view only)
  // insert a live placeholder row so typing is visible immediately (esp. on an empty list).
  // edit a greyed LLM-origin field row: pre-fill a placeholder with its text; on save the
  // outliner's onSessionEdit callback persists the new value and flips origin to "user".
  // (Legacy path — currently dormant: no item carries ghost=true after the origin rework.)
  private startEditGhost(ghost: Item) {
    const text = ghost.text;
    this.ghostBackup = { ...ghost };
    this.items = this.items.filter(i => i !== ghost);
    const ph: Item = { id: `ph${Date.now()}`, text: "", done: false, section: ghost.section };
    this.items.unshift(ph);
    this.placeholder = ph;
    this.addAfterRef = null;
    this.cursor = 0;
    this.mode = "add-after";
    this.editing = true;
    this.buf = text;
    this.bufCursor = text.length;
    this.tui.requestRender();
  }
  startAdd(m: "add-after" | "add-roadmap", inherit = false) {   // ⌥n: empty context + sub; inherit (⌥⇧n): take over the current step's context + sub
    this.notesId = null;
    // a manual add replaces the LLM ghost step — drop it first
    if (this.items.some(i => i.ghost)) { this.items = this.items.filter(i => !i.ghost); this.cursor = Math.min(this.cursor, Math.max(0, this.items.length - 1)); }
    const sec = m === "add-roadmap" || this.cur()?.field === "composite" ? "roadmap" : (this.cur()?.section ?? this.defaultSection);   // n on the statusbar row → add a roadmap item
    const after = (m === "add-roadmap" || this.cur()?.field === "composite") ? null : (this.cur() ?? null);
    // a new roadmap item inherits the current step's context + sub-context (greyed frame); you type the step (white).
    const sess = this.items.find(i => i.id === "field-row");
    const ctx = inherit && sec === "roadmap" && sess?.fields ? sess.fields.context : "";
    const sub = inherit && sec === "roadmap" && sess?.fields ? sess.fields.sub : "";
    const ph: Item = sec === "roadmap" ? { id: `ph${Date.now()}`, text: "", done: false, section: sec, field: "composite", fields: { context: ctx, sub, step: "" }, fieldOrigins: { context: "llm" as Origin, sub: "llm" as Origin, step: "user" as Origin }, activeField: 2, verbatim: "" }   // inherited ctx/sub = llm (grey frame); step = user (white, you type it)
                                  : { id: `ph${Date.now()}`, text: "", done: false, section: sec };
    const next = this.items.slice();
    // placement: roadmap view → the first slot AFTER current = directly above the session row (the bottom
    // row of the “next” box, second row from the bottom of the overlay), regardless of where the cursor
    // sits — never next to the cursor / below current. Commit matches: addAfterRef=null → ops.add falls
    // back to the section-block end = the same slot. Focus view keeps after-the-current-row inserts.
    if (sec === "roadmap") {
      const sessIdx = next.findIndex(x => x.id === "field-row");
      if (sessIdx >= 0) next.splice(sessIdx, 0, ph); else next.push(ph);
      this.addAfterRef = null;
    } else {
      if (after) next.splice(next.indexOf(after) + 1, 0, ph); else next.push(ph);
      this.addAfterRef = after;
    }
    this.items = next;
    this.placeholder = ph;
    this.cursor = next.indexOf(ph);
    this.mode = m;
    this.editing = true;
    this.buf = "";
    this.bufCursor = 0;
    this.tui.requestRender();
  }
  // ESC close attempt from the raw-input hook (an LLM question dialog may sit on top): false = busy
  // (editing/add or searching — the menu's own ESC semantics must win); true = closed via done().
  closeSaving(): void { this.flushSave(); this.finishKids(); this.done(this.items); }   // programmatic close (the roadmap dots toggle)
  tryEscClose(): boolean {
    if (this.kidsEdit) { this.finishKids(); return true; }
    if (this.editing || this.searchMode) return false;
    this.done(this.items);
    return true;
  }
  // open with the (empty) current step ready to type — ⌥2 after a done-declaration: the cursor lands
  // on the session row's step field (activeField 2); the queued next-work suggestions stay in the
  // roadmap/statusline and are NOT promoted into the active step.
  beginEditCurrent() {
    const it = this.items.find(x => x.id === "field-row");
    if (!it || it.field !== "composite" || !it.fields) return;
    this.pushUndo();
    this.notesId = null;
    it.activeField = 2;
    this.showCurrent = true;
    this.mode = "edit"; this.editing = true; this.buf = it.fields.step; this.bufCursor = it.fields.step.length;
    this.tui.requestRender();
  }
  // (cancelAdd deleted: ESC saves — an add is committed, not cancelled. Dormant ghost-restore removed
  // with it; startEditGhost's ghostBackup is legacy-dormant and never set for live items.)
  invalidate(): void {}
  dispose(): void { if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; } if (this.kidsTimer) { clearTimeout(this.kidsTimer); this.kidsTimer = null; } }
  handleInput(data: string): void {
    if (this.searchMode) { this.handleSearchInput(data); return; }
    if (matchesKey(data, "ctrl+shift+-") || matchesKey(data, "ctrl+_") || data === "\x1f") { void this.undo(); return; }
    if (this.kidsEdit) { this.handleKidsInput(data); return; }
    if (this.editing) { this.handleEditInput(data); return; }
    const mk = (k: string) => matchesKey(data, k as KeyId);
    if (mk("tab") && this.allowRoadmap) { const c = this.cur(); if (c) this.startKids(c); return; }   // Tab on a roadmap row: its sub-rows
    if (mk("escape") || mk("ctrl+c")) { this.flushSave(); this.done(this.items); return; }
    if (this.allowRoadmap && mk("alt+2")) { this.flushSave(); this.done(this.items); return; }   // ⌥2 toggles: closes the roadmap overlay (the global ⌥2 shortcut opens it when the editor has focus)
    // ↑/↓ move the cursor row and CARRY the active field: vertical navigation from context (or sub) lands
    // on the same field of the neighbouring row, not on the step (parsed rows default activeField to 2).
    // Carry clamps to the target row's field count (rows without verbatim have 3 fields: drop 3 → 2).
    const carryAf = (prev: Item | undefined) => { if (prev?.field !== "composite" || !prev.fields) return; const n = this.cur(); if (n?.field === "composite" && n.fields) { const lim = n.verbatim ? 4 : 3; const pf = prev.activeField ?? 0; n.activeField = (pf < lim ? pf : 2) as 0 | 1 | 2 | 3; } };
    if (mk("up")) { const p = this.cur(); this.cursor = this.prevVisible(this.cursor); carryAf(p); this.tui.requestRender(); return; }
    if (mk("down")) { const p = this.cur(); this.cursor = this.nextVisible(this.cursor); carryAf(p); this.tui.requestRender(); return; }
    if (mk("shift+left")) { this.hOff = Math.max(0, this.hOff - 16); this.tui.requestRender(); return; }   // scroll an overflowing cursor row
    if (mk("shift+right")) { this.hOff += 16; this.tui.requestRender(); return; }
    if (mk("left") && this.cur()?.field !== "composite") { this.hOff = Math.max(0, this.hOff - H_STEP); this.tui.requestRender(); return; }   // plain row, not editing: ← / → reveal the hidden sides of a long line, 4 columns per press
    if (mk("right") && this.cur()?.field !== "composite") { this.hOff += H_STEP; this.tui.requestRender(); return; }
    if (mk("left")) { const it = this.cur(); if (it?.field === "composite") { it.activeField = (((it.activeField ?? 0) + (it.verbatim ? 4 : 3) - 1) % (it.verbatim ? 4 : 3)) as 0 | 1 | 2 | 3; this.tui.requestRender(); } return; }
    if (mk("right")) { const it = this.cur(); if (it?.field === "composite") { it.activeField = (((it.activeField ?? 0) + 1) % (it.verbatim ? 4 : 3)) as 0 | 1 | 2 | 3; this.tui.requestRender(); } return; }
    // ⌥n = add a new item (explicit — the only add affordance; typing a printable EDITS the field under
    // the cursor, replace-on-type; ⏎ edits in-place). Checked BEFORE the move handlers: Apple Terminal
    // (Option-as-Meta) sends ⌥n as "\x1bn", which matchesKey also aliases to alt+down — without hoisting,
    // ⌥n moves an item down instead of adding. Real alt+down (CSI-u/Kitty protocol) bytes are distinct
    // and still reach the move handlers below.
    if (mk("alt+n")) { this.startAdd("add-after"); return; }
    const mv = moveKeyDir(data);   // ⌥⇧↑↓ / ⌘⇧↑↓ (Tana-style, move_keys.ts) = same move as ⌥↑↓
    if (mk("alt+up") || mv === -1) { const c = this.cur(); if (c && !c.ghost && !(c.field === "composite" && c.section === "session")) void this.apply((is, it) => this.ops.move(is, it, -1)); return; }
    if (mk("alt+down") || mv === 1) { const c = this.cur(); if (c && !c.ghost && !(c.field === "composite" && c.section === "session")) void this.apply((is, it) => this.ops.move(is, it, 1)); return; }
    // ⌥⏎/⌘⏎ = mark done (⌘⏎ in Kitty). ⌫ clears + edits the field under the cursor, ⏎ edits it in place; typing a printable
    // (incl. space) appends to it; ESC saves + leaves the edit.
    const promotable = (c?: Item) => !!c && this.allowRoadmap && c.section === "roadmap" && !!c.fields && !c.done && !c.suggested && !c.trashed && !c.isHeader && !c.ghost && c.id !== "field-row";
    // DISABLED: if ((mk("alt+d") || mk("cmd+enter")) && promotable(this.cur())) { this.promoteRow(this.cur()!, true); return; }   // ⌥d (also ⌘⏎ where the terminal sends it; Apple Terminal sends ⌘⏎ as plain ⏎ and ⌃⏎ opens its context menu) on a roadmap row: the current step is finished (archived [x]) and this row becomes the current step
    if (mk("alt+enter") || mk("cmd+enter")) {
      const c = this.cur();
      if (c && c.field === "composite" && c.section === "session" && this.onSessionClear) { this.pushUndo(); void this.onSessionClear("done"); return; }   // done on the current step → recorded [x] in the sesprio checklist; the slot stays empty
      if (c && !c.ghost && !c.isHeader && !c.trashed && !(c.field === "composite" && c.section === "session")) { const nextId = this.items[this.nextVisible(this.cursor)]?.id; const wasDone = c.done; this.doneThisTurn.add(c.id);
        void this.apply((is, x) => this.ops.toggle(is, x)).then(() => { if (wasDone || !nextId || nextId === c.id) return; const ni = this.items.findIndex(x => x.id === nextId); if (ni >= 0) { this.cursor = ni; this.clampCursorToVisible(); this.tui.requestRender(); } }); } return;   // checking an item leaves the cursor on the next row, not on the item's new archive position
    }   // ⌥⏎/⌘⏎ = mark done (this-turn item shows even when archive collapsed; older items stay hidden behind ··· more)
    if (this.allowRoadmap && mk("alt+g")) {   // ⌥g = mark this step as the agent's again (grey) / back to yours (white)
      const c = this.cur();
      if (c && c.field === "composite" && c.section === "session" && this.onSessionAigen) {
        const o = this.onSessionAigen(); c.fieldOrigins = { ...(c.fieldOrigins ?? { context: "user", sub: "user", step: "user" }), step: o }; c.origin = o; this.tui.requestRender();
      } else if (c && !c.ghost && !c.isHeader && !c.trashed && c.section === "roadmap") void this.apply((is, x) => this.ops.aigen(is, x));
      return;
    }
    if (mk("alt+backspace") || mk("delete") || mk("ctrl+d")) {
      const c = this.cur();
      if (c && c.field === "composite" && c.section === "session") {
        if (this.onSessionClear) { this.pushUndo(); void this.onSessionClear("trash"); return; }   // delete the current step → the slot empties (stays empty by default)
        this.flashBlocked("can't delete the current step in the 1Prio view"); return;
      }
      if (c && !c.ghost && !c.isHeader && !c.trashed) { this.trashedThisTurn.add(c.id); void this.apply((is, it) => this.ops.trash(is, it)); }
      return;
    }   // ⌥⌫/Del/Ctrl+D = trash (this-turn item shows even when trash collapsed; older items stay hidden behind ··· more)
    // ⌥f (roadmap view only): quick-promote find — type a case-insensitive substring to filter roadmap items,
    // ⏎ promotes the match to the current step (demoting the old step into the roadmap, preserving origin).
    if (this.allowRoadmap && mk("alt+h")) { this.hideOpen = !this.hideOpen; this.clampCursorToVisible(); this.tui.requestRender(); return; }   // ⌥h toggles the open roadmap rows
    if (this.allowRoadmap && mk("alt+f")) { this.hideOpen = false; this.startSearch(); return; }
    // ⌥\ (roadmap view): the row under the cursor becomes the current step; the old step goes back into the
    // roadmap (same path as ⌥f ⏎ / ⌥-click →). Apple Terminal sends ESC \ (Option-as-Meta), CSI-u terminals 92;3u.
    if (this.allowRoadmap && mk("alt+\\")) {
      const c = this.cur();
      if (c && c.section === "roadmap" && c.fields && !c.done && !c.suggested && !c.trashed && !c.isHeader && c.id !== "field-row") this.promoteRow(c);
      else this.flashBlocked("⌥\\ : put the cursor on a row under next first");
      return;
    }
    // ⌫ = clear the field under the cursor and start typing into an empty buffer; ⏎ = edit it in place, caret at the end
    // (headers: ⏎ expands/collapses).
    if (mk("backspace")) { this.beginFieldEdit(""); return; }
    if (mk("return") || mk("enter")) {
      const c = this.cur();
      if (promotable(c)) { this.promoteRow(c!); return; }   // ⏎ on a roadmap row: it becomes the current step; the old step returns to the roadmap as an open row (a later turn's roadmap_done check may mark it [k])
      if (!this.allowRoadmap && c && !c.isHeader && !c.ghost && c.text.trim() && this.onShow) { this.shownText = c.text; this.onShow(c.text); this.tui.requestRender(); return; }   // 1Prio view: ⏎ = show this item on the 1Prio line (● fills, position unchanged)
      this.beginFieldEdit(null); return;
    }
    // printable (incl. space) → append to the existing content of the field under the cursor.
    const pb = pastedText(data); if (pb !== null) { if (pb) this.beginFieldEdit(null, pb); return; }
    if (data && !data.startsWith("\x1b") && /[\x20-\x7e]/.test(data)) { this.beginFieldEdit(null, data); return; }
  }
  // enter edit on the field under the cursor. clear=""  → erase it first (⌫); clear=null → keep content and append `typed`.
  private beginFieldEdit(clear: "" | null, typed = "") {
    this.notesId = null;
    const it = this.cur();
    if (it?.isHeader) { this.toggleHeader(it); return; }
    if (it && !it.trashed && !it.ghost) {
      let base: string | undefined;
      if (it.field === "composite" && it.fields) {
        const af = it.activeField ?? 0;
        if (af !== 3) base = it.fields[af === 0 ? "context" : af === 1 ? "sub" : "step"];   // verbatim (field 3) read-only → no-op
      } else base = it.text;   // plain item (focus)
      if (base !== undefined) {
        this.pushUndo();
        this.mode = "edit"; this.editing = true;
        this.buf = (clear === "" ? "" : base) + typed; this.bufCursor = this.buf.length;
        this.scheduleSave();
      }
    }
    this.tui.requestRender();
  }
  // `#` quick-promote search: case-insensitive substring match on the roadmap item's full text
  // (context, sub, step — so any field matches). Returns true if the item matches the current searchBuf.
  private matchesSearch(it: Item): boolean {
    if (!this.searchMode || !this.searchBuf) return true;   // no filter → everything matches
    if (it.section !== "roadmap" || it.id === "field-row" || it.isHeader) return true;   // session row + dividers + headers always pass
    const hay = (it.fields ? `${it.fields.context} ${it.fields.sub} ${it.fields.step}` : it.text).toLowerCase();
    return hay.includes(this.searchBuf.toLowerCase());
  }
  private startSearch() {
    this.searchMode = true; this.searchBuf = "";
    // land the cursor on the first matching roadmap item (or the first roadmap item) so ⏎ has a target
    const firstRoad = this.items.findIndex(i => i.section === "roadmap" && !i.done && !i.trashed && !i.isHeader && i.id !== "field-row");
    this.cursor = firstRoad >= 0 ? firstRoad : this.cursor;
    this.tui.requestRender();
  }
  private handleSearchInput(data: string) {
    const mk = (k: string) => matchesKey(data, k as KeyId);
    if (mk("escape")) { this.searchMode = false; this.searchBuf = ""; this.tui.requestRender(); return; }   // cancel
    if (mk("return") || mk("enter")) {
      const c = this.cur();
      if (!c || c.section !== "roadmap" || c.id === "field-row" || !c.fields || !this.matchesSearch(c)) { this.flashBlocked("no matching roadmap item — keep typing or esc"); return; }
      this.searchMode = false; this.searchBuf = "";
      this.promoteRow(c);
      this.tui.requestRender();
      return;
    }
    if (mk("up")) { this.moveSearchCursor(-1); return; }
    if (mk("down")) { this.moveSearchCursor(1); return; }
    if (mk("backspace")) { this.searchBuf = this.searchBuf.slice(0, -1); this.jumpToFirstMatch(); this.tui.requestRender(); return; }
    const ps = pastedText(data); if (ps !== null) { if (ps) { this.searchBuf += ps; this.jumpToFirstMatch(); this.tui.requestRender(); } return; }
    if (data && !data.startsWith("\x1b") && /[\x20-\x7e]/.test(data) && data !== "#") { this.searchBuf += data; this.jumpToFirstMatch(); this.tui.requestRender(); return; }
  }
  // move the cursor to the next/prev roadmap item that matches the current search filter (skip non-matches + the session row)
  private moveSearchCursor(dir: 1 | -1) {
    let i = this.cursor + dir;
    while (i >= 0 && i < this.items.length) {
      const it = this.items[i];
      if (it.section === "roadmap" && it.id !== "field-row" && !it.isHeader && !it.trashed && this.matchesSearch(it)) { this.cursor = i; this.tui.requestRender(); return; }
      i += dir;
    }
    this.tui.requestRender();
  }
  private jumpToFirstMatch() {
    const idx = this.items.findIndex(i => i.section === "roadmap" && i.id !== "field-row" && !i.done && !i.trashed && !i.isHeader && this.matchesSearch(i));
    if (idx >= 0) this.cursor = idx;
  }
  // edit the current item: composite → active sub-field; plain → text. Used by click (and by ↑/↓
  // while editing, to keep editing across rows).
  private startEditActive(it: Item | undefined) {
    if (!it) { this.tui.requestRender(); return; }
    if (it.isHeader) { this.toggleHeader(it); return; }   // Enter on a section header → expand/collapse (not edit)
    if (it.trashed) { this.tui.requestRender(); return; }   // trashed items are read-only in the outliner (no edit)
    if (it.ghost) { this.startEditGhost(it); return; }
    this.pushUndo();
    if (it.field === "composite" && it.fields) {
      const af = it.activeField ?? 0;
      if (af === 3) { this.tui.requestRender(); return; }   // verbatim (field 3) read-only — navigate to read
      const name = af === 0 ? "context" : af === 1 ? "sub" : "step";
      this.mode = "edit"; this.editing = true; this.buf = it.fields[name]; this.bufCursor = it.fields[name].length;
      this.tui.requestRender(); return;
    }
    this.mode = "edit"; this.editing = true; this.buf = it.text; this.bufCursor = it.text.length;
    this.tui.requestRender();
  }
  /** The buttons right of a row's box: 📝 notes · 📌 pin · → send (negative = active) and, only when a fork is bound, 🔗. */
  private sideFor(it: Item): string {
    const th = this.theme, btn = (g: string, on: boolean) => on ? NEG(g) : th.fg("muted", g);
    const base = ` ${btn(ROW_NOTE, !!(it.notes?.trim()) || this.notesId === it.id)} ${btn(ROW_PIN, !!it.pin)} ${btn(ROW_SEND, this.sentIds.has(it.id))}${it.fork ? ` ${th.fg("accent", ROW_LINK)}` : ""}`;
    if (!this.sessW) return base;
    const label = it.sess ? th.fg(it.sess === this.mySess ? "success" : "accent", truncateToWidth(it.sess, SESS_W - 1)) : th.fg("muted", "pi…");   // green = this session, violet = another, grey = none yet
    return base + " ".repeat(Math.max(0, SIDE_W - visibleWidth(base))) + " " + label;
  }
  /** 📝: edit the Notes of a roadmap row in one line under its title (newlines show as " ⏎ "); saved like a field (autosave, ⏎/esc leave). */
  private startNotes(it: Item) {
    if ((it.section !== "roadmap" && it.section !== "focus") || it.id === "field-row" || it.trashed) return;
    this.collapsedNotes.delete(it.id);
    this.flushSave();
    this.pushUndo();
    this.cursor = this.items.indexOf(it) >= 0 ? this.items.indexOf(it) : this.cursor;
    this.notesId = it.id; this.mode = "edit"; this.editing = true;
    this.buf = (it.notes ?? "").replace(/\n/g, " ⏎ "); this.bufCursor = this.buf.length;
    this.tui.requestRender();
  }
  /** → : the row goes into the input box (title + "Notes: …", via onSend) and becomes the current step; the old step is archived ([k]/[x]) when done, else queued behind the pinned rows. */
  private sendRow(c: Item, replace = false) {
    if (c.id === "field-row" || (c.section !== "roadmap" && c.section !== "focus")) return;
    this.sentIds.add(c.id);   // the arrow turns negative (filled)
    if (replace && c.section === "roadmap" && c.fields) { this.promoteRow(c); return; }   // ⌥-click: this row REPLACES the current SesPrio step (the old one is archived / queued as before)
    this.onSend?.(c);   // plain click: into the stash, as if stashed
  }
  /** Promote a roadmap row to the current step (⌥f ⏎ and →). The extension rewrites the files (onPromote); the view then reloads from disk. */
  private promoteRow(c: Item, archiveOld = false) {
    if (!c.fields) return;
    const sess = this.items.find(i => i.id === "field-row");
    const oldStep = sess?.fields ? { context: sess.fields.context, sub: sess.fields.sub, step: sess.fields.step, origins: { context: sess.fieldOrigins?.context ?? "user", sub: sess.fieldOrigins?.sub ?? "user", step: sess.fieldOrigins?.step ?? "user" } } : { context: "", sub: "", step: "", origins: { context: "user" as Origin, sub: "user" as Origin, step: "user" as Origin } };
    this.pushUndo();
    if (!this.onPromote) return;
    void this.onPromote(c, oldStep, archiveOld).then(async () => {
      if (this.undoHooks) { this.items = reorderItems(await this.undoHooks.reload()); this.cursor = Math.max(0, this.items.findIndex(i => i.id === "field-row")); this.clampCursorToVisible(); }
      this.tui.requestRender();
    }).catch((e: unknown) => this.flashBlocked(e instanceof Error ? e.message : String(e)));
  }
  // show a transient blocked message (e.g. the write-safety guard refused a clobber) for ~5s below the box.
  private flashBlocked(msg: string) {
    this.blockedMsg = msg;
    if (this.blockedTimer) clearTimeout(this.blockedTimer);
    this.blockedTimer = setTimeout(() => { this.blockedMsg = null; this.blockedTimer = null; this.tui.requestRender(); }, 5000);
  }
  private cur(): Item | undefined { return this.items[this.cursor]; }
  // is the item at index i currently rendered? headers always; trashed/done items when their section is
  // expanded OR they were moved there this turn (this-turn items show even when collapsed; older items stay
  // hidden behind a ··· more indicator until the section is expanded).
  private isVisible(it: Item): boolean {
    if (!this.allowRoadmap && (it.isHeader || it.trashed || it.done || it.suggested)) return false;   // 1Prio stays minimal: archive + trash live in 1Prio.md only
    if (it.isHeader) return true;
    if (this.allowRoadmap && it.id === "field-row" && !this.showCurrent) return false;   // variation: the roadmap view does not repeat the current step
    if (this.hideOpen && this.allowRoadmap && it.llm && it.section === "roadmap" && !it.done && !it.trashed) return false;   // ⌥h: the agent's open rows fold away
    if (it.trashed) return this.trashExpanded || this.trashedThisTurn.has(it.id);
    if (it.done && isStruct(it.section) && it.id !== "field-row") return this.archiveExpanded || this.doneThisTurn.has(it.id);
    return true;
  }
  private nextVisible(from: number): number { for (let i = from + 1; i < this.items.length; i++) if (this.isVisible(this.items[i])) return i; return from; }
  private prevVisible(from: number): number { for (let i = from - 1; i >= 0; i--) if (this.isVisible(this.items[i])) return i; return from; }
  // move the cursor off a now-hidden item (after a collapse) to the nearest visible item.
  private clampCursorToVisible() {
    if (this.cursor < 0 || this.cursor >= this.items.length || !this.isVisible(this.items[this.cursor])) {
      for (let i = this.cursor; i < this.items.length; i++) if (this.isVisible(this.items[i])) { this.cursor = i; return; }
      for (let i = this.cursor; i >= 0; i--) if (this.isVisible(this.items[i])) { this.cursor = i; return; }
      this.cursor = 0;
    }
  }
  // Enter/click on a section header → toggle its expand state. On collapse, push the cursor off hidden items.
  private toggleHeader(it: Item) {
    if (it.isHeader === "trash") this.trashExpanded = !this.trashExpanded;
    else if (it.isHeader === "archive") this.archiveExpanded = !this.archiveExpanded;
    this.clampCursorToVisible();
    this.tui.requestRender();
  }
  private async apply(fn: (items: Item[], it: Item) => Promise<Item[]>) {
    const it = this.cur(); if (!it) return;
    this.pushUndo();
    try {
      const next = await fn(this.items, it); if (next) { this.items = reorderItems(next); const idx = this.items.findIndex(x => x.id === it.id); this.cursor = idx >= 0 ? idx : Math.min(this.cursor, Math.max(0, this.items.length - 1)); this.clampCursorToVisible(); }
    }
    catch (e) { this.flashBlocked(e instanceof Error ? e.message : String(e)); }
    this.tui.requestRender();
  }
  // add works without a cursor (empty list); cursor lands on the new item.
  // inheritedFields (roadmap composite): context/sub carried from the current step; text is the step.
  private async applyAdd(after: Item | null, text: string, target?: Section, inheritedFields?: { context: string; sub: string }) {
    const before = this.items.filter(i => i !== this.placeholder);   // a chained ⌥n note's live (empty) row is not part of the list to save
    this.pushUndo();
    try {
      const next = await this.ops.add(before, after, text, target, inheritedFields);
      if (next) {
        const oldIds = new Set(before.map(i => i.id));
        this.items = reorderItems(next);
        const newIdx = this.items.findIndex(i => !oldIds.has(i.id));
        this.cursor = newIdx >= 0 ? newIdx : Math.max(0, this.items.length - 1);
        if (this.placeholder && this.editing && !this.items.includes(this.placeholder)) {   // ⌥n chained the next note while this one saved: keep its live row (above the session row) + the cursor on it
          const s = this.items.findIndex(x => x.id === "field-row");
          if (s >= 0) this.items.splice(s, 0, this.placeholder); else this.items.push(this.placeholder);
          this.cursor = this.items.indexOf(this.placeholder);
        }
        if (newIdx >= 0 && this.items[newIdx].section === "session" && this.onSessionAdd) this.onSessionAdd(this.items[newIdx]);
      }
    } catch (e) { this.flashBlocked(e instanceof Error ? e.message : String(e)); }
    this.tui.requestRender();
  }
  // autosave: persist the field being edited. Mirrors `buf` into the in-memory item, then writes.
  // roadmap composite → ops.edit (re-serializes the whole section from `fields`, so it works for any
  // item id — incl. a just-added `l…` item that onSessionEdit's by-id lookup would miss). session row →
  // onSessionEdit (writeSesprioParts / writeCurStep). plain (focus) → ops.edit. No-op if not editing.
  private async commitField(split = true) {
    const it = this.cur(); if (!it || !this.editing || this.mode !== "edit") return;
    if (this.notesId !== null) {   // Notes of the row under the cursor (the buffer shows newlines as " ⏎ ")
      if (it.id !== this.notesId) return;
      const notes = this.buf.replace(/\s*⏎\s*/g, "\n").trim();
      it.notes = notes || undefined;
      try { await this.ops.notes(this.items, it, notes); } catch (e) { this.flashBlocked(e instanceof Error ? e.message : String(e)); }
      return;
    }
    if (it.field === "composite" && it.fields) {
      const af = it.activeField ?? 0;
      if (af === 3) return;   // verbatim (field 3) read-only
      const name = af === 0 ? "context" : af === 1 ? "sub" : "step";
      if (name !== "step" && it.loose) { it.loose = false; it.fieldOrigins = { ...(it.fieldOrigins ?? { context: "user", sub: "user", step: "user" }), context: "user", sub: "user" }; }   // you touched the frame: it is yours now
      if (name === "step" && it.llm) { it.llm = false; it.fieldOrigins = { ...(it.fieldOrigins ?? { context: "user", sub: "user", step: "user" }), step: "user" }; }   // you rewrote the agent's step: it is yours now (the frame keeps its own #loose)
      if (split && name === "step") {   // (not on the typing-pause autosave: it would rewrite the buffer under the cursor) "ctx: step" / ", sub: step" typed into a step (roadmap row or current step) moves the frame fields
        const t = splitTyped(this.buf);
        if (t.context !== undefined || t.sub !== undefined) {
          if (t.context !== undefined) it.fields.context = t.context;
          if (t.sub !== undefined) it.fields.sub = t.sub;
          it.loose = false; it.fieldOrigins = { ...(it.fieldOrigins ?? { context: "user", sub: "user", step: "user" }), context: "user", sub: "user" };
          this.buf = t.step;
          if (it.section === "session" && this.onSessionEdit) {   // sequential: each write re-reads the SesPrio parts
            if (t.context !== undefined) await this.onSessionEdit({ ...it, field: "context" }, t.context);
            if (t.sub !== undefined) await this.onSessionEdit({ ...it, field: "sub" }, t.sub);
          }
        }
      }
      it.fields[name] = this.buf;   // mirror → in-memory + the persist both capture the latest
      if (it.section === "session") { if (this.onSessionEdit) this.onSessionEdit({ ...it, field: name }, this.buf); return; }
      try { await this.ops.edit(this.items, it, this.buf); } catch (e) { this.flashBlocked(e instanceof Error ? e.message : String(e)); }
    } else {
      it.text = this.buf;
      try { await this.ops.edit(this.items, it, this.buf); } catch (e) { this.flashBlocked(e instanceof Error ? e.message : String(e)); }
    }
  }
  // debounce the autosave ~400ms after typing pauses (crash-safety mid-edit; bounded disk writes).
  private scheduleSave() {
    if (this.mode !== "edit") return;   // add mode commits on leave (Enter / escape / close), not per-keystroke
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => { this.saveTimer = null; void this.commitField(false); }, 400);
  }
  // flush a pending autosave immediately (field-leave / navigate / close). No-op if nothing pending.
  private flushSave() {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer); this.saveTimer = null;
    void this.commitField();
  }
  // commit a typed add (Enter / leave-while-non-empty). Empty → no-op; caller handles ghost restore.
  private commitAdd(keepEmpty = false) {   // keepEmpty (Esc / ⏎): an empty roadmap row is still created, so its context / sub can be filled in
    const text = this.buf;
    if (!this.placeholder) return;
    const after = this.addAfterRef; const isRoad = this.mode === "add-roadmap";
    const inh = this.placeholder.fields ?? undefined;   // roadmap composite: typed buffer is the step; inherit ctx/sub
    this.items = this.items.filter(i => i !== this.placeholder); this.placeholder = null; this.addAfterRef = null;
    this.editing = false; this.buf = ""; this.mode = "edit";
    this.tui.requestRender();
    if (!text.trim() && !(keepEmpty && inh)) return;   // empty add = no-op (unless kept: roadmap rows carry a frame)
    this.ghostBackup = null;   // committed — don't restore
    this.addChain = this.addChain.then(() => this.applyAdd(isRoad ? null : after, text, isRoad ? "roadmap" : undefined, inh));   // serialized: a chained ⌥n add must not race the previous save (both would write from the same stale list)
  }
  private addChain: Promise<void> = Promise.resolve();
  private handleEditInput(data: string) {
    const mk = (k: string) => matchesKey(data, k as KeyId);
    if (mk("escape")) {
      // ESC saves: add → commit the typed item (empty → placeholder removed, no-op);
      // edit → flush the autosave and drop out of edit mode. There is no cancel path — a regretted
      // add is trashed with ⌥⌫ like any committed item.
      if (this.mode === "add-after" || this.mode === "add-roadmap") { this.commitAdd(true); return; }
      this.flushSave(); this.notesId = null; this.editing = false; this.buf = ""; this.mode = "edit"; this.tui.requestRender(); return;
    }
    if (mk("tab") && this.allowRoadmap && this.notesId === null) {   // Tab while typing a row: save it and open ITS sub-rows (the node you just created, not the one selected before)
      if (this.mode === "add-after" || this.mode === "add-roadmap") {
        this.commitAdd();
        this.addChain = this.addChain.then(() => { const c = this.cur(); if (c && !this.editing) this.startKids(c); });   // the add lands the cursor on the new row
      } else { this.flushSave(); this.editing = false; this.buf = ""; this.mode = "edit"; const c = this.cur(); if (c) this.startKids(c); }
      return;
    }
    if (mk("alt+n")) {   // ⌥n while typing: save this note (or field) and start the next note right away
      if (this.mode === "add-after" || this.mode === "add-roadmap") this.commitAdd();
      else { this.flushSave(); this.notesId = null; this.editing = false; this.buf = ""; this.mode = "edit"; }
      this.startAdd("add-after");
      return;
    }
    if ((mk("return") || mk("enter")) && this.notesId !== null && this.editing) {   // Notes: ⏎ is a new line (shown as " ⏎ "); Esc leaves
      this.buf = this.buf.slice(0, this.bufCursor) + " ⏎ " + this.buf.slice(this.bufCursor); this.bufCursor += 3; this.scheduleSave(); this.tui.requestRender(); return;
    }
    if (mk("return") || mk("enter")) {
      if ((this.mode === "add-after" || this.mode === "add-roadmap") && this.placeholder) { this.commitAdd(true); return; }   // commit the typed add (an empty roadmap row is kept)
      // edit mode: the field was already autosaved as you typed; ⏎ just exits edit mode (old save-on-Enter
      // behavior, minus the manual save — autosave already persisted it). flushSave covers a fast ⏎ after typing.
      this.flushSave(); this.notesId = null; this.editing = false; this.buf = ""; this.mode = "edit"; this.tui.requestRender();
      return;
    }
    if (mk("up")) { this.flushSave(); this.notesId = null; const it = this.cur(); const f = it?.field === "composite" ? it.activeField ?? 0 : undefined; this.editing = false; this.buf = ""; this.mode = "edit"; this.cursor = Math.max(0, this.cursor - 1); const n = this.cur(); if (n && n.field === "composite" && n.fields) { n.activeField = (f ?? 2) as 0|1|2|3; this.startEditActive(n); } else this.tui.requestRender(); return; }
    if (mk("down")) { this.flushSave(); this.notesId = null; const it = this.cur(); const f = it?.field === "composite" ? it.activeField ?? 0 : undefined; this.editing = false; this.buf = ""; this.mode = "edit"; this.cursor = Math.min(this.items.length - 1, this.cursor + 1); const n = this.cur(); if (n && n.field === "composite" && n.fields) { n.activeField = (f ?? 2) as 0|1|2|3; this.startEditActive(n); } else this.tui.requestRender(); return; }
    if (mk("left") || mk("ctrl+b")) { this.bufCursor = Math.max(0, this.bufCursor - 1); this.tui.requestRender(); return; }
    if (mk("right") || mk("ctrl+f")) { this.bufCursor = Math.min(this.buf.length, this.bufCursor + 1); this.tui.requestRender(); return; }
    if (mk("home") || mk("ctrl+a")) { this.bufCursor = 0; this.tui.requestRender(); return; }
    if (mk("end") || mk("ctrl+e")) { this.bufCursor = this.buf.length; this.tui.requestRender(); return; }
    if (mk("backspace")) { if (this.bufCursor > 0) { this.buf = this.buf.slice(0, this.bufCursor - 1) + this.buf.slice(this.bufCursor); this.bufCursor--; this.scheduleSave(); } this.tui.requestRender(); return; }
    if (mk("delete") || mk("ctrl+d")) { if (this.bufCursor < this.buf.length) { this.buf = this.buf.slice(0, this.bufCursor) + this.buf.slice(this.bufCursor + 1); this.scheduleSave(); } this.tui.requestRender(); return; }
    if (mk("ctrl+k")) { if (this.bufCursor < this.buf.length) { this.buf = this.buf.slice(0, this.bufCursor); this.scheduleSave(); } this.tui.requestRender(); return; }   // kill to end of line
    const pe = pastedText(data); if (pe !== null) { if (pe) { this.buf = this.buf.slice(0, this.bufCursor) + pe + this.buf.slice(this.bufCursor); this.bufCursor += pe.length; this.scheduleSave(); this.tui.requestRender(); } return; }
    if (data && !data.startsWith("\x1b") && /[\x20-\x7e]/.test(data)) { this.buf = this.buf.slice(0, this.bufCursor) + data + this.buf.slice(this.bufCursor); this.bufCursor += data.length; this.scheduleSave(); this.tui.requestRender(); }
  }
  // Fit one row into the box. Non-cursor rows truncate with "…". The cursor row, when wider than the box,
  // scrolls horizontally (‹ › edges + a scrollbar line, see render): it follows the edit cursor / active field,
  // and ⇧←/⇧→ scroll it by hand while browsing. Always strips the SENT marker.
  private fitRow(line: string, innerW0: number, isCursor: boolean, tail = ""): string {
    const th = this.theme, bar = th.fg("border", "│");
    const tw = visibleWidth(tail), innerW = innerW0 - tw;   // `tail` = right-aligned buttons, never scrolled or truncated
    const at = line.indexOf(SENT);
    const col = at >= 0 ? visibleWidth(line.slice(0, at)) : 0;
    line = line.split(SENT).join("");
    const total = visibleWidth(line);
    if (!isCursor || total <= innerW) { if (isCursor) { this.hOff = 0; this.hKey = ""; } return bar + truncateToWidth(line, innerW, "…", true) + tail + bar; }
    const key = `${this.cursor}:${this.items[this.cursor]?.activeField ?? 0}:${this.editing}:${this.bufCursor}`;
    if (key !== this.hKey) {   // cursor/field/caret moved → bring it into view (manual ⇧←/⇧→ scrolling holds until then)
      if (!this.hKey.startsWith(`${this.cursor}:`)) this.hOff = 0;
      this.hKey = key;
      if (col < this.hOff + 2) this.hOff = Math.max(0, col - 2);
      else if (col > this.hOff + innerW - 6) this.hOff = col - innerW + 6;
    }
    this.hOff = Math.max(0, Math.min(this.hOff, total - innerW + 2));
    const hasL = this.hOff > 0, hasR = this.hOff + innerW < total;
    const inner = innerW - (hasL ? 1 : 0) - (hasR ? 1 : 0);
    const mid = sliceByColumn(line, this.hOff + (hasL ? 1 : 0), inner, true);
    this.hbar = { total: total + tw, off: this.hOff, width: innerW0 };
    return bar + (hasL ? th.fg("accent", "‹") : "") + mid + " ".repeat(Math.max(0, inner - visibleWidth(mid))) + (hasR ? th.fg("accent", "›") : "") + tail + bar;
  }
  // Build the body rows (item lines + section dividers + verbatim-expand). Each row carries the
  // source item index (itemIdx) so mouse hit-testing can map a screen row back to an item even after
  // windowing. dividers/expand-lines set noClick (a click on them does nothing). cursor marks the row
  // under the cursor (for windowing + verbatim-expand).
  // Rows the session-close guard found still open (restore session): keys of their titles; the row gets an amber background.
  private highlightKeys: string[] = [];
  setHighlight(titles: string[]) {
    this.highlightKeys = titles.map(rowKey).filter(Boolean);
    const first = this.items.findIndex(it => this.isMarked(it));
    if (first >= 0) this.cursor = first;   // the cursor lands on the first marked row
  }
  private isMarked(it: Item): boolean {
    if (!this.highlightKeys.length || it.done || it.trashed || it.isHeader || it.id === "field-row") return false;
    return isHighlighted(this.highlightKeys, it.text) || (!!it.fields && isHighlighted(this.highlightKeys, it.fields.step));
  }
  private markOpen(it: Item, line: string): string {
    if (!this.isMarked(it)) return line;
    const BG = "\x1b[48;5;94m";
    return BG + line.replace(/\x1b\[(?:0|49)?m/g, m => m + BG) + "\x1b[49m";
  }
  private buildRows(innerW: number): { line: string; itemIdx: number; cursor?: boolean; noClick?: boolean; side?: string; note?: boolean; kid?: number; planIdx?: number }[] {
    const th = this.theme;
    const divLine = (label?: string) => {
      if (!label) return th.fg("border", `├${"─".repeat(innerW)}┤`);
      const l = ` ${label} `;
      const a = "─".repeat(Math.floor((innerW - visibleWidth(l)) / 2));
      const b = "─".repeat(Math.max(0, innerW - visibleWidth(l) - a.length));
      return th.fg("border", `├${a}`) + th.fg("accent", l) + th.fg("border", `${b}┤`);
    };
    const divLineRight = (label: string) => {   // right-aligned divider (section headers: archive/trash pushed to the right end)
      const l = ` ${label} `;
      const lw = visibleWidth(l);
      const a = "─".repeat(Math.max(1, innerW - lw - 1));
      return th.fg("border", `├${a}`) + th.fg("accent", l) + th.fg("border", `┤`);
    };
    // older items hidden because their section is collapsed (this-turn items are visible via isVisible).
    // when a collapsed section has older hidden items, its header carries a ··· “more” hint on the same line.
    const trashHasHidden = this.items.some(i => i.trashed && !this.trashedThisTurn.has(i.id));
    const archHasHidden = this.items.some(i => !i.trashed && i.done && isStruct(i.section) && i.id !== "field-row" && !this.doneThisTurn.has(i.id));
    const rows: { line: string; itemIdx: number; cursor?: boolean; noClick?: boolean; side?: string; note?: boolean; kid?: number; planIdx?: number }[] = [];
    this.hbar = null;
    // Collapsed section with a this-turn entry showing + OTHER (hidden) entries → a "···" row BELOW that entry, not on the
    // header line (the section exists only when something is in it, so the header needs no hint). The row
    // carries the header's itemIdx: a click expands the section. Only the LAST such entry per section gets the row.
    let moreTrashAt = -1, moreArchAt = -1, trashHdrIdx = -1, archHdrIdx = -1;
    const noteMore = (it: Item) => {
      if (it.trashed) { if (!this.trashExpanded && trashHasHidden && this.trashedThisTurn.has(it.id)) moreTrashAt = rows.length; }
      else if (it.done && isStruct(it.section) && it.id !== "field-row" && !this.archiveExpanded && archHasHidden && this.doneThisTurn.has(it.id)) moreArchAt = rows.length;
    };
    const trashShowing = this.items.some(x => x.trashed && this.trashedThisTurn.has(x.id));
    const archShowing = this.items.some(x => !x.trashed && x.done && isStruct(x.section) && x.id !== "field-row" && this.doneThisTurn.has(x.id));
    let lastGroup: string | null = null;
    let nextEmitted = false;   // “next” label goes above the FIRST open item (even if it's the first group)
    this.items.forEach((it, i) => {
      // search mode: hide roadmap items that don't match the filter (session row + headers stay). Skip
      // without updating lastGroup so dividers don't fire for hidden items.
      if (this.searchMode && it.section === "roadmap" && it.id !== "field-row" && !it.isHeader && !this.matchesSearch(it)) return;
      if (!this.isVisible(it)) return;   // collapsed section item (not this-turn) → hidden
      const g = groupOf(it).replace("open-ai", "open");   // the agent's rows and yours share one open group on screen
      // “next” above the first open roadmap item (the next thing to work on) — emitted once, even if it's the first group.
      if (g === "open" && !nextEmitted && this.allowRoadmap) { rows.push({ line: divLine("next"), itemIdx: -1, noClick: true }); nextEmitted = true; }
      // leaving a group → divider between sections (header is itself a divider, so skip after one).
      // “current” labels the current step (session row).
      if (lastGroup !== null && g !== lastGroup && lastGroup !== "hdr") {
        if (it.id === "field-row") rows.push({ line: divLine("current"), itemIdx: -1, noClick: true });   // entering the session row → current
        else rows.push({ line: divLine(), itemIdx: -1, noClick: true });
      }
      lastGroup = g;
      const cur = i === this.cursor ? "▸ " : "  ";
      const isCursor = i === this.cursor;
      if (it.isHeader) {   // collapsible section header: right-aligned divider when collapsed (tucked right), centered like a section divider when expanded. The arrow points down (▾) while any entry of the section shows (expanded, or trashed / done this turn).
        const expanded = it.isHeader === "trash" ? this.trashExpanded : this.archiveExpanded;
        const showing = it.isHeader === "trash" ? trashShowing : archShowing;
        if (it.isHeader === "trash") trashHdrIdx = i; else archHdrIdx = i;
        const label = `${expanded || showing ? "▾" : "▸"} ${it.isHeader}`;
        rows.push({ line: expanded ? divLine(label) : divLineRight(label), itemIdx: i, cursor: isCursor });
        lastGroup = "hdr";   // header is itself a divider → don't emit another before the next group
        return;
      }
      if (it.field === "composite" && it.fields) {
        const roadRow = this.allowRoadmap && it.section === "roadmap" && !it.trashed && it.id !== "field-row";
        const side = roadRow && !it.done && !it.suggested ? this.sideFor(it) : undefined;   // buttons OUTSIDE the box   // buttons OUTSIDE the box
        rows.push({ line: this.markOpen(it, this.fitRow(cur + this.renderCompositeBody(it, i), innerW, isCursor)), itemIdx: i, cursor: isCursor, side });
        if (roadRow && ((it.notes?.trim() && !this.collapsedNotes.has(it.id)) || (this.editing && this.notesId === it.id))) {   // the row's Notes, one line under its title (click = edit)
          const editingNote = this.editing && this.notesId === it.id;
          let nb = th.fg("muted", (it.notes ?? "").replace(/\n/g, " ⏎ "));
          if (editingNote) {
            const before = this.buf.slice(0, this.bufCursor), after = this.buf.slice(this.bufCursor);
            const g = [...after][0] ?? "", rest = after.slice(g.length);
            nb = th.fg("accent", before + SENT + (this.focused ? CURSOR_MARKER : "") + (g ? `\x1b[7m${g}\x1b[0m` : "\x1b[7m \x1b[0m") + rest);
          }
          rows.push({ line: this.fitRow("    " + th.fg("muted", "↳ ") + nb, innerW, editingNote), itemIdx: i, note: true });
        }
        if (roadRow && !it.done && !it.suggested) {   // sub-rows: an outline under the row (Tab / click edits it)
          const ke = this.kidsEdit && this.kidsEdit.id === it.id ? this.kidsEdit : null, kr = ke ? ke.rows : parseKids(it.kids);
          const folded = !ke && this.kidsFolded(it.id, kr.length);
          if (folded) rows.push({ line: this.fitRow("    " + th.fg("muted", `▸ ${kr.length} sub-rows (click ○ to unfold)`), innerW, false), itemIdx: i, noClick: true });
          else kr.forEach((kd, ki) => {
            const bullet = kd.mark || "•", on = !!ke && ke.r === ki;
            const dn = kd.mark === "☑" || kd.mark === "☒", dim = dn || /(^|\s)#(?:aigen|llm)\b/.test(kd.t);   // done / agent-made sub-rows: grey; done ones struck through (Kitty: the ☑/☒ lead carries it)
            let tx = paintStamps(kd.t, s => th.fg(dim ? "muted" : "text", dn ? strike(s) : s), s => th.fg("mdLink", s));
            if (on) { const ch = [...kd.t], before = ch.slice(0, ke!.c).join(""), g = ch[ke!.c] ?? "", rest = ch.slice(ke!.c + 1).join(""); tx = th.fg("accent", before + SENT + (this.focused ? CURSOR_MARKER : "") + (g ? `\x1b[7m${g}\x1b[0m` : "\x1b[7m \x1b[0m") + rest); }
            rows.push({ line: this.fitRow("    " + "  ".repeat(kd.d) + th.fg(on ? "accent" : "muted", bullet + " ") + tx, innerW, on), itemIdx: i, kid: ki });
          });
          if (!kr.length && isCursor && !this.editing) rows.push({ line: this.fitRow("    " + th.fg("muted", "＋ sub-rows · Tab"), innerW, false), itemIdx: i, kid: 0 });
        }
        if (isCursor && it.verbatim && (it.activeField ?? 0) === 3) {   // verbatim (field 3) active → show in full on a line below (noClick)
          const vline = "  " + th.fg("accent", `“${it.verbatim}”`);
          rows.push({ line: th.fg("border", "│") + truncateToWidth(vline, innerW, "…", true) + th.fg("border", "│"), itemIdx: i, noClick: true });
        }
        noteMore(it);
        return;
      }
      const llmField = !!it.field && it.origin === "llm";
      const emptyField = !!it.field && !it.text;
      const mark = (it.ghost || llmField) ? "~" : (it.trashed ? "✗" : (it.done ? "✓" : it.suggested ? "k" : (!this.allowRoadmap && this.shownText && it.text === this.shownText) ? "●" : "○"));
      let body = it.text;
      if (!body && it.field && !(this.editing && i === this.cursor)) body = it.field === "context" ? "(context)" : it.field === "sub" ? "(sub-context)" : "(step)";
      if (this.editing && i === this.cursor) {
        const before = this.buf.slice(0, this.bufCursor);
        const after = this.buf.slice(this.bufCursor);
        const firstGrapheme = [...after][0] ?? "";
        const rest = after.slice(firstGrapheme.length);
        const cur = firstGrapheme ? `\x1b[7m${firstGrapheme}\x1b[0m` : "\x1b[7m \x1b[0m";
        body = before + SENT + (this.focused ? CURSOR_MARKER : "") + cur + rest;
      }
      const line = cur + th.fg(it.ghost || it.done || llmField || emptyField ? "muted" : "text", `${mark} ${body}`);
      const focusRow = !this.allowRoadmap && it.section === "focus" && !it.field && !it.trashed && !it.done && !it.suggested;   // 1Prio rows get the same buttons (state in focus.txt.meta.json)
      rows.push({ line: this.markOpen(it, this.fitRow(line, innerW, isCursor)), itemIdx: i, cursor: isCursor, side: focusRow ? this.sideFor(it) : undefined });
      if (focusRow && ((it.notes?.trim() && !this.collapsedNotes.has(it.id)) || (this.editing && this.notesId === it.id))) {
        const editingNote = this.editing && this.notesId === it.id;
        let nb = th.fg("muted", (it.notes ?? "").replace(/\n/g, " ⏎ "));
        if (editingNote) { const before = this.buf.slice(0, this.bufCursor), after = this.buf.slice(this.bufCursor), g = [...after][0] ?? "", rest = after.slice(g.length); nb = th.fg("accent", before + SENT + (this.focused ? CURSOR_MARKER : "") + (g ? `\x1b[7m${g}\x1b[0m` : "\x1b[7m \x1b[0m") + rest); }
        rows.push({ line: this.fitRow("    " + th.fg("muted", "↳ ") + nb, innerW, editingNote), itemIdx: i, note: true });
      }
      noteMore(it);
    });
    for (const [at, hdr] of [[moreTrashAt, trashHdrIdx], [moreArchAt, archHdrIdx]].sort((a, b) => b[0] - a[0])) {   // later index first: splicing keeps the earlier offset valid
      if (at >= 0 && hdr >= 0) rows.splice(at, 0, { line: this.fitRow("    " + th.fg("muted", "···"), innerW, false), itemIdx: hdr });   // click → toggleHeader (the row maps to the header item)
    }
    if (this.items.length === 0) rows.push({ line: th.fg("border", "│") + truncateToWidth(" (empty — type to add) ", innerW) + th.fg("border", "│"), itemIdx: -1, noClick: true });
    if (this.allowRoadmap && (this.plan.length || this.planNote)) {   // plan from the input box (⟳ plan): atomic SesPrio+ candidates
      rows.push({ line: divLine(`plan from input${this.planBusy ? " …" : ""}`), itemIdx: -1, noClick: true });
      const BTN = " [✓] [✗]", bw = visibleWidth(BTN);
      this.plan.forEach((p, k) => {
        const room = Math.max(1, innerW - 4 - bw);
        const body = p.state === "denied" ? th.fg("muted", `\x1b[9m${truncateToWidth(p.text, room, "…")}\x1b[29m`)   // denied: struck through, never silently dropped
          : p.state === "added" ? th.fg("success", "✓ ") + th.fg("muted", truncateToWidth(p.text, room - 2, "…")) : th.fg("accent", "+ ") + th.fg("text", truncateToWidth(p.text, room - 2, "…"));
        const visible = visibleWidth(p.state === "denied" ? truncateToWidth(p.text, room, "…") : "  " + truncateToWidth(p.text, room - 2, "…"));
        const btn = p.state === "added" ? " ".repeat(bw) : p.state === "denied" ? th.fg("success", " [✓]") + " ".repeat(bw - 4) : th.fg("success", " [✓]") + th.fg("error", " [✗]");
        rows.push({ line: th.fg("border", "│") + "  " + body + " ".repeat(Math.max(0, innerW - 2 - visible - bw)) + btn + th.fg("border", "│"), itemIdx: -1, planIdx: k });
      });
      if (this.planNote) rows.push({ line: th.fg("border", "│") + th.fg("muted", truncateToWidth("  " + this.planNote, innerW, "…", true)) + th.fg("border", "│"), itemIdx: -1, noClick: true });
    }
    return rows;
  }
  // Window the body rows around the cursor to fit the available box height (overlay is bottom-left,
  // maxHeight 60% — pi-tui slices the TOP on overflow, which would hide a low cursor). Returns the
  // visible slice [start,end) + how many rows are hidden above/below (for the indicator lines).
  private windowRange(rows: number, cursorRowIdx: number): { start: number; end: number; above: number; below: number } {
    const termRows = (this as any).tui?.terminal?.rows ?? 0;
    const maxBox = termRows ? Math.floor(termRows * 0.60) : 0;
    const chrome = 3 + (this.onPlanRefresh ? 1 : 0) + (this.blockedMsg ? 1 : 0) + (this.hbar ? 1 : 0);   // title + bottom border + hint (+ blockedMsg) (+ h-scrollbar)
    const budget = maxBox > chrome ? maxBox - chrome : 0;
    if (budget <= 0 || rows <= budget) return { start: 0, end: rows, above: 0, below: 0 };
    const center = cursorRowIdx >= 0 ? cursorRowIdx : 0;
    const indicators = 2;   // worst case: both above + below indicators (corrected after we know the slice)
    let realBudget = budget - indicators;
    if (realBudget < 1) realBudget = 1;
    let start = Math.max(0, center - Math.floor(realBudget / 2));
    let end = Math.min(rows, start + realBudget);
    if (end - start < realBudget) start = Math.max(0, end - realBudget);
    const above = start, below = rows - end;
    const actualIndicators = (above > 0 ? 1 : 0) + (below > 0 ? 1 : 0);
    if (actualIndicators < indicators) {   // reclaim unused indicator budget → show more rows
      realBudget += indicators - actualIndicators;
      start = Math.max(0, center - Math.floor(realBudget / 2));
      end = Math.min(rows, start + realBudget);
      if (end - start < realBudget) start = Math.max(0, end - realBudget);
    }
    return { start, end, above: start, below: rows - end };
  }
  render(fullWidth: number): string[] {
    const width = Math.max(20, fullWidth - SIDE_W - this.sessW);   // the box; the roadmap view's row buttons sit right of its border
    this.boxW = width;
    const th = this.theme, innerW = Math.max(1, width - 2);
    const titleStr = truncateToWidth(` ${this.title} `, innerW);
    const tW = visibleWidth(titleStr);
    const t1 = "─".repeat(Math.floor((innerW - tW) / 2)), t2 = "─".repeat(Math.max(0, innerW - tW - t1.length));
    const BTN = " ↗ ";   // top-right: open the file behind this view (1Prio: focus.txt, roadmap: the companion file)
    this.fileHit = this.onOpenFile && t2.length >= BTN.length + 1 ? { y: 0, x0: width - 2 - BTN.length, x1: width - 2 } : undefined;
    const topBorder = th.fg("border", `╭${t1}`) + th.fg("accent", titleStr) + (this.fileHit ? th.fg("border", t2.slice(0, t2.length - BTN.length - 1)) + th.fg("accent", BTN) + th.fg("border", "─╮") : th.fg("border", `${t2}╮`));
    const botBorder = th.fg("border", `╰${"─".repeat(innerW)}╯`);
    const rows = this.buildRows(innerW);
    const cursorRowIdx = rows.findIndex(r => r.cursor);
    const { start, end, above, below } = this.windowRange(rows.length, cursorRowIdx);
    const body: string[] = [];
    this.pageHit = {}; this.pageSize = end - start;
    if (above > 0) {
      this.pageHit.above = 1;
      const l = ` ${above} more above `;
      const a = "─".repeat(Math.floor((innerW - visibleWidth(l)) / 2)), b = "─".repeat(Math.max(0, innerW - visibleWidth(l) - a.length));
      body.push(th.fg("muted", th.fg("border", `├${a}`) + l + th.fg("border", `${b}┤`)));
    }
    for (let i = start; i < end; i++) body.push(rows[i].line + (rows[i].side ?? ""));
    if (below > 0) {
      this.pageHit.below = body.length + 1;
      const l = ` ${below} more below `;
      const a = "─".repeat(Math.floor((innerW - visibleWidth(l)) / 2)), b = "─".repeat(Math.max(0, innerW - visibleWidth(l) - a.length));
      body.push(th.fg("muted", th.fg("border", `├${a}`) + l + th.fg("border", `${b}┤`)));
    }
    if (this.hbar) {   // horizontal scrollbar for the overflowing cursor row: ━ track, █ thumb
      const { total, off, width } = this.hbar;
      const len = Math.max(1, Math.round(width * width / total)), pos = Math.min(width - len, Math.round(off * (width - len) / Math.max(1, total - width)));
      body.push(th.fg("border", "│") + th.fg("muted", "━".repeat(pos)) + th.fg("accent", "█".repeat(len)) + th.fg("muted", "━".repeat(width - pos - len)) + th.fg("border", "│"));
    }
    const lines: string[] = [topBorder, ...body, botBorder];
    if (this.blockedMsg) lines.push(th.fg("error", " " + truncateToWidth(this.blockedMsg, width - 1)));
    if (this.searchMode) {   // `#` search prompt: show the query buffer with a cursor + match count, above the hint
      const matches = this.items.filter(i => i.section === "roadmap" && i.id !== "field-row" && !i.isHeader && !i.trashed && this.matchesSearch(i)).length;
      const cur = this.focused ? CURSOR_MARKER : "";
      lines.push(th.fg("accent", " # ") + th.fg("text", this.searchBuf) + cur + th.fg("muted", `  (${matches} match${matches === 1 ? "" : "es"}, ⏎ promote · esc cancel)`));
    }
    if (this.prioBar) {   // 1Prio view legend: [x]/[ ] checkbox (this session is the 1Prio session) + clickable link, then the key hint
      const bar = this.prioBar, box = bar.checked() ? "[x]" : "[ ]";
      const link = truncateToWidth(bar.label(), Math.max(8, Math.min(24, width - 4 - HINT.length - 3)));
      this.legendHit = { y: lines.length, boxEnd: 1 + box.length, linkStart: 2 + box.length, linkEnd: 2 + box.length + visibleWidth(link) };
      const head = " " + th.fg(bar.checked() ? "success" : "muted", box) + " " + th.fg("accent", link) + th.fg("muted", "  ");
      lines.push(head + th.fg("muted", truncateToWidth(HINT, Math.max(0, width - 1 - visibleWidth(head)))));
      return lines;
    }
    if (this.allowRoadmap && !this.onPlanRefresh) {   // roadmap legend: foldable hotkeys (like the question panel) + a clickable esc at the right
      const esc = th.fg("accent", "\x1b[4mesc\x1b[24m"), escW = 3;
      const lead = " " + (this.hotOpen ? "▾ hotkeys" : "▸ hotkeys");
      this.hotHit = { y: lines.length, x1: visibleWidth(lead) + 1, escX0: width - escW - 1 };
      lines.push(th.fg("muted", "\x1b[4m" + lead + "\x1b[24m") + " ".repeat(Math.max(1, width - visibleWidth(lead) - escW - 1)) + esc);
      if (this.hotOpen) for (const l of wrapTextWithAnsi(HINT_SESPRIO, width - 2)) lines.push(th.fg("muted", "  " + l));
      return lines;
    }
    const hint = this.allowRoadmap ? HINT_SESPRIO : HINT;
    if (this.onPlanRefresh) {   // second legend line, right-aligned button: ⟳ plan (SesPrio+ candidates from the input box)
      lines.push(th.fg("muted", " " + truncateToWidth(hint, width - 1)));
      const pb = " ⟳ plan ";
      this.planHit = { y: lines.length, x0: width - pb.length, x1: width };
      lines.push(" ".repeat(Math.max(0, width - pb.length)) + th.fg("accent", pb));
      return lines;
    }
    lines.push(th.fg("muted", " " + truncateToWidth(hint, width - 1)));
    return lines;
  }
  // render the one-line header: context, sub: step (3 fields, each its own). For roadmap items, the
  // verbatim appends dim after the step (" - \"verbatim\""). Violet (accent) marks the selector — the
  // active field of the row under the ▸ cursor — and carries the in-edit buffer. Idle rows render grey
  // (agent-written) or white (user-written). Empty fields show a dim placeholder.
  private renderCompositeBody(it: Item, i: number): string {
    const th = this.theme;
    const af = it.activeField ?? 0;
    const vals = [it.fields!.context === AUTO_CONTEXT ? "" : it.fields!.context, it.fields!.sub, it.fields!.step];   // the "auto" context shows as the grey "-" placeholder: "-, -: step" already means auto
    const fo = [it.fieldOrigins?.context ?? "user", it.fieldOrigins?.sub ?? "user", it.fieldOrigins?.step ?? it.origin ?? "user"];
    const seps = [", ", ": "];
    const placeholders = ["-", "-", "Step"];
    const editingThis = this.editing && i === this.cursor && this.notesId !== it.id;   // (a Notes edit types into the line under the row, not into a field)
    const lead = it.trashed ? "✗" : (it.done ? "✓" : it.suggested ? "k" : it.pin ? "●" : "○");   // trashed → ✗ (strikethrough SGR doesn't render in Kitty; the mark carries the state); done (archive) → ✓; [k] suggested-done → k; open → ○
    let body = th.fg(it.pin && !it.done && !it.suggested ? "warning" : "muted", `${lead} `);
    for (let f = 0; f < 3; f++) {
      if (f > 0) body += th.fg("muted", seps[f - 1]);
      const isActive = f === af;
      const empty = !vals[f];
      const text = empty ? placeholders[f] : vals[f];
      if (editingThis && isActive) {
        const before = this.buf.slice(0, this.bufCursor);
        const after = this.buf.slice(this.bufCursor);
        const firstGrapheme = [...after][0] ?? "";
        const rest = after.slice(firstGrapheme.length);
        const cur = firstGrapheme ? `\x1b[7m${firstGrapheme}\x1b[0m` : "\x1b[7m \x1b[0m";
        body += th.fg("accent", before + SENT + (this.focused ? CURSOR_MARKER : "") + cur + rest);
      } else {
        if (isActive && i === this.cursor) body += SENT;
        // violet (accent) marks the selector: the active field of the row under the ▸ cursor —
        // context, sub, or step alike (empty placeholders too), including the grey llm/session fields
        // — exactly as before the origin work. Non-selector rows never violet: step fields grey (llm)
        // if the agent wrote them, white (user) if the user did. Session row: context/sub are the grey frame.
        const isSessionRow = it.section === "session";
        const color = isActive && i === this.cursor ? "accent" : empty ? "muted" : isSessionRow && f < 2 ? "muted" : fo[f] === "llm" || it.llm ? "muted" : it.pin && !it.done ? "warning" : "text";   // pinned rows are yellow (the colour of the pinned prompts on the left); #aigen rows grey in all three fields
        const struck = !!it.llm && it.done;   // a done agent row: grey + struck through (Kitty skips the SGR; the ✓ lead stays)
        body += color === "accent" ? th.fg(color, text) : paintStamps(text, s => th.fg(color, struck ? strike(s) : s), s => th.fg("mdLink", s));   // the @stamp in its own colour
      }
    }
    if (it.verbatim) body += th.fg(af === 3 ? "accent" : "muted", ` - "${it.verbatim}"`);   // verbatim: accent when active (field 3), dim otherwise
    if (it.section === "roadmap" && it.date) { const age = ageStamp(it.date); if (age) body += th.fg("muted", `  ${age}`); }   // relative time today / short date if not today
    return body;
  }
  // hit-test: which sub-field of a composite row a click at local x lands on (0=context,1=sub,2=step)
  private compositeFieldAtX(it: Item, x: number): number {
    if (!it.fields) return 0;
    const vals = [it.fields.context === AUTO_CONTEXT ? "" : it.fields.context, it.fields.sub, it.fields.step];
    const placeholders = ["-", "-", "Step"];
    let pos = 4;   // "▸ " (2) + "○ " (2)
    const w0 = visibleWidth(vals[0] || placeholders[0]);
    if (x < pos + w0) return 0;
    pos += w0 + 2;   // skip ", "
    const w1 = visibleWidth(vals[1] || placeholders[1]);
    if (x < pos + w1) return 1;
    pos += w1 + 2;   // skip ": "
    const w2 = visibleWidth(vals[2] || placeholders[2]);
    if (x < pos + w2) return 2;
    return it.verbatim ? 3 : 2;   // past the step → verbatim field (3) if present
  }
  private page(dir: -1 | 1) {
    this.flushSave();
    for (let k = 0; k < Math.max(3, this.pageSize - 2); k++) { const n = dir < 0 ? this.prevVisible(this.cursor) : this.nextVisible(this.cursor); if (n === this.cursor) break; this.cursor = n; }
    this.tui.requestRender();
  }
  // click an item row → start editing it (mouse equivalent of typing)
  handleMouse(e: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (e.type !== "click") return undefined;
    const pg = this.pageHit;
    if (e.y === pg.above || e.y === pg.below) { this.page(e.y === pg.above ? -1 : 1); return { handled: true }; }   // "N more above / below": one page up / down
    const fh = this.fileHit;
    if (this.onOpenFile && fh && e.y === fh.y && e.x >= fh.x0 && e.x < fh.x1) { this.onOpenFile(); return { handled: true }; }
    const ph = this.planHit;
    if (ph && e.y === ph.y && e.x >= ph.x0 && e.x < ph.x1) { void this.refreshPlan(true); return { handled: true }; }
    const hh = this.hotHit;
    if (this.allowRoadmap && hh && e.y === hh.y) {
      if (e.x >= hh.escX0) { this.flushSave(); this.done(this.items); }
      else if (e.x < hh.x1) { this.hotOpen = !this.hotOpen; this.tui.requestRender(); }
      return { handled: true };
    }
    const lh = this.legendHit;
    if (this.prioBar && lh && e.y === lh.y) {   // legend row: checkbox toggles, link opens the 1Prio session
      if (e.x >= 1 && e.x < lh.boxEnd) this.prioBar.toggle();
      else if (e.x >= lh.linkStart && e.x < lh.linkEnd) this.prioBar.open();
      this.tui.requestRender();
      return { handled: true };
    }
    this.flushSave();   // clicking another row/field → persist the field being edited first (autosave)
    // item rows start at y=1 (after the title border at y=0). Build the same windowed rows render uses,
    // so a click maps to the right item even when the list is scrolled (an “N more above” indicator or
    // hidden rows would otherwise shift the offset). +1 for the above-indicator if present.
    const innerW = Math.max(1, (this.boxW || Math.min((this as any).tui?.terminal?.columns ?? 80, 80)) - 2);
    const rows = this.buildRows(innerW);
    const cursorRowIdx = rows.findIndex(r => r.cursor);
    const { start, end, above } = this.windowRange(rows.length, cursorRowIdx);
    const bodyStart = 1 + (above > 0 ? 1 : 0);   // y=1 (after title border) + above-indicator line
    for (let r = start; r < end; r++) {
      const row = rows[r];
      const y = bodyStart + (r - start);
      if (e.y === y && row.planIdx !== undefined) {   // a plan line: [✓] adds it to SesPrio+, [✗] denies it (struck through)
        const p = this.plan[row.planIdx], bx = (this.boxW || 80);
        if (p && e.x >= bx - 8 && e.x < bx - 5 && p.state !== "added") { p.state = "added"; void this.onPlanAdd?.(p.text); this.tui.requestRender(); }
        else if (p && e.x >= bx - 4 && e.x < bx - 1 && p.state === "open") { p.state = "denied"; this.tui.requestRender(); }
        return { handled: true };
      }
      if (e.y === y && !row.noClick && row.itemIdx >= 0) {
        const i = row.itemIdx;
        this.cursor = i;
        if (this.items[i].isHeader) { this.toggleHeader(this.items[i]); return { handled: true }; }   // click a section header → expand/collapse
        if (this.items[i].trashed) { this.tui.requestRender(); return { handled: true }; }   // trashed item: select only (read-only)
        const bi = this.items[i];
        if (this.kidsEdit && !(row.kid !== undefined && this.kidsEdit.id === bi.id)) this.finishKids();   // a click elsewhere ends the sub-row edit
        if (row.kid !== undefined && !(this.boxW && e.x >= this.boxW)) { const at = this.kidsEdit?.id === bi.id ? this.kidsEdit.r : undefined; this.startKids(bi, row.kid, Number.MAX_SAFE_INTEGER); if (this.kidsEdit && at !== undefined) { this.kidsEdit.r = Math.min(row.kid, this.kidsEdit.rows.length - 1); } return { handled: true }; }
        if (this.boxW && e.x >= this.boxW) {   // the buttons right of the border: 📝 notes · 📌 pin · → input box + current step
          if (row.side && (bi.section === "roadmap" || bi.section === "focus") && !bi.done && !bi.suggested && bi.id !== "field-row") {
            const bx = this.boxW;
            if (this.sessW && e.x >= bx + SIDE_W) {   // session label: none → associate this session · this session → clear · another → open its tab (⌥-click: associate this one instead)
              if (!bi.sess || (e.alt && bi.sess !== this.mySess)) void this.apply((is, x) => this.ops.setSess(is, x, this.mySess));
              else if (bi.sess === this.mySess) void this.apply((is, x) => this.ops.setSess(is, x, ""));
              else this.onOpenSess?.(bi.sess, e.alt);
              this.tui.requestRender(); return { handled: true };
            }
            // " 📝 📌 → 🔗": space@bx, 📝@bx+1..2, space@bx+3, 📌@bx+4..5, space@bx+6, →@bx+7, space@bx+8, 🔗@bx+9..10
            if (e.x >= bx + 8) { if (bi.fork) this.onOpenFork?.(bi.fork, e.alt); }
            else if (e.x < bx + 3) { if (this.collapsedNotes.has(bi.id)) { this.collapsedNotes.delete(bi.id); this.notesId = null; this.editing = false; this.buf = ""; } else this.startNotes(bi); }
            else {
              this.notesId = null; this.editing = false; this.buf = "";
              if (e.x >= bx + 6) this.sendRow(bi, e.alt); else void this.apply((is, x) => this.ops.pin(is, x));
            }
            this.tui.requestRender();
          }
          return { handled: true };
        }
        if (row.note) {   // click on ↳ folds the Notes line away (the white 📝 stays; click it to unfold); anywhere else on the line edits it
          if (e.x >= 4 && e.x <= 6 && !(this.editing && this.notesId === bi.id)) { this.collapsedNotes.add(bi.id); this.tui.requestRender(); return { handled: true }; }
          this.startNotes(bi); return { handled: true };
        }
        this.notesId = null;   // any other click ends a Notes edit (the flush above already saved it)
        if (e.x <= 4 && bi.kids?.trim() && !bi.done && !bi.suggested && bi.section === "roadmap") { this.toggleKidsFold(bi.id); this.tui.requestRender(); return { handled: true }; }   // click the ○ lead: fold / unfold the sub-rows
        if (this.items[i].field === "composite" && this.items[i].fields) {   // click a sub-field → select it (edit, unless verbatim=3 which is read-only)
          const ci = this.items[i];
          const fields = ci.fields!;
          const af = this.compositeFieldAtX(ci, e.x) as 0 | 1 | 2 | 3;
          ci.activeField = af;
          if (af === 3) { this.tui.requestRender(); return { handled: true }; }   // verbatim: select+show, no edit
          const name = af === 0 ? "context" : af === 1 ? "sub" : "step";
          this.mode = "edit"; this.editing = true; this.buf = fields[name]; this.bufCursor = fields[name].length;
          this.tui.requestRender();
          return { handled: true };
        }
        if (this.items[i].ghost) { this.startEditGhost(this.items[i]); return { handled: true }; }   // click ghost → edit it
        this.mode = "edit";
        this.editing = true;
        this.buf = this.items[i].text;
        this.tui.requestRender();
        return { handled: true };
      }
    }
    return undefined;
  }
}

// ---- widgets (flush-left, paddingX 0; labels padded to 7 so content aligns) ----
// 1Prio: `1Prio`(bold, state-coloured) + " " + <one-thing>.  one-thing = focus.txt line 1, verbatim.
//   Colours (all sessions): working → whole line grey `1Prio #pending | <one-thing>`; waiting only on the user → orange label;
//   question + nothing else waiting → orange `1Prio ? | <one-thing>`; question + background work → yellow `1Prio ? | <one-thing>`;
//   idle = waiting on you = orange (no separate idle colour; typing a prompt changes nothing). The `[x]` box prefixes the label only in the declared 1Prio
//   session. Text stays white (except while working).
type PrioState = "idle" | "working" | "done" | "question" | "qwork";
class OnePrioLine implements Component {
  constructor(private state: PrioState, private text: string, private theme: any, private onClick: () => void, private self = false, private plus: "" | "×" | "·" | "+" | " " = "", private onPlus: () => void = () => {}, private edit: InlineEdit | null = null, private onEditAt: (off: number) => void = () => {}, private autoContinue = false) {}
  private textX = 0; private winStart = 0;   // column where the text starts / first buffer char shown (click → caret offset)
  invalidate(): void {}
  render(width: number): string[] {
    const th = this.theme;
    const box = this.self ? "[x]" : "";   // declared 1Prio session: the box prefixes the label
    const label = this.self ? box + "1Prio" + (this.plus || " ") + " " : "1Prio".padEnd(7);   // declared 1Prio session: "1Prio×" (purple, always there) → "1Prio·" (archive) → "1Prio+" (active SesPrio+ items); the glyph toggles the rows
    const budget = Math.max(0, width - label.length - 1);
    const bodyT = truncateToWidth(this.text, budget);
    const orange = rgbColor(255, 0x8c, 0x00), yellow = rgbColor(255, 0xd7, 0x00), purple = rgbColor(0xb0, 0x6a, 0xff);
    const glyph = !this.self ? "" : this.plus === "×" ? th.style("×", { fg: purple, bold: true }) : this.plus === "·" ? th.fg("muted", "·") : this.plus === "+" ? th.fg("accent", "+") : " ";
    const head = (c: ReturnType<typeof rgbColor>) => th.fg("muted", box) + th.style("1Prio", { fg: c, bold: true }) + (this.self ? glyph : " ") + " ";   // 7 columns: label in the state colour, glyph in its own
    this.textX = label.length + 1; this.winStart = 0;
    if (this.edit) {   // in-situ edit of the one thing: buffer + reverse-video caret, scrolled around the caret (same window as SesPrio+ rows)
      const { start, win, k } = caretWindow(this.edit.buf, this.edit.cur, Math.max(1, width - this.textX));
      this.winStart = start;
      const line = head(orange) + " " + th.fg("accent", win.slice(0, k) + "\x1b[7m" + (win[k] ?? " ") + "\x1b[27m" + win.slice(k + 1));
      return [line + " ".repeat(Math.max(0, width - visibleWidth(line)))];
    }
    const labelColor = orange;   // not working = waiting on you: orange (no separate idle colour)
    const qMark = (c: ReturnType<typeof rgbColor>) => th.fg("muted", box) + th.style("1Prio", { fg: c, bold: true }) + (this.self ? glyph : "") + th.style(" ? |", { fg: c, bold: true }) + " " + th.fg("text", truncateToWidth(this.text, Math.max(0, width - label.length - 5)));   // question: "?" marker, the one-thing stays visible (not the question)
    const line = this.state === "working" ? th.fg("muted", box + "1Prio") + (this.self ? glyph : " ") + th.fg("muted", truncateToWidth("  #pending | " + this.text, Math.max(0, width - 6 - box.length)))   // pending: grey in every session
      : this.autoContinue ? th.fg("muted", box + "1Prio") + (this.self ? glyph : " ") + th.fg("muted", truncateToWidth("  Auto-continue:  " + this.text, Math.max(0, width - 6 - box.length)))   // quota auto-continue armed: the session resumes by itself, grey like pending
      : this.state === "question" ? qMark(orange)   // waiting only on the user
      : this.state === "qwork" ? qMark(yellow)   // question open while background work continues
      : head(labelColor) + " " + th.fg("text", bodyT);
    return [line + " ".repeat(Math.max(0, width - visibleWidth(line)))];
  }
  handleMouse(e: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (e.type === "click") {
      if (this.self && e.y === 0 && e.x === 8) this.onPlus();   // the glyph right after "[x]1Prio"
      else if (e.x >= this.textX && e.y === 0) this.onEditAt(Math.max(0, this.winStart + e.x - this.textX));   // click inside the text: caret there
      else this.onClick();   // label: the 1Prio menu
      return { handled: true };
    }
    return undefined;
  }
}
// "… N done": the ticked-off SesPrio+ items, lowest widget (just above pi's footer). Header toggles; a click on a row's [x] unticks it.
class DoneGroupLine implements Component {
  private zones: number[] = [];
  constructor(private items: { t: string; i: number }[], private open: boolean, private theme: any, private onToggle: () => void, private onUntick: (i: number) => void) {}
  invalidate(): void {}
  render(width: number): string[] {
    const th = this.theme; this.zones = [];
    const out = [th.fg("muted", truncateToWidth(`${this.open ? "▾" : "▸"} … ${this.items.length} done`, width))];
    if (this.open) for (const it of this.items) { this.zones.push(it.i); out.push(th.fg("muted", truncateToWidth(`  [x] ${it.t}`, width))); }
    return out;
  }
  handleMouse(e: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (e.type !== "click") return undefined;
    if (e.y === 0) this.onToggle(); else if (this.zones[e.y - 1] !== undefined && e.x >= 2 && e.x < 5) this.onUntick(this.zones[e.y - 1]);
    return { handled: true };
  }
}
// SesPrio: `SesPrio`(hellgrün/success) + " " + <context>, <sub-context>: <step>
//   Format: context, sub-context: current step — comma joins context+sub-context, colon precedes
//   the step. sub-context is optional (", sub" drops when empty); ": step" only when step non-empty.
//   Sub-context-only (no context): renders ", sub" (leading comma) so it's distinguishable from a bare
//   context. Per-segment color: LLM-changed fields render grey ("muted"); user-edited render white ("text").
//   Inline suggestion: pending context/sub changes append on the SAME line, right-aligned:
//     SesPrio <body>  → ctx "new" [✓] [✗] → sub "new" [✓] [✗]
//   Click zones: label (x<7) → open the SesPrio menu (1Prio is toggled from the pi-uuid in the footer); ✓/✗ → apply/skip that suggestion; elsewhere → open outliner.
class SesPrioLine implements Component {
  private sugZones: { yes: [number, number]; no: [number, number]; plus?: [number, number]; reveal?: [number, number]; hiddenNext: boolean; prop?: [number, number]; propStart?: number }[] = [];
  onGrey: (f: 0 | 1 | 2) => void = () => {};   // right-click on a field: flip its origin grey ⇄ white
  onSugEdit: (i: number, offset: number) => void = () => {};   // click on a suggestion's text (or on the field it would replace): edit the proposal in place
  private doneZone: [number, number] | null = null;   // x-range of the "[x]" afterglow marker (click = undo the done declaration)
  onUndone: () => void = () => {};
  private markZone: [number, number] | null = null;   // x-range [start,end) of the "[]"/"[k]" marker ONLY (click = declare done)
  prioMode = false;   // the declared 1Prio session: no SesPrio line, the + rows are the "1Prio+" rows (header only, below the 1Prio line)
  same = false; showSame = false; hasRoadmap = false; parallel: { t: string; st: " " | "x" | "p"; active?: boolean; i: number }[] = []; working = false; hasDone = false; parallelOpen = false; onSame: () => void = () => {}; onPlus: () => void = () => {}; onTick: (i: number) => void = () => {}; onPause: (i: number) => void = () => {};   // =↓= (same as 1Prio) + SesPrio+ (parallel workstreams), assigned after construction
  denied = ""; deniedOpen = false; onEchoToggle: () => void = () => {}; onEchoRestore: () => void = () => {};   // a suggestion the user just denied (✗): only a bare ✗ stays after the line; clicking it reveals the struck-through text; clicking the text brings the suggestion back (✓/✗ on the right)
  private echoZone: { x: [number, number]; text: [number, number] | null } | null = null;
  flag = ""; onFlagDismiss: () => void = () => {}; private flagZone: [number, number] | null = null;   // red off-priority flag (set by an external reflect script via ~/.pi/offprio.json): click = dismiss
  archive: string[] = []; archiveOpen = false; onArchiveToggle: () => void = () => {}; onAdd: () => void = () => {};   // SesPrio+ window: the "archive" fold (steps you took) and the "+ new" line
  private rowZones: { k: "item" | "hdr" | "done" | "ahdr" | "arow" | "add"; i: number; live: boolean; paused: boolean; off?: number }[] = [];
  onToPlus: (i: number) => void = () => {};   // [+] on a suggestion: the proposal becomes a SesPrio+ item
  onItemEdit: (i: number, offset: number) => void = () => {};   // click on a SesPrio+ item's text: edit it in place (field 3 of the in-situ editor), caret where you clicked
  doneItems: { t: string; i: number }[] = []; doneOpen = false; onDoneToggle: () => void = () => {}; onUntick: (i: number) => void = () => {};   // "… N done" group, rendered under the + rows
  private fieldZones: { f: 0 | 1 | 2; start: number; len: number }[] = [];   // x-start + text length of context / sub / step (click = edit in situ at that char)
  constructor(private contextLine: string, private subLine: string, private step: string, private lastDone: string, private edit: InlineEdit | null, private origins: { context: Origin; sub: Origin; step: Origin }, private sug: Suggestion[], private theme: any, private onLabelClick: () => void, private onBodyClick: () => void, private onMarkClick: () => void, private onFieldClick: (f: 0 | 1 | 2, offset: number) => void, private onReveal: (i: number) => void, private onApply: (i: number) => void, private onSkip: (i: number) => void) {}
  invalidate(): void {}
  private x0(): number { return this.showSame ? 13 : 9; }
  render(width: number): string[] {
    const th = this.theme;
    const label = "SesPrio".padEnd(7);
    const X0 = this.x0();   // body column: label(7) + "+"/space(1) [+ "… "(2) if the roadmap has your content] [+ "=↓="(3) + space(1) in the 1Prio session]
    const grey = "muted", white = "text";
    this.markZone = null; this.doneZone = null; this.fieldZones = [];   // re-evaluated below
    const ed = this.edit && !this.edit.sug ? this.edit : null;   // a field edit …
    const sed = this.edit?.sug ? this.edit : null;                // … or the edit of a suggestion's proposed text
    const editing = (f: 0 | 1 | 2) => !!ed && ed.field === f;
    // body segments (context, sub: step). Field segs carry f (zone tag) + n (text length); the field
    // being edited renders its buffer in accent with a reverse-video cursor (r), width via t.
    type Seg = { t: string; c: string; f?: 0 | 1 | 2; m?: boolean; d?: boolean; n?: number; r?: string };
    const fieldSeg = (f: 0 | 1 | 2, text: string, color: string): Seg => {
      if (!ed || ed.field !== f) return { t: text, c: color, f, n: text.length };
      const c = Math.max(0, Math.min(ed.cur, text.length));
      const ch = text[c] ?? " ";
      return { t: c < text.length ? text : text + " ", c: "accent", f, n: text.length, r: text.slice(0, c) + "\x1b[7m" + ch + "\x1b[27m" + text.slice(c + 1) };
    };
    const ctxT = editing(0) ? ed!.buf : this.contextLine, subT = editing(1) ? ed!.buf : this.subLine, stepT = editing(2) ? ed!.buf : this.step;
    const segs: Seg[] = [];
    if (!this.same && (ctxT || editing(0))) segs.push(fieldSeg(0, ctxT, this.origins.context === "llm" ? grey : white));
    if (!this.same && (subT || editing(1))) { segs.push({ t: ", ", c: white }); segs.push(fieldSeg(1, subT, this.origins.sub === "llm" ? grey : white)); }   // ", sub" — leading comma always, so sub-only is distinguishable from a bare context
    if (stepT || editing(2)) {
      if (!this.same && segs.length) segs.push({ t: ": ", c: white });   // step-only: no symbol; with context/sub: ": " before the step   // (=↓= row: no separator, the step follows the marker) normal "ctx, sub: step"; empty context + sub: bare step keeps the slot — ":step"
      // ASCII state mark: [] open; [k] llm thinks done (its [k] suggestion pending). ONLY the marker
      // declares done on click (markZone); a click on any phrase char lands the edit cursor there.
      const donePending = this.sug.some(s => s.field === "done");
      segs.push({ t: donePending ? "[k] " : "[] ", c: this.origins.step === "llm" || donePending ? grey : white, m: true });   // marker follows the step: grey until you approve it, then white
      segs.push(fieldSeg(2, stepT, this.origins.step === "llm" ? grey : white));
    } else if (segs.length && !this.same) {
      segs.push({ t: this.lastDone ? ": " : ":", c: white });   // only context (+sub) shown: always close it with ":" so it reads as the context
      if (this.lastDone) segs.push({ t: `[x] ${this.lastDone}`, c: grey, d: true });
    } else if (this.lastDone) {
      segs.push({ t: `[x] ${this.lastDone}`, c: grey, d: true });   // last done step (moved to archive) — shows until a new step fills
    }
    // click zones from the un-truncated layout (body starts after label(7)+space(1))
    { let x = X0; for (const s of segs) { if (s.f !== undefined) this.fieldZones.push({ f: s.f, start: x, len: s.n ?? 0 }); if (s.m) this.markZone = [x, x + s.t.trimEnd().length]; if (s.d) this.doneZone = [x, x + 3]; x += visibleWidth(s.t); } }
    // inline suggestion suffix: AT MOST ONE suggestion ever (no pile of buttons to manage):
    // only sug[0] renders. A hidden "next" renders as the constant ███ [✓] [✗] button — same shape
    // regardless of the candidate text; clicking ███ reveals it (→ next "step" [✓] [✗]).
    const sugItems = this.sug.slice(0, 1).map((s) => {
      const isNext = s.field === "next";
      const hidden = isNext && !!s.hidden;
      const tag = s.field === "context" ? "ctx" : s.field === "sub" ? "sub" : s.field === "prio" ? "1Prio" : s.field === "done" ? "[k]" : "next";
      const sugEditing = !!sed && (s.field === "context" ? 0 : s.field === "sub" ? 1 : -1) === sed.field;
      let propStart = 0, prop = hidden ? "" : `"${s.proposed}"`;
      if (sugEditing) {   // the whole proposal, scrolled around the caret (no quotes while editing)
        const over = tag.length + 15, B = Math.max(8, Math.floor((width - X0) * 0.75) - over), buf = sed!.buf, c = Math.max(0, Math.min(sed!.cur, buf.length));
        propStart = buf.length + 1 <= B ? 0 : Math.min(Math.max(0, c - B + 1), buf.length + 1 - B);
        const win = (buf + " ").slice(propStart, propStart + B), k = c - propStart;
        prop = win.slice(0, k) + "\x1b[7m" + (win[k] ?? " ") + "\x1b[27m" + win.slice(k + 1);
      }
      const parts: { t: string; c: string }[] = hidden
        ? [
            { t: "███", c: "text" }, { t: " ", c: "muted" },
            { t: "[✓]", c: "success" }, { t: " ", c: "muted" }, { t: "[✗]", c: "error" },
          ]
        : [
            { t: " → ", c: "muted" }, { t: tag, c: "muted" }, { t: " ", c: "muted" },
            { t: prop, c: "text" }, { t: " ", c: "muted" },
            { t: "[✓]", c: "success" }, { t: " ", c: "muted" },
            ...(s.field === "context" || s.field === "sub" || s.field === "next" ? [{ t: "[+]", c: "accent" }, { t: " ", c: "muted" }] : []),   // [+] = file it as a SesPrio+ item instead
            { t: "[✗]", c: "error" },
          ];
      let w = 0, yesOff = 0, noOff = 0, plusOff = -1, revealOff = 0, revealW = 0;
      for (const p of parts) { if (p.t === "[✓]") yesOff = w; else if (p.t === "[+]") plusOff = w; else if (p.t === "[✗]") noOff = w; w += visibleWidth(p.t); }
      if (hidden) { revealOff = 0; revealW = 3; }   // the ███ block
      return { parts, width: w, yesOff, noOff, plusOff, revealOff, revealW, hidden, field: s.field, sugEditing, propStart };
    });
    let suffixWidth = sugItems.reduce((a, it) => a + it.width, 0);
    // fit: if the suffix is wider than the line, truncate each proposed evenly so ✓/✗ stay visible.
    // Hidden next items are skipped — their ███ [✓] [✗] shape is constant by design.
    const avail = Math.max(0, width - X0);
    const revealedItems = sugItems.filter(it => !it.hidden);
    if (suffixWidth > avail && revealedItems.length && !sed) {
      const overhead = revealedItems.reduce((a, it) => a + (it.width - visibleWidth(`"${this.sug[sugItems.indexOf(it)].proposed}"`)), 0);
      const propBudget = Math.max(0, Math.floor((avail - overhead) / revealedItems.length));
      revealedItems.forEach((it, i) => {
        const fullProp = `"${this.sug[i].proposed}"`;
        const trunc = propBudget < 2 ? "" : truncateToWidth(fullProp, propBudget, "");
        it.parts = [
          { t: " → ", c: "muted" }, { t: it.parts[1].t, c: "muted" }, { t: " ", c: "muted" },
          { t: trunc, c: "text" }, { t: " ", c: "muted" },
          { t: "[✓]", c: "success" }, { t: " ", c: "muted" },
          ...(it.plusOff >= 0 ? [{ t: "[+]", c: "accent" }, { t: " ", c: "muted" }] : []),
          { t: "[✗]", c: "error" },
        ];
        let w = 0, yesOff = 0, noOff = 0, plusOff = -1;
        for (const p of it.parts) { if (p.t === "[✓]") yesOff = w; else if (p.t === "[+]") plusOff = w; else if (p.t === "[✗]") noOff = w; w += visibleWidth(p.t); }
        it.width = w; it.yesOff = yesOff; it.noOff = noOff; it.plusOff = plusOff;
      });
      suffixWidth = sugItems.reduce((a, it) => a + it.width, 0);
    }
    const bodyBudget = Math.max(0, width - X0 - suffixWidth - (this.flag && !sugItems.length ? 3 : 0));   // keep room for the ⚑ flag
    let body = "";
    let remaining = bodyBudget;
    for (const s of segs) {
      if (remaining <= 0) break;
      const w = visibleWidth(s.t);
      if (w <= remaining) { body += th.fg(s.c, s.r ?? s.t); remaining -= w; }   // r = edit buffer with reverse-video cursor
      else { body += th.fg(s.c, truncateToWidth(s.t, remaining, "")); remaining = 0; }
    }
    // suffix right-aligned; record ✓/✗ (+ hidden ███ reveal) x-zones for hit-testing
    let suffix = "";
    let curX = width - suffixWidth;
    this.sugZones = sugItems.map((it) => {
      const startX = curX;
      for (const p of it.parts) { suffix += th.fg(p.c, p.t); }
      const z = { yes: [startX + it.yesOff, startX + it.yesOff + 2], no: [startX + it.noOff, startX + it.noOff + 2], ...(it.plusOff >= 0 ? { plus: [startX + it.plusOff, startX + it.plusOff + 2] } : {}), hiddenNext: it.hidden } as { yes: [number, number]; no: [number, number]; plus?: [number, number]; reveal?: [number, number]; hiddenNext: boolean; prop?: [number, number]; propStart?: number };
      if (!it.hidden && (it.field === "context" || it.field === "sub")) { const po = startX + visibleWidth(it.parts[0].t) + visibleWidth(it.parts[1].t) + visibleWidth(it.parts[2].t); z.prop = [po, po + visibleWidth(it.parts[3].t)]; z.propStart = it.sugEditing ? it.propStart : -1; }   // -1: not editing yet, the text starts with a quote
      if (it.hidden) z.reveal = [startX + it.revealOff, startX + it.revealOff + it.revealW];
      curX += it.width;
      return z;
    });
    let echo = "", echoR = "";   // denied suggestion: a bare grey dot ● at the right edge, where the suggestion sat; opened → the text struck through before it
    this.echoZone = null;
    if (this.denied && !sugItems.length) {
      const room = width - X0 - visibleWidth(body) - 2, dx = width - 1;
      if (this.deniedOpen && room >= 6) {
        const t = truncateToWidth(this.denied, room - 3, "…"), tw = visibleWidth(t);
        echoR = th.fg("muted", `\x1b[9m${t}\x1b[29m`) + " " + th.fg("muted", "●");
        this.echoZone = { x: [dx, dx + 1], text: [dx - 1 - tw, dx - 1] };
      } else if (room >= 2) { echoR = th.fg("muted", "●"); this.echoZone = { x: [dx, dx + 1], text: null }; }
    }
    this.flagZone = null;
    if (this.flag && !echoR && !sugItems.length) {   // ⚑ red = this session works on something other than the 1Prio line; click dismisses
      const room = width - X0 - visibleWidth(body) - 4, fx = X0 + visibleWidth(body) + 2;
      if (room >= 2) { const t = room >= 12 ? truncateToWidth(this.flag, room - 2, "…") : ""; echo = "  " + th.style("⚑", { fg: rgbColor(0xff, 0x4d, 0x4d), bold: true }) + (t ? " " + th.fg("muted", t) : ""); this.flagZone = [fx, fx + 1 + (t ? 1 + visibleWidth(t) : 0)]; }
    }
    const pad = " ".repeat(Math.max(0, width - X0 - suffixWidth - visibleWidth(body) - visibleWidth(echo) - visibleWidth(echoR)));
    const g = prioGlyph({ declared: false, active: this.parallel.length > 0, archived: this.archive.length > 0 || this.hasDone, open: this.parallelOpen });
    const plus = g === "+" ? th.fg(this.parallelOpen ? "success" : "accent", "+") : g === "·" ? th.fg("muted", "·") : " ";   // only shown while there are non-prio items (or the window is open, so it can close); a click on the SesPrio label still opens the window when empty
    const mark = !this.showSame ? "" : this.same ? th.style("=↓=", { fg: rgbColor(0x5f, 0xd7, 0x87), bold: true }) : th.fg("muted", "=↓=");   // lit = this session IS the 1Prio work; dim = it is not (click to set)
    const line = th.fg("success", label) + plus + " " + mark + (this.showSame ? " " : "") + body + echo + pad + suffix + echoR;
    const out = this.prioMode ? [] : [line + " ".repeat(Math.max(0, width - visibleWidth(line)))];   // 1Prio session: no SesPrio line, only the + rows (the "+" sits on the 1Prio line)
    this.rowZones = [];
    if (this.parallelOpen) for (const p of this.parallel) {   // marker column = X0-4: [] open · ‖ pause (while active) · [‖] paused (click resumes)
      const live = !!p.active && this.working && p.st === " ";
      const mk = p.st === "p" ? "[p]" : "[] ";   // no pause glyph: the active row is a plain [] (click = done → [k] in the roadmap)
      const ie = this.edit?.field === 3 && this.edit.item === p.i ? this.edit : null;   // this row is being edited: its buffer with a reverse-video caret, scrolled around the caret
      let txt: string, off = live ? -"#pending | ".length : 0;
      if (ie) {
        const { start, win, k } = caretWindow(ie.buf, ie.cur, Math.max(1, width - X0));
        txt = th.fg("accent", win.slice(0, k) + "\x1b[7m" + (win[k] ?? " ") + "\x1b[27m" + win.slice(k + 1)); off = start;
      } else txt = th.fg(live ? "muted" : "text", truncateToWidth((live ? "#pending | " : "") + p.t + (p.st === "p" ? "  (paused)" : ""), Math.max(0, width - X0)));
      this.rowZones.push({ k: "item", i: p.i, live, paused: p.st === "p", off });
      out.push(" ".repeat(X0 - 4) + th.fg(p.st === "p" ? "warning" : live ? "accent" : "muted", mk) + " " + txt);
    }
    if (this.parallelOpen) {   // archive of the steps you took (later written into the SesPrio+ archive) behind a sideways arrow, then the "+ new" line
      const pad = " ".repeat(Math.max(0, X0 - 4));
      const nArch = this.archive.length + this.doneItems.length;   // ticked items are archived at once; any still waiting for the sweep count too
      if (nArch) {   // an empty archive shows no header
        this.rowZones.push({ k: "ahdr", i: -1, live: false, paused: false });
        out.push(th.fg("muted", truncateToWidth(pad + `${this.archiveOpen ? "▾" : "▸"} archive (${nArch})`, width)));
      }
      if (this.archiveOpen) for (const d of this.doneItems) { this.rowZones.push({ k: "done", i: d.i, live: false, paused: false }); out.push(th.fg("muted", truncateToWidth(pad + `  [x] ${d.t}`, width))); }
      if (this.archiveOpen) for (const a of this.archive) { this.rowZones.push({ k: "arow", i: -1, live: false, paused: false }); out.push(th.fg("muted", truncateToWidth(pad + `  [x] ${a}`, width))); }
      this.rowZones.push({ k: "add", i: -1, live: false, paused: false });
      out.push(th.fg("muted", truncateToWidth(pad + "+ new item …", width)));
    }
    return out;
  }
  handleMouse(e: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (e.type !== "click") return undefined;
    const row0 = this.prioMode ? 0 : 1;   // y of the first + row
    if (e.y >= row0) {   // SesPrio+ rows: the marker tick-offs ([]) / pauses (‖, while active) / resumes ([‖]) that item
      const z = this.rowZones[e.y - row0], X0 = this.x0();
      if (z?.k === "hdr") this.onDoneToggle();
      else if (z?.k === "ahdr") this.onArchiveToggle();
      else if (z?.k === "add") this.onAdd();
      else if (z?.k === "done") { if (e.x >= X0 - 4 && e.x < X0) this.onUntick(z.i); }
      else if (z && e.x >= X0 - 4 && e.x < X0) { if (z.paused) this.onPause(z.i); else this.onTick(z.i); }
      else if (z?.k === "item" && e.x >= X0) this.onItemEdit(z.i, Math.max(0, e.x - X0 + (z.off ?? 0)));
      return { handled: true };
    }
    if (e.button === "right") {   // right-click on the phrase: flip that field grey (agent's) ⇄ white (yours); the marker flips the step
      let g: { f: 0 | 1 | 2; start: number; len: number } | null = null, gd = Infinity;
      for (const z of this.fieldZones) { const d = e.x < z.start ? z.start - e.x : e.x > z.start + z.len ? e.x - (z.start + z.len) : 0; if (d < gd) { gd = d; g = z; } }
      if (this.markZone && e.x >= this.markZone[0] && e.x < this.markZone[1]) this.onGrey(2);
      else if (g && gd <= 2) this.onGrey(g.f);
      return { handled: true };
    }
    if (e.x < 7) { this.onLabelClick(); return { handled: true }; }
    if (e.x === 7) { this.onPlus(); return { handled: true }; }   // the + only shows / hides the + rows, and NEVER opens the roadmap (also swallowed when there is nothing to show)
    const sx = 9;
    if (this.showSame && e.x >= sx && e.x < sx + 3) { this.onSame(); return { handled: true }; }   // =↓= : this session is (not) the 1Prio work
    if (this.doneZone && e.x >= this.doneZone[0] && e.x < this.doneZone[1]) { this.onUndone(); return { handled: true }; }   // the [x] afterglow: declare it not done again
    if (this.markZone && e.x >= this.markZone[0] && e.x < this.markZone[1]) { this.onMarkClick(); return { handled: true }; }   // ONLY the [] / [k] marker declares done
    if (this.flagZone && e.x >= this.flagZone[0] && e.x < this.flagZone[1]) { this.onFlagDismiss(); return { handled: true }; }   // ⚑ : dismiss
    if (this.echoZone) {   // the denied suggestion: ✗ opens / closes its text; the text itself restores it
      const ez = this.echoZone;
      if (e.x >= ez.x[0] && e.x <= ez.x[1]) { this.onEchoToggle(); return { handled: true }; }
      if (ez.text && e.x >= ez.text[0] && e.x < ez.text[1]) { this.onEchoRestore(); return { handled: true }; }
    }
    for (let i = 0; i < this.sugZones.length; i++) {
      const z = this.sugZones[i];
      if (z.reveal && e.x >= z.reveal[0] && e.x <= z.reveal[1]) { this.onReveal(i); return { handled: true }; }   // ███ → reveal the next-work suggestion
      if (z.prop && e.x >= z.prop[0] && e.x < z.prop[1]) { this.onSugEdit(i, Math.max(0, (z.propStart ?? -1) + (e.x - z.prop[0]))); return { handled: true }; }   // the proposal text: edit it, caret where you clicked
      if (e.x >= z.yes[0] && e.x <= z.yes[1]) { this.onApply(i); return { handled: true }; }
      if (z.plus && e.x >= z.plus[0] && e.x <= z.plus[1]) { this.onToPlus(i); return { handled: true }; }
      if (e.x >= z.no[0] && e.x <= z.no[1]) { this.onSkip(i); return { handled: true }; }
    }
    // anywhere in the phrase (a char, or the separator/space next to one) → edit in situ with the cursor on
    // that character; separators snap to the nearest field boundary.
    let best: { f: 0 | 1 | 2; start: number; len: number } | null = null, bestD = Infinity;
    for (const z of this.fieldZones) {
      const d = e.x < z.start ? z.start - e.x : e.x > z.start + z.len ? e.x - (z.start + z.len) : 0;
      if (d < bestD) { bestD = d; best = z; }
    }
    if (best && bestD <= 2) {
      const editingThis = !!this.edit && !this.edit.sug && this.edit.field === best.f;
      if (!e.alt && !editingThis) this.onGrey(best.f);   // plain click: flip that part grey ⇄ white AND start editing there (⌥-click edits without flipping; a click inside the field being edited only moves the caret)
      const si = this.sug.findIndex(q => (q.field === "context" ? 0 : q.field === "sub" ? 1 : -1) === best!.f);
      if (si >= 0 && !this.edit?.sug) { this.onSugEdit(si, Number.MAX_SAFE_INTEGER); return { handled: true }; }   // a suggestion waits for this field: show the whole proposal to edit
      this.onFieldClick(best.f, Math.max(0, Math.min(e.x - best.start, best.len))); return { handled: true };
    }
    this.onBodyClick();
    return { handled: true };
  }
}

// (SuggestLine removed — pending context/sub suggestions now render inline on the SesPrio line.)


export default function (pi: ExtensionAPI) {
  let focusOpen = false, sesprioOpen = false;
  let questionBoxOpen = false;   // the question box owns the keyboard (its raw-key hook serves the roadmap keys)
  pi.events.on("question:state", (d: unknown) => { questionBoxOpen = !!(d as { open?: boolean }).open; });
  // Freshest live ctx, updated at every event-handler entry. Widget/line closures resolve ctx
  // through this at PRESS time — a captured ctx goes stale across session replacement
  // (new/fork/switch/reload; subagent runners invalidate too) and ctx.ui then throws
  // "extension ctx is stale", which used to crash subagent runs from refreshWidgets.
  let liveCtx: any;
  const agentRowSnap = new Map<string, Set<string>>();   // toolCallId → the open roadmap rows before an agent tool touched the roadmap file (diffed at tool_execution_end)
  let outlinerEsc: { try: () => boolean; close?: () => void } | null = null;   // set while an outliner overlay is open; try() closes it (returns true if it consumed the ESC)
  let moveToRoadmapUnsub: (() => void) | null = null;   // global ⌥⇧n raw-input hook (re-registered per session_start)
  let escUnsub: (() => void) | null = null;   // global ESC raw-input hook (re-registered per session_start)
  let inlineEdit: InlineEdit | null = null;   // in-situ statusline edit state (null = not editing)
  let inlineUnsub: (() => void) | null = null;   // raw-key hook, subscribed ONLY while an inline edit is active
  let pending = false;
  let userPrio: "hidden" | "shown" | null = null;   // the rail dot click: hides / shows the 1Prio for this session only (reset on session_start, so it returns in every new session)
  let samePrio = false;                // SesPrio row shows =↓= : this session IS the 1Prio work (persisted in prio_<sid>.txt)
  let pitems: PItem[] = [];            // other workstreams in parallel, LLM-filled, ticked/paused by the user (parallel_<sid>.txt); shown via SesPrio+
  let doneOpen = false, doneTimer: NodeJS.Timeout | undefined;   // the "… N done" group under 1Prio: expanded right after a tick, folds itself later
  let parallelOpen = false, archiveOpen = false;
  let oneStep = "";   // the step the user pinned with #one (the field-LLM must not change it)
  let lastRoadOpen: string[] = [];   // open roadmap rows shown to the field-LLM in its last check (n → text for roadmap_done)
  let prioFlagFile = "", parallelFile = "";
  // write the SesPrio+ items into the roadmap file's SesPrio+ section (null/false → no usable roadmap file: caller falls back)
  // Synchronous read+write (one tick): never interleaves with the stash extension's own writes to the same file.
  // `archive` = lines appended to the `#archive SesPrio+` section (items that just left SesPrio+ as done).
  function writePlusBlock(file: string, items: PItem[], archive: string[] = []): boolean {
    let raw = ""; try { raw = readFileSync(file, "utf8"); } catch { return false; }
    const patch: Partial<Tail> = { plus: items.map(i => `- [${i.st}] ${i.t}`) };
    if (archive.length) patch.sessionItems = [...readTail(raw).sessionItems, ...archive];
    const out = applySections(raw, patch, false);
    if (out === null) return false;
    if (out !== raw) writeFileSync(file, out, "utf8");
    return true;
  }
  async function saveSideFiles(archive: string[] = []) {
    try {
      await writeFile(prioFlagFile, samePrio ? "same" : "", "utf8");
      if (secCfg && writePlusBlock(secCfg.roadmap.file, pitems, archive)) { if (await readFile(parallelFile, "utf8").catch(() => "")) await writeFile(parallelFile, "", "utf8"); }
      else await writeFile(parallelFile, serializePItems(pitems), "utf8");   // roadmap markdown is the store; the txt is only a fallback
    } catch { /* best-effort */ }
  }
  // roadmap-pid/<pid>.json: {roadmap, sessionId, fullSessionId, cwd, sug}. `sug` = the pending suggestion in one line
  // ("ctx \"…\"" / "sub \"…\"" / "[k]" / "███" / "next \"…\"") — the window-title extension appends it to the
  // session name, so the Terminal title, the broadcast overlay and voice overlays (both read the title / session name) show it.
  let pidInfo: Record<string, string> | null = null, pidSug = "";
  const sugLine = (): string => { const s = pendingSug[0]; if (!s) return ""; if (s.field === "next") return s.hidden ? "███" : `next "${s.proposed}"`; if (s.field === "done") return "[k]"; return `${s.field === "context" ? "ctx" : s.field === "prio" ? "1Prio" : "sub"} "${s.proposed}"`; };
  async function writePidJson(force = false) {
    if (!pidInfo) return;
    const sug = sugLine(); if (!force && sug === pidSug) return; pidSug = sug;
    try { await mkdir(ROADMAP_PID_DIR, { recursive: true }); await writeFile(join(ROADMAP_PID_DIR, `${process.pid}.json`), JSON.stringify({ ...pidInfo, sug }), "utf8"); } catch { /* ignore */ }
  }
  let myFullId = "", myCwd = "";   // this pi session (set in session_start) — for the 1Prio-session checkbox
  let sesprioShown = false;   // hidden until the first user message
  // per-field origin: "llm" (grey) when the LLM last wrote it without approval, "user" (white)
  // when the user wrote/approved it. In-memory only (sessions start empty). Context/sub auto-write
  // grey when first-set (empty) or when re-changing an unapproved (llm/grey) value; a change to a
  // user-staked value (edited or ✓-approved) is suggested (asked), not auto-written. Step always
  // auto-applies at 0.27 (grey). lastSesprio caches context/sub for the tool_call write diff.
  let origins: { context: Origin; sub: Origin; step: Origin } = { context: "user", sub: "user", step: "user" };
  let lastSesprio: { context: string; sub: string } = { context: "", sub: "" };
  // pendingSug: context/sub suggestions (LLM proposed ≥ threshold, not auto-applied). Step auto-applies.
  let pendingSug: Suggestion[] = [];
  // dismissed exact values (user clicked ✗) — suppress re-suggestion until the value changes.
  const dismissed = new Set<string>();
  let deniedEcho: { text: string; at: number; sug?: Suggestion; open?: boolean } | null = null;   // last ✗-denied suggestion: a bare ✗ for a while; open = its struck-through text is shown; sug = what a click on that text restores
  const cur_step_for_echo = () => lastStepShown;
  let lastStepShown = "";
  let secCfg: Record<Section, SecCfg> | null = null;
  let stepHoldEmpty = false;   // user cleared the current step (⌫/⌥⏎) → the LLM must not auto-refill it until the user st a new step
  let lastDone = "";   // last user-declared-done step — shown as [x] in the statusline until a new step fills the slot
  let watchTimer: NodeJS.Timeout | undefined;

  const watchers: ReturnType<typeof watch>[] = [];
  let pollTimer: NodeJS.Timeout | undefined;
  function stopWatch() { if (pollTimer) { clearInterval(pollTimer); pollTimer = undefined; } for (const w of watchers) { try { w.close(); } catch {} } watchers.length = 0; if (watchTimer) { clearTimeout(watchTimer); watchTimer = undefined; } }
  // Watch focus.txt + sesprio.txt; refresh widgets once on any change (outliner edit, external edit).
  function startFileWatch() {
    stopWatch();
    let debounced: NodeJS.Timeout | undefined;
    const trigger = () => { if (debounced) return; debounced = setTimeout(() => { debounced = undefined; void refreshWidgets(); }, 120); };
    try { const w1 = watch(CLAUDE_DIR, { recursive: false }, (_e, name) => { if (name === "focus.txt" || name === "1Prio.md" || name === "focus-shown.txt" || name === "1prio-session" || /^session-.*\.pending$/.test(name || "")) trigger(); }); if (w1) watchers.push(w1); } catch { /* ignore */ }
    try { const rf = secCfg?.roadmap.file; if (rf) { const rb = rf.split("/").pop() || ""; const w3 = watch(join(rf, ".."), { recursive: false }, (_e, name) => { if (name === rb) trigger(); }); if (w3) watchers.push(w3); } } catch { /* ignore */ }   // roadmap edits (outliner or external) refresh the "…" marker
    // safety net: fs.watch can coalesce or drop events, so also poll the cheap signature every 2 s
    let lastSig = "";
    let beat = 0;
    pollTimer = setInterval(async () => {
      try {
        if ((pending || !(resolveCtx()?.isIdle?.() ?? true)) && Date.now() - beat > 30_000) { beat = Date.now(); const cur = (await readFile(pendingFile(await readTrackedId()), "utf8").catch(() => "")).trim(); if (cur !== "question" && cur !== "qwork") await signalPrio("1"); }   // heartbeat while this (1Prio) session works
        const sig = [await readTrackedId(), await computePrioState(), await readFocusLine()].join("\u0001");
        if (sig !== lastSig) { const first = lastSig === ""; lastSig = sig; if (!first) await refreshWidgets(); }
      } catch { /* best-effort */ }
    }, 2000);
    pollTimer.unref?.();
  }   // no auto-stop timer: the cross-session #pending signal must keep arriving (closed on shutdown)

  // The 1Prio statusline shows the item picked with ⏎ in the 1Prio view (focus-shown.txt) while it is still in focus.txt;
  // otherwise line 1. focus.txt itself is never reordered (other tools read its line 1).
  const SHOWN_FILE = join(CLAUDE_DIR, "focus-shown.txt");
  async function readShown(): Promise<string> {
    try {
      const lines = (await readFile(FOCUS_FILE, "utf8")).split("\n");
      const shown = (await readFile(SHOWN_FILE, "utf8").catch(() => "")).split("\n")[0].trim();
      return shown && lines.some(l => l.trim() === shown) ? shown : "";
    } catch { return ""; }
  }
  async function readFocusLine(): Promise<string> { await syncPrioMd(); try { return (await readShown()) || ((await readFile(FOCUS_FILE, "utf8")).split("\n")[0] ?? ""); } catch { return ""; } }
  // context · sub-context · current step = the `#active` line of the roadmap markdown; the session's done steps = its
  // `#archive SesPrio(+)` section. Read + write are synchronous (one tick), so they never interleave with another writer.
  const sesTail = (): Tail => { const f = secCfg?.roadmap.file; try { return f ? readTail(readFileSync(f, "utf8")) : emptyTail(); } catch { return emptyTail(); } };
  function patchSes(patch: Partial<Tail>): void {
    const f = secCfg?.roadmap.file; if (!f) return;
    let raw = ""; try { raw = readFileSync(f, "utf8"); } catch { /* new file */ }
    const out = applySections(raw, patch, true);
    if (out !== null && out !== raw) { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, out, "utf8"); }
  }
  async function readSesprioLine(): Promise<string> { return sesTail().context; }
  async function readSesprioSub(): Promise<string> { return sesTail().sub; }
  async function readSesprioParts(): Promise<{ context: string; sub: string; items: Item[] }> {
    const t = sesTail();
    const items: Item[] = [];
    t.sessionItems.forEach((l, i) => {
      const m = /^- \[([ xXkK])\]\s?(.*)$/.exec(l);
      items.push({ id: `c${i}`, text: m ? m[2] : l, done: m ? m[1].toLowerCase() === "x" : false, suggested: m ? m[1].toLowerCase() === "k" || undefined : undefined, section: "session" as Section });
    });
    return { context: t.context, sub: t.sub, items };
  }
  async function writeSesprioParts(context: string, sub: string, items: Item[]) {
    patchSes({ context: context.trim(), sub: sub.trim(), sessionItems: items.map(i => `- [${boxMark(i)}] ${i.text}`) });
  }
  async function readCurStep(): Promise<string> { return sesTail().step; }
  async function writeCurStep(step: string) { const s = step.trim(); patchSes(s === sesTail().step ? { step: s } : { step: s, notes: "", kids: "" }); }   // a different step drops the old step's Notes
  // #pending / orange: state of the session tracked as "the 1Prio session" (see PRIO_META_FILE).
  // Tracked id: "" → legacy default, "none"/"local"/"off" → nobody. Every session (the tracked one too) reads the
  // signal file, so the display survives /reload and shows in all windows.
  const pendingFile = (id: string) => join(CLAUDE_DIR, `session-${id}.pending`);
  async function readTrackedId(): Promise<string> {
    let sid: string;
    try { sid = (await readFile(ACTIVE_SESSION_FILE, "utf8")).trim(); } catch { sid = ""; }
    if (sid === "none" || sid === "local" || sid === "off") return "none";
    return sid || DEFAULT_TRACKED_SESSION || "none";
  }
  // exactly ONE session can be the declared one: the exact id in ~/.claude/1prio-session (a fork ~fN is another session and does not inherit it); a bare 8+ hex prefix only for legacy uuid ids. A plain prefix test made pi001019 match pi001019b/c/… - every session of the day claimed to be the 1Prio session.
  const isSelf = (id: string) => !!myFullId && id.length >= 8 && (myFullId === id || (/^[0-9a-f]{8,}$/i.test(id) && myFullId.startsWith(id)));
  // is a pi process for this session id still running? (pid pointers in ROADMAP_PID_DIR; cached 10 s). Lets a window on older
  // code - which never heartbeats - keep showing #pending through a long turn.
  const aliveCache = new Map<string, { at: number; v: boolean }>();
  async function sessionAlive(id: string): Promise<boolean> {
    const hit = aliveCache.get(id); if (hit && Date.now() - hit.at < 10_000) return hit.v;
    let v = false;
    for (const f of await readdir(ROADMAP_PID_DIR).catch(() => [] as string[])) {
      try {
        const j = JSON.parse(await readFile(join(ROADMAP_PID_DIR, f), "utf8")); const pid = parseInt(f, 10);
        if (!pid || !(j.fullSessionId === id || j.sessionId === sessionKey(id))) continue;
        process.kill(pid, 0); v = true; break;
      } catch { /* dead pid / unreadable pointer */ }
    }
    aliveCache.set(id, { at: Date.now(), v }); return v;
  }
  async function computePrioState(): Promise<PrioState> {
    const id = await readTrackedId();
    if (id === "none") return "idle";
    try {
      let v = (await readFile(pendingFile(id), "utf8")).trim();
      if ((v === "1" || v === "question" || v === "qwork") && Date.now() - (await stat(pendingFile(id))).mtimeMs > 90_000 && !(await sessionAlive(id))) v = "0";   // no heartbeat AND no live process: that session died mid-turn
      return v === "1" ? "working" : v === "done" ? "done" : v === "question" ? "question" : v === "qwork" ? "qwork" : "idle";
    } catch { return id.length <= 8 && !isSelf(id) ? "working" : "idle"; }   // legacy Claude id, no signal file → static pending
  }
  // /handover: read the SesPrio line with per-field origins (approved = "user"), and set it in the new session after /clear.
  pi.events.on("sesprio:get", (d: unknown) => { const t = sesTail(); (d as { reply: (v: unknown) => void }).reply({ context: t.context, sub: t.sub, step: t.step, origins: { ...origins } }); });
  pi.events.on("sesprio:set", (d: unknown) => {
    const v = d as { context?: string; sub?: string; step?: string; origins?: Partial<typeof origins> };
    const t = sesTail();
    const step = (v.step ?? t.step).trim();
    patchSes({ context: (v.context ?? t.context).trim(), sub: (v.sub ?? t.sub).trim(), step, ...(step !== t.step ? { notes: "", kids: "" } : {}) });
    origins = { ...origins, ...v.origins }; stepHoldEmpty = false; lastSesprio = { context: "", sub: "" };
    if (liveCtx) void refreshWidgets(liveCtx);
  });
  let autoContinueArmed = false;   // quota-resume armed: the 1Prio line turns grey "Auto-continue:"
  pi.events.on("quota-resume:state", (d: unknown) => { autoContinueArmed = !!(d as { armed?: boolean })?.armed; if (liveCtx) void refresh1Prio(liveCtx); });
  pi.events.on("question:state", (d: unknown) => {   // question box opened/closed in THIS session; only the 1Prio session publishes it
    void (async () => {
      try {
        const { open, text, background } = d as { open: boolean; text: string; background?: boolean };
        const id = await readTrackedId(); if (id === "none" || !isSelf(id)) return;
        if (open) { await writeFile(join(CLAUDE_DIR, `session-${id}.question`), text, "utf8"); await signalPrio(background ? "qwork" : "question"); }
        else await signalPrio(pending ? "1" : "0");
        await refresh1Prio();
      } catch (e) { if (!swallowStale(e)) throw e; }
    })();
  });
  async function signalPrio(state: "1" | "done" | "0" | "question" | "qwork") {   // the tracked session announces its own state
    try { const id = await readTrackedId(); if (id !== "none" && isSelf(id)) { await mkdir(CLAUDE_DIR, { recursive: true }); await writeFile(pendingFile(id), state, "utf8"); } } catch { /* best-effort */ }
  }
  interface PrioMeta { id: string; sid8: string; cwd: string }
  async function readPrioMeta(): Promise<PrioMeta | null> {
    try { const m = JSON.parse(await readFile(PRIO_META_FILE, "utf8")); return m?.id ? m : null; } catch { return null; }
  }
  async function setPrioSession(on: boolean) {   // legend checkbox: make THIS session the 1Prio session (or clear it)
    await mkdir(CLAUDE_DIR, { recursive: true });
    if (on && myFullId) {
      await writeFile(ACTIVE_SESSION_FILE, myFullId, "utf8");
      await writeFile(PRIO_META_FILE, JSON.stringify({ id: myFullId, sid8: sessionKey(myFullId), cwd: myCwd }), "utf8");
      await writeFile(pendingFile(myFullId), pending ? "1" : "0", "utf8");
    } else { await writeFile(ACTIVE_SESSION_FILE, "none", "utf8"); await unlink(PRIO_META_FILE).catch(() => {}); }
    await refresh1Prio();
  }
  async function prioLabel(): Promise<string> {   // "<sid8> <context or step>" of the tracked session, read from its roadmaps files
    const m = await readPrioMeta(); if (!m) return "no 1Prio session";
    let t = emptyTail(); try { t = readTail(await readFile(companionPath(join(m.cwd, "roadmaps"), m.sid8), "utf8")); } catch { /* no roadmap */ }
    const name = t.context || t.step;
    return name ? `${m.sid8} ${name}` : m.sid8;
  }
  // Link click: focus the Terminal tab of the live session (matched by tty), else resume it in a new Terminal window.
  const asQuote = (t: string) => t.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  /** Focus the Terminal tab of the live session `m` (matched by tty), else resume it in a new Terminal window (`pi --session <file or id>`). */
  async function openSessionTab(m: { id: string; sid8: string; cwd: string }, file?: string): Promise<string> {
    let tty = "";
    for (const f of await readdir(ROADMAP_PID_DIR).catch(() => [] as string[])) {   // live pi process of that session?
      try {
        const j = JSON.parse(await readFile(join(ROADMAP_PID_DIR, f), "utf8")); const pid = parseInt(f, 10);
        if (!(j.fullSessionId ? j.fullSessionId === m.id : j.sessionId === m.sid8) || !pid) continue;
        const { stdout } = await execFileP("ps", ["-o", "tty=,command=", "-p", String(pid)]);
        if (!/\bpi\b/.test(stdout)) continue;   // dead pid or a recycled one
        tty = "/dev/" + stdout.trim().split(/\s+/)[0];
      } catch { /* stale pointer */ }
      if (tty) break;
    }
    const sh = (t: string) => t.replace(/'/g, "'\\''");
    const script = tty
      ? `tell application "Terminal"\nrepeat with w in windows\nrepeat with t in tabs of w\nif tty of t is "${tty}" then\nset selected of t to true\nset index of w to 1\nactivate\nreturn "focused"\nend if\nend repeat\nend repeat\nreturn "missing"\nend tell`
      : `tell application "Terminal"\ndo script "cd '${asQuote(sh(m.cwd))}' && pi --session '${asQuote(sh(file ?? m.id))}'"\nactivate\nreturn "resumed"\nend tell`;   // window first, activate after: activate then finds a window in THIS Space and does not jump to another desktop
    return (await execFileP("osascript", ["-e", script])).stdout.trim();
  }
  async function openPrioSession(ctx: any) {
    const m = await readPrioMeta(); if (!m) { ctx?.ui?.notify?.("no 1Prio session set — tick the checkbox in the session you want", "info"); return; }
    if (isSelf(m.id)) { ctx?.ui?.notify?.("this is the 1Prio session", "info"); return; }
    try {
      if ((await openSessionTab(m)) === "missing") ctx?.ui?.notify?.("1Prio session is running, but its Terminal tab was not found", "warning");
      else { await mkdir(CLAUDE_DIR, { recursive: true }); if ((await computePrioState()) === "done") await writeFile(pendingFile(m.id), "0", "utf8"); await refresh1Prio(); }   // looking at it acknowledges "done"
    } catch (e) { ctx?.ui?.notify?.(`could not open the 1Prio session: ${String(e).slice(0, 120)}`, "error"); }
  }

  // ---- /park: pause this work as a fork, keep the roadmap ----
  // The fork = a copy of this session's conversation under the id <core>~f<N> (the core pi id stays visible) with its own companion file
  // (SesPrio line, SesPrio+ items, stash as they were). This session is emptied like a new one and keeps the roadmap; the fork is bound to
  // a roadmap row (🔗 button). Resuming the fork merges the open roadmap rows both ways first, so it sees what was added since.
  function openRowLines(raw: string): string[] {   // the open roadmap rows (checkbox line + its indented notes) of a companion file
    const { rest } = splitSections(raw.split("\n"));
    const top = rest.findIndex(isTopDiv), bot = rest.findIndex((l, i) => i > top && isBotDiv(l));
    const out: string[] = [];
    for (const l of rest.slice(top + 1, bot >= 0 ? bot : undefined)) {
      if (/^# trash/i.test(l)) break;
      if (/^- \[\s*\]/.test(l)) out.push(l);
      else if (/^\s+\S/.test(l) && out.length) out[out.length - 1] += "\n" + l;   // the row's Notes
    }
    return out;
  }
  async function stashOf(): Promise<string[]> {
    let list: string[] = [];
    pi.events.emit("stash:list", { reply: (l: string[]) => { list = l; } });
    return list;
  }
  // ForkPicker: where the fork gets bound. ↑↓ + Enter, or ⌥n for a new roadmap item.
  class ForkPicker implements Component {
    cur = 0;
    constructor(private theme: any, private opts: string[], private newIdx: number, private done: (i: number | undefined) => void) {}
    invalidate(): void {}
    render(width: number): string[] {
      const th = this.theme, w = Math.max(20, width);
      return [th.fg("accent", truncateToWidth("Bind this fork to …   ↑↓ Enter · ⌥n new roadmap item · Esc cancel", w)),
        ...this.opts.map((o, k) => truncateToWidth((k === this.cur ? th.fg("accent", "→ ") : "  ") + th.fg(k === this.cur ? "text" : "muted", o), w))];
    }
    handleInput(d: string): void {
      if (matchesKey(d, "up")) this.cur = Math.max(0, this.cur - 1);
      else if (matchesKey(d, "down")) this.cur = Math.min(this.opts.length - 1, this.cur + 1);
      else if (matchesKey(d, "return") || matchesKey(d, "enter")) { this.done(this.cur); return; }
      else if (matchesKey(d, "alt+n") || d === "\x1bn") { this.done(this.newIdx); return; }
      else if (matchesKey(d, "escape") || matchesKey(d, "ctrl+c")) { this.done(undefined); return; }
      (this as any).tui?.requestRender?.();
    }
  }
  const forkCore = (id: string) => id.replace(/~f\d+$/, "");
  /** /forking [hard] [empty] — pause this work as a fork. Default (connected): the fork is a SECTION of this same companion file (own SesPrio line, SesPrio+, stash;
   *  the roadmap rows are shared), and this session stays as it is. `hard`: a fully separate copy in its own companion file. `empty`: also empty this session's
   *  SesPrio / SesPrio+ / stash afterwards. `switch <id>`: continue that fork in this terminal (alt-click on 🔗). */
  async function parkFork(ctx: any, args = "") {
    const word = args.trim().split(/\s+/).filter(Boolean);
    if (word[0] === "switch" && word[1]) { await switchToFork(ctx, word[1]); return; }
    const hard = word.includes("hard"), empty = word.includes("empty");
    if (!secCfg) { ctx.ui.notify("no roadmap file yet", "warning"); return; }
    const sm = ctx.sessionManager, S: string = sm.getSessionId?.() ?? "", sFile: string | undefined = sm.getSessionFile?.();
    if (!S || !sFile || !existsSync(sFile)) { ctx.ui.notify("/forking needs a saved conversation (send a message first)", "warning"); return; }
    const road = secCfg.roadmap.file, dir = join(road, "..");
    pi.events.emit("stash:flush", {}); await saveSideFiles();
    const raw0 = readFileSync(road, "utf8"), t0 = readTail(raw0);   // t0 = what THIS session sees (its own section when it is a fork itself)
    const stepLine = activeToLine(t0)?.replace(/^- #active\s+SesPrio\s*/, "").replace(/\[\]\s*/, "") ?? "";
    const rows = openRowLines(raw0).map(r => r.split("\n")[0].replace(/^- \[\s*\]\s*/, ""));
    const focusLine = (await readFocusLine()).trim();
    const opts = [stepLine ? `SesPrio: ${stepLine}` : "SesPrio (empty: a row 'parked work' is added)", ...rows.map(r => `row: ${r}`), ...(focusLine ? [`1Prio: ${focusLine}`] : []), "(no binding)", "＋ new roadmap item …"];
    const newIdx = opts.length - 1;
    pi.events.emit("overlay:state", { open: true, name: "fork-picker" });
    let pick: number | undefined;
    try { pick = await ctx.ui.custom((tui: any, theme: any, _kb: any, done: (r: number | undefined) => void) => { const c = new ForkPicker(theme, opts, newIdx, done); (c as any).tui = tui; return c; }, { overlay: true, overlayOptions: { anchor: "bottom-left", width: 90, maxHeight: "60%", margin: { bottom: 5, left: 1 } } }) as number | undefined; }
    finally { pi.events.emit("overlay:state", { open: false, name: "fork-picker" }); }
    if (pick === undefined) return;
    let newText = "";
    if (pick === newIdx) { newText = ((await ctx.ui.input("New roadmap item for this fork", "what the fork is about"))?.trim()) ?? ""; if (!newText) return; }
    // fork id <core>~f<N>
    const core = forkCore(S), ids = new Set(forkSections(readTailTrue(raw0).forks).map(x => x.id));
    let n = 1; while (ids.has(`${core}~f${n}`) || forkFileOf(`${core}~f${n}`) || existsSync(companionPathOf(dir, `${core}~f${n}`))) n++;
    const F = `${core}~f${n}`, stamp = nowStamp();
    // 1. the fork's conversation: same entries, own id (pi cannot reference another session's file, so it is a copy; started, it loads no tokens until you press something there)
    const fFile = sFile.replace(new RegExp(`_${S.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.jsonl$`), `_${F}.jsonl`);
    if (fFile === sFile) { ctx.ui.notify("cannot derive the fork's session file name", "error"); return; }
    const lines = readFileSync(sFile, "utf8").split("\n");
    const head = JSON.parse(lines[0]); head.id = F; head.parentSession = sFile;
    writeFileSync(fFile, [JSON.stringify(head), ...lines.slice(1)].join("\n"), "utf8");
    // 2. the fork's state: a section in this file (connected) or its own companion file (hard)
    const hdr = `# fork ${F} from ${S} ${stamp} (${hard ? "separate copy: companion_" + F + ".md" : "connected"})`;
    const mine = { context: t0.context, sub: t0.sub, step: t0.step, notes: t0.notes, kids: t0.kids, plus: t0.plus, sessionItems: [] as string[], stash: t0.stash };
    const keep = forkKey(); setForkKey("");   // from here on edit the TRUE file structure, not this session's view of it
    try {
      let out = applySections(raw0, { forks: [...readTailTrue(raw0).forks, hdr, ...(hard ? [] : renderSession(mine))] }, true) ?? raw0;
      if (hard) writeFileSync(join(dir, companionName(F)), applySections(raw0, { ...mine, forks: [`# fork ${F} from ${S} ${stamp} (separate copy)`] }, true) ?? raw0, "utf8");
      const labelOf = () => { const l = [t0.context, t0.sub].filter(Boolean).join(", "); return t0.step ? (l ? `${l}: ${t0.step}` : t0.step) : l || "parked work"; };
      if (pick === 0 || pick === newIdx) out = addRows(out, [`- [ ] 🔗${F} ${pick === newIdx ? newText : labelOf()} @${stamp}`]);
      else if (pick <= rows.length) {
        const want = rows[pick - 1], ls = out.split("\n"), k = ls.findIndex(l => /^- \[\s*\]/.test(l) && l.replace(/^- \[\s*\]\s*(#pin\s+)?(🔗\S+\s+)?/, "") === want.replace(/^(🔗\S+\s+)/, ""));
        if (k >= 0) { ls[k] = ls[k].replace(/^(- \[\s*\]\s*)(#pin\s+)?(🔗\S+\s+)?/, `$1$2🔗${F} `); out = ls.join("\n"); }
      } else if (focusLine && pick === rows.length + 1) {
        const rows = await readChecklist(PRIO_FILE, "focus"), at = rows.findIndex(r => !r.done && r.text === focusLine);
        if (at >= 0) { rows[at] = { ...rows[at], fork: F }; await writeSec(FOCUS_CFG, rows); }
      }
      markUndo(road);
      writeFileSync(road, out, "utf8");
    } finally { setForkKey(keep); }
    if (empty) { patchSes({ context: "", sub: "", step: "", notes: "", plus: [] }); pitems = []; stepHoldEmpty = true; origins.step = "user"; pi.events.emit("stash:take", {}); }
    await refreshWidgets(ctx);
    ctx.ui.notify(`forked as ${F} (${hard ? "separate copy" : "a section of this file"}) — 🔗 on the bound row opens it (alt-click: continue here)`, "info");
  }
  function forkFileOf(F: string): string {
    const sDir = join(HOME, ".pi", "agent", "sessions");
    try { for (const d of readdirSync(sDir)) { const hit = readdirSync(join(sDir, d)).find(f => f.endsWith(`_${F}.jsonl`)); if (hit) return join(sDir, d, hit); } } catch { /* none */ }
    return "";
  }
  async function switchToFork(ctx: any, F: string) {
    const f = forkFileOf(F);
    if (!f) { ctx.ui.notify(`fork ${F}: its conversation file is missing`, "warning"); return; }
    await ctx.switchSession(f);
  }
  async function openFork(ctx: any, F: string, here = false) {
    try {
      if (!secCfg || !myFullId) return;
      const road = secCfg.roadmap.file, dir = join(road, ".."), fCompanion = companionPathOf(dir, F);
      const asSection = forkSections(readTailTrue(readFileSync(road, "utf8")).forks).some(x => x.id === F);   // connected fork: a section of this file; hard fork: its own companion file
      if (!asSection && !existsSync(fCompanion)) { ctx?.ui?.notify?.(`fork ${F}: neither a section in this file nor its own companion file exists`, "warning"); return; }
      const fFile = forkFileOf(F);
      if (!fFile) { ctx?.ui?.notify?.(`fork ${F}: its conversation file is missing`, "warning"); return; }
      if (here) { pi.sendUserMessage(`/forking switch ${F}`, { expandPromptTemplates: true }); return; }   // runs as a command (no model turn)
      const r = await openSessionTab({ id: F, sid8: F, cwd: myCwd }, fFile);
      if (r === "missing") ctx?.ui?.notify?.(`fork ${F} is running, but its Terminal tab was not found`, "warning");
    } catch (e) { ctx?.ui?.notify?.(`could not open the fork: ${String(e).slice(0, 120)}`, "error"); }
  }

  // field re-check (EU planner GLM-5.2): one JSON call proposing context/sub/step changes with
  // confidences. Applied per-field against THRESH; only writes when the value actually changes.
  // context + step are always filled when empty (no gate). sub: creation from empty only when the
  // LLM is >0.8 confident; edits of an existing sub keep THRESH.sub.
  // ⟳ plan (SesPrio menu): atomic SesPrio+ candidates from what is typed in the input box right now. Free first: a bulleted / multi-line
  // draft is split without any model call; only a dense paragraph goes to the small planner model (one short call, draft cut to 1500 chars).
  function planHeuristic(text: string): string[] {
    const lines = text.split(/\n+/).map(l => l.trim()).filter(Boolean);
    const bullets = lines.filter(l => /^([-*•]|\d+[.)])\s+/.test(l));
    const pick = bullets.length >= 2 ? bullets : lines.length >= 2 && lines.every(l => l.length <= 160) ? lines : [];
    return pick.map(l => l.replace(/^([-*•]|\d+[.)]|\[[ xX]\])\s*/, "").replace(/\s+/g, " ").trim().slice(0, 90)).filter(Boolean).slice(0, 6);
  }
  async function planFromInput(ctx: any, allowLLM: boolean): Promise<string[]> {
    const text = String(ctx?.ui?.getEditorText?.() ?? "").trim();
    if (!text) { if (allowLLM) throw new Error("the input box is empty — type what you want to work on, then press ⟳ plan"); return []; }
    let items = planHeuristic(text);
    if (items.length < 2 && allowLLM) {
      const model = GEN && ctx.modelRegistry?.find?.(GEN.provider, GEN.model);
      if (!model) throw new Error("no planner model available");
      const cur = sesTail();
      const prompt = `Current focus: ${[cur.context, cur.sub].filter(Boolean).join(", ")}${cur.step ? ": " + cur.step : ""}\nDraft message:\n${text.slice(0, 1500)}\nReply with ONLY the JSON array.`;
      const res = await ctx.modelRegistry.complete(model, { systemPrompt: "Split the draft message into the atomic work items it asks for. Reply ONLY with a JSON array of at most 6 short strings (max 10 words each, imperative, no numbering). Merge duplicates. Do not invent work that is not in the draft.", messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] }, { signal: ctx.signal });
      const out = (res.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join(" ");
      const a = out.indexOf("["), b = out.lastIndexOf("]");
      try { const arr = JSON.parse(out.slice(a, b + 1)); items = Array.isArray(arr) ? arr.filter((x: unknown) => typeof x === "string").map((x: string) => x.replace(/\s+/g, " ").trim().slice(0, 90)).filter(Boolean).slice(0, 6) : []; } catch { throw new Error("the planner answered in an unexpected form — try again"); }
    }
    const have = new Set(pitems.map(i => i.t.toLowerCase()));
    return items.filter(t => !have.has(t.toLowerCase()));
  }
  async function addPlanItem(text: string): Promise<void> {
    if (pitems.some(i => i.t.toLowerCase() === text.toLowerCase())) return;
    pitems.push({ t: text.slice(0, 120), st: " ", active: true });
    await saveSideFiles(); await refreshWidgets(liveCtx);
  }
  async function genFields(ctx: any, userText: string, cur: { context: string; sub: string; step: string }): Promise<FieldsProposal | undefined> {
    const model = GEN && ctx.modelRegistry?.find?.(GEN.provider, GEN.model);
    if (!model || !userText) return undefined;
    const prompt = `Current values:
context: ${cur.context || "(empty — always fill it with your best value)"}
sub-context: ${cur.sub || "(empty — create only if you are >0.8 confident it helps)"}
step: ${cur.step || "(empty — always fill it with your best value)"}
1Prio (the one thing): ${(await readFocusLine()) || "(none)"}
${oneStep && oneStep === cur.step ? "The user pinned the current step with #one: it stays exactly as is; every other active workstream belongs under parallel.\n" : ""}Open roadmap items (planned):
${(lastRoadOpen = secCfg ? (await readSec(secCfg.roadmap)).filter(i => !i.done && !i.suggested).map(i => { const q = parseRoadmapLine(i.text); return (q.context ? q.context + ": " : "") + q.step; }).slice(0, 25) : []).map((t, k) => `${k + 1}. ${t}`).join("\n") || "(none)"}
Currently shown parallel: ${pitems.filter(i => i.st !== "x").map(i => i.t + (i.st === "p" ? " (paused by the user - do not list as active)" : "")).join("; ") || "(none)"}
Recent conversation (oldest first):
${recentConversation(ctx)}
User's latest ask: ${userText.slice(0, 500)}
(Weak hint only, ignore unless the ask names no topic: project folder "${String(ctx.cwd ?? process.cwd()).split("/").filter(Boolean).pop() ?? ""}".)
Reply with ONLY the JSON.`;
    try {
      const res = await ctx.modelRegistry.complete(model, { systemPrompt: FIELDS_SYSTEM, messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] }, { signal: ctx.signal });
      const t = (res.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join(" ").trim();
      return parseFields(t);
    } catch { return undefined; }
  }
  function recentConversation(ctx: any): string {   // last few messages, trimmed — the field-LLM's view of "what is going on"
    try {
      const branch = (ctx.sessionManager?.getBranch?.() ?? []).filter((e: any) => e.type === "message" && !e.message?.customType && (e.message?.role === "user" || e.message?.role === "assistant")).slice(-6);
      return branch.map((e: any) => `${e.message.role}: ${(e.message.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join(" ").replace(/\s+/g, " ").slice(0, e.message.role === "user" ? 220 : 380)}`).join("\n") || "(none)";
    } catch { return "(none)"; }
  }
  function parseFields(t: string): FieldsProposal | undefined {
    let s = t.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
    const i = s.indexOf("{"), j = s.lastIndexOf("}");
    if (i < 0 || j < 0) return undefined;
    let p: any;
    try { p = JSON.parse(s.slice(i, j + 1)); } catch { return undefined; }
    const f = (x: any): FieldProp => ({
      change: !!x?.change,
      value: typeof x?.value === "string" ? x.value : "",
      confidence: typeof x?.confidence === "number" ? x.confidence : 0,
    });
    const par = Array.isArray(p?.parallel) ? p.parallel.map((x: any) => typeof x === "string" ? { t: x, active: false } : { t: String(x?.t ?? ""), active: !!x?.active }).filter((x: any) => x.t.trim()).map((x: any) => ({ t: x.t.trim().slice(0, 40), active: x.active })).slice(0, 4) : null;
    const rd = Array.isArray(p?.roadmap_done) ? p.roadmap_done.filter((x: any) => typeof x?.n === "number").map((x: any) => ({ n: x.n, confidence: typeof x.confidence === "number" ? x.confidence : 0 })) : [];
    return { roadmapDone: rd, context: f(p?.context), sub: f(p?.sub), step: f(p?.step), done: f(p?.done), prio: { same: !!p?.prio?.same, confidence: typeof p?.prio?.confidence === "number" ? p.prio.confidence : 0 }, parallel: par };
  }
  async function applyFields(ctx: any, prop: FieldsProposal, cur: { context: string; sub: string; step: string }) {
    let changed = false, stepRewritten = false;
    // step: auto-apply (liberal 0.27 threshold — changes freely; EMPTY → always fill, no gate).
    // HOLD: after the user cleared the step (⌫/⌥⏎ on the current) it stays empty — no LLM refill
    // until the user st a new step (edit/promote/external write clear the hold).
    if (stepHoldEmpty && !cur.step) {
      // hold: keep the slot empty
    } else {
      // write only when the slot is empty (always-fill) or the LLM owns the step — a user-staked step
      // is never overwritten; for it the done-check below produces a ☑️ suggestion instead.
      const stepThresh = cur.step ? THRESH.step : 0;
      const stepWritable = !cur.step || origins.step === "llm";
      if (stepWritable && prop.step.change && prop.step.confidence >= stepThresh && prop.step.value && prop.step.value !== cur.step) {
        await writeCurStep(prop.step.value.trim());
        origins.step = "llm"; changed = true; stepRewritten = true; lastDone = "";   // a new llm-set step replaces the [x] afterglow
      }
    }
    const next: Suggestion[] = [];
    const onePrioSession = isSelf(await readTrackedId());
    // (2026-10-19: context and sub are SUGGEST-ONLY; the fill rules in the next comments are superseded.) context: fill-when-empty skips the gate (always); re-changing an unapproved (llm/grey) value →
    //   auto-write (grey); changing a user-staked value (edited or ✓-approved) → suggest (ask via the
    //   inline widget); user-set values keep the 0.85 change bar.
    const ctxThresh = cur.context ? THRESH.context : 0;
    if (prop.context.change && prop.context.confidence >= ctxThresh && prop.context.value && prop.context.value !== cur.context) {
      const v = capWords(prop.context.value.trim());   // ≤3 words. context is only ever SUGGESTED (✓ sets it), never written by the LLM; the 1Prio session shows no SesPrio line, so no suggestion there
      if (!onePrioSession && !dismissed.has(`context:${v}`)) next.push({ field: "context", current: cur.context, proposed: v });
    }
    // sub: create-from-empty only when the LLM is >0.8 confident (auto-write grey);
    //   an existing sub: re-changing an unapproved (llm/grey) value → auto-write (grey, ≥0.60);
    //   changing a user-staked value → suggest.
    const subOk = cur.sub
      ? (prop.sub.change && prop.sub.confidence >= THRESH.sub && prop.sub.value && prop.sub.value !== cur.sub)
      : (prop.sub.change && prop.sub.confidence > 0.8 && prop.sub.value);
    if (subOk) {
      const v = capWords(prop.sub.value.trim());   // ≤3 words. sub-context: suggest-only too
      if (!onePrioSession && !dismissed.has(`sub:${v}`)) next.push({ field: "sub", current: cur.sub, proposed: v });
    }
    // done-check (any step the LLM did not just rewrite, its own or yours): the LLM judges the latest ask against the step — when it is
    // >0.8 confident the step's work is already completed, suggest to check it off (☑️ suggestion).
    if (cur.step && !stepRewritten && prop.done.change && prop.done.confidence > 0.8 && !dismissed.has(`done:${cur.step}`)) {
      next.push({ field: "done", current: cur.step, proposed: cur.step });
    }
    // 1Prio match: suggest flipping =↓= when the LLM is >0.8 sure the session's work (dis)agrees with the flag.
    if (false /* =↓= disabled for now */ && isSelf(await readTrackedId()) && (await readFocusLine()) && prop.prio.confidence > 0.8 && prop.prio.same !== samePrio && !dismissed.has(`prio:${prop.prio.same ? "same" : "different"}`)) {
      next.push({ field: "prio", current: samePrio ? "same" : "different", proposed: prop.prio.same ? "same" : "different" });
    }
    // roadmap items that look finished → [k] in the roadmap archive (the user confirms with ⌥⏎ → [x])
    if (prop.roadmapDone.length && secCfg) {
      const road = await readSec(secCfg.roadmap); let ch = false;
      for (const r of prop.roadmapDone) {
        if (r.confidence <= 0.8) continue;
        const it = road.find(x => x.text === lastRoadOpen[r.n - 1] && !x.done && !x.suggested);   // lastRoadOpen holds display text, rows hold raw text: match by parsed text
        const hit = it ?? road.find(x => { const q = parseRoadmapLine(x.text); return !x.done && !x.suggested && ((q.context ? q.context + ": " : "") + q.step) === lastRoadOpen[r.n - 1]; });
        if (hit) { hit.suggested = true; ch = true; }
      }
      if (ch) { await writeSec(secCfg.roadmap, road); changed = true; }
    }
    // parallel workstreams: LLM-owned, applied silently (SesPrio+ shows them on demand).
    if (prop.parallel) {
      const before = JSON.stringify(pitems);
      const keep = pitems.filter(i => i.st !== " " || i.pinned);   // ticked, paused and #one-displaced items persist; other open ones follow the LLM
      const merged: PItem[] = [];
      for (const q of prop.parallel) {
        const known = keep.find(i => i.t === q.t);
        if (known) { known.active = q.active && known.st === " "; continue; }
        merged.push({ t: q.t, st: " ", active: q.active });
      }
      const dropped = pitems.filter(i => i.st === " " && !i.pinned && !(prop.parallel ?? []).some(q => q.t === i.t)).map(i => ({ ...i, active: false }));   // no longer listed: not lost, sweepPlus moves them to the roadmap
      pitems = [...merged, ...keep.filter(k => !merged.includes(k)), ...dropped];
      if (JSON.stringify(pitems) !== before) { await saveSideFiles(); changed = true; }
    }
    // ONE suggestion slot ever: pick the highest-priority candidate — done (check-off) >
    // context > sub — so the statusline never shows more than a single [✓] [✗] block. Dropped
    // candidates regenerate on the next settled check if still relevant (dismissed ones stay out).
    if (next.length) {
      const pick = next.find(s => s.field === "done") ?? next.find(s => s.field === "context") ?? next[0];
      pendingSug = [pick]; changed = true;
    } else if (pendingSug.some(s => s.field !== "next")) { pendingSug = pendingSug.filter(s => s.field === "next"); changed = true; }   // stale field suggestions clear; a pending next-candidate survives
    if (changed) { await refreshWidgets(ctx); }
  }
  function latestUserText(ctx: any): string {
    try {
      const branch = ctx.sessionManager?.getBranch?.() ?? [];
      const users = branch.filter((e: any) => e.type === "message" && e.message?.role === "user" && !e.message?.customType);
      const last = users[users.length - 1];
      return last ? (last.message.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join(" ") : "";
    } catch { return ""; }
  }

  // local noon = 12:00 standard time (astronomical-noon refinement later).
  // true solar noon (astronomical): 12:00 UTC − longitude/15 h − equation of time, in local clock time. Longitude: SOLAR_LON (env PI_SOLAR_LON, default 0°E).
  function solarNoonHour(d: Date = new Date()): number {
    const lon = SOLAR_LON, n = Math.floor((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(d.getFullYear(), 0, 0)) / 864e5);
    const B = (2 * Math.PI * (n - 81)) / 364, eot = 9.87 * Math.sin(2 * B) - 7.53 * Math.cos(B) - 1.5 * Math.sin(B);   // minutes
    return 12 - lon / 15 - eot / 60 - d.getTimezoneOffset() / 60;
  }
  function beforeNoon(): boolean { const d = new Date(); return d.getHours() + d.getMinutes() / 60 < solarNoonHour(d); }
  // the one-thing is a workday concept — hide 1Prio by default on weekends.
  function isWeekday(): boolean { const d = new Date().getDay(); return d !== 0 && d !== 6; }   // 0=Sun, 6=Sat
  pi.events.on("prio:set-session", (on: unknown) => { void setPrioSession(on === true); });   // handover COMPANION_FROM/PRIO_FROM: the fresh session inherits the 1Prio flag
  pi.events.on("prio:toggle", () => { void (async () => { try { await endInlineEdit(true); userPrio = prioVisibleNow ? "hidden" : "shown"; await refresh1Prio(liveCtx); } catch (e) { if (!swallowStale(e)) throw e; } })(); });   // the prompt rail dot left of the pi-uuid closes / reopens the 1Prio (the pi-uuid itself copies)
  let prioVisibleNow = false;
  /** Refresh paths are cosmetic and best-effort: a ctx that went stale across session
   *  replacement (or a missing ctx in early lifecycle) must never crash the run — the next
   *  event's refresh redraws anyway. */
  function resolveCtx(ctx?: any): any {
    const c = liveCtx ?? ctx;
    try { return c?.ui ? c : undefined; } catch { return undefined; }   // the .ui getter itself throws on a stale ctx (timers firing after /new, /clear, /reload)
  }
  function swallowStale(e: unknown): boolean {
    if (String(e).includes("stale")) return true;   // ctx invalidated by session replacement/reload
    return false;
  }

  // pi's setWidget drops + re-appends the key, so the LAST widget set sits lowest. Both widgets are cached here and
  // always (re)placed together, SesPrio first then 1Prio → SesPrio stays above 1Prio however either one refreshes.
  let sesFactory: (() => any) | undefined, prioFactory: (() => any) | undefined, doneFactory: (() => any) | undefined;
  let prioPlusBelow = false;   // the declared 1Prio session: no SesPrio line, "1Prio+" (the SesPrio+ items) sits under the 1Prio line
  function placeWidgets(ctx: any) {   // order: SesPrio (+ open items) · 1Prio · "… N done" group (lowest, just above pi's footer); 1Prio session: 1Prio · 1Prio+ · done
    if (sesFactory && !prioPlusBelow) ctx.ui.setWidget("sesprio", sesFactory, { placement: "belowEditor" });
    ctx.ui.setWidget("theonething", prioFactory, prioFactory ? { placement: "belowEditor" } : undefined);
    if (sesFactory && prioPlusBelow) ctx.ui.setWidget("sesprio", sesFactory, { placement: "belowEditor" });
    ctx.ui.setWidget("sesprio-done", doneFactory, doneFactory ? { placement: "belowEditor" } : undefined);
  }
  // tick / untick a SesPrio+ item. A freshly ticked item is NOT hidden at once: the "… N done" group opens and shows it
  // next to the others already there, then folds itself after 25 s (or when clicked).
  // "#one": the paragraph carrying the tag becomes the current step (the one thing); the step it displaces and everything
  // else that is active goes under SesPrio+.
  function extractOne(text: string): string | null {
    const paras = text.split(/\n\s*\n/); const i = paras.findIndex(q => /#one\b/i.test(q)); if (i < 0) return null;
    let body = paras[i].replace(/#one\b/gi, "").replace(/\s+/g, " ").trim();
    if (!body && paras[i + 1]) body = paras[i + 1].replace(/\s+/g, " ").trim();   // tag alone on its paragraph → the next paragraph
    return body || null;
  }
  async function pinOneThing(ctx: any, one: string) {
    const cur = await readCurStep();
    pitems = pitems.filter(x => x.t !== one);
    if (cur && cur !== one && !pitems.some(x => x.t === cur)) pitems.unshift({ t: cur.slice(0, 80), st: " ", pinned: true });
    await writeCurStep(one); origins.step = "user"; stepHoldEmpty = false; lastDone = ""; oneStep = one;
    await saveSideFiles(); await refreshWidgets(ctx);
  }
  // SesPrio+ holds ACTIVE things only. After a turn: ticked items move to the `#archive SesPrio+` section as `- [x]` (the user's
  // "done"; an LLM-suggested done would be `- [k]`), open items that are not being worked on any more move to the roadmap as
  // open rows with the "auto" context prefix. Pinned (#one-displaced) and paused items stay. Ticked items wait while the done group is open.
  async function addPlusItem(ctx: any): Promise<void> {   // "+ new item …" in the SesPrio+ window: your own line, kept until you tick it (pinned = never swept to the roadmap)
    try {
      const t = (await ctx.ui.input("New SesPrio+ item", "a secondary objective next to the session priority"))?.trim();
      if (!t) return;
      pitems.push({ t, st: " ", pinned: true }); parallelOpen = true;
      await saveSideFiles(); await refreshWidgets(ctx);
    } catch (e) { if (!swallowStale(e)) throw e; }
  }
  async function sweepPlus(): Promise<void> {
    if (!secCfg || !pitems.length) return;
    const moveTicked = !doneOpen;
    const ticked = pitems.filter(i => i.st === "x" && moveTicked);
    const idle = pitems.filter(i => i.st === " " && !i.active && !i.pinned);
    if (!ticked.length && !idle.length) return;
    if (idle.length) {
      const road = await readSec(secCfg.roadmap), stamp = nowStamp();
      idle.forEach((i, k) => road.push({ id: `auto${Date.now()}${k}`, text: `${AUTO_CONTEXT}: ${i.t}`, done: false, section: "roadmap", date: stamp, loose: true, llm: true } as Item));
      await writeSec(secCfg.roadmap, road);
    }
    if (ticked.length) markUndo(secCfg.roadmap.file);
    pitems = pitems.filter(i => !ticked.includes(i) && !idle.includes(i));
    await saveSideFiles(ticked.map(i => `- [x] ${i.t}`));
  }
  async function tickItem(i: number) {
    const it = pitems[i]; if (!it) return;
    if (it.st === "x") it.st = " "; else { it.st = "x"; it.active = false; parallelOpen = true; await sweepPlus(); await refreshWidgets(); return; }   // ticked → straight into the archive (no separate "done" group)
    await saveSideFiles(); await refreshWidgets();
  }
  // pause ‖ : stop working on ONLY this item and let the others continue. Takes a rollback point of the files changed so far
  // (restore stays a manual choice - it would also revert the other items' edits in the same files), then steers the agent.
  async function pauseItem(i: number) {
    const it = pitems[i]; const c = resolveCtx(); if (!it || !c) return;
    if (it.st === "p") { it.st = " "; await saveSideFiles(); await refreshWidgets(); try { pi.sendUserMessage(`Resume work on: ${it.t}`, { deliverAs: "steer" }); } catch { /* idle */ } return; }
    it.st = "p"; it.active = false; await saveSideFiles(); await refreshWidgets();
    let note = "";
    try {
      const { stdout } = await execFileP("git", ["status", "--porcelain"], { cwd: c.cwd });
      const files = stdout.split("\n").map(l => l.slice(3).trim()).filter(Boolean).slice(0, 40);
      const rollbackCmd = process.env.PI_ROLLBACK_CMD;   // optional external rollback-point command, called as: <cmd> --rollback <files...>
      if (rollbackCmd && files.length) { const r = await execFileP(rollbackCmd, ["--rollback", ...files], { cwd: c.cwd }); note = (r.stdout.match(/rb-[\w-]+/) ?? [""])[0]; }
    } catch { /* not a git repo / no script: pause still works */ }
    c.ui?.notify?.(`paused: ${it.t}${note ? ` · rollback point ${note}` : ""}`, "info");
    try { pi.sendUserMessage(`Pause ONLY this workstream: "${it.t}". Stop working on it and do not touch its files${note ? ` (rollback point ${note} exists)` : ""}; keep going with the other workstreams.`, { deliverAs: "steer" }); } catch { /* idle: nothing to steer */ }
  }
  async function refresh1Prio(ctx?: any) {
    ctx = resolveCtx(ctx);
    if (!ctx) return;
    try {
      const [focusLine0, pend, self] = await Promise.all([readFocusLine(), computePrioState(), readTrackedId().then(isSelf)]);
      const focusLine = focusLine0;
      void setPrioBackground(self);   // declared 1Prio session: blue Terminal background; demoted: light grey
      const visible = userPrio ? userPrio === "shown" : self || (beforeNoon() && isWeekday());   // default: shown before solar noon on weekdays, always in the declared 1Prio session; a dot click overrides it until the next session
      prioVisibleNow = visible;
      pi.events.emit("prio:visible", { visible });   // the footer's dot
      pi.events.emit("prio:dot", { show: true });   // the dot always shows, so the 1Prio can be closed and reopened in every window and at every hour
      if (!visible) { prioFactory = undefined; placeWidgets(ctx); ctx.ui.setStatus("theonething", undefined); return; }   // only the declared 1Prio session always shows it
      const theme = ctx.ui?.theme;
      const plusMark: "" | "×" | "·" | "+" | " " = self ? prioGlyph({ declared: true, active: pitems.some(it => it.st !== "x"), archived: pitems.some(it => it.st === "x") || sesTail().sessionItems.length > 0, open: parallelOpen }) : "";
      const content = () => new OnePrioLine(pend, focusLine, theme, () => { void openOutliner(liveCtx, "focus"); }, self, plusMark, () => { void (async () => { await endInlineEdit(true); parallelOpen = !parallelOpen; void refreshWidgets(liveCtx); })(); }, inlineEdit?.field === 4 ? { ...inlineEdit } : null, (off) => void startPrioEdit(off), autoContinueArmed) as any;
      prioFactory = content; placeWidgets(ctx);
      ctx.ui.setStatus("theonething", undefined);
    } catch (e) { if (!swallowStale(e)) throw e; }
  }

  async function setSesPrioWidget(ctx?: any) {
    ctx = resolveCtx(ctx);
    if (!ctx) return;
    try { return await setSesPrioWidgetInner(ctx); } catch (e) { if (!swallowStale(e)) throw e; }
  }

  async function setSesPrioWidgetInner(ctx: any) {
    if (!sesprioShown) return;   // not until the first user message
    const [sesLine, subLine, step] = await Promise.all([readSesprioLine(), readSesprioSub(), readCurStep()]);
    lastSesprio = { context: sesLine, sub: subLine };   // cache for the tool_call write diff (agent write → grey)
    const theme = ctx.ui?.theme;
    // apply/skip for inline suggestions on the SesPrio line (✓ approved = user/white; ✗ = suppress)
    const apply = async (i: number) => {
      await endInlineEdit(true);   // leaving the phrase for a button: save the in-situ edit first
      const s = pendingSug[i]; if (!s) return;
      if (s.field === "context") { const p = await readSesprioParts(); await writeSesprioParts(s.proposed, p.sub, p.items); origins.context = "user"; }
      else if (s.field === "sub") { const p = await readSesprioParts(); await writeSesprioParts(p.context, s.proposed, p.items); origins.sub = "user"; }
      else if (s.field === "prio") { samePrio = s.proposed === "same"; await saveSideFiles(); }
      else if (s.field === "done") {   // [k] → [x]: click/✓/ack all land here
        await declareDone(liveCtx, s.current);
        return;   // declareDone already refreshes + reshapes pendingSug (next candidate)
      }
      else if (s.field === "next" && s.promote) {   // ✓ on the next-work suggestion: promote the queued roadmap item into the (empty) current step
        const pr = s.promote;
        if (secCfg) {
          const road = await readSec(secCfg.roadmap);
          const idx = road.findIndex(r => r.text === pr.serialized);
          if (idx >= 0) road.splice(idx, 1);   // out of the roadmap queue
          await writeSec(secCfg.roadmap, road);
        }
        await writeCurStep(pr.step);
        const p = await readSesprioParts();
        await writeSesprioParts(pr.context, pr.sub, p.items);
        origins.context = "llm"; origins.sub = "llm"; origins.step = "user";   // accepting a next-step proposal does not stake context / sub: they stay grey
        stepHoldEmpty = false; lastDone = "";   // a live step again
        ctx.ui?.notify?.(`[] ${pr.step}`, "info");
      }
      pendingSug = pendingSug.filter(x => x !== s);
      await refreshWidgets(liveCtx);
    };
    const skip = async (i: number) => {
      await endInlineEdit(true);
      const s = pendingSug[i]; if (!s) return;
      dismissed.add(`${s.field}:${s.proposed}`);
      deniedEcho = { text: s.field === "done" ? `[k] ${s.proposed || cur_step_for_echo()}` : s.proposed, at: Date.now(), sug: s, open: false };
      if (s.field === "next") {   // ✗ advances the queue: dismiss this candidate, offer the next one
        const c = await nextCandidate();
        pendingSug = [...pendingSug.filter(x => x !== s && x.field !== "next"), ...(c ? [c] : [])];
      } else pendingSug = pendingSug.filter(x => x !== s);
      await refreshWidgets(liveCtx);
    };
    const toPlus = async (i: number) => {   // [+]: file the proposal under SesPrio+ (active, pinned) instead of changing the SesPrio line
      await endInlineEdit(true);
      const s = pendingSug[i]; if (!s) return;
      dismissed.add(`${s.field}:${s.proposed}`);
      if (s.field === "next") {
        if (secCfg && s.promote) { const road = await readSec(secCfg.roadmap), idx = road.findIndex(r => r.text === s.promote!.serialized); if (idx >= 0) { road.splice(idx, 1); await writeSec(secCfg.roadmap, road); } }
        const c = await nextCandidate();
        pendingSug = [...pendingSug.filter(x => x !== s && x.field !== "next"), ...(c ? [c] : [])];
      } else pendingSug = pendingSug.filter(x => x !== s);
      const t = (s.field === "next" && s.promote ? s.promote.step : s.proposed).slice(0, 120);
      if (t && !pitems.some(x => x.t.toLowerCase() === t.toLowerCase())) pitems.push({ t, st: " ", pinned: true });
      parallelOpen = true; await saveSideFiles();
      await refreshWidgets(liveCtx);
    };
    const echoToggle = () => { if (deniedEcho) { deniedEcho.open = !deniedEcho.open; void refreshWidgets(liveCtx); } };
    const echoRestore = async () => {   // click on the revealed text: the denied suggestion returns to the right-hand slot (✓ approves, text click edits, ✗ denies again)
      const d = deniedEcho; if (!d?.sug) return;
      await endInlineEdit(true);
      dismissed.delete(`${d.sug.field}:${d.sug.proposed}`);
      deniedEcho = null;
      pendingSug = [{ ...d.sug, hidden: false }, ...pendingSug.filter(x => x.field !== "next" && x.field !== d.sug!.field)];
      await refreshWidgets(liveCtx);
    };
    const reveal = (i: number) => {   // ███ press: reveal/hide the queued next-work suggestion
      const s = pendingSug[i]; if (!s || s.field !== "next") return;
      s.hidden = !s.hidden;
      void refreshWidgets(liveCtx);
    };
    const isPrioSession = isSelf(await readTrackedId());
    prioPlusBelow = isPrioSession;
    const hasRoadmap = secCfg ? roadmapDots(await readSec(secCfg.roadmap)) : "";   // "…" open item of yours · "‥" only agent rows · "·" only archived · "" empty
    (globalThis as any).__piOpenRoadmap = () => { if (sesprioOpen && outlinerEsc?.close) outlinerEsc.close(); else void openOutliner(liveCtx, "sesprio"); };   // the dots toggle: open, press again to close
    (globalThis as any).__piRoadmapDots = secCfg ? (hasRoadmap || " ") : "";   // empty roadmap: a blank, still clickable gap try { (globalThis as any).__piRequestRender?.(); } catch { /* ignore */ }   // the "…" lives in the editor border line (session-name-border.ts)
    const offprioFlag = await readOffprio(sessionKey(myFullId));
    const dismissOffprio = async () => { await dismissOffprioFlag(sessionKey(myFullId)); await refreshWidgets(liveCtx); };
    const toggleSame = async () => { await endInlineEdit(true); samePrio = !samePrio; pendingSug = pendingSug.filter(x => x.field !== "prio"); await saveSideFiles(); await refreshWidgets(liveCtx); };
    const togglePlus = () => { parallelOpen = !parallelOpen; void refreshWidgets(liveCtx); };
    const onTick = (i: number) => { void (async () => { await endInlineEdit(true); await tickItem(i); })(); };
    const onPause = (i: number) => { void pauseItem(i); };
    lastStepShown = step;
    sesFactory = () => Object.assign(new SesPrioLine(sesLine, subLine, step, lastDone, inlineEdit && inlineEdit.field !== 4 ? { ...inlineEdit, item: inlineEdit.field === 3 ? pitems.findIndex(x => x.t === inlineEdit!.orig) : undefined } : null, { ...origins }, pendingSug.slice(), theme,
      () => { void (async () => { await endInlineEdit(true); togglePlus(); })(); },   // label: the SesPrio+ window (the roadmap has its own ... button; 1Prio is toggled from the dot in the footer)
      () => { void (async () => { if (inlineEdit) { await endInlineEdit(true); return; } await openOutliner(liveCtx, "sesprio"); })(); },   // blank area: end an edit, else open the roadmap menu
      () => { void (async () => { await endInlineEdit(true); await declareDone(liveCtx); })(); },   // the [] / [k] marker ONLY → done
      (f, off) => void startInlineEdit(f, off),   // any phrase char → edit in situ, cursor on that char
      reveal, (j) => void apply(j), (j) => void skip(j)), { onUndone: () => void undeclareDone(liveCtx), onGrey: (f: 0 | 1 | 2) => { const k = (["context", "sub", "step"] as const)[f]; origins[k] = origins[k] === "llm" ? "user" : "llm"; if (k === "step" && origins.step === "llm") { stepHoldEmpty = false; lastDone = ""; } void refreshWidgets(liveCtx); }, denied: deniedEcho && Date.now() - deniedEcho.at < 1_800_000 ? deniedEcho.text : "", deniedOpen: !!deniedEcho?.open, onEchoToggle: echoToggle, onEchoRestore: () => void echoRestore(), hasRoadmap, prioMode: isPrioSession, same: false, showSame: false,   /* =↓= disabled for now (was: same: samePrio && isPrioSession, showSame: isPrioSession) */ hasDone: pitems.some(it => it.st === "x"), archive: sesTail().sessionItems.map(l => l.replace(/^- \[[ xXkK]\]\s?/, "")), archiveOpen, onArchiveToggle: () => { archiveOpen = !archiveOpen; void refreshWidgets(liveCtx); }, onAdd: () => { void addPlusItem(liveCtx); }, parallel: pitems.map((it, i) => ({ ...it, i })).filter(it => it.st !== "x"), working: pending, parallelOpen, onSame: () => void toggleSame(), flag: offprioFlag, onFlagDismiss: () => void dismissOffprio(), onToPlus: (i: number) => void toPlus(i), onSugEdit: (i: number, off: number) => void startSugEdit(i, off), onItemEdit: (i: number, off: number) => void startItemEdit(i, off), onPlus: togglePlus, onTick, onPause, doneItems: pitems.map((it, i) => ({ t: it.t, i })).filter((_, k) => pitems[k].st === "x"), doneOpen, onDoneToggle: () => { doneOpen = !doneOpen; if (doneTimer) { clearTimeout(doneTimer); doneTimer = undefined; } void refreshWidgets(liveCtx); }, onUntick: (i: number) => { void tickItem(i); } }) as any;
    doneFactory = undefined;   // the done group renders inside the SesPrio widget, under the + rows
    placeWidgets(ctx);
    ctx.ui.setStatus("sesprio", undefined);
  }

  // refresh both widgets (e.g. after focus.txt / sesprio.txt change). Suggestions now render inline
  // on the SesPrio line, so re-rendering the SesPrio widget picks up pendingSug changes too.
  // ⌃⇧- : undo the last thing that touched the companion file (stash push / unstash / delete, archive, trash, save-to-roadmap …), but ONLY when that came
  // after the last typed character — otherwise the key stays the editor's own undo of typed text. (A registerShortcut would clash with the built-in editor undo.)
  let lastTypedAt = 0;
  const isUndoKey = (d: string) => matchesKey(d, "ctrl+shift+-") || matchesKey(d, "ctrl+_") || d === "\x1f";
  async function globalUndo(ctx: any) {
    if (!secCfg) return;
    const f = secCfg.roadmap.file;
    pi.events.emit("stash:flush", {});
    const txt = popUndo(f);
    if (txt === null) { (globalThis as any).__piLastFileOp = 0; ctx.ui.notify("nothing left to undo here — ⌃⇧- is the editor's undo again", "info"); return; }
    pushRedo(f); writeFileSync(f, txt, "utf8");
    pitems = parsePItems((await readTailOf(f)).plus.join("\n"));
    pi.events.emit("stash:reload", {});
    await refreshWidgets(ctx);
    ctx.ui.notify("undone (⌃⇧- again for the one before, ⌃⇧= brings it back)", "info");
  }
  const isRedoKey = (d: string) => matchesKey(d, "ctrl+shift+=" as any) || matchesKey(d, "ctrl+=" as any) || matchesKey(d, "ctrl++" as any);
  async function globalRedo(ctx: any) {
    if (!secCfg) return;
    const f = secCfg.roadmap.file, txt = popRedo(f);
    if (txt === null) return;
    writeFileSync(f, txt, "utf8");
    pitems = parsePItems((await readTailOf(f)).plus.join("\n"));
    pi.events.emit("stash:reload", {});
    await refreshWidgets(ctx);
    ctx.ui.notify("redone", "info");
  }
  async function refreshWidgets(ctx?: any) { try { await setSesPrioWidget(ctx); await refresh1Prio(ctx); } catch (e) { if (!swallowStale(e)) throw e; } void writePidJson(); }

  async function buildItems(which: "focus" | "sesprio"): Promise<Item[]> {
    if (!secCfg) return [];
    if (which === "focus") { await syncPrioMd(); return [...(await readSec(secCfg.focus)), ...(await readTrashedItems(secCfg.focus.file, "focus"))]; }
    const parts = await readSesprioParts();
    const step = await readCurStep();
    // order top→bottom: roadmap items, then the composite edit row (the "current one" / statusbar line)
    // at the bottom — closest to the input. No separate session-checklist category: anything you'd
    // add is a roadmap item. (Session context/sub still come from sesprio lines 1–2; curstep from its file.)
    const items: Item[] = [];
    // roadmap items render as composite rows (context, sub: step) — editable per-field like the session row.
    // The verbatim (" - \"...\"") is metadata: shown dim, not a separate field. @date stripped on read (writeSec re-appends).
    const roadItems = await readSec(secCfg.roadmap);
    // trashed items (from the `# trash` block) are display-only (read-only); shown when trash is expanded.
    const trashed = await readTrashedItems(secCfg.roadmap.file);
    // No sort here — reorderItems groups by display order (trash, archive, open, session) and inserts headers.
    const roadComposites = roadItems.map(r => {
      const p = parseRoadmapLine(r.text);
      return { ...r, field: "composite" as const, fields: { context: p.context, sub: p.sub, step: p.step }, verbatim: p.verbatim, fieldOrigins: { context: (r.loose ? "llm" : "user") as Origin, sub: (r.loose ? "llm" : "user") as Origin, step: (r.llm ? "llm" : "user") as Origin }, activeField: 2 as 0 | 1 | 2 };   // cursor starts on the step; #llm rows: the agent's step is grey
    });
    items.push(...trashed, ...roadComposites);
    items.push({ id: "field-row", text: "", done: false, section: "session", field: "composite", origin: origins.step, fieldOrigins: { ...origins }, fields: { context: parts.context, sub: parts.sub, step }, activeField: 2 });   // cursor starts on the step
    return reorderItems(items);
  }

  /** A new roadmap row never lands above a pinned row nor behind the #omega rows. `prev` = the items before the add, `next` = with the new row spliced in. */
  function seatNew(prev: Item[], next: Item[]): Item[] {
    const isOpen = (i: Item) => i.section === "roadmap" && !i.done && !i.suggested && !i.trashed && !i.isHeader && i.id !== "field-row" && !i.ghost;
    const added = next.find(i => !prev.includes(i) && isOpen(i)); if (!added) return next;
    const prevOpen = prev.filter(isOpen), nextOpen = next.filter(isOpen);
    const wanted = nextOpen.indexOf(added);
    const omega = (i: Item) => /#omega\b/i.test(i.text) || /#omega\b/i.test(i.notes ?? "") || (!!i.fields && /#omega\b/i.test(`${i.fields.context} ${i.fields.sub} ${i.fields.step}`));
    const seated = insertOpen(prevOpen, added, wanted, i => !!i.pin, omega);
    let k = 0;
    return next.map(i => (isOpen(i) ? seated[k++] : i));   // the open rows keep their slots in the list, only their order changes
  }
  function makeOps(active: Section[], defaultAdd: Section): Ops {
    const find = (items: Item[], it: Item) => items.findIndex(x => x.id === it.id);
    // op = which mutating op called persist. Used by the roadmap write-safety guard: only `trash`
    // legitimately reduces the roadmap item count, so a non-trash write that would shrink the file is a
    // stale in-memory load (readChecklist returned [] on a transient read error) → refuse it.
    const persist = async (items: Item[], sec: Section, op: string) => {
      if (!secCfg) return;
      // roadmap composite items → re-serialize to text before writing (session composite stays filtered out)
      const secItems = items
        .filter(i => i.section === sec && !i.ghost && !i.isHeader && !i.trashed)
        .map(i => (i.field === "composite" && i.fields && sec === "roadmap") ? { ...i, text: serializeRoadmapItem(i), field: undefined } : i)
        .filter(i => !i.field);
      if (sec === "session") { const p = await readSesprioParts(); await writeSesprioParts(p.context, p.sub, secItems); return; }
      // write-safety guard: never let a non-trash op shrink the (per-session) roadmap file — that is the
      // signature of a stale load clobbering it. throw so apply() keeps in-memory state; disk stays intact.
      // (trash is allowed to reduce; add/edit/toggle/move keep the count constant or grow it.)
      if (isStruct(sec) && op !== "trash") {
        const diskCount = (await readChecklist(secCfg[sec].file, sec)).length;
        if (diskCount >= 1 && secItems.length < diskCount) throw new Error(`⛔ blocked: roadmap write would shrink ${diskCount}→${secItems.length} (stale load). Reopen to reload.`);
      }
      await writeSec(secCfg[sec], secItems);
      // writeSec (roadmap) re-attaches the # trash block + wraps in TOP/BOTTOM dividers itself
    };
    // index just past the last item of a section's block (or where the block starts)
    const secBlockEnd = (items: Item[], sec: Section) => {
      const start = items.findIndex(x => x.section === sec);
      if (start < 0) {
        let pos = 0;
        for (const s of active) { if (s === sec) break; pos += items.filter(x => x.section === s).length; }
        return pos;
      }
      return start + items.filter(x => x.section === sec).length;
    };
    return {
      async move(items, it, dir) {
        if (it.isHeader || it.trashed) return items;
        const next = items.slice();
        const i = find(next, it), j = i + dir;
        if (i < 0 || j < 0 || j >= next.length || next[i].section !== next[j].section) return items;
        if (groupOf(next[i]) !== groupOf(next[j])) return items;   // don't move across open/archive/trash groups
        [next[i], next[j]] = [next[j], next[i]];
        await persist(next, it.section, "move");
        return next;
      },
      async edit(items, it, text) {
        if (it.isHeader || it.trashed) return items;
        const next = items.slice(); const i = find(next, it); if (i >= 0) next[i] = { ...next[i], text };
        await persist(next, it.section, "edit");
        return next;
      },
      async toggle(items, it) {
        if (!secCfg || secCfg[it.section].fmt !== "checklist") return items;
        if (it.isHeader || it.trashed) return items;
        markUndo(secCfg[it.section].file);
        const next = items.slice(); const i = find(next, it); if (i >= 0) next[i] = { ...next[i], done: !next[i].done, suggested: false, pin: undefined };   // done → archive: no longer pinned
        // no sort — reorderItems (called by apply) regroups done→archive (top), open→below. Stable within group.
        await persist(next, it.section, "toggle");
        return next;
      },
      async notes(items, it, notes) {   // 📝: the row's Notes (indented lines under its title in the companion file; 1Prio: the sidecar)
        if ((it.section !== "roadmap" && it.section !== "focus") || it.isHeader || it.trashed || it.id === "field-row") return items;
        const next = items.map(x => x.id === it.id ? { ...x, notes: notes.trim() || undefined } : x);
        await persist(next, it.section, "notes");
        return next;
      },
      async kids(items, it, kids) {   // the row's sub-rows (outline lines under its title in the companion file)
        if (it.section !== "roadmap" || it.isHeader || it.trashed || it.id === "field-row") return items;
        const next = items.map(x => x.id === it.id ? { ...x, kids: kids.trim() || undefined } : x);
        await persist(next, it.section, "kids");
        return next;
      },
      async pin(items, it) {   // 📌 on a roadmap row: `- [ ] #pin title` keeps its index until trashed / archived
        if ((it.section !== "roadmap" && it.section !== "focus") || it.isHeader || it.trashed || it.done || it.suggested || it.id === "field-row") return items;
        const next = items.slice(); const i = find(next, it); if (i < 0) return items;
        next[i] = { ...next[i], pin: next[i].pin ? undefined : true };
        if (next[i].pin && it.section === "roadmap") {   // (1Prio: a flag only — line 1 of focus.txt is what other tools read)   // pinning moves the row to the front of the open rows (a pin button is the one explicit move)
          const [row] = next.splice(i, 1);
          const first = next.findIndex(x => x.section === "roadmap" && !x.done && !x.suggested && !x.trashed && !x.isHeader && x.id !== "field-row" && !x.ghost);
          next.splice(first >= 0 ? first : i, 0, row);
        }
        await persist(next, it.section, "pin");
        return next;
      },
      async setSess(items, it, sess) {   // 1Prio row ⇄ a pi session ("" clears); saved as `⇢<session> ` in 1Prio.md
        if (it.section !== "focus" || it.isHeader || it.trashed || it.done || it.suggested) return items;
        const next = items.map(x => x.id === it.id ? { ...x, sess: sess || undefined } : x);
        await persist(next, it.section, "sess");
        return next;
      },
      async aigen(items, it) {   // ⌥g: mark an open roadmap row as the agent's again (grey, #aigen #loose) or take it back as yours
        if (it.section !== "roadmap" || it.isHeader || it.trashed || it.done || it.suggested || it.id === "field-row") return items;
        const next = items.map(x => {
          if (x.id !== it.id) return x;
          const t = toggleAigen(x), o: Origin = t.llm ? "llm" : "user";
          return { ...x, ...t, ...(x.fieldOrigins ? { fieldOrigins: { context: o, sub: o, step: o } } : {}) };
        });
        await persist(next, it.section, "aigen");
        return next;
      },
      async trash(items, it) {
        if (!isStruct(it.section)) { const next = items.filter(x => x.id !== it.id); await persist(next, it.section, "trash"); return next; }   // session rows: hard delete
        // roadmap trash = move the item into the `# trash` block (kept verbatim, marked done). It drops out
        // of the roadmap view (readChecklist stops at # trash) but persists in the file for restore.
        if (!secCfg) return items;
        const roadFile = secCfg[it.section].file;
        markUndo(roadFile);
        const line = (it.fields ? `- [x] ${serializeRoadmapItem(it)}` : `- [x] ${it.text}${it.date ? ` @${it.date}` : ""}`) + (it.notes?.trim() ? "\n" + notesToLines(it.notes).join("\n") : "") + (it.kids?.trim() ? "\n" + kidsToLines(it.kids).join("\n") : "");   // preserve the original line (and its Notes and sub-rows), marked done
        const tb = (await readTrashBlock(roadFile)).trimEnd();
        const trashBlock = tb ? tb + "\n\n" + line : "# trash\n" + line;   // first trash → create the marker; spaced to match the live block
        const live = items.filter(x => x.id !== it.id && x.section === it.section && !x.ghost && !x.isHeader && !x.trashed)
          .map(i => (i.field === "composite" && i.fields) ? { ...i, text: serializeRoadmapItem(i), field: undefined } : i)
          .filter(i => !i.field);
        const row = rowLine;
        const open = rankOpen(live.filter(i => !i.done && !i.suggested), i => !!i.pin, isOmegaItem).map(row);
        const done = live.filter(i => i.done || i.suggested).map(row);
        const groups: string[] = [];
        if (open.length) groups.push(open.join("\n\n"));
        if (done.length) groups.push(done.join("\n\n"));
        groups.push(trashBlock);
        writeRoadmapSync(roadFile, [TOP_DIV, groups.join("\n\n"), BOT_DIV]);
        if (it.section === "focus") writeMirror(live);
        return items.map(x => x.id === it.id ? { ...x, trashed: true, done: true } : x);   // keep in display (trash group); excluded from live persist
      },
      async add(items, after, text, target, inheritedFields) {
        const sec: Section = target ?? after?.section ?? defaultAdd;
        const next = items.slice();
        // roadmap composite: inherit context/sub from the current step (greyed frame); text is the step (white).
        const typed = splitTyped(text);   // "ctx: step" / ", sub: step" / "ctx, sub: step": typed fields are yours (white), the rest stays the inherited grey frame
        const ctxT = typed.context !== undefined, subT = typed.sub !== undefined;
        const neu: Item = (sec === "roadmap" && inheritedFields)
          ? { id: `l${Date.now()}`, text: "", done: false, section: sec, field: "composite", fields: { context: typed.context ?? inheritedFields.context, sub: typed.sub ?? inheritedFields.sub, step: typed.step }, fieldOrigins: { context: ctxT || !(inheritedFields.context || inheritedFields.sub) ? "user" as Origin : "llm" as Origin, sub: subT || ctxT || !(inheritedFields.context || inheritedFields.sub) ? "user" as Origin : "llm" as Origin, step: "user" as Origin }, activeField: 2, date: nowStamp(), loose: (ctxT || subT ? false : !!(inheritedFields.context || inheritedFields.sub)) || undefined }   // inherited ctx/sub grey (frame), typed step white (content); stamp added-now
          : { id: `l${Date.now()}`, text, done: false, section: sec };
        next.splice(after ? find(next, after) + 1 : secBlockEnd(next, sec), 0, neu);
        const seated = sec === "roadmap" ? seatNew(items, next) : next;   // a new row goes after the pinned rows
        await persist(seated, sec, "add");
        return seated;
      },
    };
  }

  async function openOutliner(ctx: any, which: "focus" | "sesprio", opts?: { editCurrent?: boolean; startAdd?: boolean; highlight?: string[] }) {
    try { if (!ctx?.ui) return; } catch { return; }   // stale ctx (session replaced) → nothing sensible to open
    const isFocus = which === "focus";
    if (isFocus ? focusOpen : sesprioOpen) return;
    await endInlineEdit(true);   // the roadmap menu takes over: save any in-situ statusline edit first
    if (!secCfg) return;
    const items = await buildItems(which);
    const ops = isFocus ? makeOps(["focus"], "focus") : makeOps(["roadmap"], "roadmap");
    const title = isFocus ? "1Prio · the one thing" : "Roadmap";
    isFocus ? (focusOpen = true) : (sesprioOpen = true);
    const guard = () => { isFocus ? (focusOpen = false) : (sesprioOpen = false); outlinerEsc = null; };
    if (typeof ctx.ui?.custom !== "function") {
      ctx.ui.notify(items.map(i => `${i.section[0].toUpperCase()} ${i.done ? "✓" : "○"} ${i.text}`).join("\n") || "(empty)", "info");
      guard(); return;
    }
    const overlayName = isFocus ? "1prio" : "roadmap";
    pi.events.emit("overlay:state", { open: true, name: overlayName });   // interrupt-hint: Esc belongs to the overlay
    try {
      await (ctx.ui as ExtensionContext["ui"]).custom<Item[]>(
        (tui, theme, _kb, done) => {
          // the global 1Prio view is tinted yellow (border + title) so it is never confused with the per-session roadmap
          const orangeTint = rgbColor(255, 0x8c, 0x00);
          const viewTheme = isFocus ? Object.assign(Object.create(theme), { fg: (c: ThemeColor, t: string) => (c === "border" || c === "accent") ? theme.style(t, { fg: orangeTint }) : theme.fg(c, t) }) : theme;
          const o = new Outliner(tui, viewTheme, items, title, ops, (r) => { guard(); done(r); }, !isFocus, isFocus ? "focus" : "roadmap",
          isFocus ? undefined : undefined,
          isFocus ? undefined : async (item, newText) => {
            if (item.section === "roadmap" && item.fields && secCfg) {   // roadmap composite: re-serialize from fields + verbatim, write the per-session roadmap file
              const line = serializeRoadmapItem(item);
              const roadItems = await readSec(secCfg.roadmap);
              const idx = roadItems.findIndex(r => r.id === item.id);
              if (idx >= 0) roadItems[idx].text = line;
              await writeSec(secCfg.roadmap, roadItems);
            } else {
              const f = item.field;
              if (f === "context") { const p = await readSesprioParts(); await writeSesprioParts(newText.trim(), p.sub, p.items); origins.context = "user"; pendingSug = pendingSug.filter(x => x.field !== "context"); }
              else if (f === "sub") { const p = await readSesprioParts(); await writeSesprioParts(p.context, newText.trim(), p.items); origins.sub = "user"; pendingSug = pendingSug.filter(x => x.field !== "sub"); }
              else if (f === "step") { await writeCurStep(newText.trim()); origins.step = "user"; stepHoldEmpty = false; lastDone = ""; }   // user typed a step → LLM edits resume
            }
            await refreshWidgets(ctx);
          },
          isFocus ? undefined : async (matched: Item, oldStep: { context: string; sub: string; step: string; origins: { context: Origin; sub: Origin; step: Origin } }, archiveOld?: boolean) => {
            if (!secCfg || !matched.fields) return;
            // promote (⌥f ⏎ and the → button): the roadmap row becomes the new current step (#active line; its Notes ride along under it).
            // The old current step: when an LLM suggested it done → `#archive SesPrio+` as [k]; otherwise it is queued as an OPEN roadmap row
            // right behind the pinned ones (and in front of the #omega rows). A pinned promoted row loses its pin (it is the current step now).
            const hadOld = !!(oldStep.step.trim() || oldStep.context.trim() || oldStep.sub.trim());
            const oldLine = serializeRoadmapItem({ id: "", text: "", done: false, section: "roadmap", field: "composite", fields: { context: oldStep.context, sub: oldStep.sub, step: oldStep.step } });
            const oldDone = hadOld && (archiveOld || pendingSug.some(x => x.field === "done"));   // archiveOld (⌘⏎): the old step is finished → `- [x]`; else a pending done-suggestion → `- [k]`
            const cur = sesTail();
            patchSes({ context: matched.fields.context.trim(), sub: matched.fields.sub.trim(), step: matched.fields.step.trim(), notes: matched.notes?.trim() ?? "", kids: matched.kids?.trim() ?? "",
              ...(oldDone ? { sessionItems: [...cur.sessionItems, `- [${archiveOld ? "x" : "k"}] ${oldLine}`] } : {}) });
            if (oldDone) pendingSug = pendingSug.filter(x => x.field !== "done");
            origins.context = "llm"; origins.sub = "llm"; origins.step = "user";   // you chose this STEP; its context / sub stay grey when they were never confirmed
            let roadItems = await readSec(secCfg.roadmap);
            const ser = serializeRoadmapItem(matched);
            const stripDate = (t: string) => t.replace(STAMP_RE, "").trim();
            const idx = roadItems.findIndex(r => stripDate(r.text) === ser);
            if (idx >= 0) roadItems.splice(idx, 1);   // remove the promoted item
            if (hadOld && !oldDone) {
              const demoted: Item = { id: `demoted-${Date.now()}`, text: oldLine, done: false, section: "roadmap", date: nowStamp(), kids: cur.kids || undefined, notes: cur.notes || undefined, loose: oldStep.origins.context === "llm" || oldStep.origins.sub === "llm" || undefined };   // grey stays grey
              const open = roadItems.filter(i => !i.done && !i.suggested), rest = roadItems.filter(i => i.done || i.suggested);
              roadItems = [...insertOpen(open, demoted, 0, i => !!i.pin, i => isOmegaRow(i.text) || isOmegaRow(i.notes ?? "")), ...rest];
            }
            stepHoldEmpty = false; lastDone = "";   // user staked a step (promote) → LLM edits resume
            await writeSec(secCfg.roadmap, roadItems);
            await refreshWidgets(ctx);
          },
          // ⌫/⌥⏎ on the current step (roadmap view only): delete → the slot empties; done → the step is
          // recorded [x] in the sesprio checklist, then the slot empties. Never auto-refilled by the LLM
          // afterwards (stepHoldEmpty) until the user types/promotes a new step.
          isFocus ? undefined : async (kind: "trash" | "done") => {
            if (!secCfg) return;
            markUndo(secCfg.roadmap.file);
            if (kind === "done") {
              const step = await readCurStep();
              if (step) {
                const p = await readSesprioParts();
                p.items.push({ id: `c${Date.now()}`, text: step, done: true, section: "session" as Section });
                await writeSesprioParts(p.context, p.sub, p.items);
              }
            }
            await writeCurStep("");
            origins.step = "user"; stepHoldEmpty = true;
            await refreshWidgets(ctx);
          });
          // expose ESC interception to the raw-input hook: while this overlay is open, ESC closes the
          // roadmap menu itself — never cancelling an LLM question dialog that may sit on top. Only in
          // browse mode (not editing/add, not searching): otherwise ESC keeps its in-menu meaning.
          const files = () => isFocus ? [PRIO_FILE] : [secCfg!.roadmap.file];
          o.undoHooks = {
            snap: () => Promise.all(files().map(f => readFile(f, "utf8").catch(() => ""))),
            write: async (snap) => { const fs = files(); await Promise.all(fs.map((f, i) => writeFile(f, snap[i], "utf8"))); if (isFocus) writeMirror(await readChecklist(PRIO_FILE, "focus")); pi.events.emit("stash:persist", {}); await refreshWidgets(ctx); },   // the snapshot holds an older `# stash` block: the stash re-writes its live stack
            reload: () => buildItems(isFocus ? "focus" : "sesprio"),
          };
          if (isFocus) {
            void readFocusLine().then(t => { o.shownText = t; tui.requestRender(); });
            o.onShow = (t) => { void (async () => { await mkdir(CLAUDE_DIR, { recursive: true }); await writeFile(SHOWN_FILE, t, "utf8"); await refresh1Prio(liveCtx); })(); };
          }
          if (!isFocus) o.onSessionAigen = () => { origins.step = origins.step === "llm" ? "user" : "llm"; if (origins.step === "llm") { stepHoldEmpty = false; lastDone = ""; } void refreshWidgets(ctx); return origins.step; };
          if (isFocus) {
            o.mySess = sessionKey(myFullId);
            o.onOpenSess = (sess) => { void openSessionTab({ id: sess, sid8: sess, cwd: ctx.cwd }).then(r => { if (r === "missing") ctx.ui.notify(`session ${sess}: Terminal tab not found`, "warning"); }).catch(e => ctx.ui.notify(`could not open ${sess}: ${String(e).slice(0, 100)}`, "error")); };
          }
          o.onOpenFile = () => openRoadmapFile(liveCtx, isFocus ? PRIO_FILE : secCfg?.roadmap.file);
          o.onOpenFork = (id, here) => { void openFork(liveCtx, id, !!here); };
          if (!isFocus) { o.onPlanRefresh = (allowLLM) => planFromInput(liveCtx, allowLLM); o.onPlanAdd = addPlanItem; void o.refreshPlan(false); }   // opening the menu already previews the plan of a bulleted draft (no model call)
          o.onSend = (it) => {   // → : stash the row (context, sub: step + Notes) as a new draft on top of the stash; ⌥→ replaces the current step instead (Outliner.sendRow)
            const t = ((it.fields ? serializeRoadmapItem(it) : it.text) + (it.notes?.trim() ? `\nNotes: ${it.notes.trim()}` : "") + (it.kids?.trim() ? "\n" + it.kids : "")).replace(/\s+$/, "");   // no trailing blank row in the input box
            try { liveCtx.ui.pasteToEditor(t); } catch { pi.events.emit("stash:push", { text: t }); }   // → pastes straight into the input box (the stash is only the fallback)
          };
          if (isFocus) {   // legend: checkbox "this session is the 1Prio session" + link to it
            let checked = false, label = "…";
            const sync = async () => { const id = await readTrackedId(); checked = id !== "none" && isSelf(id); label = await prioLabel(); tui.requestRender(); };
            void sync();
            o.prioBar = { checked: () => checked, label: () => label,
              toggle: () => { void setPrioSession(!checked).then(sync); },
              open: () => { void openPrioSession(liveCtx); } };
          }
          outlinerEsc = { try: () => o.tryEscClose(), close: () => o.closeSaving() };
          if (opts?.editCurrent) o.beginEditCurrent();   // empty current (e.g. just declared done) → ⌥2 lands the cursor on the ready-to-type step
          if (opts?.highlight?.length) o.setHighlight(opts.highlight);   // close guard "Restore session": the rows it found open are marked
          if (opts?.startAdd) o.startAdd("add-after");   // ⌥N: open straight into add mode (new roadmap item, step field ready to type)
          return o;
        },
        { overlay: true, overlayOptions: { anchor: "bottom-left", width: 80 + SIDE_W + (isFocus ? SESS_W : 0), maxHeight: "60%", margin: { bottom: 3, left: 1 } } },   // the roadmap view is SIDE_W wider: its row buttons sit right of the box
      );
    } catch { guard(); } finally { pi.events.emit("overlay:state", { open: false, name: overlayName }); }
  }

  pi.on("session_start", async (e, ctx) => {
    liveCtx = ctx;
    myFullId = ctx.sessionManager?.getSessionId?.() || process.env.PI_SESSION_ID || ""; myCwd = ctx.cwd;
    const sid = sessionKey(myFullId);
    const dir = join(ctx.cwd, "roadmaps");
    const roadmapFile = companionPath(dir, sid);   setTrashFile(trashPathFor(roadmapFile));   // roadmap trash goes to trash_<sid>.txt, not into the companion file
    // per-session companion file companion_<sid>.md (a roadmap_<sid>.md from before the rename is renamed here)
    const legacySesprio = join(dir, `sesprio_${sid}.md`), legacyCurstep = join(dir, `curstep_${sid}.txt`);   // pre-unification files: migrated into the roadmap below
    prioFlagFile = join(dir, `prio_${sid}.txt`); parallelFile = join(dir, `parallel_${sid}.txt`);
    samePrio = (await readFile(prioFlagFile, "utf8").catch(() => "")).trim() === "same";
    { const plus = (await readTailOf(roadmapFile)).plus; pitems = parsePItems(plus.length ? plus.join("\n") : await readFile(parallelFile, "utf8").catch(() => "")); }   // roadmap section first; the legacy txt only while the section is empty (it is blanked once the roadmap holds the items)
    parallelOpen = false; doneOpen = false; oneStep = "";
    // Close guard "Restore session": PI_ROADMAP_HIGHLIGHT = json list of the titles still open → open the roadmap with those rows marked (once; /reload does not repeat it).
    const hlFile = process.env.PI_ROADMAP_HIGHLIGHT; delete process.env.PI_ROADMAP_HIGHLIGHT;
    if (hlFile) {
      try {
        const titles = JSON.parse(await readFile(hlFile, "utf8"));
        if (Array.isArray(titles) && titles.length) { const t = setTimeout(() => { void openOutliner(ctx, "sesprio", { highlight: titles.map(String) }); }, 1500); t.unref?.(); }
      } catch { /* missing or broken file: plain restore */ }
    }
    secCfg = {
      focus: FOCUS_CFG,
      session: { file: roadmapFile, fmt: "checklist", section: "session" },   // the session part lives in the roadmap markdown too
      roadmap: { file: roadmapFile, fmt: "checklist", section: "roadmap" },
    };
    try { await mkdir(dir, { recursive: true }); try { await readFile(roadmapFile, "utf8"); } catch { await writeFile(roadmapFile, "", "utf8"); } } catch { /* ignore */ }
    // /new and /clear: carry the roadmap rows, SesPrio+ and stash over from the previous session (written at its shutdown); the SesPrio line + done steps start empty.
    if (e.reason === "new") {
      const carry = join(HOME, ".pi", "agent", "carry", `theonething-${process.pid}.json`);
      try {
        const prev = JSON.parse(await readFile(carry, "utf8")) as Record<string, string | boolean>;
        await unlink(carry).catch(() => {});
        if (prev.prio === true) await setPrioSession(true);   // /new or /clear of the 1Prio session: the new session is the 1Prio session again
        for (const [from, to] of [[prev.roadmap as string, roadmapFile]]) {
          if (!from || from === to) continue;
          try { const txt = await readFile(from, "utf8"); if (txt && !(await readFile(to, "utf8"))) await writeFile(to, applySections(txt, { context: "", sub: "", step: "", sessionItems: [] }, true) ?? txt, "utf8"); } catch { /* source missing */ }
        }
      } catch { /* no carry file */ }
    }
    // One-time migration: sesprio_<sid>.md (line 1 context, line 2 sub, then done steps) + curstep_<sid>.txt → the roadmap's #active line + session archive.
    try {
      const t0 = readTail(await readFile(roadmapFile, "utf8"));
      const sl = (await readFile(legacySesprio, "utf8").catch(() => "")).split("\n"), stepL = ((await readFile(legacyCurstep, "utf8").catch(() => "")).split("\n")[0] ?? "").trim();
      const strip = (l: string | undefined) => (l ?? "").trim().replace(/^- \[[ xX]\]\s?/, "").trim();
      const items = sl.slice(2).map(l => l.trim()).filter(Boolean).map(l => /^- \[[ xX]\]/.test(l) ? l : `- [ ] ${l}`);
      const legacyHas = Boolean(strip(sl[0]) || strip(sl[1]) || stepL || items.length), mdHas = Boolean(t0.context || t0.sub || t0.step || t0.sessionItems.length);
      if (legacyHas && !mdHas) patchSes({ context: strip(sl[0]), sub: strip(sl[1]), step: stepL, sessionItems: items });
      if (!legacyHas || !mdHas) for (const f of [legacySesprio, legacyCurstep]) if (existsSync(f)) unlinkSync(f);   // migrated (or empty); stale files next to a filled roadmap stay for a look
    } catch { /* best-effort */ }
    // Pid-keyed pointer for an external hotkey tool (open the roadmap in the editor). Write the
    // full roadmap path keyed by this pi process's pid; the tool looks up the frontmost tty's
    // foreground pid. Best-effort (never blocks session_start on a pointer write).
    pidInfo = { roadmap: roadmapFile, sessionId: sid, fullSessionId: myFullId, cwd: ctx.cwd }; await writePidJson(true);
    // (per-session roadmaps: no shared-file migration — each session's companion file is independent.)
    // show-at-once when the session already has sesprio content (reloaded / resumed mid-work); a truly
    // fresh session starts hidden until its first input (or first settled fill).
    const [c0, s0, st0] = await Promise.all([readSesprioLine(), readSesprioSub(), readCurStep()]);
    sesprioShown = true;   // a new session shows an EMPTY SesPrio row at once; the field-LLM only fills it after you wrote something
    const hadContent = Boolean(c0 || s0 || st0);
    origins = { context: "llm", sub: "llm", step: "llm" };   // fresh per session: context / sub / step stay grey until you set or approve them
    stepHoldEmpty = false;   // fresh per session
    lastSesprio = { context: "", sub: "" };   // fresh per session
    pendingSug = []; dismissed.clear();   // fresh per session
    // Global ⌥⇧i hook at the raw-input layer (ctx.ui.onTerminalInput): fires BEFORE focus routing, so
    // ⌥⇧i moves the input-box lines into the roadmap even while some other editor/overlay has focus —
    // the registerShortcut path only receives keys when the default editor is focused. The captured
    // ctx's ui methods resolve the CURRENT editor dynamically at press time. Re-registered per
    // session_start (old hook unsubscribed first — no duplicates). Encodings: Kitty/modifyOtherKeys via
    // matchesKey("alt+shift+i"); Apple Terminal (Option-as-Meta) sends ⌥⇧i as legacy "\x1bI" — raw match
    // (matchesKey alone doesn't decode it). Plain ⌥n passes through untouched (its roadmap-menu add
    // role is deferred; the outliner overlay handles it directly).
    moveToRoadmapUnsub?.();
    const isMoveToRoadmap = (d: string) => matchesKey(d, "alt+shift+i") || d === "\x1bI";   // CSI-u/modifyOtherKeys + Apple Terminal legacy ESC I
    moveToRoadmapUnsub = ctx.ui?.onTerminalInput?.((data: string) => {
      if (!data.startsWith("\x1b[<") && !data.startsWith("\x1b[M") && !isUndoKey(data) && (decodeKittyPrintable(data) !== undefined || (data.length >= 1 && !data.startsWith("\x1b") && data >= " "))) lastTypedAt = Date.now();
      if (isRedoKey(data) && !outlinerEsc && secCfg && hasRedo(secCfg.roadmap.file)) { void globalRedo(liveCtx); return { consume: true }; }
      if (isUndoKey(data) && !outlinerEsc && ((globalThis as any).__piLastFileOp ?? 0) > lastTypedAt) { void globalUndo(liveCtx); return { consume: true }; }
      if (isMoveToRoadmap(data) && !outlinerEsc) {   // inside an open outliner ⌥⇧i (import) is left alone
        void addInputToRoadmap(ctx);
        return { consume: true };
      }
      return undefined;   // not ⌥⇧i → untouched, next handler/focused component sees it
    });
    // ESC raw-input hook: while an outliner overlay is open, ESC closes ONLY the roadmap menu — even
    // when an LLM question dialog sits on top (raw layer runs before focus routing, so the question
    // never receives the key, and its cancel-all stays armed for the next ESC once the menu is gone).
    // Busy states keep their in-menu meaning: editing/add → cancel edit, search → cancel search (try()
    // returns false, nothing consumed).
    escUnsub?.();
    escUnsub = ctx.ui?.onTerminalInput?.((data: string) => {
      // question box open: it owns the keyboard, so the registerShortcut keys (⌥2 roadmap, ⌥1 1Prio, ⌥n add) never fire — serve them here
      if (questionBoxOpen && !outlinerEsc) {
        if (matchesKey(data, "alt+2") || data === "\x1b2") { void openSesPrio(liveCtx); return { consume: true }; }
        if (matchesKey(data, "alt+1") || data === "\x1b1") { void open1Prio(liveCtx); return { consume: true }; }
        if (matchesKey(data, "alt+n") || data === "\x1bn") { void openOutliner(liveCtx, "sesprio", { startAdd: true }); return { consume: true }; }
      } else if (questionBoxOpen && sesprioOpen && (matchesKey(data, "alt+2") || data === "\x1b2") && outlinerEsc?.close) { outlinerEsc.close(); return { consume: true }; }
      if (outlinerEsc && matchesKey(data, "escape") && outlinerEsc.try()) return { consume: true };
      return undefined;
    });
    inlineEdit = null; try { inlineUnsub?.(); } catch { /* stale */ } inlineUnsub = null;   // fresh per session: no edit carried across /new, /resume, /reload
    userPrio = null;   // a closed 1Prio comes back in every new session
    try { if (typeof ctx.isIdle === "function" && !ctx.isIdle()) { pending = true; await signalPrio("1"); } } catch { /* stale */ }   // reloaded mid-turn: still working, re-announce it
    if (/~f\d+$/.test(myFullId)) { try { const t = readTail(readFileSync(roadmapFile, "utf8")), h = t.view?.hdr ?? t.forks.find(l => /^#\s*fork\s/i.test(l)); if (h) ctx.ui.notify(h.replace(/^#\s*/, "") + " — nothing is sent to the model until you press something here", "info"); } catch { /* best-effort */ } }
    await setSesPrioWidget(ctx);
    if (hadContent) {
      // reloaded/resumed session: content above was real — keep the step.
      if (lastSesprio.context === "") lastSesprio = { context: c0, sub: s0 };   // prime the write-diff cache so a later ctx/sub edit detects a change
    } else {
      await writeCurStep("");   // fresh session only: clear stale step so SesPrio + window title start clean
    }
    await refresh1Prio(ctx);
    startFileWatch();
  });

  // field re-check: reveal SesPrio on first input; re-check all three fields every settled turn. A BARE
  // ack word ("great", "k", … — the whole message) declares the current step done: it moves to archive
  // (recorded [x] in the sesprio checklist), the slot empties + holds, and [x] shows until a new step.
  pi.on("input", async (e: any, ctx: any) => {
    liveCtx = ctx;
    await normalizePrio();
    await normalizeFreewriteRoadmap(secCfg?.roadmap.file ?? "");   // freewritten prose in the roadmap file → proper items (text → verbatim)
    const one = extractOne(String(e?.text ?? ""));
    if (one) await pinOneThing(ctx, one);
    const raw = String(e?.text ?? "").trim().toLowerCase().replace(/[!?.,;:…]+$/g, "").trim();
    const cur = await readCurStep();
    if (raw && ACK_WORDS.has(raw) && cur) {
      await declareDone(ctx, cur);   // bare ack = "I consider it done" → moves to archive, [x] afterglow
    }
    if (!sesprioShown) {
      sesprioShown = true;
      await setSesPrioWidget(ctx);
    }
  });
  // declare the current step done (user action: click its []/[k] in the statusline, bare-ack message, or ✓ on the [k] suggestion):
  // record [x] in the sesprio checklist (moves to archive), empty the slot, hold it empty, show [x] afterglow.
  // next work suggestion: the first queued (open) roadmap item not yet dismissed — offered after a
  // done-declaration as the hidden ███ [✓] [✗] placeholder; ✗ advances to the following candidate.
  async function nextCandidate(): Promise<Suggestion | null> {
    if (!secCfg) return null;
    const live = await readSec(secCfg.roadmap);   // live items (open+done, no trash/dividers) — plain checklist rows (no fields)
    const cand = live.find(i => !i.done && !i.suggested && !dismissed.has(`next:${i.text}`));
    if (!cand) return null;
    const p = parseRoadmapLine(cand.text);   // "ctx, sub: step - \"verbatim\"" → fields
    return { field: "next", current: p.step, proposed: p.step, hidden: true, promote: { context: p.context, sub: p.sub, step: p.step, serialized: cand.text } };
  }

  // ---- in-situ statusline editing: a click on any phrase char lands the cursor there ----
  // The widget isn't focusable, so while an edit is active a raw-input hook (ctx.ui.onTerminalInput)
  // drives the buffer: typing/arrows/backspace edit; Esc/⏎ save + leave (autosave-on-leave, same as the
  // roadmap menu); SGR mouse reports pass through untouched so further clicks move the cursor, switch
  // field, or end the edit. Unknown escape sequences pass through to the prompt editor.
  const sugField = (x: Suggestion): number => x.field === "context" ? 0 : x.field === "sub" ? 1 : -1;
  async function startSugEdit(i: number, offset: number) {
    const ctx = resolveCtx(); if (!ctx) return;
    const sg = pendingSug[i]; if (!sg || sugField(sg) < 0) return;
    if (inlineEdit && !(inlineEdit.sug && inlineEdit.field === sugField(sg))) await endInlineEdit(true);
    if (inlineEdit) { inlineEdit.cur = Math.max(0, Math.min(offset, inlineEdit.buf.length)); await setSesPrioWidget(ctx); return; }   // already editing it: move the caret
    inlineEdit = { field: sugField(sg) as 0 | 1, buf: sg.proposed, orig: sg.proposed, cur: Math.max(0, Math.min(offset, sg.proposed.length)), sug: true };
    try { inlineUnsub?.(); } catch { /* stale */ }
    inlineUnsub = ctx.ui?.onTerminalInput?.(onInlineKey) ?? null;
    await setSesPrioWidget(ctx);
  }
  /** ⏎ in a suggestion edit: the (edited) proposal is accepted — written as YOUR (white) value. */
  async function acceptSugEdit() {
    const e = inlineEdit; if (!e?.sug) return;
    inlineEdit = null; try { inlineUnsub?.(); } catch { /* stale */ } inlineUnsub = null;
    const v = e.buf.trim(), sg = pendingSug.find(x => sugField(x) === e.field);
    if (sg && v) {
      const p = await readSesprioParts();
      if (sg.field === "context") { await writeSesprioParts(v, p.sub, p.items); origins.context = "user"; }
      else { await writeSesprioParts(p.context, v, p.items); origins.sub = "user"; }
      pendingSug = pendingSug.filter(x => x !== sg);
    }
    await refreshWidgets(liveCtx);
  }
  async function endInlineEdit(save: boolean, approve = false) {   // approve: ⏎ only — Esc / clicking away never turns a grey field white
    const e = inlineEdit; if (!e) return;
    inlineEdit = null;
    try { inlineUnsub?.(); } catch { /* ctx went stale — hook already gone */ }
    inlineUnsub = null;
    if (e.field === 4) {   // the 1Prio line: the new text replaces that row of 1Prio.md (an emptied buffer leaves it as it was)
      const v = e.buf.trim();
      if (save && v && v !== e.orig.trim()) {
        const rows = await readChecklist(PRIO_FILE, "focus"), at = rows.findIndex(r => !r.done && r.text === e.orig.trim());
        if (at >= 0) { rows[at] = { ...rows[at], text: v }; await writeSec(FOCUS_CFG, rows); }
        if (((await readFile(SHOWN_FILE, "utf8").catch(() => "")).split("\n")[0] ?? "").trim() === e.orig.trim()) await writeFile(SHOWN_FILE, v, "utf8");
      }
      await refreshWidgets(liveCtx); return;
    }
    if (e.field === 3) {   // a SesPrio+ item: the new text replaces it (pinned: your own line is never swept to the roadmap); an emptied buffer leaves the item as it was
      const v = e.buf.trim(), it = pitems.find(x => x.t === e.orig);
      if (save && it && v && v !== e.orig) { it.t = v; it.pinned = true; await saveSideFiles(); }
      await refreshWidgets(liveCtx); return;
    }
    if (e.sug) {   // leaving a suggestion edit (Esc, another click): what you wrote stays as the PROPOSAL, still waiting for ✓
      const v = e.buf.trim(), sg = pendingSug.find(x => sugField(x) === e.field);
      if (save && sg && v && v !== sg.proposed) sg.proposed = v;
      await refreshWidgets(liveCtx); return;
    }
    if (save) {
      const v = e.buf.trim();
      if (v !== e.orig.trim()) {
        const punctOnly = v.replace(/[\s,:]/g, "") === e.orig.replace(/[\s,:]/g, "");   // only , : or spaces added / removed (carving context, sub: step): ownership stays as it was
        const o = e.orig.trim(), pre = e.field === 2 && o && v.endsWith(o) ? v.slice(0, v.length - o.length) : "";
        if (e.field === 2 && /[,:]/.test(pre)) {   // typed "ctx, sub: " IN FRONT of the step: carve it into context / sub (yours, white); the step text keeps its own colour
          const body = pre.trim().replace(/:$/, "").trim(), at = body.indexOf(","), ctxT = (at < 0 ? body : body.slice(0, at)).trim(), subT = at < 0 ? "" : body.slice(at + 1).trim();
          const p = await readSesprioParts();
          await writeSesprioParts(ctxT || p.context, subT || p.sub, p.items);
          if (ctxT) origins.context = "user"; if (subT) origins.sub = "user";
          pendingSug = pendingSug.filter(x => x.field !== "context" && x.field !== "sub");
        } else if (e.field === 2) {
          await writeCurStep(v); if (!punctOnly) origins.step = "user";
          stepHoldEmpty = !v; if (v) lastDone = "";   // cleared step stays empty (hold); a typed one resumes normal llm edits
          pendingSug = pendingSug.filter(x => x.field !== "done");   // the step changed → its done suggestion is moot
        } else {
          const p = await readSesprioParts();
          if (e.field === 0) { await writeSesprioParts(v, p.sub, p.items); if (!punctOnly) origins.context = "user"; pendingSug = pendingSug.filter(x => x.field !== "context"); }
          else { await writeSesprioParts(p.context, v, p.items); if (!punctOnly) origins.sub = "user"; pendingSug = pendingSug.filter(x => x.field !== "sub"); }
        }
      } else if (v && approve) {   // ⏎ on an unchanged grey (llm) field = you approve it: it turns white
        const k = e.field === 0 ? "context" : e.field === 1 ? "sub" : "step";
        const carved = e.field === 2 && origins.step === "llm" ? carveApproval(v, (await readSesprioParts()).context) : null;
        if (carved) {   // grey step "ctx: rest": ⏎ approves only "ctx" (becomes the white context); the rest stays grey
          const p = await readSesprioParts();
          await writeSesprioParts(carved.context, p.sub, p.items); origins.context = "user";
          await writeCurStep(carved.step);
          pendingSug = pendingSug.filter(x => x.field !== "context");
        } else if (origins[k] === "llm") { origins[k] = "user"; pendingSug = pendingSug.filter(x => x.field !== k); }
      }
    }
    await refreshWidgets(liveCtx);
  }
  const onInlineKey = (data: string): { consume?: boolean } | undefined => {
    const e = inlineEdit; if (!e) return undefined;
    if (data.startsWith("\x1b[<") || data.startsWith("\x1b[M")) return undefined;   // mouse reports keep flowing
    const mk = (k: Parameters<typeof matchesKey>[1]) => matchesKey(data, k);
    const eat = () => { void (e.field === 4 ? refresh1Prio(liveCtx) : setSesPrioWidget(liveCtx)); return { consume: true }; };
    if (e.sug && (mk("return") || mk("enter"))) { void acceptSugEdit(); return { consume: true }; }
    if (mk("return") || mk("enter")) { void endInlineEdit(true, true); return { consume: true }; }
    if (mk("escape")) { void endInlineEdit(true); return { consume: true }; }
    if (mk("left") || mk("ctrl+b")) { e.cur = Math.max(0, e.cur - 1); return eat(); }
    if (mk("right") || mk("ctrl+f")) { e.cur = Math.min(e.buf.length, e.cur + 1); return eat(); }
    if (mk("home") || mk("ctrl+a")) { e.cur = 0; return eat(); }
    if (mk("end") || mk("ctrl+e")) { e.cur = e.buf.length; return eat(); }
    if (mk("backspace")) { if (e.cur > 0) { e.buf = e.buf.slice(0, e.cur - 1) + e.buf.slice(e.cur); e.cur--; } return eat(); }
    if (mk("delete") || mk("ctrl+d")) { e.buf = e.buf.slice(0, e.cur) + e.buf.slice(e.cur + 1); return eat(); }
    if (mk("alt+backspace") || mk("ctrl+w")) { const before = e.buf.slice(0, e.cur).replace(/\S+\s*$|\s+$/, ""); e.buf = before + e.buf.slice(e.cur); e.cur = before.length; return eat(); }
    if (mk("ctrl+u")) { e.buf = e.buf.slice(e.cur); e.cur = 0; return eat(); }
    if (mk("ctrl+k")) { e.buf = e.buf.slice(0, e.cur); return eat(); }   // kill to end of line
    if (e.field === 3 && mk("alt+\\")) { void swapPlusWithCurrent(); return { consume: true }; }   // ⌥\ = make current (as in the roadmap view)
    if (e.field <= 2 && mk("alt+g")) { const k = (["context", "sub", "step"] as const)[e.field as 0 | 1 | 2]; origins[k] = origins[k] === "llm" ? "user" : "llm"; return eat(); }   // ⌥g while editing a field: that field only flips grey ⇄ white
    if (mk("up") || mk("down")) { if (e.field === 3) void moveItemEdit(mk("up") ? -1 : 1); return { consume: true }; }   // SesPrio+ item: ↑↓ saves and carries the caret to the neighbouring item; elsewhere no prompt-history/scroll while editing the statusline
    const text = decodeKittyPrintable(data) ?? data.replace(/\x1b\[20[01]~/g, "").replace(/[\r\n]+/g, " ");   // kitty CSI-u char, or typed/pasted text
    if (text && !text.includes("\x1b") && text.charCodeAt(0) >= 32) { e.buf = e.buf.slice(0, e.cur) + text + e.buf.slice(e.cur); e.cur += text.length; return eat(); }
    return undefined;
  };
  async function startPrioEdit(offset: number) {   // click inside the 1Prio line: edit it in place, caret where you clicked
    const ctx = resolveCtx(); if (!ctx) return;
    const text = (await readFocusLine()).trim(); if (!text) { await openOutliner(ctx, "focus"); return; }
    const clamp = (n: number) => Math.max(0, Math.min(n, text.length));
    if (inlineEdit?.field === 4) { inlineEdit.cur = clamp(offset); await refresh1Prio(ctx); return; }
    if (inlineEdit) await endInlineEdit(true);
    inlineEdit = { field: 4, buf: text, orig: text, cur: clamp(offset) };
    try { inlineUnsub?.(); } catch { /* stale */ }
    inlineUnsub = ctx.ui?.onTerminalInput?.(onInlineKey) ?? null;
    await refresh1Prio(ctx);
  }
  async function startItemEdit(i: number, offset: number) {
    const ctx = resolveCtx(); const it = pitems[i]; if (!ctx || !it) return;
    const clamp = (n: number) => Math.max(0, Math.min(n, it.t.length));
    if (inlineEdit?.field === 3 && inlineEdit.orig === it.t) { inlineEdit.cur = clamp(offset); await setSesPrioWidget(ctx); return; }
    if (inlineEdit) await endInlineEdit(true);
    const j = pitems.indexOf(it); if (j < 0) return;
    inlineEdit = { field: 3, item: j, buf: it.t, orig: it.t, cur: clamp(offset) };
    try { inlineUnsub?.(); } catch { /* stale */ }
    inlineUnsub = ctx.ui?.onTerminalInput?.(onInlineKey) ?? null;
    await setSesPrioWidget(ctx);
  }
  /** ⌥\ on a SesPrio+ item being edited (same key as the roadmap view's "make current"): the item becomes the current step and the old step takes its place in SesPrio+. */
  async function swapPlusWithCurrent() {
    const e = inlineEdit; if (e?.field !== 3) return;
    const picked = e.buf.trim() || e.orig;
    await endInlineEdit(true);
    const j = pitems.findIndex(x => x.t === picked);
    if (j < 0) return;
    const old = (await readCurStep()).trim();
    if (old) pitems[j] = { t: old.slice(0, 120), st: " ", pinned: true }; else pitems.splice(j, 1);
    await writeCurStep(picked); origins.step = "user"; stepHoldEmpty = false; lastDone = "";
    pendingSug = pendingSug.filter(x => x.field !== "done");
    await saveSideFiles(); await refreshWidgets(liveCtx);
  }
  async function moveItemEdit(dir: 1 | -1) {
    const e = inlineEdit; if (e?.field !== 3) return;
    let j = pitems.findIndex(x => x.t === e.orig) + dir;
    while (pitems[j] && pitems[j].st === "x") j += dir;
    if (pitems[j]) await startItemEdit(j, e.cur);
  }
  async function startInlineEdit(field: 0 | 1 | 2, offset: number) {
    const ctx = resolveCtx(); if (!ctx) return;
    const clamp = (n: number, len: number) => Math.max(0, Math.min(n, len));
    if (inlineEdit && inlineEdit.field === field) { inlineEdit.cur = clamp(offset, inlineEdit.buf.length); await setSesPrioWidget(ctx); return; }   // same field: just move the cursor
    if (inlineEdit) await endInlineEdit(true);   // switching field saves the previous one first
    const text = field === 0 ? await readSesprioLine() : field === 1 ? await readSesprioSub() : await readCurStep();
    inlineEdit = { field, buf: text, orig: text, cur: clamp(offset, text.length) };
    try { inlineUnsub?.(); } catch { /* stale */ }
    inlineUnsub = ctx.ui?.onTerminalInput?.(onInlineKey) ?? null;
    await setSesPrioWidget(ctx);
  }

  async function declareDone(ctx?: any, step?: string) {
    ctx = resolveCtx(ctx);
    if (!ctx) return;
    const s = step ?? (await readCurStep());
    if (!s) return;
    const p = await readSesprioParts();
    p.items.push({ id: `c${Date.now()}`, text: s, done: true, section: "session" as Section });
    await writeSesprioParts(p.context, p.sub, p.items);
    await writeCurStep("");
    origins.step = "user"; stepHoldEmpty = true; lastDone = s;
    pendingSug = pendingSug.filter(x => x.field !== "done");   // its done suggestion is now applied
    const cand = await nextCandidate();
    pendingSug = cand ? [cand] : [];   // single slot: the next-work candidate replaces everything else
    ctx.ui?.notify?.(`[x] ${s}`, "info");
    await refreshWidgets(ctx);
  }

  /** Click on the statusline's `[x] step`: the last done declaration is reversed — the step returns to the slot, its archive row goes. */
  async function undeclareDone(ctx?: any) {
    ctx = resolveCtx(ctx);
    if (!ctx || !lastDone) return;
    const s = lastDone;
    const p = await readSesprioParts();
    const at = p.items.map(i => i.done && i.text === s).lastIndexOf(true);
    if (at >= 0) { p.items.splice(at, 1); await writeSesprioParts(p.context, p.sub, p.items); }
    await writeCurStep(s);
    origins.step = "user"; stepHoldEmpty = false; lastDone = "";
    pendingSug = pendingSug.filter(x => x.field !== "next");   // the next-work candidate offered after the done is moot
    ctx.ui?.notify?.(`[ ] ${s}`, "info");
    await refreshWidgets(ctx);
  }

  // field re-check (start of work AND after responding): reads current values, asks the planner for
  // context/sub/step changes + the done-check, applies. At agent_start this UPDATES the statusline for
  // an llm-set step (what's about to be worked on) and runs the done-check for a user-set one; at
  // agent_settled it re-checks everything ("is it still done?").
  async function checkFields(ctx: any) {
    const cur = { context: await readSesprioLine(), sub: await readSesprioSub(), step: await readCurStep() };
    if (!cur.context && !cur.sub && !cur.step && latestUserText(ctx).trim().length < 15) return;   // "test" / "hi" tells nothing: stay empty until there is a real ask
    const prop = await genFields(ctx, latestUserText(ctx), cur);
    if (prop) await applyFields(ctx, prop, cur);
  }
  pi.on("agent_settled", async (_e, ctx) => {
    liveCtx = ctx;
    pending = false; await signalPrio("done"); await refresh1Prio(ctx);
    await checkFields(ctx);
    await sweepPlus(); await refreshWidgets(ctx);
  });

  pi.on("agent_start", async (_e, ctx) => { liveCtx = ctx; pending = true; await signalPrio("1"); await refresh1Prio(ctx); void checkFields(ctx); });
  pi.on("session_shutdown", async (e) => {
    if (e.reason === "new" && secCfg) {
      try {
        await mkdir(join(HOME, ".pi", "agent", "carry"), { recursive: true });
        await writeFile(join(HOME, ".pi", "agent", "carry", `theonething-${process.pid}.json`), JSON.stringify({ roadmap: secCfg.roadmap.file, prio: isSelf(await readTrackedId()) }), "utf8");   // prio: the new session reclaims 1Prio
      } catch { /* best-effort */ }
    }
    if (e.reason === "quit") await setPrioBackground("restore");
    if (e.reason === "quit") await signalPrio("0");   // leaving for good: no stale #pending / orange
    liveCtx = undefined;
    if (doneTimer) { clearTimeout(doneTimer); doneTimer = undefined; }
    stopWatch(); try { void unlink(join(ROADMAP_PID_DIR, `${process.pid}.json`)).catch(() => {}); } catch { /* ignore */ }
    inlineEdit = null; try { inlineUnsub?.(); } catch { /* stale */ } inlineUnsub = null;   // never leave a key-eating hook behind
  });

  // Agent writes to the roadmap markdown (write/bash) that change the #active line are LLM-origin → render grey.
  // genFields sets origins directly for its own auto-applies; this catches external tool writes.
  // For `write`, parse the content and flip only the fields that actually changed (diff against the current
  // values). `bash` is best-effort (flip all three — can't parse the command).
  pi.on("tool_call", async (event: any, ctx: any) => {
    liveCtx = ctx;
    const name: string = event?.toolName;
    const input: any = event?.input ?? {};
    const roadFile = secCfg?.roadmap.file;
    const base = roadFile?.split("/").pop() || "";
    const targets = !!roadFile && (((name === "write" || name === "edit") && input.path && resolvePath(String(input.path)) === resolvePath(roadFile)) || (name === "bash" && String(input.command || "").includes(base)));
    let changed = false;
    if (targets && secCfg && event?.toolCallId) {   // snapshot the open rows: rows that appear by the time the tool ends were written by the agent → #llm (grey)
      try { agentRowSnap.set(String(event.toolCallId), new Set((await readSec(secCfg.roadmap)).filter(i => !i.done && !i.suggested).map(i => i.text))); } catch { /* unreadable: no tagging */ }
    }
    if (targets && name !== "edit") {
      const flipStep = () => { origins.step = "llm"; stepHoldEmpty = false; lastDone = ""; changed = true; };   // external write = a step exists now → empty-hold lifted
      if (name === "write" && typeof input.content === "string") {
        const n = readTail(input.content), cur = sesTail();
        if (n.context !== cur.context) { origins.context = "llm"; changed = true; }
        if (n.sub !== cur.sub) { origins.sub = "llm"; changed = true; }
        if (n.step !== cur.step) flipStep();
      } else { origins.context = "llm"; origins.sub = "llm"; flipStep(); }
    }
    if (changed) await refreshWidgets(ctx);
  });

  // the agent's tool call that touched the roadmap file has finished: every open row that was not there before is the agent's
  // → tag it `#loose #llm` (context, sub and step grey) so you can tell its rows from yours. Your later edit of the step drops #llm.
  pi.on("tool_execution_end", async (event: any, ctx: any) => {
    const key = String(event?.toolCallId ?? ""), snap = agentRowSnap.get(key);
    if (!snap || !secCfg) return;
    agentRowSnap.delete(key);
    if (event?.isError) return;
    liveCtx = ctx;
    const items = await readSec(secCfg.roadmap);
    let n = 0;
    for (const i of items) if (!i.done && !i.suggested && !snap.has(i.text) && !i.llm) { i.llm = true; i.loose = true; n++; }
    if (!n) return;
    await writeSec(secCfg.roadmap, items);
    await refreshWidgets(ctx);
  });

  pi.registerCommand("theonething", {
    description: "The one thing (focus.txt). /theonething [set <text> | clear | show]",
    handler: async (args, ctx) => {
      const sub = args.trim().split(/\s+/)[0];
      if (!sub || sub === "show") { await openOutliner(ctx, "focus"); return; }
      if (sub === "set") {
        const text = args.trim().split(/\s+/).slice(1).join(" ").trim();
        if (!text) { ctx.ui.notify("usage: /theonething set <text>", "info"); return; }
        await syncPrioMd();
        const rows = await readChecklist(PRIO_FILE, "focus"), at = rows.findIndex(r => !r.done && !r.suggested);
        if (at < 0) rows.unshift({ id: `s${Date.now()}`, text, done: false, section: "focus" }); else rows[at] = { ...rows[at], text };
        await writeSec(FOCUS_CFG, rows);
        await refreshWidgets(ctx);
        ctx.ui.notify(text, "info"); return;
      }
      if (sub === "clear") {   // the current one thing goes to the archive (done), the next row becomes line 1
        await syncPrioMd();
        const rows = await readChecklist(PRIO_FILE, "focus"), at = rows.findIndex(r => !r.done && !r.suggested);
        if (at >= 0) rows[at] = { ...rows[at], done: true, pin: undefined };
        await writeSec(FOCUS_CFG, rows);
        const next = rows.find(r => !r.done && !r.suggested);
        await refreshWidgets(ctx);
        ctx.ui.notify(next ? `→ ${next.text}` : "cleared", "info"); return;
      }
      ctx.ui.notify("usage: /theonething [set <text> | clear | show]", "info");
    },
  });

  pi.registerCommand("forking", {
    description: "Pause this work as a fork (own SesPrio, SesPrio+, stash as a section of the same companion file; shared roadmap) and bind it to a roadmap row · hard = separate copy · empty = also empty this session",
    handler: async (args, ctx) => { liveCtx = ctx; await parkFork(ctx, String(args ?? "")); },
  });

  pi.registerCommand("sesprio", {
    description: "Session priority + roadmap. /sesprio opens the outliner overlay.",
    handler: async (_args, ctx) => { await openOutliner(ctx, "sesprio"); },
  });

  // Hotkeys: alt+2 opens/closes the SesPrio edit view; alt+1 opens 1Prio; alt+shift+i moves the input-box
  // lines into the roadmap (from any focus); alt+n on the roadmap overlay = add a new item.
  // alt+printable works in every terminal (ESC + char), no protocol needed, no collisions.
  // (alt+' removed 2026-10-09 on request — use /sesprio or alt+2.)
  // Extension shortcuts fire before app actions, so both win cleanly.
  // ⌥2: open the SesPrio outliner — when the current step has just been declared done (empty slot with
  // hold), the cursor goes straight to the empty current-step field so you can type the next step; the
  // queued next-work suggestions stay out of the active step. With a step set, it opens in browse mode.
  const openSesPrio = async (ctx: any) => {
    const editCurrent = stepHoldEmpty && (await readCurStep()) === "";
    await openOutliner(ctx, "sesprio", { editCurrent });
  };
  const open1Prio = async (ctx: any) => { await openOutliner(ctx, "focus"); };
  // ⌥n: move the whole input box into the roadmap. Lines of just dashes (1+) split segments → separate
  // steps, all sharing the current step's context + sub-context (inherited, grey frame). Clears the input.
  const addInputToRoadmap = async (ctx: any) => {
    if (!secCfg) { ctx.ui?.notify?.("(roadmap not ready)", "info"); return; }
    const qs = (globalThis as any).__piQuestionSource as { text(): string; clear(): void } | undefined;   // question box open: its input line / draft is the source
    const raw = (qs ? qs.text() : (ctx.ui?.getEditorText?.() ?? "")).trim();
    if (!raw) { ctx.ui?.notify?.("(empty input — nothing to add)", "info"); return; }
    // any line of dashes (1+ — a lone dash isn't used for anything else) = separator between steps.
    // blank lines are dropped (not recorded); remaining lines within a segment join with a space.
    const segs: string[] = [];
    let cur: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (/^-+$/.test(t)) { if (cur.length) { segs.push(cur.join(" ")); cur = []; } }   // 1+ dashes → split
      else if (t === "") { /* drop blank lines — not recorded */ }   // not recorded
      else cur.push(t);
    }
    if (cur.length) segs.push(cur.join(" "));
    const steps = segs.map(s => s.replace(/\s+/g, " ").trim()).filter(s => s);
    if (!steps.length) { ctx.ui?.notify?.("(no steps found)", "info"); return; }
    const parts = await readSesprioParts();   // inherit context + sub from the current step
    // append at the END of the open group (before archive/trash) within the divider structure. readSec
    // returns live items (open+done, no trash/dividers); writeSec re-wraps with TOP/BOTTOM + re-attaches trash.
    const live = await readSec(secCfg.roadmap);
    const newItems: Item[] = steps.map(s => ({ id: `n${Date.now()}-${Math.random().toString(36).slice(2,6)}`, text: serializeRoadmapItem({ id: "", text: "", done: false, section: "roadmap", field: "composite", fields: { context: parts.context, sub: parts.sub, step: s }, verbatim: s }), done: false, section: "roadmap", verbatim: s, date: nowStamp() }));
    const open = live.filter(i => !i.done);
    const done = live.filter(i => i.done);
    await writeSec(secCfg.roadmap, [...open, ...newItems, ...done]);
    if (qs) qs.clear(); else ctx.ui?.setEditorText?.("");   // moved → clear the input box
    ctx.ui?.notify?.(`→ roadmap +${newItems.length}`, "info");
  };
  // ⌘⌃N (ctrl+super+n): open the CURRENT session's roadmap file in the editor for full-text editing.
  // Derive the path from ctx.sessionManager at press time (NOT the module-level secCfg, which can hold a
  // stale session id after /new, /fork, or /resume if the module instance is reused). Kitty sends CSI-u
  // (\x1b[110;13u); matchesKey confirms. `open -t` (default text editor) or `open -a $PI_EDITOR_APP`.
  const openRoadmapInEditor = async (ctx: any) => {
    const sid = sessionKey((ctx.sessionManager?.getSessionId?.() || process.env.PI_SESSION_ID || "session").toString());
    const dir = join(ctx.cwd ?? process.cwd(), "roadmaps");
    const f = companionPath(dir, sid);
    try { await mkdir(dir, { recursive: true }); await readFile(f, "utf8").catch(() => writeFile(f, "", "utf8")); } catch { /* ensure the file + dir exist */ }
    ctx.ui?.notify?.(`→ ${f.split("/").pop()}`, "info");
    try {
      const cp = spawn("open", process.env.PI_EDITOR_APP ? ["-a", process.env.PI_EDITOR_APP, f] : ["-t", f], { detached: true, stdio: "ignore" });
      cp.on("error", (e: Error) => ctx.ui?.notify?.(`Editor open failed: ${e.message}`, "warning"));
      cp.unref();
    } catch (e) { ctx.ui?.notify?.(`Editor open failed: ${e instanceof Error ? e.message : String(e)}`, "warning"); }
  };
  pi.registerShortcut(Key.alt("2"), { description: "Open SesPrio edit view", handler: openSesPrio });
  pi.registerShortcut(Key.alt("n"), { description: "New roadmap item — opens the outliner straight into add mode", handler: async (ctx: any) => { liveCtx = ctx; await openOutliner(ctx, "sesprio", { startAdd: true }); } });
  pi.registerShortcut(Key.alt("1"), { description: "Open 1Prio (the one thing) edit view", handler: open1Prio });
  pi.registerShortcut(Key.altShift("i"), { description: "Move input-box lines into the roadmap (dash-lines split steps)", handler: addInputToRoadmap });
  pi.registerShortcut(Key.ctrlSuper("n"), { description: "Open the current session's roadmap file in the editor", handler: openRoadmapInEditor });

  // Which session's running state drives #pending / orange on 1Prio. Usually set with the checkbox in the 1Prio view.
  // prio_set: the model itself states the one thing + SesPrio+ items right after its first thinking of a turn (costs a few tokens, by design).
  pi.registerTool({
    name: "prio_set",
    label: "1Prio: set one thing / SesPrio+",
    description: "Update the session's priority display. Call it ONCE at the start of a turn, right after your first thinking and before other tools, when the one thing (1Prio line, declared 1Prio session only) or the parallel workstreams (SesPrio+ items) changed. one_thing: a single short line naming the one overriding thing. plus: the workstreams you are working on besides it, 2-4 words each, topmost first.",
    promptSnippet: "Set the 1Prio one-thing line and SesPrio+ items when they change.",
    exposure: "direct",
    parameters: Type.Object({
      one_thing: Type.Optional(Type.String({ description: "The one thing, one short line." })),
      plus: Type.Optional(Type.Array(Type.String(), { description: "SesPrio+ items, topmost first, 2-4 words each." })),
    }),
    async execute(_id: string, p: { one_thing?: string; plus?: string[] }) {
      const out: string[] = [];
      const one = p.one_thing ? shortLabel(p.one_thing, 5) : undefined;
      if (one) {   // the one thing always shows as this session's SesPrio step (grey = LLM-set); the 1Prio line only in the 1Prio session
        const r = applyOneThing(sesTail().step, one, pitems);
        if (r.changed) { await writeCurStep(r.step); origins.step = "llm"; stepHoldEmpty = false; lastDone = ""; pitems = r.plus; await saveSideFiles(); out.push(`SesPrio: ${one}`); }
      }
      if (one && isSelf(await readTrackedId())) {
        const from = (await readFocusLine()).trim();
        const llmLineFile = join(CLAUDE_DIR, "1prio-llm-line.txt");   // the text prio_set wrote last: only that line may be replaced again, never one you typed or picked
        if (from && from !== one) {
          if (mayReplaceOneThing(from, (await readFile(llmLineFile, "utf8").catch(() => "")).trim())) {
            for (const f of [PRIO_FILE, FOCUS_FILE, SHOWN_FILE]) { const t = await readFile(f, "utf8").catch(() => null); if (t !== null) await writeFile(f, swapLine(t, from, one), "utf8"); }
            await writeFile(llmLineFile, one, "utf8");
            out.push(`one thing: ${one}`);
          } else out.push("1Prio line kept: set by you, not replaced");
        }
      }
      if (p.plus?.length) {
        const before = pitems.length; pitems = plusToTop(pitems, p.plus.map(t => shortLabel(t)));
        if (pitems.length !== before) { await saveSideFiles(); out.push(`SesPrio+: ${p.plus.map(t => shortLabel(t)).join(" · ")}`); }
      }
      if (liveCtx) await refreshWidgets(liveCtx);
      return { content: [{ type: "text" as const, text: out.join("\n") || "unchanged" }], details: {} };
    },
  });

  // /1prio-session            → show current setting
  // /1prio-session here       → make THIS pi session the 1Prio session (same as the checkbox)
  // /1prio-session none       → no 1Prio session
  // /1prio-session <id>       → legacy: track a Claude session id (static #pending, no link)
  pi.registerCommand("1prio-session", {
    description: "Set the session whose running state drives #pending on 1Prio. /1prio-session [here | none | <id>]",
    handler: async (args, ctx) => {
      const a = args.trim();
      if (!a) { const sid = await readTrackedId(); ctx.ui.notify(sid === "none" ? "no 1Prio session" : `1Prio tracks session ${sid}${isSelf(sid) ? " (this one)" : ""}`, "info"); return; }
      if (a === "here" || a === "local") { await setPrioSession(true); ctx.ui.notify("this session is now the 1Prio session", "info"); return; }
      if (a === "none" || a === "off") { await setPrioSession(false); ctx.ui.notify("no 1Prio session", "info"); return; }
      await mkdir(CLAUDE_DIR, { recursive: true }); await writeFile(ACTIVE_SESSION_FILE, a, "utf8"); await unlink(PRIO_META_FILE).catch(() => {});
      ctx.ui.notify(`1Prio tracks session ${a} (reads ~/.claude/session-${a}.pending)`, "info");
      await refresh1Prio(ctx);
    },
  });
}
