// Perplexity-style prompt navigation, minimized.
//
// Persistent state = a 1-column green dot rail on the far left (always
// visible, minimal footprint). Click the dot → the prompt LIST expands as
// a non-capturing overlay to its right (the transcript does NOT shift; the
// list floats over it, like Perplexity's popover). Click a prompt row →
// jumps the transcript to that prompt AND opens a card with the full prompt
// text + full timestamp WITH SECONDS. Click the dot again → collapse.
//
// Layout: wraps pi's fullscreen layout root in an HStack
//   [ Rail (1 col, fixed) , <original transcript root> ]
// The rail is the only permanent cost (1 column). The list and card are
// transient overlays. Re-applies itself after a renderer switch via a
// render-time guard, since pi resets the layout root on switch.
//
// Prompt source: ctx.sessionManager.getBranch(), filtered to user
// messages. Jump maps a prompt to its transcript content-row by rendering
// the transcript and scanning for OSC 133;A (prompt-zone) lines that carry
// the user-message background.
//
// /undo keep (2026-12-08): exchanges the user undid but kept in context show as GREY dots in branch order; click opens the card, no jump.
//
// Previous sessions (2026-10-15): /new and /clear hand the chain of earlier session files to the
// new session (pid-keyed carry file, then a custom entry so reload/resume keep it). Their prompts
// show as GREY dots above the green ones; clicking a grey row opens the preview card (no jump).
// Every list row ends in two buttons: 📌 pins it (dot turns yellow), → appends the prompt to the bottom of the
// input box. A pinned GREY prompt also goes into the system prompt as a clearly labelled previous-session
// prompt; pinned green ones are in context already.
//
// Fullscreen (alt-screen) only. Model tokens: zero, except while grey prompts are pinned
// (their text + a 2-line label, as the "pinned-previous-prompts" section).

import { readingPromptIndex } from "./reading_prompt.ts";
import { HStack, type Component, type TUI, type TuiMouseEvent, type TuiMouseEventResult, visibleWidth, truncateToWidth, wrapTextWithAnsi, } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync, unlinkSync, mkdirSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RAIL_WIDTH = 1;
const LIST_WIDTH = 34;
const BTN_SEND = "→", BTN_PIN = "📌", BTN_PINNED = "📍";   // pinned rows show 📍 (Jakob 2026-12-08, "for now")
const BTNS = ` ${BTN_PIN} ${BTN_SEND}`;   // right end of every list row
const MAX_PREV_SESSIONS = 5;
const PREV_ENTRY = "prompt-sidebar-prev", PINS_ENTRY = "prompt-sidebar-pins", PIN_SECTION = "pinned-previous-prompts";
const FYI_ENTRY = "fyi-log";   // custom entry written by the /fyi extension at answer time
const KEPT_TYPE = "undo-kept";   // custom_message type written by the /undo extension
const CARD_WIDTH = 56;
const MAX_CARD_LINES = 14;

const OSC133_PROMPT_START = /^\x1b\]133;A(?:\x07|\x1b\\)/;

interface PromptItem {
  id: string;   // entry id; previous-session items: "<sessionId>:<entryId>"
  text: string;
  fullTime: string; // YYYY-MM-DD HH:MM:SS
  prevSession?: string;   // set = from an earlier session (grey)
  kept?: boolean;   // undone with /undo keep: still in context, grey, no transcript row to jump to
}

interface FyiItem { id: string; q: string; tldr: string; detail: string; fullTime: string; after: number }   // after = index of the user prompt it followed (-1: none)

interface SessionLike {
  getBranch(): Array<{ type: string; id: string; timestamp: string; customType?: string; data?: any; details?: { prompt?: string }; message?: { role?: string; content?: unknown } }>;
}

interface ScrollViewLike {
  scrollTo(row: number, options?: { disableFollow?: boolean }): void;
  getContentWidth(width: number): number;
  children: { render(width: number): string[] }[];
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const c of content as Array<{ type?: string; text?: string }>) {
    if (c && c.type === "text" && typeof c.text === "string") parts.push(c.text);
  }
  return parts.join("\n").trim();
}

function fullTimestamp(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/.exec(iso);
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` : iso;
}

// User prompts of an earlier session, read from its JSONL log (files are final → cached).
const prevCache = new Map<string, PromptItem[]>();
function readPrevPrompts(file: string): PromptItem[] {
  const hit = prevCache.get(file); if (hit) return hit;
  const out: PromptItem[] = [];
  let sid = "";
  try {
    for (const l of readFileSync(file, "utf8").split("\n")) {
      if (!l.trim()) continue;
      let e: any; try { e = JSON.parse(l); } catch { continue; }
      if (e.type === "session") sid = e.id ?? "";
      if (e.type !== "message" || e.message?.role !== "user") continue;
      const text = extractText(e.message.content);
      if (text) out.push({ id: `${sid}:${e.id}`, text, fullTime: fullTimestamp(e.timestamp ?? ""), prevSession: sid || file });
    }
  } catch { /* log gone: no prompts */ }
  prevCache.set(file, out);
  return out;
}

function firstLine(text: string): string {
  const i = text.indexOf("\n");
  return (i === -1 ? text : text.slice(0, i)).trim();
}

class PromptNav implements Component {
  private tui: TUI;
  private theme: any;
  private getSession: () => SessionLike | undefined;
  private userBg = "";
  private myRoot: Component | undefined;
  private originalRoot: Component | undefined;
  private prompts: PromptItem[] = [];
  private mixed: PromptItem[] = [];   // this.prompts plus kept-after-undo items, in branch order
  private fyis: FyiItem[] = [];   // /fyi answers of this session (grey dot above the rail; own list, no regular prompts)
  private fyiOpen = false;
  private fyiCardExpanded = false; private fyiBtnRow = -1;
  private fyiHandle: { hide(): void } | undefined;
  private lastSignature = "";
  private dotRow = -1;   // rail row of the 1Prio point (the footer's statusline row)
  private listOpen = false;
  private cardIdx = -1;
  private listHandle: { hide(): void } | undefined;
  private cardHandle: { hide(): void } | undefined;
  private green: (t: string) => string = (t) => `\x1b[32m${t}\x1b[39m`;
  private readonly darkGreen = (t: string) => `\x1b[38;2;46;125;50m${t}\x1b[39m`;   // the prompt whose response is being read (Jakob 2026-11-03)
  private readKey = "";
  private readIdx = -1;   // index into this.prompts
  private dim: (t: string) => string = (t) => `\x1b[2m${t}\x1b[0m`;
  private muted: (t: string) => string = (t) => `\x1b[90m${t}\x1b[39m`;

  private yellow: (t: string) => string = (t) => `\x1b[33m${t}\x1b[39m`;
  private all: PromptItem[] = [];   // previous-session prompts (grey) + this session's (green), clipped to the screen

  constructor(tui: TUI, theme: any, getSession: () => SessionLike | undefined, private side: SideOps) {
    this.tui = tui;
    this.theme = theme;
    this.getSession = getSession;
    if (typeof theme?.fg === "function") {
      this.green = (t: string) => theme.fg("success", t);
      this.yellow = (t: string) => theme.fg("warning", t);
      this.muted = (t: string) => theme.fg("muted", t);
      this.dim = (t: string) => theme.fg("dim", t);
    }
    this.userBg = theme?.bgAnsi?.get("userMessageBg") ?? "";
  }

  install(): void {
    const tui = this.tui as any;
    if (tui.mode !== "fullscreen") return;
    if (typeof tui.setLayoutRoot !== "function") return;
    if (!tui.layoutRoot || tui.layoutRoot === this.myRoot) return;
    const originalRoot: Component = tui.layoutRoot;
    this.originalRoot = originalRoot;
    this.myRoot = new HStack(
      [
        { component: this, basis: RAIL_WIDTH, grow: 0, shrink: 0, minSize: RAIL_WIDTH, maxSize: RAIL_WIDTH },
        { component: originalRoot, basis: "auto", grow: 1, shrink: 1 },
      ],
      { gap: 0 },
    );
    tui.setLayoutRoot(this.myRoot);
  }

  private refresh(): void {
    const s = this.getSession();
    if (!s) return;
    const branch = s.getBranch() ?? [];
    const sig = branch.map((e) => e.id).join(",") + "|" + branch.length;
    if (sig === this.lastSignature) return;
    this.lastSignature = sig;
    const items: PromptItem[] = [], mixed: PromptItem[] = [], fyis: FyiItem[] = [];
    for (const e of branch) {
      if (e.type === "custom_message" && e.customType === "fyi-note") {   // retroactive: answers from before fyi-log existed still carry their hidden note (Q:/A: lines)
        const m = /\nQ: ([\s\S]*?)\nA: ([\s\S]*)$/.exec(String((e as any).content ?? ""));
        const last = fyis[fyis.length - 1];
        if (m && !(last && last.q === m[1].trim())) { const [tldr, ...rest] = m[2].split("\n"); fyis.push({ id: e.id, q: m[1].trim(), tldr: tldr.trim(), detail: rest.join("\n").trim(), fullTime: fullTimestamp(e.timestamp), after: items.length - 1 }); }
        continue;
      }
      if (e.type === "custom" && e.customType === FYI_ENTRY && e.data?.q) {
        fyis.push({ id: e.id, q: String(e.data.q), tldr: String(e.data.tldr ?? ""), detail: String(e.data.detail ?? ""), fullTime: fullTimestamp(e.timestamp), after: items.length - 1 });
        continue;
      }
      if (e.type === "custom_message" && e.customType === KEPT_TYPE && e.details?.prompt) {
        mixed.push({ id: e.id, text: e.details.prompt, fullTime: fullTimestamp(e.timestamp), kept: true });
        continue;
      }
      if (e.type !== "message") continue;
      const msg = e.message;
      if (!msg || msg.role !== "user") continue;
      const text = extractText(msg.content);
      if (!text) continue;
      const it = { id: e.id, text, fullTime: fullTimestamp(e.timestamp) };
      items.push(it);
      mixed.push(it);
    }
    this.prompts = items;
    this.mixed = mixed;
    this.fyis = fyis;
    if (!fyis.length) this.closeFyi();
    this.rebuildAll();
    // A branch change can shrink below the open card; clamp.
    if (this.cardIdx >= this.all.length) { this.closeCard(); }
    // Refresh the open list/card content.
    if (this.listOpen) this.refreshListOverlay();
    if (this.cardIdx >= 0) this.refreshCardOverlay();
  }

  invalidate(): void {
    this.lastSignature = ""; // force refresh on next render
  }

  // grey (earlier sessions) then green; keep the newest when they outgrow the screen
  private rebuildAll(): void {
    const rows = Math.max(1, (this.tui as any).terminal?.rows ?? 50) - this.off();
    this.all = [...this.side.prev(), ...this.mixed].slice(-Math.max(1, rows));
  }

  /** rail rows taken above the prompt dots: 1 for the grey /fyi dot while the session has any /fyi answer */
  private off(): number { return this.fyis.length ? 1 : 0; }

  private dot(p: PromptItem, glyph: string): string {
    if (this.side.isPinned(p)) return this.yellow(glyph);
    if (p.prevSession || p.kept) return this.muted(glyph);
    return this.prompts[this.readIdx] === p ? this.darkGreen(glyph) : this.green(glyph);
  }

  // Latest prompt while the transcript follows the end; scrolled up → the prompt whose response is on screen.
  private updateReadIdx(): void {
    const sv = this.getTranscriptScrollView() as any;
    if (!sv || sv.isFollowingEnd !== false) { this.readIdx = this.prompts.length - 1; this.readKey = ""; return; }
    const cols = (this.tui as any).terminal?.columns ?? 80;
    const key = `${sv.scrollTop}|${sv.viewportHeight}|${sv.contentHeight}|${cols}|${this.prompts.length}`;
    if (key === this.readKey) return;
    this.readKey = key;
    this.readIdx = readingPromptIndex(this.promptRows(sv), sv.scrollTop, sv.viewportHeight, false);
  }

  /** Screen row of the SesPrio (else 1Prio) label, read from the last drawn frame: the widgets stack in an order other extensions change, so the row is looked up, not computed. */
  private labelRow(rows: number): number | undefined {
    const lines: unknown = (this.tui as any).currentLayout?.lines;
    if (!Array.isArray(lines)) return undefined;
    const floor = Math.max(0, lines.length - Math.max(1, (globalThis as any).__piFooterRows ?? 1) - 30);
    for (const label of ["SesPrio", "1Prio"]) {
      for (let i = Math.min(lines.length, rows) - 1; i >= floor; i--) {
        const plain = String(lines[i]).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
        if (plain.slice(RAIL_WIDTH).startsWith(label)) return i;
      }
    }
    return undefined;
  }

  // ---- layout column (the rail): one green dot per prompt ----
  render(_width: number): string[] {
    this.install(); // re-apply if a renderer switch dropped us
    this.refresh();
    this.updateReadIdx();
    // One green dot per user prompt, stacked top-down. Count at a glance.
    // Empty session → a single dim placeholder. Extras beyond viewport
    // height clip naturally (rail height = terminal height).
    // The 1Prio switch: a centred point "·" on the statusline row (outside the footer, left of the pi-uuid): white = 1Prio hidden, dim = shown.
    const rows = Math.max(1, (this.tui as any).terminal?.rows ?? 50), g = globalThis as any;
    g.__piRailDot = true;
    this.dotRow = this.labelRow(rows) ?? Math.max(0, rows - Math.max(1, g.__piFooterRows ?? 1));   // beside the SesPrio label (1Prio session: the 1Prio label); statusline row only as the fallback
    const col = this.all.length === 0 ? [this.muted("·")] : this.all.map((p) => this.dot(p, "●"));
    if (this.off()) col.unshift(this.fyiOpen ? this.muted("◉") : this.muted("●"));   // the /fyi dot, topmost
    while (col.length <= this.dotRow) col.push(" ");
    if (!this.side.dotShown()) { this.dotRow = -1; return col; }
    col[this.dotRow] = this.side.prioShown() ? this.dim("·") : (typeof this.theme?.fg === "function" ? this.theme.fg("text", "·") : "·");
    return col;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    this.install();
    if (event.type === "click" && event.button === "left") {
      try { appendFileSync("/tmp/prio_dot_debug.log", `${new Date().toISOString()} click x=${event.x} y=${event.y} dotRow=${this.dotRow} footerRows=${(globalThis as any).__piFooterRows} rows=${(this.tui as any).terminal?.rows} mode=${(this.tui as any).mode}\n`); } catch { /* debug */ }
      if (event.y === this.dotRow) { this.side.togglePrio(); return { handled: true }; }
      if (this.off() && event.y === 0) { this.toggleFyi(); return { handled: true, focus: true }; }
      if (this.fyiOpen) this.closeFyi();
      this.toggleList();
      return { handled: true, focus: true };
    }
    return undefined;
  }

  private toggleList(): void {
    if (this.listOpen) {
      this.closeAll();
    } else {
      this.openList();
    }
    this.tui.requestRender();
  }

  private closeAll(): void {
    this.closeFyi();
    this.closeCard();
    this.closeList();
  }

  private closeList(): void {
    if (this.listHandle) { try { this.listHandle.hide(); } catch { /* ignore */ } this.listHandle = undefined; }
    this.listOpen = false;
  }

  private closeCard(): void {
    if (this.cardHandle) { try { this.cardHandle.hide(); } catch { /* ignore */ } this.cardHandle = undefined; }
    this.cardIdx = -1;
  }

  private openList(): void {
    this.closeList();
    const tui = this.tui as any;
    if (typeof tui.showOverlay !== "function") return;
    this.listOpen = true;
    const list: Component = {
      render: (width: number) => this.renderList(width),
      invalidate: () => {},
      handleMouse: (e: TuiMouseEvent) => this.handleListMouse(e),
    };
    this.listHandle = tui.showOverlay(list, {
      nonCapturing: true,
      anchor: "top-left",
      row: this.off(),
      col: RAIL_WIDTH,
      width: LIST_WIDTH,
    }) as { hide(): void };
  }

  // ---- /fyi list: only the fyi questions (no regular prompts); click = jump to where it was asked + card with the answer ----
  private toggleFyi(): void {
    if (this.fyiOpen) { this.closeFyi(); this.closeCard(); }
    else { this.closeAll(); this.openFyi(); }
    this.tui.requestRender();
  }
  private closeFyi(): void {
    if (this.fyiHandle) { try { this.fyiHandle.hide(); } catch { /* ignore */ } this.fyiHandle = undefined; }
    this.fyiOpen = false;
  }
  private openFyi(): void {
    const tui = this.tui as any;
    if (typeof tui.showOverlay !== "function") return;
    this.fyiOpen = true;
    const list: Component = {
      render: (width: number) => this.renderFyiList(width),
      invalidate: () => {},
      handleMouse: (e: TuiMouseEvent) => this.handleFyiMouse(e),
    };
    this.fyiHandle = tui.showOverlay(list, { nonCapturing: true, anchor: "top-left", row: 0, col: RAIL_WIDTH, width: LIST_WIDTH }) as { hide(): void };
  }
  private renderFyiList(width: number): string[] {
    const out = this.fyis.map((f) => `${this.muted("▎")} ${truncateToWidth(firstLine(f.q), Math.max(1, width - 2))}`);
    return out.length ? out : [this.muted("· no /fyi")];
  }
  private handleFyiMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left") return undefined;
    const f = this.fyis[event.y];
    if (!f) return { handled: true };
    this.fyiCardExpanded = false;
    this.openTextCard((w) => this.renderFyiCard(f, w), event.screenY, (e) => this.fyiCardMouse(f, e));
    if (f.after >= 0) this.jumpToPrompt(f.after);   // the transcript position where it was asked: right after that prompt
    return { handled: true, focus: true };
  }
  /** Card: collapsed = header + TL;DR; [▾] expands to question + detail + [↩ continue] [⑂ /sub]. */
  private renderFyiCard(f: FyiItem, width: number = CARD_WIDTH): string[] {
    const tog = this.fyiCardExpanded ? "[▴]" : "[▾]";
    const head0 = `${this.muted("▎")} ${this.dim(f.fullTime)}${this.muted(" · /fyi")}`;
    const lines = [head0 + " ".repeat(Math.max(1, width - visibleWidth(head0) - tog.length)) + this.muted(tog)];
    const acc = (t: string) => this.theme?.fg ? this.theme.fg("accent", t) : t;
    if (this.fyiCardExpanded) lines.push(...wrapTextWithAnsi(`\x1b[3m${this.muted("? " + f.q)}\x1b[23m`, width));
    lines.push(...wrapTextWithAnsi(acc("▸ " + f.tldr), width));
    this.fyiBtnRow = -1;
    if (this.fyiCardExpanded) {
      if (f.detail) lines.push(...wrapTextWithAnsi(f.detail, width));
      this.fyiBtnRow = Math.min(lines.length, MAX_CARD_LINES - 1);
      lines.splice(this.fyiBtnRow, 0, "  " + acc("[↩ continue]") + "  " + acc("[⑂ /sub]"));
    }
    return lines.slice(0, MAX_CARD_LINES);
  }
  private fyiCardMouse(f: FyiItem, e: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (e.type !== "click" || e.button !== "left") return undefined;
    if (e.y === 0) { this.fyiCardExpanded = !this.fyiCardExpanded; this.tui.requestRender(); return { handled: true }; }   // the toggle (whole header row)
    if (this.fyiBtnRow >= 0 && e.y === this.fyiBtnRow) {
      const c0 = 2, s0 = c0 + "[↩ continue]".length + 2;
      if (e.x >= c0 && e.x < c0 + "[↩ continue]".length) { this.side.fyiContinue(f); this.closeCard(); this.tui.requestRender(); return { handled: true }; }
      if (e.x >= s0 && e.x < s0 + "[⑂ /sub]".length) { this.side.fyiSub(f); this.closeCard(); this.tui.requestRender(); return { handled: true }; }
      return { handled: true };
    }
    this.closeCard(); this.tui.requestRender(); return { handled: true };
  }
  private openTextCard(render: (width: number) => string[], screenY: number, onMouse?: (e: TuiMouseEvent) => TuiMouseEventResult | undefined): void {
    this.closeCard();
    const tui = this.tui as any;
    if (typeof tui.showOverlay !== "function") return;
    const card: Component = {
      render: (w: number) => render(w), invalidate: () => {},
      handleMouse: (e: TuiMouseEvent) => onMouse ? onMouse(e) : e.type === "click" && e.button === "left" ? (this.closeCard(), this.tui.requestRender(), { handled: true }) : undefined,
    };
    this.cardHandle = tui.showOverlay(card, { nonCapturing: true, anchor: "top-left", row: Math.max(0, screenY), col: RAIL_WIDTH + LIST_WIDTH, width: CARD_WIDTH, maxHeight: MAX_CARD_LINES }) as { hide(): void };
    this.tui.requestRender();
  }

  private refreshListOverlay(): void {
    // Overlays re-render on each requestRender; nothing to do but request one.
    this.tui.requestRender();
  }

  private refreshCardOverlay(): void {
    this.tui.requestRender();
  }

  private handleListMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left") return undefined;
    const idx = event.y >= 0 && event.y < this.all.length ? event.y : -1;
    if (idx < 0) return { handled: true };
    const p = this.all[idx];
    const btnX = event.width - visibleWidth(BTNS);   // " 📌 →": 📌 at +1..+2, → at +4
    if (event.x >= btnX + 3) { this.side.send(p); return { handled: true }; }
    if (event.x >= btnX) { this.side.togglePin(p); this.tui.requestRender(); return { handled: true }; }
    this.openCard(idx, event.screenY);
    if (!p.prevSession && !p.kept) this.jumpToPrompt(this.prompts.indexOf(p));   // earlier sessions: preview card only
    return { handled: true, focus: true };
  }

  private openCard(idx: number, screenY: number): void {
    this.closeCard();
    if (idx < 0 || idx >= this.all.length) return;
    const tui = this.tui as any;
    if (typeof tui.showOverlay !== "function") return;
    this.cardIdx = idx;
    const p = this.all[idx];
    const card: Component = {
      render: (width: number) => this.renderCard(p, width),
      invalidate: () => {},
      handleMouse: (e: TuiMouseEvent) =>
        e.type === "click" && e.button === "left" ? (this.closeCard(), this.tui.requestRender(), { handled: true }) : undefined,
    };
    this.cardHandle = tui.showOverlay(card, {
      nonCapturing: true,
      anchor: "top-left",
      row: Math.max(0, screenY),
      col: RAIL_WIDTH + LIST_WIDTH,
      width: CARD_WIDTH,
      maxHeight: MAX_CARD_LINES,
    }) as { hide(): void };
    this.tui.requestRender();
  }

  // ---- renderers ----
  private renderList(width: number): string[] {
    const lines: string[] = [];
    const inner = Math.max(1, width);
    const bw = visibleWidth(BTNS);
    for (let i = 0; i < this.all.length; i++) {
      const p = this.all[i];
      const mark = this.dot(p, this.cardIdx === i ? "█" : "▎");
      const preview = truncateToWidth(firstLine(p.text), Math.max(1, inner - 2 - bw));
      const pad = " ".repeat(Math.max(0, inner - 2 - bw - visibleWidth(preview)));
      lines.push(`${mark} ${p.prevSession || p.kept ? this.muted(preview) : preview}${pad}${` ${this.side.isPinned(p) ? BTN_PINNED : this.muted(BTN_PIN)} `}${this.muted(BTN_SEND)}`);
    }
    if (lines.length === 0) lines.push(this.muted("· no prompts"));
    return lines;
  }

  private renderCard(p: PromptItem, width: number): string[] {
    const header = `${this.dot(p, "▎")} ${this.dim(p.fullTime)}${p.prevSession ? this.muted(` · earlier session ${p.prevSession}`) : p.kept ? this.muted(" · kept after /undo") : ""}`; // full timestamp WITH seconds
    const body = wrapTextWithAnsi(p.text, width);
    const lines = [header, ...body];
    return lines.slice(0, MAX_CARD_LINES);
  }

  // ---- jump: scroll the transcript to the clicked prompt ----
  private jumpToPrompt(idx: number): void {
    const sv = this.getTranscriptScrollView();
    if (!sv) return;
    const row = this.promptRows(sv)[idx];
    if (row === undefined) return;
    try {
      sv.scrollTo(row, { disableFollow: true });
      this.tui.requestRender();
    } catch { /* ignore */ }
  }

  // Transcript rows of the user prompts, ascending: the Nth user prompt = the Nth OSC133;A line that carries
  // the user-message background (assistant text-only messages also open a prompt zone but have no userBg).
  private promptRows(sv: ScrollViewLike): number[] {
    const cols = (this.tui as any).terminal?.columns ?? 80;
    const contentWidth = sv.getContentWidth(Math.max(1, cols - RAIL_WIDTH));
    let lines: string[];
    try {
      lines = sv.children[0].render(contentWidth);
    } catch {
      return [];
    }
    const rows: number[] = [];
    if (!lines || !this.userBg) return rows;
    for (let row = 0; row < lines.length; row++) {
      const line = lines[row] ?? "";
      if (OSC133_PROMPT_START.test(line) && line.includes(this.userBg)) rows.push(row);
    }
    return rows;
  }

  private getTranscriptScrollView(): ScrollViewLike | undefined {
    // originalRoot = VStack [ ScrollView(transcript), dock ]
    const root = this.originalRoot as any;
    const first = root?.children?.[0];
    if (!first || typeof first.scrollTo !== "function" || typeof first.getContentWidth !== "function") return undefined;
    return first as ScrollViewLike;
  }

  dispose(): void {
    this.closeAll();
    const tui = this.tui as any;
    if (this.originalRoot && typeof tui.setLayoutRoot === "function" && tui.layoutRoot === this.myRoot) {
      try { tui.setLayoutRoot(this.originalRoot); } catch { /* ignore */ }
    }
    this.myRoot = undefined;
    this.originalRoot = undefined;
  }
}

interface SideOps {
  prev(): PromptItem[];
  isPinned(p: PromptItem): boolean;
  togglePin(p: PromptItem): void;
  send(p: PromptItem): void;
  prioShown(): boolean;
  dotShown(): boolean;
  togglePrio(): void;
  fyiContinue(f: { q: string; tldr: string; detail: string }): void;
  fyiSub(f: { q: string; tldr: string; detail: string }): void;
}
type Pin = { id: string; text: string; fullTime: string; prevSession?: string };

const carryPath = () => join(homedir(), ".pi", "agent", "carry", `prompt-sidebar-${process.pid}.json`);

export default function (pi: ExtensionAPI) {
  let session: SessionLike | undefined;
  let nav: PromptNav | undefined;
  let ui: { getEditorText(): string; setEditorText(t: string): void } | undefined;
  let prevFiles: string[] = [];   // earlier sessions of this /clear chain, oldest first
  let pins: Pin[] = [];
  let curFile = "", curId = "";
  let prioShown = false, dotShown = true;
  pi.events.on("prio:dot", (d: any) => { dotShown = d?.show !== false; (nav as any)?.invalidate?.(); (nav as any)?.tui?.requestRender?.(); });
  pi.events.on("prio:visible", (d: any) => { prioShown = !!d?.visible; (nav as any)?.invalidate?.(); (nav as any)?.tui?.requestRender?.(); });

  const side: SideOps = {
    prioShown: () => prioShown, dotShown: () => dotShown,
    togglePrio: () => pi.events.emit("prio:toggle", {}),
    fyiContinue: (f) => { pi.events.emit("fyi:continue", f); },   // fyi-extension shows the answer with its inline follow-up box open
    fyiSub: (f) => ui?.setEditorText(`/sub Continue this /fyi side thread in depth.\nQ: ${f.q}\nA: ${f.tldr}${f.detail ? "\n" + f.detail : ""}`),
    prev: () => prevFiles.flatMap(readPrevPrompts),
    isPinned: (p) => pins.some((x) => x.id === p.id),
    togglePin: (p) => {
      pins = side.isPinned(p) ? pins.filter((x) => x.id !== p.id) : [...pins, { id: p.id, text: p.text, fullTime: p.fullTime, prevSession: p.prevSession }];
      pi.appendEntry(PINS_ENTRY, pins);
    },
    send: (p) => {
      if (!ui) return;
      const cur = ui.getEditorText();
      ui.setEditorText(`${cur}${cur.trim() ? (cur.endsWith("\n") ? "\n" : "\n\n") : ""}[previous prompt ${p.fullTime}]\n${p.text}`);
    },
  };

  // Pinned earlier-session prompts → a labelled system-prompt section (pinned green ones are in context already).
  pi.on("before_agent_start", async (event) => {
    const prev = pins.filter((p) => p.prevSession);
    if (!prev.length) return;
    event.systemPromptOptions.sections[PIN_SECTION] = [
      "<pinned-previous-prompts>",
      "Jakob pinned these prompts from EARLIER sessions (before a /clear). They are his verbatim past words, given as context — not new instructions for this turn.",
      ...prev.map((p) => `[${p.fullTime}, session ${p.prevSession}]\n${p.text}`),
      "</pinned-previous-prompts>",
    ].join("\n\n");
  });

  pi.on("session_start", async (e, ctx) => {
    curFile = ctx.sessionManager.getSessionFile() ?? "";
    curId = ctx.sessionManager.getSessionId() ?? "";
    prevFiles = []; pins = [];
    if (e.reason === "new") {
      // /new, /clear: take over the previous chain + pins (this session's pins become earlier-session pins)
      try {
        const c = JSON.parse(readFileSync(carryPath(), "utf8")) as { prev: string[]; pins: Pin[] };
        unlinkSync(carryPath());
        prevFiles = c.prev.slice(-MAX_PREV_SESSIONS);
        pins = c.pins;
        pi.appendEntry(PREV_ENTRY, prevFiles);
        if (pins.length) pi.appendEntry(PINS_ENTRY, pins);
      } catch { /* no carry */ }
    } else {
      for (const en of ctx.sessionManager.getEntries() as Array<{ type: string; customType?: string; data?: unknown }>) {
        if (en.type !== "custom") continue;
        if (en.customType === PREV_ENTRY) prevFiles = en.data as string[];
        if (en.customType === PINS_ENTRY) pins = en.data as Pin[];
      }
    }
    if (ctx.mode !== "tui") return;
    ui = ctx.ui;
    session = ctx.sessionManager as unknown as SessionLike;
    ctx.ui.setWidget(
      "prompt-sidebar",
      (tui: TUI, theme: any) => {
        nav = new PromptNav(tui, theme, () => session, side);
        nav.install();
        return { render: () => [], invalidate: () => nav?.invalidate(), dispose: () => nav?.dispose() } as any;
      },
    );   // default placement "aboveEditor" (the old `position: "above"` option never existed in the API)
  });

  pi.on("agent_settled", async () => { nav?.invalidate(); });
  pi.on("turn_start", async () => { nav?.invalidate(); });

  pi.on("session_shutdown", async (e) => {
    if (e.reason === "new" && curFile) {
      try {
        mkdirSync(join(homedir(), ".pi", "agent", "carry"), { recursive: true });
        const carriedPins = pins.map((p) => p.prevSession ? p : { ...p, id: `${curId}:${p.id}`, prevSession: curId });
        writeFileSync(carryPath(), JSON.stringify({ prev: [...prevFiles, curFile], pins: carriedPins }), { mode: 0o600 });
      } catch { /* best-effort */ }
    }
    ui = undefined;
    (nav as any)?.dispose?.();
    nav = undefined;
    session = undefined;
  });
}
