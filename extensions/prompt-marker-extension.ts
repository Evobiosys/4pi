// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Perplexity-style prompt markers in pi's transcript scrollbar gutter.
//
// Each user message in the transcript gets a GREEN mark in the right
// scrollbar gutter, at the vertical position that corresponds to that
// prompt — so you can see at a glance where your prompts sit. Jump between
// them with Ctrl+Shift+Up / Ctrl+Shift+Down (pi's built-in
// previousPrompt / nextPrompt).
//
// HOW: hijacks the transcript ScrollView's `scrollbarTrackStyle` and
// `scrollbarThumbStyle`. `paintScrollbar` (pi-tui layout) calls one of them
// per track row, top to bottom; a closure-held counter recovers the row
// offset, and rows that map to a user-message content-row return the green
// style instead of the default. The marker is painted INTO the gutter —
// exactly the "right sidebar" the user asked for.
//
// WHY NOT AN OVERLAY: pi-tui overlays composite OPAQUELY — a 1-column
// overlay over the transcript blanks that column of text. The scrollbar
// styles are the only per-row paint hook the layout exposes to an
// extension; using them paints into the existing gutter with zero blanking
// and zero conflict with scrollbar drag/click.
//
// SIDE EFFECT: forces the transcript scrollbar to "always" so the gutter
// (and markers) stay visible. Set `fullscreenScrollbar: "auto"` in settings
// to revert (markers then appear only while scrolling).
//
// NOT DELIVERED: hover-expand (Perplexity's tooltip with prompt text +
// time). The scrollbar's mouse handling is internal to pi-tui and exposes
// no per-row hover signal to an extension. Needs a pi-tui paint/mouse hook
// (a fork/PR), not an extension.
//
// Fullscreen (alt-screen) only. Zero model tokens — TUI only.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const OSC133_PROMPT_START = /^\x1b\]133;A(?:\x07|\x1b\\)/;

interface ScrollViewLike {
  setScrollbar(mode: "hidden" | "auto" | "always"): void;
  getContentWidth(width: number): number;
  viewportHeight: number;
  scrollbarTrackStyle: (text: string) => string;
  scrollbarThumbStyle: (text: string) => string;
  child?: { render(width: number): string[] };
}

export default function (pi: ExtensionAPI) {
  let tuiRef: any;
  let sv: ScrollViewLike | undefined;
  let origTrack: ((t: string) => string) | undefined;
  let origThumb: ((t: string) => string) | undefined;
  let green: (t: string) => string = (t) => `\x1b[32m${t}\x1b[39m`;
  let userBg = "";

  let promptRows: number[] = [];
  let contentHeight = 0;
  let counter = 0;
  let lastCompute = 0;

  function maybeRecompute(): void {
    const now = Date.now();
    if (now - lastCompute < 80) return; // throttle: recompute at most ~12×/s
    lastCompute = now;
    if (!sv || !sv.child) return;
    const cols = tuiRef?.terminal?.columns ?? 80;
    const width = sv.getContentWidth(cols);
    const lines = sv.child.render(width);
    contentHeight = lines.length;
    const rows: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!OSC133_PROMPT_START.test(line)) continue;
      // User messages carry the theme's userMessageBg escape; assistant
      // text-only messages also open a prompt zone but have no background.
      if (!userBg || !line.includes(userBg)) continue;
      rows.push(i);
    }
    promptRows = rows;
  }

  function isPromptOffset(offset: number): boolean {
    if (!sv || sv.viewportHeight <= 0 || contentHeight <= 0 || promptRows.length === 0)
      return false;
    // minimap mapping: track offset → content row
    const contentRow = Math.round((offset / sv.viewportHeight) * contentHeight);
    const tol = Math.max(1, contentHeight / sv.viewportHeight); // ~one track cell
    for (const r of promptRows) {
      if (Math.abs(r - contentRow) <= tol) return true;
    }
    return false;
  }

  function styleFor(text: string, orig: (t: string) => string): string {
    maybeRecompute(); // throttled; first style call of a frame refreshes rows
    if (!sv || sv.viewportHeight <= 0) return orig(text);
    if (counter >= sv.viewportHeight) counter = 0;
    const off = counter++;
    return isPromptOffset(off) ? green(text) : orig(text);
  }

  function setup(tui: any, theme: any): void {
    if (tui.mode !== "fullscreen") return;
    const root = tui.layoutRoot;
    const candidate = root?.children?.[0];
    if (!candidate || typeof candidate.getContentWidth !== "function") return;
    sv = candidate as ScrollViewLike;
    tuiRef = tui;
    origTrack = sv.scrollbarTrackStyle.bind(sv);
    origThumb = sv.scrollbarThumbStyle.bind(sv);
    green =
      typeof theme?.fg === "function"
        ? (t: string) => theme.fg("success", t)
        : (t: string) => `\x1b[32m${t}\x1b[39m`;
    userBg = theme?.bgAnsi?.get("userMessageBg") ?? "";
    try {
      sv.setScrollbar("always"); // persistent gutter → persistent markers
    } catch {
      /* ignore */
    }
    sv.scrollbarTrackStyle = (t: string) => styleFor(t, origTrack!);
    sv.scrollbarThumbStyle = (t: string) => styleFor(t, origThumb!);
  }

  pi.on("session_start", async (_e, ctx) => {
    if (ctx.mode !== "tui") return;
    // Capture the TUI via a widget factory (the only non-destructive way an
    // extension gets a TUI reference), then install the style hijack. The
    // widget itself renders nothing.
    ctx.ui.setWidget(
      "prompt-marker",
      (tui: any, theme: any) => {
        setup(tui, theme);
        return { render: () => [], invalidate: () => {}, dispose: () => {} } as any;
      },
      { placement: "aboveEditor" },
    );
  });

  pi.on("session_shutdown", async () => {
    if (sv) {
      try {
        if (origTrack) sv.scrollbarTrackStyle = origTrack;
        if (origThumb) sv.scrollbarThumbStyle = origThumb;
      } catch {
        /* ignore */
      }
    }
    sv = undefined;
    origTrack = undefined;
    origThumb = undefined;
  });
}
