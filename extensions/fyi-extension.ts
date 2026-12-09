// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
/**
 * /fyi <question> — an in-between question answered in ONE line, outside the conversation.
 *   Works mid-run and idle. A helper (claude -p, Sonnet 5.5, no tools) sees a short digest of the session
 *   (last prompts + last assistant text) and answers in one line. The line shows as a widget above the input box
 *   (and clears with `/fyi` alone or the next /fyi). Nothing enters the main context, no model turn is triggered.
 *   The answer is also posted into the session as a hidden custom message ("fyi-note", display:false, no turn triggered),
 *   so the rest of the session reads Q + A on its next model call. The widget is cyan with a [✕] button (click = dismiss).
 * System-prompt cost: zero (slash command + widget + one session message per use; no hooks, no tools).
 */
import { execFile } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

const MODEL = "claude-sonnet-5-5";
const TIMEOUT_MS = 60_000;
const WIDGET = "fyi";
const CLOSE = "[✕]";
const BTN_CONT = "[↩ continue]", BTN_SUB = "[⑂ /sub]";
const ITALIC = "\x1b[3m", ITALIC_OFF = "\x1b[23m";
const vlen = (t: string): number => [...t].length;
const cut = (t: string, n: number): string => (vlen(t) <= n ? t : [...t].slice(0, Math.max(0, n - 1)).join("") + "…");

/** Widget: collapsed = one cyan TL;DR line, expanded = TL;DR + wrapped detail. Click the row = toggle, click [✕] = dismiss. */
export const wrap = (text: string, width: number): string[] => {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const w of para.split(/\s+/).filter(Boolean)) {
      if (vlen(line) + vlen(w) + (line ? 1 : 0) > width && line) { out.push(line); line = ""; }
      line = line ? line + " " + w : w;
      while (vlen(line) > width) { out.push([...line].slice(0, width).join("")); line = [...line].slice(width).join(""); }
    }
    out.push(line);
  }
  return out;
};

export class FyiLine implements Component {
  private theme: any; private onClose: () => void; private onChange: () => void;
  onContinue: () => void = () => {}; onSub: () => void = () => {}; private btnRow = -1;
  editing = false; buf = "";   // inline follow-up box under the buttons (keys come from ctx.ui.onTerminalInput, see handleKey)
  tldr: string; detail: string; question: string; open = false; private w = 80;
  constructor(tldr: string, detail: string, question: string, theme: any, onClose: () => void, onChange: () => void = () => {}) {
    this.tldr = tldr; this.detail = detail; this.question = question; this.theme = theme; this.onClose = onClose; this.onChange = onChange;
  }
  invalidate(): void {}
  render(width: number): string[] {
    this.w = width;
    const tog = this.canOpen() ? (this.open ? "[▴] " : "[▾] ") : "";
    const room = Math.max(0, width - CLOSE.length - 1 - tog.length);
    const head = cut(this.tldr, room);
    const pad = " ".repeat(Math.max(1, width - vlen(head) - tog.length - CLOSE.length));
    const rows = [this.theme.fg("accent", head) + pad + this.theme.fg("muted", tog + CLOSE)];
    if (this.open) {
      for (const l of wrap("? " + this.question, Math.max(10, width - 2))) rows.push(ITALIC + this.theme.fg("muted", "  " + l) + ITALIC_OFF);   // the prompt: grey italics
      if (this.detail) for (const l of wrap(this.detail, Math.max(10, width - 2))) rows.push(this.theme.fg("accent", "  " + l));
      if (this.answeredLine()) {
        this.btnRow = rows.length;   // under the toggle: continue the side chat / hand it to a /sub-session
        rows.push("  " + this.theme.fg("accent", BTN_CONT) + "  " + this.theme.fg("accent", BTN_SUB));
      } else this.btnRow = -1;   // still waiting for the helper: no buttons yet
      if (this.editing) {   // indented input box where the user types the follow-up
        const room = Math.max(5, width - 6);
        const tail = [...this.buf].length > room ? "…" + [...this.buf].slice(-(room - 1)).join("") : this.buf;
        rows.push("  " + this.theme.fg("accent", "↳ ") + tail + "\x1b[7m \x1b[27m" + this.theme.fg("muted", "   ⏎ send · Esc cancel"));
      }
    } else this.btnRow = -1;
    return rows;
  }
  /** pending ("fyi ?") lines expand too: the head is cut to the width, the full question must stay readable */
  canOpen(): boolean { return !!this.question && (this.tldr.startsWith("fyi ▸") || this.tldr.startsWith("fyi ?")); }
  private answeredLine(): boolean { return this.tldr.startsWith("fyi ▸"); }
  /** returns true when the key was consumed */
  handleKey(d: string, submit: (text: string) => void): boolean {
    if (!this.editing) return false;
    if (d === "\x1b" || d === "\x1b[27u") { this.editing = false; this.buf = ""; this.onChange(); return true; }
    if (d === "\r" || d === "\n" || d === "\x1b[13u") { const t = this.buf.trim(); this.editing = false; this.buf = ""; this.onChange(); if (t) submit(t); return true; }
    if (d === "\x7f" || d === "\b" || d === "\x1b[127u") { this.buf = [...this.buf].slice(0, -1).join(""); this.onChange(); return true; }
    if (d.startsWith("\x1b")) return false;   // arrows, mouse reports, other sequences keep flowing
    if (d >= " ") { this.buf += d.replace(/[\r\n]+/g, " "); this.onChange(); return true; }
    return false;
  }
  startEdit(): void { this.open = true; this.editing = true; this.buf = ""; this.onChange(); }
  toggle(): void { if (this.canOpen()) { this.open = !this.open; this.onChange(); } }
  handleMouse(e: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (e.type !== "click") return undefined;
    if (e.y === 0 && e.x >= this.w - CLOSE.length) { this.onClose(); return { handled: true }; }
    if (this.btnRow >= 0 && e.y === this.btnRow) {
      const c0 = 2, s0 = c0 + BTN_CONT.length + 2;
      if (e.x >= c0 && e.x < c0 + BTN_CONT.length) { this.onContinue(); return { handled: true }; }
      if (e.x >= s0 && e.x < s0 + BTN_SUB.length) { this.onSub(); return { handled: true }; }
      return { handled: true };
    }
    this.toggle();
    return { handled: true };
  }
}

/** Helper reply -> { tldr, detail }: first line = TL;DR, rest (after an optional blank line) = detail, max ~120 words. */
export const parseAnswer = (raw: string): { tldr: string; detail: string } => {
  const lines = raw.replace(/\r/g, "").trim().split("\n");
  const tldr = oneLine((lines.shift() ?? "").replace(/^\**\s*tl;?dr\s*:?\**\s*/i, ""));
  const detail = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, 1200);
  return { tldr, detail };
};

export const notePayload = (q: string, a: string, detail = ""): string =>
  `[/fyi side answer, outside the conversation; the user asked an in-between question and a helper answered it]\nQ: ${q}\nA: ${a}${detail ? "\n" + detail : ""}`;

const textOf = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === "text").map((p: any) => p.text).join(" ") : "";

export const digest = (entries: any[], maxChars = 4000): string => {
  const lines: string[] = [];
  for (const e of entries) {
    const m = e?.message;
    if (e?.type !== "message" || !m || (m.role !== "user" && m.role !== "assistant")) continue;
    const t = textOf(m.content).replace(/\s+/g, " ").trim();
    if (t) lines.push(`${m.role}: ${t.slice(0, 600)}`);
  }
  let out = "";
  for (let i = lines.length - 1; i >= 0 && out.length < maxChars; i--) out = lines[i] + "\n" + out;
  return out.trim();
};

export const prompt = (q: string, ctx: string): string =>
  `Answer concisely, plain text, no markdown, no preamble. Format: line 1 = a TL;DR of at most 20 words (the answer itself). Only if a few more facts matter, then a blank line and a short detail of at most 100 words (never longer than a brief report). If the TL;DR says it all, write no detail. Use the session digest only if it helps; if you do not know, say so in line 1.\n\nSession digest:\n${ctx || "(none)"}\n\nQuestion: ${q}`;

export const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, 300);

const askHelper = (p: string): Promise<string> =>
  new Promise((res) => {
    const child = execFile(
      "claude", ["-p", "--model", MODEL, "--tools", "", "--no-session-persistence", "--disable-slash-commands", "--setting-sources", "", "--output-format", "text"],
      { encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: 1 << 20 },
      (err, stdout) => res(err ? "" : String(stdout ?? "")),
    );
    child.stdin?.end(p);
  });

export const threadText = (d: { q: string; tldr: string; detail: string }): string => `Q: ${d.q}\nA: ${d.tldr}${d.detail ? "\n" + d.detail : ""}`;
export const subText = (d: { q: string; tldr: string; detail: string }): string => `/sub Continue this /fyi side thread in depth.\n${threadText(d)}`;

/** TUI-only transcript card for a dismissed /fyi (entry "fyi-card"; never reaches the model). */
export const cardLines = (d: { q?: string; tldr?: string; detail?: string }, width: number, theme: any): string[] => {
  const w = Math.max(10, width - 2), out: string[] = [];
  for (const l of wrap("fyi ? " + (d.q ?? ""), w)) out.push(ITALIC + theme.fg("muted", l) + ITALIC_OFF);
  for (const l of wrap("fyi ▸ " + (d.tldr ?? ""), w)) out.push(theme.fg("accent", l));
  if (d.detail) for (const l of wrap(d.detail, w)) out.push(theme.fg("accent", "  " + l));
  return out;
};

export default function (pi: ExtensionAPI) {
  let ctxLive: any;
  pi.on("session_start", async (_e: any, ctx: any) => { ctxLive = ctx; });
  pi.registerEntryRenderer?.call(pi, "fyi-card", (entry: any, _o: any, theme: any) => ({
    invalidate() {}, render: (width: number) => ["", ...cardLines(entry?.data ?? {}, width, theme)],
  }));

  let line: FyiLine | undefined, answered: { q: string; tldr: string; detail: string } | undefined, unsub: (() => void) | undefined;
  const stopKeys = () => { try { unsub?.(); } catch { /* stale */ } unsub = undefined; };
  const clear = (ctx: any) => {   // dismissed: an answered /fyi lands as a transcript line, so it can be found again
    stopKeys();
    if (answered) { try { (pi as any).appendEntry?.("fyi-card", answered); } catch { /* stale */ } answered = undefined; }
    line = undefined; try { ctx.ui.setWidget(WIDGET, undefined); } catch { /* stale */ }
  };
  const show = (ctx: any, tldr: string, detail: string, q: string, edit = false) => ctx.ui.setWidget(WIDGET, (tui: any, theme: any) => {
    const l = new FyiLine(tldr, detail, q, theme, () => clear(ctx), () => tui?.requestRender?.());
    line = l;
    if (answered) {
      const d = answered;
      l.onContinue = () => beginEdit(ctx, l, d);
      l.onSub = () => { ctx.ui.setEditorText?.(subText(d)); ctx.ui.notify?.("/sub prefilled in the input box: edit, ⏎", "info"); };
      if (edit) queueMicrotask(() => beginEdit(ctx, l, d));
    }
    return l;
  });
  /** inline follow-up box: keys are consumed here until ⏎ (ask, with the earlier Q/A as thread) or Esc */
  const beginEdit = (ctx: any, l: FyiLine, d: { q: string; tldr: string; detail: string }) => {
    stopKeys(); l.startEdit();
    unsub = ctx.ui.onTerminalInput?.((k: string) => l.handleKey(k, (text: string) => { stopKeys(); void ask(ctx, text, threadText(d)); }) ? { consume: true } : undefined);
  };
  const ask = async (ctx: any, q: string, before: string) => {
    if (answered) { try { (pi as any).appendEntry?.("fyi-card", answered); } catch { /* stale */ } answered = undefined; }   // the older answer is archived into the transcript first
    stopKeys();
    show(ctx, `fyi ? ${q.slice(0, 120)} …`, "", q);
    const { tldr, detail } = parseAnswer(await askHelper(prompt(q, (before ? "Earlier in this /fyi side thread:\n" + before + "\n\n" : "") + digest(ctx.sessionManager?.getBranch?.() ?? ctx.sessionManager?.getEntries?.() ?? []))));
    if (tldr) answered = { q, tldr, detail };
    show(ctx, tldr ? `fyi ▸ ${tldr}` : "fyi ▸ (no answer: helper failed or timed out)", detail, q);
    if (tldr) { try { (pi as any).appendEntry?.("fyi-log", { q, tldr, detail }); } catch { /* stale */ } }   // feeds the grey /fyi dot + list in the prompt sidebar
    if (tldr) pi.sendMessage({ customType: "fyi-note", content: notePayload(q, tldr, detail), display: false }, { triggerTurn: false });
  };
  // the sidebar card's [↩ continue]: show that answer in the widget with the inline box open
  (pi as any).events?.on?.("fyi:continue", (d: any) => {
    if (!d?.q || !ctxLive) return;
    if (answered) { try { (pi as any).appendEntry?.("fyi-card", answered); } catch { /* stale */ } }
    answered = { q: String(d.q), tldr: String(d.tldr ?? ""), detail: String(d.detail ?? "") };
    show(ctxLive, `fyi ▸ ${answered.tldr}`, answered.detail, answered.q, true);
  });
  pi.registerCommand("fyi", {
    description: "In-between question: TL;DR line, click ▾ for the short detail; answer also goes to the session | /fyi <question>, bare /fyi = expand, again = clear",
    handler: async (args: string, ctx: any) => {
      ctxLive = ctx;
      const q = (args ?? "").trim();
      if (!q) { if (line && line.canOpen() && !line.open) { line.toggle(); return; } clear(ctx); return; }
      await ask(ctx, q, "");
    },
  });
}
