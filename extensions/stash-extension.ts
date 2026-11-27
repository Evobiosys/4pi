// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Stash the input draft — set the current contents of the input box aside,
// type and send a different prompt, then bring the stashed draft back.
// Inspired by Claude Code's prompt stash.
//
// Key: Ctrl+S  (S = stash).
//   pi binds ctrl+s to toggleSort / models.save / thinking.save, but none
//   are reserved against extension overrides, so this shortcut wins (a
//   one-line conflict diagnostic is logged at startup). In pickers ctrl+s
//   keeps its built-in meaning — extension shortcuts fire only in the
//   main input box. If your terminal has XOFF flow control on (stty ixon),
//   ctrl+s freezes output before reaching pi: run `stty -ixon` (and add it
//   to your shell rc) to disable it.
//   To rebind, change STASH_KEY below, then /reload.
//
//   ctrl+s is STASH-ONLY (never unstashes):
//   press with text in the box  → push the draft onto the stack, clear the box
//   press with an empty box     → notice only; opens the menu is opt+s' job
//   (The old empty-box pop/picker behavior lives on: menu = opt+s,
//   opt+a/ctrl+r = unstash & add; no auto-restore on send.)
//
//   opt+s (alt+s) → open a keyboard-navigable picker (most recent pre-selected; ↑/↓
//     to move, Enter to unstash (& replace),
//     opt+a or ctrl+r (or opt+r) unstash & add, Esc to cancel,
//     typing letters appends to the selected draft (⌫ removes the last char; ⇧←/⇧→ scroll a long draft, ━█ bar),
//     opt+s saves the selected draft to the roadmap, opt+p (or the 📌 at the row's end) pins it: a pinned draft stays on top, new stashes go under it,
//     opt+⌫ deletes the selected entry — picker stays open, closes when empty.
//     Deleted entries stay in the stash JSON as `[x] <draft> @time` (greppable trace,
//     restorable by hand); they never reappear in the picker or counts — soft delete only.
//     /stash list shows them as a count (`N dropped [x]`).
//   send a prompt while stashed → stash stays put (no auto-restore on
//     send); unstash only on request: ctrl+r / opt+a (add), opt+s menu, /stash pop.
//
// opt+s (alt+s) = open the stash menu directly — no 2+ requirement, EMPTY_STASH_MSG notice
//     when empty. (the shift+ctrl+s / opt+shift+s aliases were REMOVED — opt+s is
//     the only menu key. Both shift variants are unmatchable in Apple Terminal anyway:
//     ctrl+shift+s arrives bitwise-identical to ctrl+s (0x13); opt+shift+s sends \x1bS.)
//
// Click: the `› stashed` indicator above the input box is clickable and
//   opens the same picker (any stash count ≥ 1). Double-handling is fine:
//   the picker is a custom overlay (ui.custom) with its own key handling, so
//   keyboard nav + opt+s to save work everywhere.
//   everywhere the custom mouse overlay didn't.
//
// Unstash-via-picker swap: selecting a draft moves it into the input box;
//   whatever was in the box is itself stashed (pushed) unless the box was
//   empty. Picks any entry, not just the LIFO top.
// opt+a / ctrl+r “unstash & add”: the draft is APPENDED to the box (after a newline
//   when the
//   box isn't empty); the box content is NOT re-stashed. In the picker it acts on the
//   SELECTED row; in the main input box it needs no picker and always acts on the
//   NEWEST stash — press repeatedly to add them one by one (LIFO, one per press).
//   opt+⏎ stays pi's built-in "queue follow-up message". (ctrl+plus is not usable:
//   the editor's ctrl+] jumpForward claims the byte before extension dispatch —
//   see the STASH_ADD_KEYS note.)
//
// /stash list      show the stack, newest first
// /stash pop       restore the newest stash (refuses if the box isn't empty)
// /stash drop      discard the newest stash without restoring
// /stash clear     discard every stashed draft
//
// Indicator: while the stack is non-empty, a one-line widget above the
// input box shows `› stashed` at the right edge:
//
//                                                                     › stashed
//   ────────────────────────────────────────────────────────────────────────────
//   ❯
//   ────────────────────────────────────────────────────────────────────────────
//
//   The widget is registered only while a stash exists, so there is no
//   blank line above the editor when the stash is empty.
//
// After a model change the NEWEST stash is unstashed (appended) into the input box; the rest stay stashed. Not after /reload, resume, or the launch model of a fresh (handover) session.
// Per-session, and stashes SURVIVE a /reload, resume and relaunch: every stack change rewrites the `stash (below)`
// section of the session's roadmap markdown (<cwd>/roadmaps/companion_<id>.md, just above BOTTOM, below the SesPrio+
// section; one `- [ ] draft` bullet per draft, continuation lines indented two spaces) and the next start reads it back.
// This stash extension owns that section alone (read-modify-write, see roadmap_blocks.ts); the focus extension re-appends it
// verbatim on every roadmap write. The old <sessionDir>/stash-<id>.json is read once as migration, then removed.
// A new session starts fresh (only /new carries the stack over). Zero model tokens — TUI only.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth, truncateToWidth, sliceByColumn, matchesKey, parseKey, decodeKittyPrintable, type Component, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { readFileSync, writeFileSync, unlinkSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { spawn } from "node:child_process";
import { applySections, addRows, readTail, stashToLines, linesToStash, companionPath, markUndo, appendTrash, trashPathFor } from "./roadmap_blocks.ts";
import { moveKeyDir } from "./move_keys.ts";
import { newestOwnIndex, SwitchGate } from "./stash_switch.ts";

const STASH_KEY = "ctrl+s";
// opt+a OR ctrl+r = unstash & add ( "a" = add; "r" needs no shift). alt+a is the
// terminal-proof path (legacy ESC-prefix always matches — ctrl+r works on the
// same legacy bytes: "r" is a letter, so its ctrl byte (0x12) parses as ctrl+r).
// Disable pi's own ctrl+r binding in keybindings.json ("app.session.rename": []).
// ctrl-letters have no editor-internal consumption trap (checked:
// no tui.editor.* defaults on ctrl+r) and no keyId-grammar problem (unlike
// ctrl+plus / ctrl+slash, whose "+"/"/" either parse to ctrl+o/ctrl+] or can't
// be registered at all). (ctrl+= and ctrl+/ are not usable either.)
const STASH_ADD_KEYS = ["alt+a", "ctrl+r", "alt+r"] as const;
// opt+s (alt+s) = open the stash menu directly (the ONLY menu key — shift-combos removed
// (see header note); both are unmatchable in Apple Terminal: ctrl+shift+s
// arrives as the byte 0x13, BITWISE IDENTICAL to ctrl+s, and option-as-meta sends \x1bS
// (ESC + capital S) for opt+shift+s, which no keyId matches).
const STASH_MENU_KEYS = ["alt+s"] as const;
const WIDGET_KEY = "stash-indicator";
// opt+⌫ soft-delete marker: deleted drafts are persisted with this prefix in the
// stash JSON (one flattened line `<draft> @<stamp>`), never restored into
// the stack or shown in the picker.
const DELETED_MARK = "[x] ";
// /handover suggestion marker: a live draft an LLM thinks is already done. Stays in the stack
// (picker shows it), stripped again when the draft goes back into the input box.
const SUGGESTED_MARK = "[k] ";
// `#pin ` (after a possible [k]): a pinned draft stays on top of the stack. New drafts are stacked UNDER the pinned ones, so an unstash
// (stack top) takes the pinned draft first. Stored as `- [ ] #pin draft` in the companion file; stripped when the draft goes to the input box.
const PIN_TAG = "#pin ";
const noK = (s: string) => s.startsWith(SUGGESTED_MARK) ? s.slice(SUGGESTED_MARK.length) : s;
const isPinned = (s: string) => noK(s).startsWith(PIN_TAG);
const unmark = (s: string) => { const t = noK(s); return t.startsWith(PIN_TAG) ? t.slice(PIN_TAG.length) : t; };
/** Text for the input box: trailing blank rows dropped, so the box never opens with an empty extra row ("↓ 1"). */
const forBox = (s: string) => unmark(s).replace(/\s+$/, "");
const trailingPinned = () => { let n = 0; while (n < stack.length && isPinned(stack[stack.length - 1 - n])) n++; return n; };
/** Stack a new draft: on top, but under the pinned ones. */
/** Undo snapshot of the companion file before a stash/archive mutation (⌃⇧- outside the roadmap view restores it). */
function markUndo0(): void { persistStackNow(); const f = roadmapFile(); if (f) markUndo(f); }
function persistStackNow(): void { if (persistTimer) { clearTimeout(persistTimer); persistTimer = undefined; } persistStack(); }
function pushDraft(text: string): void { stack.splice(stack.length - trailingPinned(), 0, text); }
/** Pin / unpin the draft at stack index `idx`. Pinning moves it to the very top; unpinning puts it on top of the unpinned drafts.
 *  Returns its new picker row (0 = top). */
function togglePinAt(idx: number): number {
  const s = stack[idx]; if (s === undefined) return 0;
  stack.splice(idx, 1);
  const k = s.startsWith(SUGGESTED_MARK) ? SUGGESTED_MARK : "", body = s.slice(k.length);
  let row: number;
  if (body.startsWith(PIN_TAG)) { const keep = trailingPinned(); stack.splice(stack.length - keep, 0, k + body.slice(PIN_TAG.length)); row = keep; }
  else { stack.push(k + PIN_TAG + body); row = 0; }
  syncWidget();
  return row;
}
// picker hint line 2 — its trailing "Esc" is mouse-clickable (StashPicker.handleMouse)
const HINT_LINE_2 = "type=append • ⌥s save2road • ⌥p pin • ⌥⌫ del • ^n new";
const PIN_BTN = " 📌";   // right end of every draft row: pin it to the top of the stack (yellow = pinned)
const FILE_BTN = " ↗ file ⌘⌃N ";   // right end of hint line 2: opens the session markdown (where the stash lives) in the editor
const CLOSE_BTN = " ✕ close · Esc ";   // top-right corner of the picker: covers the spot of the `› stashed` indicator it hides (same width, click anywhere on it)

type NotifyType = "info" | "warning" | "error";

interface EditorUI {
  getEditorText(): string;
  setEditorText(text: string): void;
  notify(message: string, type?: NotifyType): void;
  select(title: string, options: string[], opts?: { signal?: AbortSignal; timeout?: number }): Promise<string | undefined>;
  custom<T = undefined>(factory: (tui: TUI, theme: any, keybindings: any, done: (result: T) => void) => Component & { dispose?(): void }, options?: { overlay?: boolean; overlayOptions?: any }): Promise<T>;
  setWidget(
    key: string,
    content: ((tui: TUI, theme: any) => Component & { dispose?(): void }) | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void;
}

// ---- per-session, module-scoped state ----
const stack: string[] = [];
const dropped: string[] = [];   // `[x]`-marked traces of opt+⌫ deletions (persisted, never shown in picker)
let uiRef: EditorUI | undefined;
let overlayState: (open: boolean) => void = () => {};   // set in the factory: tells the interrupt hint a picker overlay owns Esc
let tuiRef: TUI | undefined;
let widgetActive = false;
let persistTimer: NodeJS.Timeout | undefined;
/** Typing into a draft changes the stack on every key: persist (a file write) once typing pauses; flushPersist() on close / shutdown. */
function schedulePersist(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => { persistTimer = undefined; persistStack(); }, 400);
  persistTimer.unref?.();
}
function flushPersist(): void { if (persistTimer) { clearTimeout(persistTimer); persistTimer = undefined; persistStack(); } }
let pickerOpen = false;
let freshStart = false;   // new/startup session that has not run a prompt yet: a model_select here comes from the launcher (handover --model), never fills the box
let pickerClose: (() => void) | null = null;   // set while the picker is open: the `› stashed` indicator toggles it (same spot opens and closes)

// session id/dir captured at start so persistence works even as the session
// is torn down at shutdown (sessionManager may be mid-teardown by then).
let curSessionId = "";
let curSessionDir = "";
let curCwd = "";

function firstNonBlankLine(text: string): string {
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t) return t;
  }
  return "";
}

function preview(text: string): string {
  const line = firstNonBlankLine(text);
  if (!line) return "(blank)";
  return line.length > 60 ? line.slice(0, 57) + "…" : line;
}

/** Derive session id + dir from a session file path (fallback when the
 *  dedicated getters come back empty). Filename is `<timestamp>_<uuid>.jsonl`,
 *  so the id is the UUID stem; the dir is the file's parent. */
function deriveFromFile(sessionFile: string | undefined): { id: string; dir: string } | undefined {
  if (!sessionFile) return undefined;
  const base = sessionFile.split("/").pop() ?? "";
  const stem = base.replace(/\.jsonl$/, "");
  const us = stem.indexOf("_");
  const id = us >= 0 ? stem.slice(us + 1) : "";
  const dir = sessionFile.slice(0, sessionFile.lastIndexOf("/"));
  if (!id || !dir) return undefined;
  return { id, dir };
}

/** Legacy per-session JSON (pre-unification); only read for migration. */
function legacyStashPath(): string | undefined {
  if (!curSessionId || !curSessionDir) return undefined;
  return `${curSessionDir}/stash-${curSessionId}.json`;
}

/** /new and /clear carry-over: the new session has a different id/dir, so hand the stack over via a
 *  pid-keyed file (one pi process = one TUI). Consumed on read. */
const carryPath = () => join(homedir(), ".pi", "agent", "carry", `stash-${process.pid}.json`);

/** Write the stack into this session's roadmap file (atomic). Empty stack → block removed; no file and nothing
 *  to store → nothing created. Also removes the legacy JSON once the block holds the data. */
function persistStack(): void {
  const f = roadmapFile();
  if (!f) return;
  try {
    const all = [...stack];   // deleted drafts (`[x]`) live in the trash file, not here
    const raw = existsSync(f) ? readFileSync(f, "utf8") : "";
    if (!raw && !all.length) return;
    const next = applySections(raw, { stash: stashToLines(all) }, true);
    if (next !== null && next !== raw) {
      mkdirSync(join(f, ".."), { recursive: true });
      const tmp = `${f}.tmp`;
      writeFileSync(tmp, next, "utf8");
      renameSync(tmp, f);
    }
    const old = legacyStashPath();
    if (old && existsSync(old)) unlinkSync(old);
  } catch { /* best-effort: stash is best-effort state */ }
}

/** Read the stack back from the roadmap's `# stash` block (legacy JSON as migration). Used on session_start. */
function restoreStack(): void {
  const f = roadmapFile();
  try {
    let items: string[] = [];
    if (f && existsSync(f)) items = linesToStash(readTail(readFileSync(f, "utf8")).stash);
    const old = legacyStashPath();
    if (!items.length && old && existsSync(old)) {
      const parsed = JSON.parse(readFileSync(old, "utf8"));
      if (Array.isArray(parsed)) items = parsed.filter((s): s is string => typeof s === "string");
    }
    stack.length = 0;
    dropped.length = 0;
    const traces = items.filter(s => s.startsWith(DELETED_MARK));
    for (const s of items) if (!s.startsWith(DELETED_MARK)) stack.push(s);
    if (traces.length && f) appendTrash(trashPathFor(f), "stash deleted (moved out of the companion file)", traces.map(t => `- ${t}`));   // `[x]` traces of older layouts
  } catch { /* ignore corrupt/missing */ }
}

function persistCarry(): void {
  if (stack.length === 0 && dropped.length === 0) return;
  try {
    mkdirSync(join(homedir(), ".pi", "agent", "carry"), { recursive: true });
    writeFileSync(carryPath(), JSON.stringify([...stack, ...dropped]), { mode: 0o600 });
  } catch { /* best-effort */ }
}

function restoreCarry(): void {
  const p = carryPath();
  try {
    if (!existsSync(p)) return;
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    unlinkSync(p);
    if (!Array.isArray(parsed)) return;
    for (const s of parsed) {
      if (typeof s !== "string") continue;
      if (s.startsWith(DELETED_MARK)) dropped.push(s); else stack.push(s);
    }
  } catch { /* ignore corrupt/missing */ }
}

/** Companion file path: <cwd>/roadmaps/companion_<sid8>.md — same formula as the focus extension
 *  (sid8 = first 8 chars of the session id). Used by saveToRoadmap (one-way stash→roadmap save). */
function roadmapFile(): string | undefined {
  if (!curSessionId || !curCwd) return undefined;
  const sid8 = sessionKey(curSessionId);
  return companionPath(join(curCwd, "roadmaps"), sid8);
}


// local-time "YYYY-MM-DD HH:MM:SS" — matches the focus extension's nowStamp so stash→roadmap
// items carry a time too (not just the date). LOCAL time keeps the "is it today" check honest.
function nowStamp(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Save a draft to the roadmap as a new open item: insert `- [ ] <text> @<stamp>` just below TOP
 *  (becomes the active item; the old active moves down — standard add semantics). the focus extension's
 *  normalize preserves checklist items verbatim, so the item survives reordering. */
function saveToRoadmap(draft: string): boolean {
  const f = roadmapFile();
  if (!f) return false;
  try {
    const raw = existsSync(f) ? readFileSync(f, "utf8") : "";
    mkdirSync(join(f, ".."), { recursive: true });
    writeFileSync(f, addRows(raw, [`- [ ] ${draft.replace(/\n/g, " ").trim()} @${nowStamp()}`]), "utf8");
    return true;
  } catch { return false; }
}

/** One-line indicator: `› stashed` right-aligned to the width. */
class StashIndicator implements Component {
  constructor(private count: () => number, private theme: any) {}
  invalidate(): void {}
  render(width: number): string[] {
    const n = this.count();
    if (n === 0) return [];
    const th = this.theme as any;
    const muted = (t: string): string => (th && typeof th.fg === "function" ? th.fg("muted", t) : t);
    const body = n > 1 ? `› stashed (${n})` : "› stashed";
    const bodyStyled = muted(body);
    const pad = Math.max(0, width - visibleWidth(bodyStyled));
    return [" ".repeat(pad) + bodyStyled];
  }
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    // click the indicator → open the picker (any stash count ≥ 1).
    // double-click guard: a stray single click shouldn't open if the terminal
    // reports clickCount; treat clickCount>=1 as intent (one click opens).
    if (event.type === "click" && event.button === "left") {
      if (pickerOpen && pickerClose) pickerClose(); else openPicker();
      return { handled: true, focus: true };
    }
    return undefined;
  }
}

/** Keyboard-navigable stash picker (ui.custom overlay). Newest first (row 0 = stack top).
 *  ↑/↓ move • typing appends to the selected draft • opt+s save to roadmap (removes from stash) • Enter unstash (swap with box) • Esc cancel.
 *  opt+⌫ deletes the selected entry (stays open; closes when the stack empties).
 *  ⌥a / ⌃r unstash & add (appends to box, no swap). */
class StashPicker implements Component {
  private tui: TUI;
  private theme: any;
  private done: (result: undefined) => void;
  private cursor = 0;   // 0 = newest = stack top
  private lastWidth = 64;   // width of the last render: the close button hugs the right edge
  private rowAt = new Map<number, number>();   // rendered line y -> picker row (order index), for mouse clicks
  private pasting = false;   // inside a bracketed paste that spans several input chunks
  private adding: string | null = null;   // ctrl+n: inline new-item text (null = not adding)
  private hOff = 0; private hFollow = true;   // horizontal scroll of the selected draft: follows the end (where typing goes) until ⇧←/⇧→ scrolls by hand
  constructor(tui: TUI, theme: any, done: (result: undefined) => void, startAdding = false) {
    if (startAdding) this.adding = "";
    this.tui = tui;
    this.theme = theme;
    this.done = done;
  }
  invalidate(): void {}
  render(width: number): string[] {
    const th = this.theme as any;
    const accent = (t: string): string => (th && typeof th.fg === "function" ? th.fg("accent", t) : t);
    const muted = (t: string): string => (th && typeof th.fg === "function" ? th.fg("muted", t) : t);
    const text = (t: string): string => (th && typeof th.fg === "function" ? th.fg("text", t) : t);
    const warn = (t: string): string => (th && typeof th.fg === "function" ? th.fg("warning", t) : t);   // yellow: the colour of pinned prompts / pinned roadmap rows
    const order = [...stack].reverse();   // newest first
    const inner = Math.max(2, width);
    this.lastWidth = width;
    const hint1 = "⏎ unstash (& replace) • ⌥a/⌃r/⌥r unstash & add";
    const btnW = visibleWidth(CLOSE_BTN);
    const head = truncateToWidth(hint1, Math.max(0, width - btnW - 1));
    const lines: string[] = [
      muted(head) + " ".repeat(Math.max(1, width - visibleWidth(head) - btnW)) + accent(CLOSE_BTN),
      muted(truncateToWidth(HINT_LINE_2, Math.max(0, width - visibleWidth(FILE_BTN) - 1))) + " ".repeat(Math.max(1, width - visibleWidth(HINT_LINE_2) - visibleWidth(FILE_BTN))) + accent(FILE_BTN),
    ];
    if (this.adding !== null) {
      lines.push(accent("+ ") + truncateToWidth(this.adding, Math.max(1, inner - 4), "…") + accent("▌") + muted("  ⏎ or Esc adds"));
    }
    // rows: the selected draft is shown in full on ONE line (newlines as ⏎), scrolled to its end where typing goes, with a ━█ bar
    // under it when it overflows; the others show their first line. Too many drafts for the box → "N more above / below".
    const bw = visibleWidth(PIN_BTN);
    const rowsOf: string[][] = order.map((t, i) => {
      const pinned = isPinned(t), tone = pinned ? warn : text;
      const btn = pinned ? warn(PIN_BTN) : muted(PIN_BTN);
      const mark = i === this.cursor ? accent("→ ") : "  ";
      const shown = (t.startsWith(SUGGESTED_MARK) ? SUGGESTED_MARK : "") + unmark(t);
      if (i !== this.cursor) {
        const pv = truncateToWidth(firstNonBlankLine(shown) || "(blank)", inner - 2 - bw);
        return [`${mark}${tone(pv)}${" ".repeat(Math.max(0, inner - 2 - bw - visibleWidth(pv)))}${btn}`];
      }
      const avail = Math.max(1, inner - 2 - bw), full = shown.replace(/\n/g, " ⏎ ") + (this.adding === null ? "▌" : ""), total = visibleWidth(full);
      if (total <= avail) { this.hOff = 0; return [`${mark}${pinned ? warn(full) : accent(full)}${" ".repeat(Math.max(0, avail - total))}${btn}`]; }
      if (this.hFollow) this.hOff = total - avail;
      this.hOff = Math.max(0, Math.min(this.hOff, total - avail));
      const len = Math.max(1, Math.round(avail * avail / total)), pos = Math.min(avail - len, Math.round(this.hOff * (avail - len) / Math.max(1, total - avail)));
      const sliced = sliceByColumn(full, this.hOff, avail, true);
      return [`${mark}${pinned ? warn(sliced) : accent(sliced)}${" ".repeat(Math.max(0, avail - visibleWidth(sliced)))}${btn}`, "  " + muted("━".repeat(pos)) + accent("█".repeat(len)) + muted("━".repeat(avail - pos - len))];
    });
    const termRows = (this.tui as any).terminal?.rows ?? 0;
    const budget = termRows ? Math.floor(termRows * 0.4) - lines.length : 0;   // overlay maxHeight 40%
    let start = 0, end = order.length;
    if (budget > 3 && rowsOf.reduce((n, r) => n + r.length, 0) > budget) {
      const room = budget - 2;   // worst case: both indicators
      const per = rowsOf[this.cursor]?.length ?? 1;
      let lo = this.cursor, hi = this.cursor + 1, used = per;
      while (used < room && (lo > 0 || hi < order.length)) {
        if (hi < order.length && used + rowsOf[hi].length <= room) { used += rowsOf[hi].length; hi++; }
        else if (lo > 0 && used + rowsOf[lo - 1].length <= room) { lo--; used += rowsOf[lo].length; }
        else break;
      }
      start = lo; end = hi;
    }
    const ind = (n: number, w: string) => muted(truncateToWidth(` ${n} more ${w} `, inner));
    if (start > 0) lines.push(ind(start, "above"));
    this.rowAt = new Map();
    for (let i = start; i < end; i++) for (const ln of rowsOf[i]) { this.rowAt.set(lines.length, i); lines.push(ln); }
    if (end < order.length) lines.push(ind(order.length - end, "below"));
    if (!order.length && this.adding === null) lines.push(muted("  (stash empty — ^n new item • Esc close)"));
    return lines;
  }
  /** Apply `fn` to the selected draft (row `cursor`, newest first); persisted shortly after typing stops. */
  private editSelected(fn: (t: string) => string): void {
    if (this.cursor < 0 || this.cursor >= stack.length) return;
    const idx = stack.length - 1 - this.cursor, before = stack[idx], after = fn(before);
    if (after === before) return;
    stack[idx] = after; this.hFollow = true;
    schedulePersist(); tuiRef?.requestRender?.(); this.tui.requestRender();
  }
  handleInput(data: string): void {
    const mk = (k: string) => matchesKey(data, k as any);
    // inline new-item entry (ctrl+n): typed text goes onto the stash on Enter
    if (this.adding !== null) {
      // ⌘V = bracketed paste (may arrive split across chunks): append as one line, never treat its bytes as Enter/Esc
      if (this.pasting || data.includes("\x1b[200~")) {
        const start = data.indexOf("\x1b[200~"), from = this.pasting || start < 0 ? 0 : start + 6, end = data.indexOf("\x1b[201~", from);
        this.pasting = end < 0;
        const chunk = data.slice(from, end < 0 ? undefined : end).replace(/[\r\n]+/g, " ");
        if (chunk) this.adding += chunk;
        this.tui.requestRender();
        return;
      }
      if (mk("escape") || mk("ctrl+c") || mk("return") || mk("enter")) {   // Esc saves like Enter (never loses a typed line)
        const t = this.adding.trim();
        this.adding = null;
        if (t) { pushDraft(t); this.cursor = trailingPinned(); syncWidget(); }
        this.tui.requestRender();
        return;
      }
      if (mk("backspace")) { this.adding = this.adding.slice(0, -1); this.tui.requestRender(); return; }
      const printable = decodeKittyPrintable(data) ?? (data.charCodeAt(0) >= 32 && !data.startsWith("\x1b") ? data : undefined);
      if (printable !== undefined) { this.adding += printable.replace(/[\r\n]+/g, " "); this.tui.requestRender(); }
      return;
    }
    if (mk("ctrl+n")) { this.adding = ""; this.tui.requestRender(); return; }
    if (mk("escape") || mk("ctrl+c")) { persistStackNow(); this.done(undefined); return; }   // flush the debounced persist: a line typed just before Esc is saved
    if (mk("up")) { this.cursor = Math.max(0, this.cursor - 1); this.hFollow = true; this.tui.requestRender(); return; }
    if (mk("down")) { this.cursor = Math.min(stack.length - 1, this.cursor + 1); this.hFollow = true; this.tui.requestRender(); return; }
    if (mk("alt+p")) {   // pin / unpin the selected draft (a pinned draft stays on top; new stashes go under it)
      if (this.cursor >= 0 && this.cursor < stack.length) { this.cursor = togglePinAt(stack.length - 1 - this.cursor); this.hFollow = true; this.tui.requestRender(); }
      return;
    }
    const mv = moveKeyDir(data);   // ⌥⇧↑↓ / ⌘⇧↑↓: move the selected draft one row, within its pinned/unpinned group (persisted)
    if (mv) {
      if (this.cursor >= 0 && this.cursor < stack.length) {
        const i = stack.length - 1 - this.cursor, j = i - mv;   // picker row 0 = stack top; up = toward the top = higher stack index
        if (j >= 0 && j < stack.length && isPinned(stack[i]) === isPinned(stack[j])) { [stack[i], stack[j]] = [stack[j], stack[i]]; this.cursor += mv; this.hFollow = true; persistStackNow(); syncWidget(); }
      }
      this.tui.requestRender(); return;
    }
    if (mk("left")) { this.hFollow = false; this.hOff = Math.max(0, this.hOff - 4); this.tui.requestRender(); return; }   // ←/→: same 4-column scroll as the priority / roadmap views
    if (mk("right")) { this.hFollow = false; this.hOff += 4; this.tui.requestRender(); return; }
    if (mk("shift+left")) { this.hFollow = false; this.hOff = Math.max(0, this.hOff - 8); this.tui.requestRender(); return; }
    if (mk("shift+right")) { this.hFollow = false; this.hOff += 8; this.tui.requestRender(); return; }
    // opt+s = save the selected draft to the roadmap, remove it from the stash (plain letters are text for the draft)
    if (mk("alt+s")) {
      if (this.cursor < 0 || this.cursor >= stack.length) { this.done(undefined); return; }
      const idx = stack.length - 1 - this.cursor;   // row 0 = stack top
      markUndo0();
      const draft = stack.splice(idx, 1)[0];
      const ok = saveToRoadmap(unmark(draft));
      if (uiRef) uiRef.notify(ok ? `Saved to roadmap (${stack.length} left)` : "Save failed — no roadmap file", ok ? "info" : "warning");
      syncWidget();   // persist + indicator refresh
      this.done(undefined);
      return;
    }
    // opt+backspace = soft-delete the selected entry: removed from the picker AND the
    // restore path, but kept in the stash JSON as `[x] <draft> @<stamp>` (greppable trace,
    // recoverable by hand). Picker stays open so several entries can be pruned in one
    // pass; closes when the active stack empties.
    if (mk("alt+backspace")) {
      if (this.cursor < 0 || this.cursor >= stack.length) { this.done(undefined); return; }
      const idx = stack.length - 1 - this.cursor;   // row 0 = stack top
      markUndo0();
      const removed = stack.splice(idx, 1)[0];
      const f = roadmapFile();
      if (f) appendTrash(trashPathFor(f), "stash deleted", [`- [x] ${unmark(removed).replace(/\n+/g, " ").trim()}`]);
      if (uiRef) uiRef.notify(stack.length ? `Dropped stash (${stack.length} left, ⌃⇧- undoes)` : "Stash cleared (⌃⇧- undoes)", "info");
      syncWidget();   // persist + indicator refresh (widget unregisters when active stack empty)
      if (!stack.length) { this.done(undefined); return; }
      this.cursor = Math.min(this.cursor, stack.length - 1);
      this.tui.requestRender();
      return;
    }
    // Enter = unstash (swap with box)
    if (mk("return") || mk("enter")) {
      if (this.cursor < 0 || this.cursor >= stack.length) { this.done(undefined); return; }
      const idx = stack.length - 1 - this.cursor;
      this.done(undefined);
      unstashAt(idx);
      return;
    }
    // ⌥a or ⌃r = unstash & add (append to box, no swap). opt+⏎ is left to
    // pi's built-in "queue follow-up message" binding.
    if (mk("alt+a") || mk("ctrl+r") || mk("alt+r")) {
      if (this.cursor < 0 || this.cursor >= stack.length) { this.done(undefined); return; }
      const idx = stack.length - 1 - this.cursor;
      this.done(undefined);
      unstashAddAt(idx);
      return;
    }
    // letters / paste / ⌫ edit the selected draft at its end
    if (mk("backspace")) { this.editSelected(t => { const g = Array.from(t), min = t.startsWith(SUGGESTED_MARK) ? SUGGESTED_MARK.length : 0; return g.length <= min ? t : g.slice(0, -1).join(""); }); return; }
    const pasted = data.startsWith("\x1b[200~") ? data.replace(/^\x1b\[200~/, "").replace(/\x1b\[201~$/, "").replace(/\r\n?/g, "\n") : null;
    if (pasted !== null) { if (pasted) this.editSelected(t => t + pasted); return; }
    const printable = decodeKittyPrintable(data) ?? (data.charCodeAt(0) >= 32 && data.charCodeAt(0) !== 127 && !data.startsWith("\x1b") ? data : undefined);
    if (printable !== undefined) { this.editSelected(t => t + printable.replace(/[\r\n]+/g, " ")); return; }
    // Unhandled key: ignored (no keystroke logging).
  }

  /** Click the top-right close button → close the picker (mouse parity with the Esc key). */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "click" && event.button === "left" && event.y === 0 &&
        event.x >= this.lastWidth - visibleWidth(CLOSE_BTN)) {
      this.done(undefined);
      return { handled: true };
    }
    if (event.type === "click" && event.button === "left" && event.y === 1 && event.x >= this.lastWidth - visibleWidth(FILE_BTN)) {
      const f = roadmapFile();
      if (f) try { const cp = spawn("open", process.env.PI_EDITOR_APP ? ["-a", process.env.PI_EDITOR_APP, f] : ["-t", f], { detached: true, stdio: "ignore" }); cp.on("error", () => {}); cp.unref(); } catch { /* best-effort */ }
      return { handled: true };
    }
    if (event.type === "click" && event.button === "left") {   // a draft row: 📌 at the right end pins it, anywhere else selects it
      const row = this.rowAt.get(event.y);
      if (row !== undefined && row < stack.length) {
        if (event.x >= this.lastWidth - visibleWidth(PIN_BTN)) this.cursor = togglePinAt(stack.length - 1 - row);
        else this.cursor = row;
        this.hFollow = true; this.tui.requestRender();
        return { handled: true };
      }
    }
    return undefined;
  }
}

/** Open the stash picker overlay (newest first, most recent pre-selected). */
/** The picker sits ABOVE the input box (on the spot of the `› stashed` line), never over it: footer rows + the editor's box (text lines + 2 borders). */
function pickerBottomMargin(): number {
  const footer = Math.max(1, Number((globalThis as any).__piFooterRows ?? 1));
  let lines = 1; try { lines = Math.min(10, Math.max(1, (uiRef?.getEditorText() ?? "").split("\n").length)); } catch { /* stale */ }
  return footer + lines + 2;
}
let questionKeysUnsub: (() => void) | undefined;
let questionOpen = false;   // the question box owns the keyboard: a picker overlay opened over it would steal focus and leave the box stuck
async function openPicker(startAdding = false): Promise<void> {
  if (!uiRef || pickerOpen) return;
  pickerOpen = true;
  overlayState(true);
  try {
    await uiRef.custom(
      (tui: TUI, theme: any, _kb: any, done: (result: undefined) => void) => { pickerClose = () => done(undefined); return new StashPicker(tui, theme, done, startAdding); },
      { overlay: true, overlayOptions: { anchor: "bottom-right", width: 72, maxHeight: "40%", margin: { bottom: pickerBottomMargin(), right: 1 } } },
    );
  } finally {
    pickerOpen = false; pickerClose = null; flushPersist(); overlayState(false);
  }
}

/** Unstash the entry at stack index `idx`. Swaps with the current input:
 *  current input is stashed (unless empty), selected draft goes into the box.
 *  Removes the entry from the stack (not limited to the LIFO top). */
function unstashAt(idx: number): void {  if (!uiRef) return;
  if (idx < 0 || idx >= stack.length) return;
  const selected = stack.splice(idx, 1)[0];
  const qs = (globalThis as any).__piQuestionSource as { append(t: string): void } | undefined;   // question box open: the draft goes there
  if (questionOpen && qs) { qs.append(unmark(selected)); syncWidget(); return; }
  const current = uiRef.getEditorText();
  if (current.trim()) pushDraft(current); // stash what was in the box, unless empty
  uiRef.setEditorText(forBox(selected));
  uiRef.notify(stack.length ? `Unstashed draft (${stack.length} left)` : "Unstashed draft (stash empty)", "info");
  syncWidget();
}

/** Shared append path for unstash & add: appends `selected` to the box (newline-joined
 *  when the box isn't empty and has no trailing newline); box content is kept, NOT
 *  re-stashed. `left` = stack size after the removal, for the notify line. */
function appendDraftToInput(selected: string, left: number): void {
  if (!uiRef) return;
  const qs = (globalThis as any).__piQuestionSource as { append(t: string): void } | undefined;
  if (questionOpen && qs) { qs.append(unmark(selected)); syncWidget(); return; }
  const current = uiRef.getEditorText();
  const joiner = current.trim() && !current.endsWith("\n") ? "\n" : "";
  uiRef.setEditorText(current + joiner + forBox(selected));
  uiRef.notify(left ? `Added to input (${left} left)` : "Added to input (stash empty)", "info");
  syncWidget();
}

/** ⌥a/⌃r = unstash & add: append the selected draft to the box; entry leaves the stack. */
function unstashAddAt(idx: number): void {
  if (!uiRef) return;
  if (idx < 0 || idx >= stack.length) return;
  const selected = stack.splice(idx, 1)[0];
  appendDraftToInput(selected, stack.length);
}

/** Empty-stash guidance toast — one canonical string for every empty case. */
const EMPTY_STASH_MSG = "Nothing to stash — opt+r to unstash | opt+s opens the stash menu";

/** Register/unregister the widget so it only exists while a stash is held. */
function syncWidget(): void {
  if (!uiRef) return;
  const nonEmpty = stack.length > 0;
  if (nonEmpty && !widgetActive) {
    uiRef.setWidget(
      WIDGET_KEY,
      (tui: TUI, theme: any) => {
        tuiRef = tui;
        return new StashIndicator(() => stack.length, theme) as Component & { dispose?(): void };
      },
      { placement: "aboveEditor" },
    );
    widgetActive = true;
  } else if (!nonEmpty && widgetActive) {
    uiRef.setWidget(WIDGET_KEY, undefined);
    widgetActive = false;
  } else {
    tuiRef?.requestRender?.();
  }
  persistStack();   // persist every stack change to the per-session JSON file (survives /reload)
}

/** Stash-only (ctrl+s): push a non-empty draft onto the stack, clear the box —
 *  and nothing else. Never unstashes: unstash lives on the menu (opt+s → picker),
 *  opt+a / ctrl+r (add), /stash pop. */
function stashOnly(ui: EditorUI): void {
  const qs = (globalThis as any).__piQuestionSource as { text(): string; clear(): void } | undefined;   // question box open: its input line / draft is the source
  const text = qs ? qs.text() : ui.getEditorText();
  if (!text.trim()) {
    ui.notify(EMPTY_STASH_MSG, "info");
    return;
  }
  pushDraft(text);
  if (qs) qs.clear(); else ui.setEditorText("");
  // silent on stash: no notify (the `› stashed (N)` indicator already shows the count)
  syncWidget();
}

const sessionKey = (id: string): string => /^pi\d{6}/.test(id) ? id : (id || "session").split("-")[0].slice(0, 8);   // time ids (pi000000_1227[SS]) are their own key; legacy UUIDs keep the first 8 chars
export default function (pi: ExtensionAPI) {
  overlayState = (open) => pi.events.emit("overlay:state", { open, name: "stash" });
  // /handover (handover-extension.ts) reads the live stack and marks drafts it thinks are done.
  pi.events.on("question:state", (d) => { questionOpen = !!(d as { open?: boolean }).open; });
  pi.events.on("stash:list", (d) => { (d as { reply: (s: string[]) => void }).reply(stack.slice()); });
  // /merge (merge-extension.ts) hands over the merged session's drafts, already prefixed with their provenance id.
  pi.events.on("stash:import", (d) => {
    const items = (d as { items: string[]; reply?: (n: number) => void }).items.filter(t => typeof t === "string" && t.trim() && !stack.includes(t));
    stack.unshift(...items);   // under the current drafts: the newest stays on top
    if (items.length) { syncWidget(); persistStack(); }
    (d as { reply?: (n: number) => void }).reply?.(items.length);
  });
  pi.events.on("stash:push", (d) => { const t = String((d as { text?: string }).text ?? "").trim(); if (t) { markUndo0(); pushDraft(t); syncWidget(); } });   // roadmap / priority list → button: stashed on top
  pi.events.on("stash:flush", () => flushPersist());   // before a global undo reads the file
  pi.events.on("stash:reload", () => {   // the companion file was restored by a global undo (⌃⇧-): the stash follows the file; drafts that left it return to an empty input box
    const before = stack.slice();
    restoreStack(); syncWidget();
    const gone = before.filter(d => !stack.includes(d));
    try { if (gone.length && uiRef && !uiRef.getEditorText().trim()) uiRef.setEditorText(gone.map(unmark).join("\n\n")); } catch { /* stale ui */ }
  });
  pi.events.on("stash:take", () => { stack.length = 0; syncWidget(); persistStack(); });   // /park: the drafts leave with the fork
  pi.events.on("stash:persist", () => persistStack());   // the roadmap file was restored from an undo snapshot: put the live stack back
  pi.events.on("stash:mark-k", (d) => {
    let n = 0;
    for (const i of d as number[]) if (stack[i] !== undefined && !stack[i].startsWith(SUGGESTED_MARK)) { stack[i] = SUGGESTED_MARK + stack[i]; n++; }
    if (n) syncWidget();
  });
  /** Newest draft back into the input box; a predecessor's imported draft stays stashed but must not block the session's own drafts beneath it. */
  const unstashNewestOwn = (): void => {
    const i = newestOwnIndex(stack, unmark);
    if (i < 0) return;
    try { const [d] = stack.splice(i, 1); appendDraftToInput(d, stack.length); } catch { /* ignore */ }
  };
  const switchGate = new SwitchGate();
  pi.events.on("stash:switch-hold", () => switchGate.hold());
  pi.events.on("stash:switch-release", (d: unknown) => {
    // Never sends: the draft goes back into the box, the user presses Enter himself.
    const act = switchGate.release(!!(d as { send?: boolean } | undefined)?.send);
    if (!uiRef || pickerOpen || !stack.length) return;
    if (act === "unstash") unstashNewestOwn();
  });

  pi.on("session_start", async (e, ctx) => {
    if (ctx.mode !== "tui") return;
    // fresh per-session state (stashes don't survive a session switch)
    stack.length = 0;
    dropped.length = 0;
    widgetActive = false;
    tuiRef = undefined;
    pickerOpen = false;
    freshStart = e.reason === "startup" || e.reason === "new";
    curSessionId = "";
    curSessionDir = "";
    curCwd = "";
    uiRef = ctx.ui as unknown as EditorUI;
    try { uiRef.setWidget(WIDGET_KEY, undefined); } catch { /* clear any stale widget */ }
    // The question box owns the keyboard, so registerShortcut never fires there: a raw-input hook (runs before focus
    // routing) serves ctrl+s (stash) and opt+a / ctrl+r (unstash & add) while it is open.
    questionKeysUnsub?.();
    questionKeysUnsub = (ctx.ui as any).onTerminalInput?.((data: string) => {
      const qs = (globalThis as any).__piQuestionSource as { append(t: string): void } | undefined;
      if (!questionOpen || !qs) return undefined;
      if (matchesKey(data, STASH_KEY)) { stashOnly(ctx.ui as unknown as EditorUI); return { consume: true }; }
      if (STASH_MENU_KEYS.some((k) => matchesKey(data, k)) || data === "\x1bs") { if (!pickerOpen) void openPicker(); return { consume: true }; }   // ⌥s: stash menu over the question box
      if (STASH_ADD_KEYS.some((k) => matchesKey(data, k)) || data === "\x1ba" || data === "\x1br") {
        if (!stack.length) { (ctx.ui as any).notify(EMPTY_STASH_MSG, "info"); return { consume: true }; }
        const top = stack.pop()!;
        qs.append(unmark(top)); syncWidget();
        return { consume: true };
      }
      return undefined;
    });
    // capture session id/dir + cwd while the session is fully alive (used by persistStack/restoreStack
    // and saveToRoadmap's companion path: <cwd>/roadmaps/companion_<sid8>.md).
    try {
      curSessionId = ctx.sessionManager.getSessionId() ?? "";
      curSessionDir = ctx.sessionManager.getSessionDir() ?? "";
      if (!curSessionId || !curSessionDir) {
        const d = deriveFromFile(ctx.sessionManager.getSessionFile?.());
        if (d) { if (!curSessionId) curSessionId = d.id; if (!curSessionDir) curSessionDir = d.dir; }
      }
      curCwd = ctx.cwd;
    } catch { /* ignore */ }
    // Restore the stashed drafts of THIS session id (stash-<id>.json, rewritten on every stack change,
    // so it always holds the last state): after /reload, after /resume of a session that isn't open,
    // and after relaunching pi into an existing session (startup with -r/-c). A brand-new session
    // (startup/new/fork) has a fresh id → no file → nothing to restore. /new additionally receives the
    // old stack through the pid-keyed carry file. The file is consumed on read; syncWidget() below
    // immediately re-persists, so an untouched restored stash survives the NEXT resume too.
    if (e.reason === "new") { restoreCarry(); if (stack.length) syncWidget(); }
    if (e.reason === "reload" || e.reason === "resume" || e.reason === "startup") {
      restoreStack();
      if (stack.length || dropped.length) syncWidget();   // dropped-only: still re-persist the [x] traces
      try {
        if (e.reason !== "reload" && stack.length) uiRef.notify(`stash restored (${stack.length}) · opt+s = menu`, "info");
        // Never fill the input box on its own: the `› stashed (N)` line shows the stack; opt+a / opt+s bring a draft back.
        // Exception: /rel (reload-extension sets the flag) unstashes the newest own draft.
        const g = globalThis as { [k: symbol]: unknown };
        if (e.reason === "reload" && g[Symbol.for("pi-ext.reload.unstash")]) { delete g[Symbol.for("pi-ext.reload.unstash")]; unstashNewestOwn(); }
      } catch { /* ignore */ }
    }
  });

  // A model change brings the newest stash back into the input box; the rest stay stashed.
  // Exception: the model set at launch by a handover (session still fresh) never fills the box.
  pi.on("model_select", async (e) => {
    if ((e as { source?: string }).source === "restore") return;
    if (switchGate.onModelSelect() === "defer") return;   // explicit switch command: release() decides, fresh session included
    if (freshStart || !uiRef || pickerOpen || !stack.length) return;
    unstashNewestOwn();
  });
  pi.on("input", async () => { freshStart = false; return { action: "continue" as const }; });

  pi.on("session_shutdown", async (e) => {
    // Persist the stack BEFORE clearing state (it is already rewritten on every change; this covers a
    // last-instant change). The file stays on disk after quit/resume-away/fork, so reopening this
    // session restores it — see session_start. /new additionally hands the stack to the new session.
    try { if (persistTimer) { clearTimeout(persistTimer); persistTimer = undefined; } persistStack(); } catch { /* best-effort */ }
    if (e.reason === "new") persistCarry();
    try { uiRef?.setWidget?.(WIDGET_KEY, undefined); } catch { /* ignore */ }
    uiRef = undefined;
    tuiRef = undefined;
    widgetActive = false;
    pickerOpen = false;
    stack.length = 0;
    dropped.length = 0;
    curSessionId = "";
    curSessionDir = "";
    curCwd = "";
  });

  pi.registerShortcut(STASH_KEY, {
    description: "Stash the input draft (stash-only — never unstashes; menu: opt+s)",
    handler: (ctx: ExtensionContext) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("stash needs interactive mode", "error");
        return;
      }
      stashOnly(ctx.ui as unknown as EditorUI);
    },
  });

  // ⌥a / ⌃r in the prompt box, no picker needed: append the NEWEST stash to
  // the input; each press pops one more (LIFO one-by-one). alt+a is the
  // terminal-proof fallback; ctrl+r needs "app.session.rename": [] in
  // keybindings.json.
  const stashAddHandler = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("stash-add needs interactive mode", "error");
      return;
    }
    if (!stack.length) { ctx.ui.notify(EMPTY_STASH_MSG, "info"); return; }
    const top = stack.pop()!;
    appendDraftToInput(top, stack.length);
  };
  for (const key of STASH_ADD_KEYS) {
    pi.registerShortcut(key, {
      description: "Unstash & add: append the newest stash to the input (opt+a or ctrl+r; repeat to stack more)",
      handler: stashAddHandler,
    });
  }

  // opt+s (alt+s) = OPEN the stash menu directly (same picker as ctrl+s with 2+
  // stashed; notifies when empty). Works on every terminal via the legacy ESC-prefix
  // (option-as-meta) and identically under kitty/mOK — the one truly portable form.
  // ctrl+n / opt+t anywhere in the input box = open the stash menu straight into new-item entry (works with an
  // empty stash too). pi's built-in ctrl+n (app.session.toggleNamedFilter) is unbound in keybindings.json
  // so there is no "shortcut conflict" warning (2026-10-23). Inside the picker ctrl+n adds (⌥n belongs to the roadmap) (the picker handles its own keys).
  for (const key of ["ctrl+n", "alt+t"] as const) {
    pi.registerShortcut(key, {
      description: "New stash item: open the stash menu in add mode",
      handler: (ctx: ExtensionContext) => {
        if (ctx.mode !== "tui") return;
        openPicker(true).catch(() => { /* best-effort */ });
      },
    });
  }

  const stashMenuHandler = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("stash menu needs interactive mode", "error");
      return;
    }
    openPicker().catch(() => { /* picker open is best-effort */ });
  };
  for (const key of STASH_MENU_KEYS) {
    pi.registerShortcut(key, {
      description: "Open the stash menu (same picker as ctrl+s with 2+ stashed)",
      handler: stashMenuHandler,
    });
  }

  pi.registerCommand("stash", {
    description: "Manage the stash stack: /stash [list|pop|drop|clear]",
    handler: async (args, ctx) => {
      const ui = ctx.ui as unknown as EditorUI;
      if (ctx.mode !== "tui") {
        ui.notify("stash needs interactive mode", "error");
        return;
      }
      const sub = (args ?? "").trim().split(/\s+/)[0]?.toLowerCase();

      switch (sub) {
        case "pop": {
          if (!stack.length) {
            ui.notify(EMPTY_STASH_MSG, "info");
            return;
          }
          if (ui.getEditorText().trim()) {
            ui.notify("Editor not empty — clear it before popping a stash", "warning");
            return;
          }
          const top = stack.pop()!;
          ui.setEditorText(forBox(top));
          if (stack.length) ui.notify(`Restored draft (${stack.length} left)`, "info");   // silent when stash empty
          syncWidget();
          return;
        }

        case "drop": {
          if (!stack.length) {
            ui.notify(EMPTY_STASH_MSG, "info");
            return;
          }
          stack.pop();
          ui.notify(`Dropped top stash (${stack.length} left)`, "info");
          syncWidget();
          return;
        }

        case "clear":
          stack.length = 0;
          ui.notify("Stash cleared", "info");
          syncWidget();
          return;

        case "list": {
          if (!stack.length) {
            ui.notify(dropped.length ? `Stash active empty (${dropped.length} dropped as [x] in stash file)` : "Stash empty", "info");
            return;
          }
          const summary = stack
            .map((s, i) => `${stack.length - i}. ${preview(s)}`)
            .join("  |  ");
          const suffix = dropped.length ? `  |  ${dropped.length} dropped [x]` : "";
          ui.notify(`Stash (${stack.length}):  ${summary}${suffix}`, "info");
          return;
        }

        default:
          ui.notify("Usage: /stash [list|pop|drop|clear]", "warning");
      }
    },
  });
}
