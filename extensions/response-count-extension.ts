// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
// Responses still to read, as a purple number at the bottom of pi's transcript scrollbar.
//
// A response = one turn (a user prompt and everything up to the next prompt). The turn under the viewport
// bottom counts half, every turn below it counts full: half of one turn and one whole turn left → "1" over
// "½" in the last two scrollbar cells. At the end of the transcript nothing shows.
//
// HOW: wraps the transcript ScrollView's scrollbarTrackStyle/scrollbarThumbStyle (the only per-row paint hook
// pi-tui gives an extension). paintScrollbar calls one of them per track row, top-down; a counter, reset by a
// wrapper around tui.doRender at every frame, recovers the row; the first paint of a frame (after layout, so
// scrollTop is current) computes the count, and the last rows return the purple digits instead of the bar.
// Turn starts = OSC 133;A lines carrying the user-message background (same detection as prompt-sidebar).
//
// Shows only while the scrollbar shows: with pi's default `fullscreenScrollbar: "auto"` that is while
// scrolling; set it to "always" for a permanent count. Fullscreen only. Model tokens: zero (TUI only).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { countGlyphs, remainingResponses } from "./response_count.ts";

const OSC133_PROMPT_START = /^\x1b\]133;A(?:\x07|\x1b\\)/;
const PURPLE = (t: string) => `\x1b[1;38;2;200;140;255m${t}\x1b[22;39m`;
const HOOKED = Symbol.for("pi.responseCount.hooked");

interface ScrollViewLike {
  child: { render(width: number): string[] };
  scrollTop: number;
  viewportHeight: number;
  contentHeight: number;
  getContentWidth(width: number): number;
  scrollbarTrackStyle: (t: string) => string;
  scrollbarThumbStyle: (t: string) => string;
  [HOOKED]?: boolean;
}

function isScrollView(n: any): n is ScrollViewLike {
  return !!n && typeof n.getContentWidth === "function" && typeof n.scrollbarTrackStyle === "function" && !!n.child;
}

// First ScrollView in the layout tree = the transcript (other extensions may wrap the root in stacks).
function findTranscript(root: any, depth = 0): ScrollViewLike | undefined {
  if (!root || depth > 6) return undefined;
  if (isScrollView(root)) return root;
  const kids: any[] = Array.isArray(root.children) ? root.children : [];
  for (const k of kids) {
    const hit = findTranscript(k?.component ?? k, depth + 1);
    if (hit) return hit;
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  let tui: any;
  let userBg = "";
  let row = 0;
  let fresh = true;   // set per frame; the first scrollbar paint of the frame computes the count
  let glyphs: string[] = [];
  let rowsKey = "";
  let promptRows: number[] = [];
  let goodWidth = 0;   // last layout width whose render matched; tried first so the transcript caches stay warm
  let lastCompute = 0;

  // Prompt rows of the transcript at the width the layout gave it: the candidate width whose render
  // length matches the ScrollView's measured content height.
  function computePromptRows(sv: ScrollViewLike): number[] {
    const cols = tui?.terminal?.columns ?? 80;
    const key = `${sv.contentHeight}|${cols}`;
    if (key === rowsKey) return promptRows;
    const now = Date.now();
    if (rowsKey && now - lastCompute < 250 && promptRows.length) return promptRows;   // streaming grows the content every frame
    lastCompute = now;
    let lines: string[] = [];
    const widths = [goodWidth, cols, cols - 1, cols - 2, cols - 3, cols - 4].filter((w, i, a) => w > 0 && a.indexOf(w) === i);
    for (const w of widths) {
      try { lines = sv.child.render(sv.getContentWidth(w)); } catch { lines = []; }
      if (lines.length === sv.contentHeight) { goodWidth = w; break; }
    }
    const rows: number[] = [];
    if (userBg) for (let i = 0; i < lines.length; i++) {
      const l = lines[i] ?? "";
      if (OSC133_PROMPT_START.test(l) && l.includes(userBg)) rows.push(i);
    }
    rowsKey = key;
    promptRows = rows;
    return rows;
  }

  // Per frame: reset the row counter and (re)hook the transcript (other extensions may swap the layout root).
  function frameStart(): void {
    row = 0;
    fresh = true;
    const sv = findTranscript(tui?.layoutRoot);
    if (sv) hook(sv);
  }

  function hookFrames(t: any): void {
    if (!t || t[HOOKED] || typeof t.doRender !== "function") return;
    t[HOOKED] = true;
    const orig = t.doRender.bind(t);
    t.doRender = (...a: unknown[]) => { frameStart(); return orig(...a); };
  }

  function hook(sv: ScrollViewLike): void {
    if (sv[HOOKED]) return;
    sv[HOOKED] = true;
    const track = sv.scrollbarTrackStyle.bind(sv);
    const thumb = sv.scrollbarThumbStyle.bind(sv);
    const paint = (t: string, orig: (t: string) => string): string => {
      const h = sv.viewportHeight;
      if (h <= 0) return orig(t);
      if (fresh) {
        fresh = false;
        glyphs = countGlyphs(remainingResponses(computePromptRows(sv), sv.contentHeight, sv.scrollTop, h));
      }
      if (row >= h) row = 0;   // fallback when a frame skipped the reset
      const off = row++;
      const g = off - (h - glyphs.length);
      return g >= 0 && g < glyphs.length && glyphs.length <= h ? PURPLE(glyphs[g]) : orig(t);
    };
    sv.scrollbarTrackStyle = (t) => paint(t, track);
    sv.scrollbarThumbStyle = (t) => paint(t, thumb);
  }

  pi.on("session_start", async (_e, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setWidget(
      "response-count",
      (t: any, theme: any) => {
        tui = t;
        userBg = theme?.bgAnsi?.get("userMessageBg") ?? "";
        if (t?.mode === "fullscreen") { hookFrames(t); frameStart(); }
        return { render: () => [], invalidate: () => { rowsKey = ""; } } as any;
      },
      { position: "above" },
    );
  });
}
