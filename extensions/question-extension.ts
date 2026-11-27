// SPDX-License-Identifier: MIT AND LicenseRef-AMPL-1.0
// Portions derived from pi (earendil-works/pi) examples/extensions/question.ts, MIT, (c) Earendil Inc.
// question tool — ask the user one or more questions with options.
// Supports: single-select (radio) and multi-select (checkbox) per question;
// multiple questions in one call (all shown stacked, answered in one pass).
// Under Ω: the input box text, only if it holds text (tick box in front = sent with the answers as "(input box) …"; outliner arrow from 4 lines;
// multiline editor, ⇧Enter newline, Enter or ← at the left edge closes it, edits written back). ⌘Enter sends everything.
// The batch ends with one shared "Question Ω: Anything else" with an input row: type free text, press Enter,
// and it is added as a real selectable line (auto-selected) and the input closes;
// Enter on the row again opens it for the next line. Each typed line toggles independently with Enter,
// even in single-select questions (only predefined options are mutually exclusive; a typed line is a comment beside the chosen option).
// UI: ↑↓ navigate across all options of all questions + a Submit row;
// Enter toggles (multi) or selects (single); on the Submit row, Enter submits all.
// ⌘Esc / ⌥Esc (never a plain Esc) cancels the whole batch.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  decodeKittyPrintable, Editor, type EditorTheme, type TuiMouseEvent, type TuiMouseEventResult, Key, matchesKey, Text, visibleWidth, wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { join } from "node:path";
import { daemon, fmtClock, fmtRanges, groupOfKey, headerRule, hooks, isStale, keyPrefix, liveTextByKey, recHint, newNonce, qkeyOf, rangesFromMarks, spinner, toAdhoc, waveform, type DaemonState, type Hit, type Mark } from "./voice_record.ts";

interface QOption { label: string; description?: string }
interface QSpec {
  heading?: string;     // askBatch only (not in the tool schema): drawn once above a run of questions sharing it ("job <name>")
  question: string;
  options: QOption[];
  multiSelect?: boolean;
  rank?: boolean;
  brief?: string;       // askBatch only: the original prompt behind the heading; a toggle row (Enter) shows it, once per heading run
}
interface QAnswer {
  question: string;
  selected: string[];   // labels of selected predefined options
  custom: string[];     // selected typed lines for this question
  multiSelect: boolean;
  ranked?: string[];    // rank questions: labels in the user's order (1 = first)
  unranked?: string[];  // rank questions: lines the user left out of the order
}
interface QuestionDetails {
  questions: QSpec[];
  answers: (QAnswer | null)[];  // null = cancelled for that question
  extra?: string[];             // selected "Anything else" lines (batch-wide)
  startedWork?: string[];       // work begun before the answers (async mode)
  pending?: boolean;            // async mode: the box is still open, answers arrive as a message
}

const OptionSchema = Type.Object({
  label: Type.String({ description: "Display label for the option" }),
  description: Type.Optional(Type.String({ description: "Optional description shown below label" })),
});
const QSpecSchema = Type.Object({
  question: Type.String({ description: "The question to ask" }),
  options: Type.Array(OptionSchema, { description: "Options for the user to choose from" }),
  multiSelect: Type.Optional(Type.Boolean({ description: "If true, allow selecting multiple options (checkboxes). Default false (radio)." })),
  rank: Type.Optional(Type.Boolean({ description: "If true, the user puts the options in order (1 = first, e.g. most important); the answer is the ordered list. Ignores multiSelect." })),
});
const QuestionParams = Type.Object({
  questions: Type.Array(QSpecSchema, { description: "One or more questions to ask in one pass" }),
  startedWork: Type.Optional(Type.Array(Type.String(), { description: "Work you start NOW that does not depend on these answers (shown to the user as a), b)...). Makes the call return at once; answers follow as a message. Take a rollback point first. Omit if nothing can start." })),
});

// α β γ … label the questions (ω is reserved for the final "Anything else" question, shown as Ω).
const GREEK = "αβγδεζηθικλμνξοπρστυφχψ";
const letter = (i: number) => (i < GREEK.length ? GREEK[i] : String(i + 1));
// The Greek letter is the question's label: drop a Latin one the question text may carry itself ("a) ", "b. ", "(c) ").
// Rank questions label their options a, b, c … so the rank numbers in [ ] are the only numbers.
const alpha = (i: number) => (i < 26 ? "abcdefghijklmnopqrstuvwxyz"[i] : String(i + 1));
// Quote lines ("Quote on <date>: …") leave the question body and come last, drawn grey.
export const splitQuote = (q: string): { body: string; quote: string[] } => {
  const lines = q.split("\n"); const quote = lines.filter((l) => /^\s*Quote\b[^:\n]*:/i.test(l));
  return { body: lines.filter((l) => !quote.includes(l)).join("\n").trimEnd(), quote: quote.map((l) => l.trim()) };
};
const bare = (q: string) => q.replace(/^\s*\(?[a-zA-Z][.):]\s+/, "");

// "starting to work on this in the background: / a) … b) …" block shown under the notice and inside the box (empty when nothing started).
const startedBlock = (started: string[]): string[] =>
  started.length ? ["", "starting to work on this in the background:", ...started.map((t, i) => ` ${"abcdefghijklmnopqrstuvwxyz"[i] ?? i + 1}) ${t}`)] : [];

// Leaving the box takes a MODIFIED Esc, so a stray Esc cannot drop the answers: ⌘Esc / ⌃Esc as CSI-u or modifyOtherKeys (modifier > 1), or ⌥Esc (ESC ESC).
// A plain Esc only closes an open input line. (pi's matchesKey knows no modified Esc, hence the raw patterns.)
const isLeaveKey = (d: string) => d === "\x1b\x1b" || /^\x1b\[27;(?:[2-9]|\d\d)u$/.test(d) || /^\x1b\[27;(?:[2-9]|\d\d);27~$/.test(d);

// ⌥Q: CSI-u/modifyOtherKeys, Option-as-Meta (ESC q), or macOS "œ" when Option composes characters.
const isSwitchKey = (d: string) => matchesKey(d, "alt+q") || d === "\x1bq" || d === "œ";

// Hold the box back while the input box has text, so a half-typed message isn't interrupted.
// Resolves true on ⌥Q or as soon as the input is empty (immediately if it already is); false on abort.
// Waves that join meanwhile repaint the widget (their started work shows too).
function waitUntilReady(ctx: ExtensionContext, signal: AbortSignal | undefined, box: Box): Promise<boolean> {
  const empty = () => !ctx.ui.getEditorText().trim();
  if (empty()) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const purple = (t: string) => `\x1b[35m${t}\x1b[39m`;
    const paint = () => ctx.ui.setWidget("question", [purple("-----------------------------------------------"), purple("QUESTION WAITING - finish typing, then press ⌥Q"), ...startedBlock(box.waves.flatMap((w) => w.started))]);
    paint();
    box.onAdd = paint;
    const finish = (ok: boolean) => {
      box.onAdd = undefined;
      clearInterval(poll); unsub(); signal?.removeEventListener("abort", onAbort);
      ctx.ui.setWidget("question", undefined);
      resolve(ok);
    };
    const onAbort = () => finish(false);
    const unsub = ctx.ui.onTerminalInput((d) => (isSwitchKey(d) ? (finish(true), { consume: true }) : undefined));
    const poll = setInterval(() => { if (empty()) finish(true); }, 250);
    signal?.addEventListener("abort", onAbort);
  });
}

// pi-tui Editor internals (public at runtime, not in its .d.ts): is the caret on the first/last visual line,
// and does the text need more lines than the editor shows?
const atEdge = (e: Editor, dir: number): boolean => {
  const a = e as unknown as { isOnFirstVisualLine?: () => boolean; isOnLastVisualLine?: () => boolean };
  const f = dir < 0 ? a.isOnFirstVisualLine : a.isOnLastVisualLine;
  if (typeof f === "function") return f.call(e);
  const c = e.getCursor(); return dir < 0 ? c.line === 0 : c.line === e.getText().split("\n").length - 1;
};
const overflows = (e: Editor): boolean => {
  const a = e as unknown as { buildVisualLineMap?: (w: number) => unknown[]; lastWidth?: number; renderedVisibleLineCount?: number };
  const total = typeof a.buildVisualLineMap === "function" ? a.buildVisualLineMap.call(e, a.lastWidth ?? 80).length : e.getText().split("\n").length;
  return total > (a.renderedVisibleLineCount ?? total);
};

// Text shown for the input box row: whole in one line (line breaks as ⏎) under 4 lines.
const firstLine = (t: string) => { const l = t.split("\n"); const f = l[0]; return (f.length > 90 ? f.slice(0, 89) + "…" : f) + (l.length > 1 ? ` (+${l.length - 1} lines)` : ""); };

// Groups: one per question (g = 0..n-1) plus the final batch-wide Ω group (g = n).
// Row kinds: "opt" (oi = option index), "cust" (oi = index into customs[g]), "add" (input row), "draft" (input box text), "submit".
interface Row { kind: "opt" | "cust" | "add" | "draft" | "submit" | "track" | "brief" | "unatt"; g: number; oi: number }
type Result = { content: { type: "text"; text: string }[]; details: QuestionDetails };
type Raw = { sel: number[][]; cust: string[][]; rank: string[][]; unr: string[][]; adv: string[]; none?: boolean; track?: string } | null;
// One call of the tool = one wave. All waves share ONE box: a call while a box is open joins it at the bottom (before Ω),
// and one Submit answers every wave (stacked boxes popped up one after another on each Submit).
interface Wave { specs: QSpec[]; started: string[]; async_: boolean; start: number; resolve: (r: Result) => void }
// tint "remote": questions from remote jobs draw in the theme's link colour (mdLink, calm blue) instead of the accent (purple),
// so their origin shows at a glance in the familiar box.
// track: a grey "Submit & Track Session" row with its own input under Submit (askBatch; the answer carries track = that first message).
interface Box { waves: Wave[]; closed: boolean; onAdd?: (w: Wave) => void; tint?: "remote"; title?: string; track?: boolean }
type Fg = { fg: (color: any, text: string) => string };
const tinted = <T extends Fg>(t: T): T => Object.assign(Object.create(t), { fg: (c: string, s: string) => t.fg(c === "accent" ? "mdLink" : c, s) });
let openBox: Box | undefined;

// Turn the box's raw answers into one tool result per sync wave and ONE message for all async waves.
// Ω lines (and a /handover in them) go to the first sync wave, else to the async message.
function deliver(pi: ExtensionAPI, ctx: ExtensionContext, waves: Wave[], raw: Raw, failure?: string) {
  const primary = waves.find((w) => !w.async_) ?? waves[0];
  const asyncWaves = waves.filter((w) => w.async_);
  const flat = (w: Wave) => ({ questions: w.specs, answers: w.specs.map(() => null) } as QuestionDetails);
  const texts = new Map<Wave, Result>();
  if (!raw || raw.none) {
    const t = failure ? `Question box failed: ${failure}` : raw?.none ? "No answer: the user submitted without a decision." : "User cancelled the questions";
    for (const w of waves) texts.set(w, { content: [{ type: "text", text: t }], details: flat(w) });
  } else {
    const n = raw.sel.length;
    const allExtra = [...raw.cust[n], ...raw.adv];
    const hoIdx = allExtra.findIndex((l) => /^\s*\/handover(\s|$)/i.test(l));   // "/handover [flags]" in Ω: hand over right away
    const handoverArgs = hoIdx >= 0 ? allExtra[hoIdx].replace(/^\s*\/handover\s*/i, "").trim() : undefined;
    const extra = allExtra.filter((_, i) => i !== hoIdx);
    const omega: string[] = [];
    if (extra.length) omega.push(`Question Ω: Anything else\nUser wrote:\n${extra.map((l) => `- ${l}`).join("\n")}`);
    if (handoverArgs !== undefined) {
      omega.push(`Ω carried /handover${handoverArgs ? " " + handoverArgs : ""}: STOP all work. Do not act on the answers above and do not continue the task. The extension writes the handover from this session now, answers included. Reply with one short line only.`);
      try { pi.events.emit("handover:request", { args: handoverArgs, ctx }); } catch { /* no handover extension */ }
    }
    for (const w of waves) {
      const answers: QAnswer[] = w.specs.map((spec, i) => {
        const g = w.start + i;
        return {
          ...(spec.rank ? { ranked: raw.rank[g], unranked: raw.unr[g] } : {}),
          question: spec.question,
          selected: raw.sel[g].map((oi) => spec.options[oi].label),
          custom: raw.cust[g],
          multiSelect: !!spec.multiSelect,
        };
      });
      const blocks = answers.map((a, i) => {
        const head = `Question ${letter(w.start + i)}: ${bare(a.question)}`;
        const parts: string[] = [];
        if (a.ranked) return a.ranked.length ? `${head}\nUser ranked: ${a.ranked.map((l, k) => `${k + 1}. ${l}`).join(", ")}${a.unranked?.length ? ` (unranked: ${a.unranked.join(", ")})` : ""}` : `${head}\nUser skipped`;
        if (a.selected.length) parts.push(`selected: ${a.selected.join(", ")}`);
        if (a.custom.length) parts.push(`wrote: ${a.custom.join(" | ")}`);
        return parts.length ? `${head}\nUser ${parts.join(" • ")}` : `${head}\nUser skipped`;
      });
      if (w === primary) blocks.push(...omega);
      texts.set(w, { content: [{ type: "text", text: blocks.join("\n\n") }], details: { questions: w.specs, answers, ...(w === primary ? { extra } : {}) } as QuestionDetails });
    }
  }
  for (const w of waves) w.resolve(texts.get(w)!);
  if (asyncWaves.length) {
    const body = asyncWaves.map((w) => texts.get(w)!.content[0].text);
    const same = raw === null || raw.none; // one shared status line, not one per wave
    const note = "\n\n(Answers to your earlier questions. If they change the work you started on, restore from the rollback point you took and redo it.)";
    // Custom message, not a user message: pi draws it in its own (purple) box, distinct from your typed prompts (blue).
    pi.sendMessage({ customType: "question-answers", content: `${same ? body[0] : body.join("\n\n")}${note}`, display: true }, { deliverAs: "steer", triggerTurn: true });
  }
}

// The box itself (pi custom component). close() marks the box closed before done(), so a call arriving after Submit opens a new box.
async function showBox(ctx: ExtensionContext, box: Box, close: () => void): Promise<Raw> {
        const draftText = ctx.ui.getEditorText().trim() ? ctx.ui.getEditorText() : "";
        let draftFinal = ctx.ui.getEditorText(); // pi restores the input box it saved when the box closes: put the edited text back afterwards
        const result = await ctx.ui.custom<Raw>(
          (tui, baseTheme, _kb, done) => {
            const theme = box.tint === "remote" ? tinted(baseTheme) : baseTheme;
            // The question list grows while the box is open: every wave appends its questions before Ω (group n).
            const specs: QSpec[] = [];
            let n = 0;
            const selected: Set<number>[] = [];
            const customs: string[][] = [[]];
            const customSel: Set<number>[] = [new Set()];
            const editedOpts: Set<number>[] = []; // options a typed copy was made from (drawn in italics)
            type Item = { kind: "opt" | "cust"; oi: number };
            const ranks: Item[][] = [[]]; // rank questions: items in the user's order (index 0 = rank 1)
            const waveStarts = new Set<number>(); // groups where a later wave begins (a divider line above)
            let editorGroup = -1; // group whose input editor is open, -1 = none
            let editingIdx = -1; // index into customs[editorGroup] being edited in place, -1 = adding a new line
            let editingOpt = -1; // predefined option being edited as a COPY (Enter saves it as a new typed line), -1 = none
            let cursor = 0; // index into rows
            let cachedLines: string[] | undefined;
            let scrollTop = 0; // first visible line of the full content
            let followCursor = true; // keys keep the cursor row in view; the wheel/PgUp/PgDn scroll freely until the next key
            let lastAvail = 6; // visible content lines at the last render (page size for PgUp/PgDn)
            let rows: Row[] = [];
            // The main input box is hidden while this box is open: offer its text beneath Ω, collapsed by default.
            const hasDraft = draftText !== "";
            let escHint = false; // a plain Esc was pressed: remind that leaving takes ⌥Esc
            let confirmEmpty = false; // Submit with a question left unanswered asks "are you sure?" first
            const unanswered = () => specs.map((_, g) => g).filter((g) => selected[g].size === 0 && ranks[g].length === 0 && customSel[g].size === 0);
            let draftTick = false; // the input box text goes out with the answers only when ticked
            let hotOpen = false; // the hotkeys line below the box
            let draftOpen = false;
            const editorTheme: EditorTheme = {
              borderColor: (s) => theme.fg("accent", s),
              selectList: { selectedPrefix: (t) => theme.fg("accent", t), selectedText: (t) => theme.fg("accent", t), description: (t) => theme.fg("muted", t), scrollInfo: (t) => theme.fg("dim", t), noMatch: (t) => theme.fg("warning", t) },
            };

            // Voice answers (voice_record.ts): the capture daemon records, this box only starts/stops it and marks which question is spoken about.
            const PURPLE = "\x1b[38;5;135m";
            const vr = daemon();
            const pisid = String(ctx.sessionManager?.getSessionId?.() || process.env.PI_SESSION_ID || "pi");
            const itemTitle = box.title ?? "pi question box";
            let rec: "idle" | "starting" | "recording" | "finalizing" = "idle";
            let recSid = "";                      // daemon session of this box's last recording
            const boxNonce = newNonce();          // makes this box's ad-hoc keys unique (the server keeps answers per key)
            const STOP_MS = 720_000;              // longer than the daemon's worst stop (~700 s: capture join + upload drain + 300 s stop + 300 s result poll)
            const unref = <T>(t: T): T => { (t as { unref?: () => void }).unref?.(); return t; };
            let recState: DaemonState | null = null;
            let recLevels: number[] = [];
            let recElapsed = 0;                   // ms of audio so far, from levels.json (small, read every tick)
            let recMarks: Mark[] = [];            // this box's own marks (t_ms from the daemon's reply): state.json grows with them and is not read per tick
            let lastStateRead = 0, focusTimer: ReturnType<typeof setTimeout> | undefined;
            let recNote = "";                     // last recording problem, drawn as a warning
            let unatt: string[] = [];             // speech the daemon could not attribute to a question
            let liveText = new Map<string, string>(); // qkey -> live transcript while recording/finishing (daemon partials.json)
            const prefilled = new Map<number, { idx: number; text: string }>(); // group -> custom line made from speech (replaced by GUI-confirmed text while unedited)
            let tickN = 0, tickTimer: ReturnType<typeof setInterval> | undefined, pollTimer: ReturnType<typeof setInterval> | undefined;
            let headHits: Hit[] = [];
            let lastCursorG = -1, focusG = 0, disposed = false;
            const briefOpen = new Set<number>(); // groups whose original prompt is unfolded
            const hasBrief = (g: number) => g < n && !!specs[g].brief && specs[g].heading !== specs[g - 1]?.heading;
            function buildRows(): Row[] {
              const rs: Row[] = [];
              for (let g = 0; g <= n; g++) {
                if (hasBrief(g)) rs.push({ kind: "brief", g, oi: 0 });
                if (g < n) specs[g].options.forEach((_, oi) => rs.push({ kind: "opt", g, oi }));
                customs[g].forEach((_, oi) => rs.push({ kind: "cust", g, oi }));
                rs.push({ kind: "add", g, oi: customs[g].length });
                if (g === n && hasDraft) rs.push({ kind: "draft", g, oi: 0 }); // the input box, only if it holds text
              }
              unatt.forEach((_, oi) => rs.push({ kind: "unatt", g: n, oi }));
              rs.push({ kind: "submit", g: n, oi: 0 });
              if (box.track) rs.push({ kind: "track", g: n, oi: 0 });
              return rs;
            }
            rows = buildRows();

            const draftEditor = new Editor(tui, editorTheme);
            draftEditor.setText(draftText);
            draftEditor.onSubmit = (v) => { draftEditor.setText(v); draftOpen = false; refresh(); }; // the Editor clears itself on submit: put the text back // Enter closes it; edits are already written back
            const syncDraft = () => { draftFinal = draftEditor.getText(); ctx.ui.setEditorText(draftFinal); };
            let enterSave = false; // set only while a plain Enter is being handled by the open input (arrows and clicks save without advancing)
            const makeEditor = (): Editor => {
              const e = new Editor(tui, editorTheme);
              e.onSubmit = (v) => {
                const g = editorGroup; // the open group (captured indexes would go stale when a wave joins)
                if (g < 0) { e.setText(""); return; }
                const trimmed = v.trim();
                e.setText("");
                if (editingIdx >= 0) {
                  if (trimmed) customs[g][editingIdx] = trimmed; // empty edit keeps the original line
                } else if (trimmed && !(editingOpt >= 0 && trimmed === specs[g].options[editingOpt].label)) {
                  customs[g].push(trimmed);
                  if (isRank(g)) ranks[g].push({ kind: "cust", oi: customs[g].length - 1 }); else customSel[g].add(customs[g].length - 1);
                  if (editingOpt >= 0) editedOpts[g].add(editingOpt);
                  if (editingOpt >= 0) selected[g].delete(editingOpt); // an option extended into a typed line leaves the selection; only the new line stays on (single and multi select)
                  rows = buildRows();
                  // an edited option lands on its new typed line; a fresh line rests on the input row (Enter there opens the next)
                  cursor = editingOpt >= 0
                    ? rows.findIndex((r) => r.kind === "cust" && r.g === g && r.oi === customs[g].length - 1)
                    : rows.findIndex((r) => r.kind === "add" && r.g === g);
                }
                if (trimmed && enterSave && isSingle(g)) { // a single-select answer typed or edited: Enter moves on to the next question, like picking an option
                  const next = g + 1 < n ? rows.findIndex((rr) => rr.g === g + 1) : -1;
                  cursor = next >= 0 ? next : rows.findIndex((rr) => rr.kind === "submit");
                }
                editorGroup = -1; editingIdx = -1; editingOpt = -1; // Enter closes the input, same as Esc
                refresh();
              };
              return e;
            };
            const editors: Editor[] = [makeEditor()]; // Ω's editor; each question adds its own
            // "Submit & Track Session": its own input (first message to the tracked session); Enter submits everything with track.
            let trackOpen = false;
            let pendingTrack: string | undefined; // set while the "are you sure?" step of a track submit waits
            const trackEditor = new Editor(tui, editorTheme);
            trackEditor.onSubmit = (v) => { trackEditor.setText(""); trackOpen = false; submitAll(v.trim()); };
            const started = () => box.waves.flatMap((w) => w.started);
            // A wave joins: its questions go in before Ω; the cursor stays on the row it was on.
            function addWave(w: Wave) {
              const cur = rows[cursor];
              const oldN = n;
              w.start = n;
              if (n > 0) waveStarts.add(n);
              for (const spec of w.specs) {
                specs.push(spec); selected.push(new Set()); editedOpts.push(new Set());
                customs.splice(n, 0, []); customSel.splice(n, 0, new Set()); ranks.splice(n, 0, []); editors.splice(n, 0, makeEditor());
                n++;
              }
              if (editorGroup === oldN) editorGroup = n; // Ω's editor moved along
              rows = buildRows();
              if (cur) {
                const g = cur.g === oldN ? n : cur.g;
                const at = rows.findIndex((r) => r.kind === cur.kind && r.g === g && r.oi === cur.oi);
                cursor = at >= 0 ? at : 0;
              }
              if (rec === "recording") void sendAdhoc();
              refresh();
            }
            for (const w of box.waves) addWave(w);
            cursor = Math.max(0, rows.findIndex((r) => r.kind !== "brief")); // a fresh box starts on the first option, not on a fold row
            box.onAdd = addWave;

            // Bridge for the global stash / roadmap hotkeys (stash-extension, theonething-extension): while this box owns the
            // keyboard they take the text of the open input line (else the input-box draft) from here and clear it after use.
            (globalThis as any).__piQuestionSource = {
              text: () => { const e = editorGroup >= 0 ? editors[editorGroup].getText() : ""; return e.trim() ? e : draftEditor.getText(); },
              clear: () => { if (editorGroup >= 0 && editors[editorGroup].getText().trim()) editors[editorGroup].setText(""); else { draftEditor.setText(""); syncDraft(); } refresh(); },
              append: (t: string) => { const cur = draftEditor.getText(); draftEditor.setText(cur.trim() ? `${cur}\n\n${t}` : t); syncDraft(); refresh(); },
            };

            function refresh() { cachedLines = undefined; tui.requestRender(); }
            function rebuild() { // rows changed: keep the cursor on the row it was on
              const cur = rows[cursor];
              rows = buildRows();
              const at = cur ? rows.findIndex((r) => r.kind === cur.kind && r.g === cur.g && r.oi === cur.oi) : -1;
              cursor = at >= 0 ? at : Math.min(cursor, rows.length - 1);
            }
            function addCustom(g: number, text: string): number { // a typed line, ticked (rank questions: ranked last)
              customs[g].push(text);
              const i = customs[g].length - 1;
              if (isRank(g)) ranks[g].push({ kind: "cust", oi: i }); else customSel[g].add(i);
              return i;
            }
            const note = (e: unknown, what: string) => { recNote = `${what}: ${e instanceof Error ? e.message : String(e)}`; refresh(); };
            const qkey = (g: number) => qkeyOf(pisid, boxNonce, g);
            // levels.json (small) every tick; state.json (grows with the daemon's marks) only every hooks.stateMs.
            function syncRec(force = false) {
              const lv = vr.readLevels();
              recLevels = lv.levels;
              if ((rec === "recording" || rec === "finalizing") && recSid) liveText = liveTextByKey(vr.readPartials(recSid));
              if (rec === "recording" && lv.t_ms) recElapsed = lv.t_ms;
              if (!force && Date.now() - lastStateRead < hooks.stateMs) return;
              lastStateRead = Date.now(); recState = vr.readState();
              if (rec !== "recording") return;
              if (isStale(recState)) { rec = "idle"; stopTick(); recNote = "Recording lost: the capture daemon stopped answering"; return; }
              if (recElapsed === 0) recElapsed = recState?.elapsed_ms ?? 0;
              const s = recState;
              if (s?.sid === recSid && (s.error || s.state === "stopping" || s.state === "done" || s.state === "error")) void stopRec(); // stopped from the GUI, or the daemon hit an error
            }
            const otherRecording = () => rec === "idle" && !!recState && (recState.state === "recording" || recState.state === "starting") && recState.sid !== recSid && !isStale(recState);
            function startTick() { tickTimer ??= unref(setInterval(() => { tickN++; syncRec(); refresh(); }, hooks.tickMs)); }
            function stopTick() { clearInterval(tickTimer); tickTimer = undefined; }
            // Every teardown path (Submit, ⌥Esc, pi tearing the component down) ends here: no timer survives, no recording keeps the mic open unseen.
            function dispose() {
              if (disposed) return;
              disposed = true; stopTick(); clearInterval(pollTimer); pollTimer = undefined; clearTimeout(focusTimer);
              if (rec === "recording") void vr.request({ cmd: "stop" }, STOP_MS).catch(() => { /* the daemon's own cap ends it */ });
            }
            function mark(g: number, kind: "click" | "focus", epoch = Date.now()) {
              if (rec !== "recording" || g < 0 || g >= n) return;
              const key = qkey(g);
              vr.request({ cmd: "mark", qkey: key, kind, epoch_ms: epoch, item_title: itemTitle, q: specs[g].question.slice(0, 160) })
                .then((res) => { if (!res.ok) throw new Error(res.error ?? "daemon refused"); recMarks.push({ t_ms: res.t_ms, qkey: key, kind }); refresh(); })
                .catch((e) => note(e, "mark failed"));
            }
            // The cursor entering another question = "from now on speech belongs to it" (debounced: holding ↓ passes questions).
            // `startEpoch` (first mark only): stamped at sample 0, so speech during the start latency belongs to the cursor question.
            function navMark(immediate = false, startEpoch?: number) {
              const g = rows[cursor]?.g ?? n;
              if (g >= n) return;
              focusG = g;
              if (rec !== "recording" || g === lastCursorG) return;
              lastCursorG = g;
              if (immediate) { mark(g, "focus", startEpoch ?? Date.now()); return; }
              const at = Date.now();
              clearTimeout(focusTimer);
              focusTimer = unref(setTimeout(() => mark(g, "focus", at), hooks.focusMs));
            }
            const sendAdhoc = () => vr.request({ cmd: "adhoc", questions: toAdhoc(pisid, boxNonce, specs, itemTitle) }).catch((e) => note(e, "new questions not sent to the recording"));
            async function startRec() {
              if (rec !== "idle") return;
              rec = "starting"; recNote = ""; startTick(); refresh();
              const sent = n;
              try {
                const res = await vr.request({ cmd: "start", title: itemTitle, pisid, questions: toAdhoc(pisid, boxNonce, specs, itemTitle) }, 30_000);
                if (!res.ok) throw new Error(res.error ?? "daemon refused");
                if (disposed) { void vr.request({ cmd: "stop" }, STOP_MS).catch(() => { /* the daemon's own cap ends it */ }); return; }
                recSid = res.sid; unatt = []; recMarks = []; recElapsed = 0; rec = "recording"; rebuild(); syncRec(true);
                lastCursorG = -1; navMark(true, typeof res.started_epoch_ms === "number" ? res.started_epoch_ms : undefined);
                if (n !== sent) void sendAdhoc(); // a wave joined while the daemon was starting
              } catch (e) { rec = "idle"; stopTick(); note(e, "recording failed"); }
              refresh();
            }
            async function stopRec(fromSubmit = false) {
              if (rec !== "recording") return;
              const problem = recState?.error;
              rec = "finalizing"; refresh();
              try {
                const res = await vr.request({ cmd: "stop" }, STOP_MS);
                if (!res.ok) throw new Error(res.error ?? "daemon refused");
                if (disposed) return;
                for (const a of res.result?.answers ?? []) {
                  const g = groupOfKey(pisid, boxNonce, a.qkey), text = String(a.text ?? "").trim();
                  if (g >= 0 && g < n && text) prefilled.set(g, { idx: addCustom(g, text), text });
                }
                if (!(res.result?.answers ?? []).length) for (const [k, text] of liveText) { // final pass gave nothing: keep what was shown live
                  const g = groupOfKey(pisid, boxNonce, k);
                  if (g >= 0 && g < n && text) prefilled.set(g, { idx: addCustom(g, text), text });
                }
                unatt = (res.result?.unattached ?? []).map((u: { text: string }) => String(u.text).trim()).filter(Boolean);
                rebuild();
                pollTimer ??= unref(setInterval(pollAnswers, hooks.pollMs));
                if (fromSubmit) recNote = "Recording stopped: review the prefilled answers, then Submit again";
                if (problem) recNote = `Recording problem: ${problem}`;
              } catch (e) { if (problem) recNote = `Recording problem: ${problem}`; else note(e, "stop failed"); }
              finally { rec = "idle"; liveText = new Map(); stopTick(); syncRec(true); refresh(); }
            }
            async function stopOther() { // a recording of another box still runs in the daemon: end it (its result stays in the daemon)
              try { const res = await vr.request({ cmd: "stop" }, STOP_MS); if (!res.ok) throw new Error(res.error ?? "daemon refused"); } catch (e) { note(e, "stop failed"); }
              finally { syncRec(true); refresh(); }
            }
            async function pollAnswers() { // answers confirmed in the GUI replace the prefilled line while the user has not edited it
              try {
                const res = await vr.request({ cmd: "answers", prefix: keyPrefix(pisid, boxNonce) });
                for (const [key, a] of Object.entries<any>(res.answers ?? {})) {
                  const g = groupOfKey(pisid, boxNonce, key), text = String(typeof a === "string" ? a : a?.text ?? "").trim(), pf = prefilled.get(g);
                  if (g < 0 || g >= n || !text || disposed) continue;
                  if (!pf) prefilled.set(g, { idx: addCustom(g, text), text });
                  else if (customs[g][pf.idx] === pf.text && text !== pf.text) { customs[g][pf.idx] = text; prefilled.set(g, { idx: pf.idx, text }); }
                }
                rebuild(); refresh();
              } catch { /* daemon busy: the next poll retries */ }
            }
            async function openGui() {
              try { const res = await vr.request({ cmd: "gui" }); if (!res.ok) throw new Error(res.error ?? "daemon refused"); hooks.open(res.gui_url); } catch (e) { note(e, "GUI failed"); }
            }
            const toggleRec = () => void (rec !== "idle" ? stopRec() : otherRecording() ? stopOther() : startRec());
            const typingNow = () => editorGroup >= 0 || draftOpen || trackOpen;
            // ⌥M, also as raw ESC m or the macOS composed "µ" (which an open input line must still be able to type)
            const isRecordKey = (d: string) => matchesKey(d, "alt+m") || d === "\x1bm" || (d === "µ" && !typingNow());
            const isRank = (g: number) => g < n && !!specs[g].rank;
            const isSingle = (g: number) => g < n && !specs[g].multiSelect && !specs[g].rank;
            const rankIdx = (g: number, r: { kind: string; oi: number }) => ranks[g].findIndex((it) => it.kind === r.kind && it.oi === r.oi);
            // Put row `from` where row `to` is in the order (an unranked row gets ranked; dropping on an unranked row ranks last).
            function moveRank(from: Row, to: Row) {
              const g = from.g, item = { kind: from.kind as "opt" | "cust", oi: from.oi };
              const t = rankIdx(g, to), i = rankIdx(g, from);
              if (i >= 0) ranks[g].splice(i, 1);
              if (t >= 0) ranks[g].splice(t, 0, item); else ranks[g].push(item);
              refresh();
            }
            let drag: { from: number; to: number } | undefined; // mouse drag over rank rows (row indexes)
            // Typing (not Enter/Space/arrows/escape sequences): a printable key, or a typed/pasted chunk of them.
            const isTyping = (d: string) =>
              decodeKittyPrintable(d) !== undefined || d.startsWith("\x1b[200~") ||
              (d !== " " && !d.startsWith("\x1b") && d.length > 0 && [...d].every((c) => c >= " " && c !== "\x7f"));
            type Tag = { row: number; from?: number; ts?: number } | { ed: number; off: number } | { hot: true } | { dots: true } | { hdr: true } | { qt: number };
            const ROW_PW = 4; // width of the "  > " / "    " row prefix
            let lineTags: (Tag | undefined)[] = []; // per rendered line: which row / open-editor line it shows (mouse hit-testing)

            function scrollBy(delta: number) { followCursor = false; scrollTop = Math.max(0, scrollTop + delta); refresh(); } // render clamps the far end

            // Enter/Space/click on the row under the cursor.
            function activate() {
              const r = rows[cursor];
              if (r.kind === "brief") { if (!briefOpen.delete(r.g)) briefOpen.add(r.g); refresh(); return; }
              if (r.kind === "unatt") { addCustom(focusG, unatt[r.oi]); unatt.splice(r.oi, 1); rebuild(); refresh(); return; }
              if (r.kind === "submit") { submitAll(); return; }
              if (r.kind === "track") { submitAll(trackEditor.getText().trim()); return; }
              if (r.kind === "draft") { draftTick = !draftTick; refresh(); return; }
              if (r.kind === "add") { editorGroup = r.g; editingIdx = -1; editingOpt = -1; refresh(); return; }
              if (isRank(r.g)) { // Enter on a rank row: next free rank, or give its rank back (the rest close the gap)
                const i = rankIdx(r.g, r);
                if (i >= 0) ranks[r.g].splice(i, 1); else ranks[r.g].push({ kind: r.kind, oi: r.oi });
                refresh(); return;
              }
              if (r.kind === "cust") {
                if (customSel[r.g].has(r.oi)) customSel[r.g].delete(r.oi);
                else customSel[r.g].add(r.oi); // a typed line never unselects the chosen option
                refresh(); return;
              }
              if (selected[r.g].has(r.oi)) { selected[r.g].delete(r.oi); refresh(); return; }
              if (isSingle(r.g)) {
                selected[r.g].clear(); // exclusive among predefined options only; typed lines stay as they are
                selected[r.g].add(r.oi);
                const next = r.g + 1 < n ? rows.findIndex((rr) => rr.g === r.g + 1) : -1; // next question; after the last one skip Ω and land on Submit
                cursor = next >= 0 ? next : rows.findIndex((rr) => rr.kind === "submit");
              } else selected[r.g].add(r.oi);
              refresh();
            }

            // Open the input on an option or typed line. An option opens as a COPY: Enter saves it as a new typed line
            // and the option itself stays untouched. caret = column in the text, or "end".
            function openEdit(r: Row, caret: number | "end" = "end") {
              const text = r.kind === "cust" ? customs[r.g][r.oi] : specs[r.g].options[r.oi].label;
              editorGroup = r.g; editingIdx = r.kind === "cust" ? r.oi : -1; editingOpt = r.kind === "opt" ? r.oi : -1;
              const e = editors[r.g];
              e.setText(text);
              if (caret !== "end") { e.handleInput("\x01"); for (let i = 0; i < Math.min(caret, text.length); i++) e.handleInput("\x1b[C"); }
            }

            // Wheel: scrolls the questions only while the pointer is over this box (pi routes by pointer position,
            // so the transcript above scrolls on its own). Left click: on a box/number it toggles; on an option's or typed
            // line's text it opens the input with the caret there; on an input row it opens it; inside an open input it
            // places the caret. Needs pi's fullscreen mouse mode.
            function onMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
              if (event.type === "wheel" && event.wheelDelta) {
                // Over an open input editor taller than its window: the wheel moves its caret (its view follows), so a big box scrolls inside itself.
                const wt = lineTags[event.y];
                const ed = wt && "ed" in wt ? (wt.ed === -2 ? (draftOpen ? draftEditor : undefined) : wt.ed === editorGroup ? editors[wt.ed] : undefined) : undefined;
                // A short editor (all of it visible) or one already at that end lets the wheel scroll the box instead.
                if (ed && overflows(ed) && !atEdge(ed, event.wheelDelta > 0 ? 1 : -1)) {
                  const key = event.wheelDelta > 0 ? "\x1b[B" : "\x1b[A";
                  for (let i = 0; i < Math.max(1, Math.min(5, Math.abs(event.wheelDelta))); i++) ed.handleInput(key);
                  if (ed === draftEditor) syncDraft();
                  followCursor = true; refresh(); return { handled: true };
                }
                scrollBy(event.wheelDelta); return { handled: true };
              }
              if (confirmEmpty && event.button === "left" && (event.type === "press" || event.type === "click")) {
                const t = lineTags[event.y]; // a click anywhere but Submit goes back to the questions (Submit again = send anyway)
                if (!(t && "row" in t && (rows[t.row]?.kind === "submit" || rows[t.row]?.kind === "track"))) { confirmEmpty = false; pendingTrack = undefined; refresh(); }
              }
              if (event.button === "left" && (event.type === "press" || event.type === "drag" || event.type === "release")) {
                const t = lineTags[event.y];
                const row = t && "row" in t && t.row < rows.length && rows[t.row].kind !== "add" ? t.row : -1;
                if (event.type === "press") {
                  drag = row >= 0 && isRank(rows[row].g) && editorGroup < 0 ? { from: row, to: row } : undefined;
                  return drag ? { handled: true, capture: true } : undefined;
                }
                if (!drag) return undefined;
                if (row >= 0 && rows[row].g === rows[drag.from].g) { drag.to = row; cursor = row; followCursor = true; }
                if (event.type === "release") {
                  if (drag.to !== drag.from) moveRank(rows[drag.from], rows[drag.to]);
                  drag = undefined;
                }
                refresh(); return { handled: true };
              }
              if (event.type !== "click" || event.button !== "left") return undefined;
              const tag = lineTags[event.y];
              if (!tag) return undefined;
              if ("hdr" in tag) { // header rule: Record / Switch to GUI / Stop
                const hit = headHits.find((h) => event.x >= h.x0 && event.x < h.x1);
                if (hit) void (hit.id === "record" ? startRec() : hit.id === "other" ? stopOther() : hit.id === "gui" ? openGui() : stopRec());
                return { handled: true };
              }
              if ("qt" in tag) { mark(tag.qt, "click"); return { handled: true }; }
              if ("hot" in tag) { hotOpen = !hotOpen; refresh(); return { handled: true }; }
              if ("dots" in tag) { if (event.x >= 2 && event.x <= 5) (globalThis as any).__piOpenRoadmap?.(); return { handled: true }; } // the roadmap dots in the bottom rule, as in the editor
              if ("ed" in tag) {
                if (tag.ed !== editorGroup) return undefined;
                editors[tag.ed].handleMouse?.({ ...event, x: event.x - 4, y: tag.off });
                refresh(); return { handled: true };
              }
              const target = rows[tag.row];
              const sameAsOpen = editorGroup >= 0 && target && target.g === editorGroup &&
                (target.kind === "add" ? editingIdx < 0 && editingOpt < 0 : target.kind === "cust" ? target.oi === editingIdx : target.oi === editingOpt);
              if (sameAsOpen) return { handled: true };
              if (editorGroup >= 0) editors[editorGroup].onSubmit?.(editors[editorGroup].getText()); // click elsewhere saves the open input
              const at = target ? rows.findIndex((r) => r.kind === target.kind && r.g === target.g && (r.kind === "add" || r.oi === target.oi)) : -1;
              if (at >= 0) cursor = at;
              followCursor = true;
              const col = (tag.from ?? 0) + event.x - ROW_PW; // column in the row's text
              if (target && target.kind !== "add" && tag.ts !== undefined && col >= tag.ts) {
                openEdit(target, col - tag.ts);
                refresh(); return { handled: true };
              }
              activate();
              return { handled: true };
            }

            const handleMouse = (event: TuiMouseEvent) => { const r = onMouse(event); navMark(); return r; };
            const handleInput = (data: string) => { if (isRecordKey(data)) toggleRec(); else onKey(data); navMark(); };
            function onKey(data: string) {
              if (matchesKey(data, Key.pageUp)) { scrollBy(-Math.max(1, lastAvail - 2)); return; }
              if (matchesKey(data, Key.pageDown)) { scrollBy(Math.max(1, lastAvail - 2)); return; }
              followCursor = true; // any other key brings the cursor row back into view
              if (confirmEmpty) { // y or Enter = submit with no answer; anything else goes back to the questions
                if (data === "y" || data === "Y" || matchesKey(data, Key.enter)) { submitAll(pendingTrack); return; }
                confirmEmpty = false; pendingTrack = undefined; refresh(); if (!isLeaveKey(data)) return;
              }
              if (isLeaveKey(data)) { dispose(); close(); done(null); return; }
              if (escHint) { escHint = false; refresh(); }
              if (data === "\x1b" && editorGroup < 0 && !draftOpen) { escHint = true; refresh(); return; } // plain Esc outside an input line: hint only
              if (matchesKey(data, "super+enter") || matchesKey(data, "ctrl+enter")) { // ⌘Enter always sends everything
                if (editorGroup >= 0) editors[editorGroup].onSubmit?.(editors[editorGroup].getText());
                submitAll(); return;
              }
              if (editorGroup >= 0) {
                // ↑ on the first / ↓ on the last line of the open input: save it (as Enter does) and move on to the next row.
                const dir = matchesKey(data, Key.up) ? -1 : matchesKey(data, Key.down) ? 1 : 0;
                if (dir && atEdge(editors[editorGroup], dir)) {
                  editors[editorGroup].onSubmit?.(editors[editorGroup].getText());
                  cursor = Math.max(0, Math.min(rows.length - 1, cursor + dir)); refresh(); return;
                }
                if (matchesKey(data, Key.escape)) { editors[editorGroup].setText(""); editorGroup = -1; editingIdx = -1; editingOpt = -1; refresh(); return; }
                enterSave = matchesKey(data, Key.enter);
                try { editors[editorGroup].handleInput(data); } finally { enterSave = false; }
                refresh(); return;
              }
              if (trackOpen) {
                if (matchesKey(data, Key.escape)) { trackOpen = false; refresh(); return; }
                if (matchesKey(data, Key.up) && atEdge(trackEditor, -1)) { trackOpen = false; cursor = Math.max(0, cursor - 1); refresh(); return; }
                trackEditor.handleInput(data); refresh(); return;
              }
              if (rows[cursor]?.kind === "track" && isTyping(data)) { trackOpen = true; trackEditor.handleInput(data); refresh(); return; }
              if (matchesKey(data, Key.tab) && !draftOpen) { hotOpen = !hotOpen; refresh(); return; }
              if (draftOpen && rows[cursor]?.kind === "draft") {
                const c = draftEditor.getCursor();
                if (matchesKey(data, Key.escape) || (matchesKey(data, Key.left) && c.line === 0 && c.col === 0)) { draftOpen = false; refresh(); return; }
                const dir = matchesKey(data, Key.up) ? -1 : matchesKey(data, Key.down) ? 1 : 0;
                if (dir && atEdge(draftEditor, dir)) { draftOpen = false; cursor = Math.max(0, Math.min(rows.length - 1, cursor + dir)); refresh(); return; }
                draftEditor.handleInput(data); syncDraft(); refresh(); return;
              }
              const ar = rows[cursor];
              if (ar?.kind === "draft" && matchesKey(data, Key.right)) { draftOpen = true; refresh(); return; }
              if (matchesKey(data, "alt+up") || matchesKey(data, "alt+down")) { // keyboard drag: move the ranked row one place
                const r = rows[cursor], d = matchesKey(data, "alt+up") ? -1 : 1;
                const i = r && r.kind !== "add" && isRank(r.g) ? rankIdx(r.g, r) : -1;
                if (i >= 0 && i + d >= 0 && i + d < ranks[r.g].length) { const [it] = ranks[r.g].splice(i, 1); ranks[r.g].splice(i + d, 0, it); refresh(); }
                return;
              }
              if (matchesKey(data, Key.up)) { cursor = Math.max(0, cursor - 1); refresh(); return; }
              if (matchesKey(data, Key.down)) { cursor = Math.min(rows.length - 1, cursor + 1); refresh(); return; }
              const cr = rows[cursor];
              if (cr?.kind === "add" && isTyping(data)) {
                // Just start typing on an input row: it opens and takes the keystroke.
                editorGroup = cr.g; editingIdx = -1; editingOpt = -1;
                editors[cr.g].handleInput(data);
                refresh(); return;
              }
              if ((cr?.kind === "cust" || cr?.kind === "opt") && !matchesKey(data, Key.enter) && !matchesKey(data, Key.space)) {
                // Typing, ← or → on an option or typed line: edit it, caret at the end (← then steps back one).
                const typing = isTyping(data), left = matchesKey(data, Key.left);
                if (typing || left || matchesKey(data, Key.right)) {
                  openEdit(cr);
                  if (typing || left) editors[cr.g].handleInput(data);
                  refresh(); return;
                }
              }
              if (matchesKey(data, Key.enter) || matchesKey(data, Key.space)) { activate(); return; }
            }

            function submitAll(track?: string) {
              if (rec === "recording") { void stopRec(true); return; } // the first Submit ends the recording and prefills; the user reviews, then Submits again
              if (rec !== "idle") { recNote = `Recording is ${rec === "starting" ? "starting" : "finishing"}: Submit again in a moment`; refresh(); return; }
              const sorted = (x: Set<number>) => Array.from(x).sort((a, b) => a - b);
              const label = (g: number, it: Item) => (it.kind === "opt" ? specs[g].options[it.oi].label : customs[g][it.oi]);
              const all = (g: number): Item[] => [...(g < n ? specs[g].options.map((_, oi) => ({ kind: "opt" as const, oi })) : []), ...customs[g].map((_, oi) => ({ kind: "cust" as const, oi }))];
              const decided = specs.some((_, g) => selected[g].size > 0 || ranks[g].length > 0) || customSel.some((c) => c.size > 0) || draftTick;
              if ((!decided || unanswered().length > 0) && !confirmEmpty) { confirmEmpty = true; pendingTrack = track; cursor = rows.findIndex((r) => r.kind === (track !== undefined ? "track" : "submit")); followCursor = true; refresh(); return; }
              dispose();
              close(); // a call arriving from now on opens a fresh box
              done({
                ...(track !== undefined ? { track } : {}),
                none: !decided,
                adv: draftTick ? [`(input box) ${draftEditor.getText().trim()}`] : [],
                rank: specs.map((_, g) => (isRank(g) ? ranks[g].map((it) => label(g, it)) : [])),
                unr: specs.map((_, g) => (isRank(g) ? all(g).filter((it) => rankIdx(g, it) < 0).map((it) => label(g, it)) : [])),
                sel: specs.map((_, g) => sorted(selected[g])),
                cust: customs.map((c, g) => sorted(customSel[g]).map((i) => c[i])),
              });
            }

            // Bottom rule while recording: "● 00:04 ▁▂█…" (live level), a spinner while starting/finalizing or without levels.
            function recBar(room: number): string {
              if (rec === "starting" || rec === "finalizing") return ` ${spinner(tickN)} ${rec === "starting" ? "starting" : "finalizing"} `;
              const wave = recLevels.length ? waveform(recLevels, Math.max(8, Math.min(48, room - 14))) : spinner(tickN);
              return ` \x1b[31m●\x1b[39m ${fmtClock(recElapsed)} ${wave} `;
            }

            function render(width: number): string[] {
              if (cachedLines) return cachedLines;
              const lines: string[] = [];
              const w = Math.max(1, width);
              function addWrapped(text: string) { lines.push(...wrapTextWithAnsi(text, w)); }
              function addPrefix(prefix: string, text: string) {
                const pw = visibleWidth(prefix);
                if (pw >= w) { addWrapped(prefix + text); return; }
                const wrapped = wrapTextWithAnsi(text, w - pw);
                const cont = " ".repeat(pw);
                for (let i = 0; i < wrapped.length; i++) lines.push(`${i === 0 ? prefix : cont}${wrapped[i]}`);
              }
              let cursorLine = 0; // line of the cursor row in `lines`
              let editEnd = -1; // line after the active editor's last line (a wrapped row above it makes cursorLine+1+height wrong)
              let rowIdx = 0;
              const recEnd = recElapsed;
              const spansOf = rangesFromMarks(recMarks, recEnd);
              const tags: (Tag | undefined)[] = []; // parallel to `lines`
              const tagFrom = (start: number, tag: Tag) => { for (let k = start; k < lines.length; k++) tags[k] = tag; };
              const pushEditor = (g: number) => { editors[g].render(Math.max(1, w - 6)).forEach((l, off) => { tags[lines.length] = { ed: g, off }; lines.push(`    ${l}`); }); if (g === editorGroup) editEnd = lines.length; };
        // ts = index in `text` where the editable label starts (clicks before it toggle, clicks on it place the caret).
        const row = (text: string, base: "text" | "muted" | "dim", ts?: number, italic = false) => {
          const isCursor = rowIdx === cursor;
          if (isCursor) cursorLine = lines.length;
          const start = lines.length;
          const colored = theme.fg(isCursor ? "accent" : base, text);
          addPrefix(isCursor ? "  > " : "    ", italic ? `\x1b[3m${colored}\x1b[23m` : colored);
          let pos = 0; // map each wrapped line back to its start index in `text`
          for (let k = start; k < lines.length; k++) {
            const part = lines[k].replace(/\x1b\[[0-9;]*m/g, "").slice(ROW_PW);
            const found = part ? text.indexOf(part.trimEnd(), pos) : -1;
            const from = found >= 0 ? found : pos;
            tags[k] = { row: rowIdx, from, ts };
            pos = from + part.trimEnd().length;
          }
          rowIdx++;
        };
              for (let g = 0; g <= n; g++) {
                const isOmega = g === n;
                const spec = isOmega ? undefined : specs[g];
                const nOpt = spec ? spec.options.length : 0;
                if (waveStarts.has(g)) lines.push(theme.fg("dim", " ── more questions, added while this box was open ──"), "");
                const omegaShips = isOmega && (customSel[n].size > 0 || (hasDraft && draftTick)); // Ω holds something that will be sent
                const chosen = !isOmega && isSingle(g) && (selected[g].size > 0 || customSel[g].size > 0); // single choice made: the rest greys out
                const sq = isOmega ? { body: "", quote: [] as string[] } : splitQuote(spec!.question);
                if (spec?.heading && spec.heading !== specs[g - 1]?.heading) addPrefix(" ", theme.fg("accent", `▍${spec.heading}`));
                const titleAt = lines.length;
                const titleText = isOmega ? "" : `${letter(g)}. ${bare(sq.body)}${spec!.rank ? " (rank: 1 = first)" : spec!.multiSelect ? " (multi)" : ""}`;
                addPrefix(" ", isOmega ? theme.fg(omegaShips ? "text" : "muted", "Ω. Anything else?") : rec === "recording" ? `${PURPLE}${titleText}\x1b[39m` : theme.fg("text", titleText));
                for (const ql of sq.quote) addPrefix("    ", theme.fg("dim", ql));
                const spans = isOmega ? undefined : spansOf.get(qkey(g));
                if (spans?.length) addPrefix("    ", theme.fg("dim", `🎙 ${fmtRanges(spans, rec === "recording" ? recEnd : null)}`));
                if (rec === "recording" && !isOmega) tagFrom(titleAt, { qt: g }); // a click on the question = speech from now on belongs to it
                if (hasBrief(g)) {
                  const open = briefOpen.has(g);
                  row(`${open ? "▾" : "▸"} original prompt (Enter ${open ? "folds" : "shows"})`, "muted");
                  if (open) { const start = lines.length; for (const bl of spec!.brief!.split("\n")) addPrefix("      ", theme.fg("muted", bl)); tagFrom(start, { row: rowIdx - 1 }); }
                }
                for (let oi = 0; oi < nOpt; oi++) {
                  const isSel = selected[g].has(oi);
                  const rk = rankIdx(g, { kind: "opt", oi });
                  const box = spec!.rank ? (rk >= 0 ? `[${rk + 1}]` : "[ ]") : spec!.multiSelect ? (isSel ? "☒" : "☐") : (isSel ? "◉" : "◯");
                  const lead = `${box} ${spec!.rank ? alpha(oi) : oi + 1}. `;
                  row(lead + spec!.options[oi].label, chosen && !isSel ? "dim" : "text", lead.length, editedOpts[g].has(oi) || (editorGroup === g && editingOpt === oi));
                  if (spec!.options[oi].description) { const start = lines.length; addPrefix("         ", theme.fg(chosen && !isSel ? "dim" : "muted", spec!.options[oi].description!)); tagFrom(start, { row: rowIdx - 1 }); }
                  if (editorGroup === g && editingOpt === oi) pushEditor(g);
                }
                for (let k = 0; k < customs[g].length; k++) {
                  const rk = rankIdx(g, { kind: "cust", oi: k });
                  const box = isRank(g) ? (rk >= 0 ? `[${rk + 1}]` : "[ ]") : customSel[g].has(k) ? "☒" : "☐";
                  const editingThis = editorGroup === g && editingIdx === k;
                  const lead = isOmega ? `${box} ✎ ` : `${box} ${isRank(g) ? alpha(nOpt + k) : nOpt + k + 1}. ✎ `;
                  row(lead + customs[g][k], isOmega ? (customSel[g].has(k) ? "text" : "muted") : chosen && !customSel[g].has(k) ? "dim" : "text", lead.length);
                  if (editingThis) pushEditor(g);
                }
                const live = !isOmega && rec !== "idle" ? liveText.get(qkey(g)) : undefined; // live transcript, drawn like a custom line
                if (live) addPrefix("    ", theme.fg("text", `🎙 ✎ ${live}`) + (rec === "recording" ? theme.fg("accent", tickN % 2 ? " ▍" : "  ") : theme.fg("dim", " … finishing")));
                const editing = editorGroup === g && editingIdx < 0 && editingOpt < 0;
                row(isOmega ? `✎ type a line + Enter${editing ? " ✎" : ""}` : `${spec?.rank ? alpha(nOpt + customs[g].length) : nOpt + customs[g].length + 1}. custom${editing ? " ✎" : ""}`, chosen ? "dim" : "muted");
                if (editing) pushEditor(g);
                if (isOmega && hasDraft) {
                  const o = draftOpen, dl = draftEditor.getText().split("\n"), tick = draftTick ? "☒" : "☐";
                  const long = dl.length >= 4; // the outliner arrow only starts from 4 lines; shorter text shows whole in one row
                  const one = (dl.length > 1 && !long ? dl.join(" ⏎ ") : dl[0]);
                  row(o ? `${tick} ${long ? "▾ " : ""}input box` : `${tick} ${long ? "▸ " : ""}${one.length > 70 ? one.slice(0, 69) + "…" : one}${long ? ` (+${dl.length - 1} lines)` : ""}`, draftTick ? "text" : "muted");
                  if (o) draftEditor.render(Math.max(1, w - 6)).forEach((l, off) => { tags[lines.length] = { ed: -2, off }; lines.push(`    ${l}`); });
                }
                if (!isOmega) lines.push("");
              }
              lines.push("");
              if (unatt.length) {
                addPrefix(" ", theme.fg("accent", "Unattributed speech (click or Enter: add to the question you were on)"));
                unatt.forEach((t) => row(`🎙 ${t}`, "text"));
                lines.push("");
              }
              row("Submit", "text");
              if (box.track) {
                row(`Submit & Track Session${trackOpen ? "" : "  (type a first message for the session, Enter sends)"}`, "dim");
                if (trackOpen) trackEditor.render(Math.max(1, w - 6)).forEach((l) => lines.push(`    ${l}`));
              }
              if (confirmEmpty) {
                const un = unanswered();
                const what = un.length === n ? "No question has an answer." : `Not answered: ${un.map(letter).join(", ")}.`;
                addPrefix("    ", theme.fg("warning", `${what} Are you sure? y or Enter = send anyway, any other key = back to the questions`));
              }
              if (recNote) addPrefix("    ", theme.fg("warning", recNote));
              if (escHint) addPrefix("    ", theme.fg("warning", "Esc does not leave. Press ⌥Esc (Opt+Esc) to cancel the questions."));
              lines.push("");
              const hintStart = lines.length;
              const hintBefore = lines.length;
              if (hotOpen) addPrefix(" ", theme.fg("dim", "▾ hotkeys — ↑↓ navigate • wheel/PgUp/PgDn scroll • Enter or Space select/toggle (rank questions: next rank; ⌥↑↓ or mouse drag reorders) • custom/Ω rows: just type, Enter adds • on an option or typed line: type or ←→ edits (an option becomes a new typed line), Enter saves (Esc cancels) • click the box toggles, click the text places the caret • input box (under Ω, only if it holds text; the box in front ticks it to go out with the answers, Enter ticks; from 4 lines an arrow appears): → opens it as an editor, Enter or ← at the left edge closes it, ⇧Enter adds a line • ⌘Enter sends everything • Submit to confirm • ⌘Esc (or ⌥Esc) leaves without answering, plain Esc only closes an input • ⌥M (or the Record link in the top rule) records your voice: click a question to say which one you speak about"));
              else addPrefix(" ", theme.fg("dim", "▸ hotkeys"));
              const hintLines = lines.length - hintBefore;
              // Viewport: when content exceeds the terminal, show a window that follows the cursor.
              // Reserve room for what pi draws around the box (status line, editor, footer, widgets)
              // plus our own chrome (2 borders + blank + wrapped hint), so the terminal never scrolls itself.
              const startedLines = startedBlock(started());
              const footerRows = Math.max(1, Number((globalThis as any).__piFooterRows) || 1); // subagent outliner rows grow the footer: reserve them so the bottom border stays on screen
              const titleLines = box.title ? [theme.fg("accent", ` ${box.title}`)] : [];
              const chrome = 2 + 1 + (hintLines + 1) + 10 + (footerRows - 1) + startedLines.length + titleLines.length;
              const avail = Math.max(6, ((tui as any).terminal?.rows ?? 40) - chrome);
              lastAvail = avail;
              const hint = lines.splice(hintStart - 1); // blank + hint, pinned below the window
              let winTags: (Tag | undefined)[] = [];
              if (lines.length > avail) {
                const editorExtra = editorGroup >= 0 ? editors[editorGroup].render(Math.max(1, w - 6)).length : draftOpen ? draftEditor.render(Math.max(1, w - 6)).length : 0;
                const bottom = editEnd >= 0 ? editEnd : cursorLine + 1 + editorExtra;
                if (followCursor) {
                  // One-line margin: the "more above/below" indicators overwrite the edge lines, so keep the cursor clear of them.
                  if (cursorLine - 1 < scrollTop) scrollTop = cursorLine - 1;
                  if (bottom + 1 > scrollTop + avail) scrollTop = bottom + 1 - avail;
                }
                scrollTop = Math.max(0, Math.min(scrollTop, lines.length - avail));
                const above = scrollTop, below = lines.length - scrollTop - avail;
                const win = lines.slice(scrollTop, scrollTop + avail);
                winTags = Array.from({ length: win.length }, (_, k) => tags[scrollTop + k]);
                if (above > 0) { win[0] = theme.fg("dim", ` ↑ ${above} more above`); winTags[0] = undefined; }
                if (below > 0) { win[win.length - 1] = theme.fg("dim", ` ↓ ${below} more below`); winTags[win.length - 1] = undefined; }
                lines.length = 0; lines.push(...win);
              } else { scrollTop = 0; winTags = Array.from({ length: lines.length }, (_, k) => tags[k]); }
              const labels = rec === "idle" ? [otherRecording() ? { id: "other" as const, text: "Stop other recording" } : { id: "record" as const, text: "Record" }] : rec === "recording" ? [{ id: "gui" as const, text: "Switch to GUI" }, { id: "stop" as const, text: "Stop" }] : [];
              const head = headerRule(w, labels, (t) => theme.fg(rec === "idle" ? "dim" : "accent", t), recHint(rec));
              headHits = head.hits;
              const headLines = [head.line, ...titleLines, ...startedLines.map((l) => theme.fg("dim", l)), ...(startedLines.length ? [""] : [])];
              const rd = (globalThis as any).__piRoadmapDots as string | undefined; // roadmap dots (theonething-extension): …/‥/· left in the bottom rule, clickable
              lineTags = [headHits.length ? { hdr: true } as Tag : undefined, ...headLines.slice(1).map(() => undefined), ...winTags, ...hint.map((): Tag => ({ hot: true })), ...(rd ? [{ dots: true } as Tag] : [])];
              lines.unshift(...headLines);
              const prefix = rd ? `── ${rd} ` : "── ";
              const bar = rec === "idle" ? "" : recBar(w - visibleWidth(prefix));
              lines.push(...hint, bar
                ? theme.fg("accent", prefix) + bar + theme.fg("accent", "─".repeat(Math.max(0, w - visibleWidth(prefix) - visibleWidth(bar))))
                : theme.fg("accent", rd ? `── ${rd} ` + "─".repeat(Math.max(0, w - 5)) : "─".repeat(w)));
              cachedLines = lines;
              return lines;
            }

            syncRec(true); // a recording of another box may still run in the daemon
            return { render, invalidate: () => { cachedLines = undefined; }, handleInput, handleMouse, dispose };
          },
        );

        delete (globalThis as any).__piQuestionSource;
        if (result?.adv?.length) ctx.ui.setEditorText("");   // the input box text went out with the answers → no longer in the input box
        else if (draftFinal.trim()) ctx.ui.setEditorText(draftFinal);
        return result;
}

// Ask a batch outside the question tool (remote job questions): same box, own tint/title, plain answers back.
// null = left with ⌥Esc; a question without a pick has empty selected/custom.
// onReady hands out add(specs): later questions join the open box (before Ω); answers then cover every question in box order.
export interface BatchResult { answers: { selected: string[]; custom: string[] }[]; extra: string[]; track?: string }
export async function askBatch(ctx: ExtensionContext, specs: QSpec[],
  opts: { tint?: "remote"; title?: string; track?: boolean; onReady?: (add: (more: QSpec[]) => void) => void } = {}): Promise<BatchResult | null> {
  const { onReady, ...look } = opts;
  const wave = (sp: QSpec[]): Wave => ({ specs: sp, started: [], async_: false, start: 0, resolve: () => {} });
  const box: Box = { waves: [wave(specs)], closed: false, ...look };
  onReady?.((more) => { if (box.closed || !more.length) return; const w = wave(more); box.waves.push(w); box.onAdd?.(w); });
  const raw = await showBox(ctx, box, () => { box.closed = true; });
  if (!raw) return null;
  const all = box.waves.flatMap((w) => w.specs);
  const track = raw.track !== undefined ? { track: raw.track } : {};
  if (raw.none) return { answers: all.map(() => ({ selected: [], custom: [] })), extra: [], ...track };
  return { answers: all.map((sp, g) => ({ selected: raw.sel[g].map((oi) => sp.options[oi].label), custom: raw.cust[g] })), extra: [...raw.cust[all.length], ...raw.adv], ...track };
}

export default function question(pi: ExtensionAPI) {
  // Open the box for a first wave; later waves join through openBox until the box closes.
  async function runBox(ctx: ExtensionContext, signal: AbortSignal | undefined, first: Wave) {
    const box: Box = { waves: [first], closed: false };
    openBox = box;
    const close = () => { box.closed = true; if (openBox === box) openBox = undefined; };
    try { pi.events.emit("question:state", { open: true, text: String(first.specs[0]?.question ?? "").replace(/\s+/g, " ").trim(), background: first.async_ }); } catch { /* no bus */ }
    let raw: Raw = null; let failure: string | undefined;
    try {
      if (await waitUntilReady(ctx, first.async_ ? undefined : signal, box)) raw = await showBox(ctx, box, close);
    } catch (e) { failure = e instanceof Error ? e.message : String(e); }
    finally {
      close();
      try { pi.events.emit("question:state", { open: false, text: "" }); } catch { /* no bus */ }
    }
    deliver(pi, ctx, box.waves, raw, failure);
  }

  pi.registerTool({
    name: "question",
    label: "Question",
    description: "Ask the user one or more questions and let them pick from options. Use when you need user input to proceed. Supports multi-select (set multiSelect:true) and multiple questions in one call. Set rank:true on a question to have the user order its options (1 = most important).",
    parameters: QuestionParams,
    executionMode: "sequential",

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (ctx.mode !== "tui") {
        return { content: [{ type: "text", text: "Error: UI not available (non-interactive mode)" }], details: { questions: params.questions, answers: params.questions.map(() => null) } as QuestionDetails };
      }
      const specs: QSpec[] = params.questions;
      if (specs.length === 0) {
        return { content: [{ type: "text", text: "Error: No questions provided" }], details: { questions: [], answers: [] } as QuestionDetails };
      }
      const started = (params.startedWork ?? []).filter((t) => t.trim());
      const wave: Wave = { specs, started, async_: started.length > 0, start: 0, resolve: () => {} };
      const answered = new Promise<Result>((res) => { wave.resolve = res; });
      const joined = !!openBox && !openBox.closed;
      if (joined) { openBox!.waves.push(wave); openBox!.onAdd?.(wave); }
      else void runBox(ctx, signal, wave);
      if (!wave.async_) return answered;
      return {
        content: [{ type: "text", text: `${joined ? "The questions were added at the bottom of the question box already open on the user's screen" : "Started to work on this in the background: the questions are open on the user's screen"}; their answers will arrive later as a message. Tell the user you started to work on this in the background. Meanwhile do ONLY the work listed in startedWork, nothing that depends on the answers. Take a rollback point (e.g. a git commit or backup copy) before touching files so it can be reverted if the answers change things.` }],
        details: { questions: specs, answers: specs.map(() => null), startedWork: started, pending: true } as QuestionDetails,
      };
    },

    renderCall(args, theme, _context) {
      const qs: QSpec[] = Array.isArray(args.questions) ? args.questions : [];
      const head = theme.fg("toolTitle", theme.bold("question")) + theme.fg("muted", ` (${qs.length} question${qs.length !== 1 ? "s" : ""})`);
      const lines = [head];
      for (const q of qs.slice(0, 3)) {
        const ms = q.rank ? " (rank)" : q.multiSelect ? " (multi)" : "";
        lines.push(theme.fg("dim", `  ${q.question}${ms}`));
        const labels = (q.options || []).map((o: QOption) => o.label);
        if (labels.length) lines.push(theme.fg("dim", `    ${labels.join(", ")}`));
      }
      if (qs.length > 3) lines.push(theme.fg("dim", `  … +${qs.length - 3} more`));
      return new Text(lines.join("\n"), 0, 0);
    },

    renderResult(result, _opts, theme, _context) {
      const d = result.details as QuestionDetails | undefined;
      if (!d) { const t = result.content[0]; return new Text(t?.type === "text" ? t.text : "", 0, 0); }
      if (d.pending) return new Text(theme.fg("warning", "⏳ started to work on this in the background — answers follow as a message") + (d.startedWork?.length ? "\n" + startedBlock(d.startedWork).slice(1).map((l) => theme.fg("dim", l)).join("\n") : ""), 0, 0);
      const lines = d.answers.map((a, i) => {
        if (!a) return theme.fg("warning", `Question ${letter(i)}: cancelled`);
        const parts: string[] = [];
        if (a.ranked?.length) parts.push(theme.fg("accent", a.ranked.map((l, k) => `${k + 1}. ${l}`).join("  ")));
        if (a.selected.length) parts.push(theme.fg("accent", a.selected.join(", ")));
        if (a.custom?.length) parts.push(theme.fg("muted", "(wrote) ") + theme.fg("accent", a.custom.join(" | ")));
        if (parts.length === 0) return theme.fg("warning", `Question ${letter(i)}: skipped`);
        return theme.fg("success", "✓ ") + parts.join(" ");
      });
      if (d.extra?.length) lines.push(theme.fg("success", "✓ ") + theme.fg("muted", "Ω wrote: ") + theme.fg("accent", d.extra.join(" • ")));
      return new Text(lines.join("\n"), 0, 0);
    },
  });
}
