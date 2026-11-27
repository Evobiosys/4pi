// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Hold the transcript at the just-sent prompt; follow only if the user scrolls down.
//
// Vanilla pi glues the transcript to the bottom (ScrollView follow:"end"), so
// streamed output drags the view down while the agent works. Here:
//
//   prompt sent → the first frame showing it renders as vanilla (prompt at the
//     bottom edge); right then following is switched off. Output piles up
//     below; pi's native "↓ Jump to latest message" pill shows.
//   user scrolls (wheel / paging / ctrl+end / pill / scrollbar) → hold released;
//     reaching the bottom re-engages vanilla following.
//   next prompt while still held → jump to the end first, so the new prompt is
//     visible, then hold again. A user who scrolled away keeps their spot.
//
// Mechanism: scrollTo(top, { disableFollow: true }) stops following without
// moving a pixel. While held, any vanilla re-follow (e.g. content briefly
// shrinking, which clamps scrollTop to the end) is suppressed again.
//
// State lives on the ScrollView, not in this closure, so /reload swaps state
// cleanly: the hooks installed once keep reading the current values.
//
// Hold position: the frame showing the prompt ends at the prompt box's last
// row. The held view then shows TAIL_ROWS more rows below it (the assistant's
// leading blank row + "Thinking...") and stays put. Until those rows exist
// they are reserved as blank padding (layout height inflated), so the pill
// has its own row right from the start.
//
// Pill placement: pi draws the pill on the transcript's last row, which is text
// when held at the prompt. lowerPill() moves it onto the blank row just above
// the input box's top border.
//
// Zero model tokens — TUI only. No system-prompt cost.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface FreezeState {
  armedAt?: number; // transcript height at agent_start; next taller frame shows the prompt
  targetBottom?: number; // held view grows to show rows up to here, then settles
  held: boolean;    // frozen by us, user hasn't scrolled since
  internal: boolean; // our own scroll call in progress
}

type ScrollViewLike = {
  scrollTop: number;
  contentHeight: number;
  isFollowingEnd: boolean;
  scrollTo(top: number, options?: { disableFollow?: boolean }): void;
  scrollBy(lines: number): number;
  scrollToEnd(): void;
  scrollToStart(): void;
  updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): void;
  __scrollFreeze?: FreezeState;
};

// Rows kept visible below the prompt box: blank row (pill) + "Thinking...".
const TAIL_ROWS = 2;

const hold = (sv: ScrollViewLike, s: FreezeState, top: number) => {
  s.internal = true;
  sv.scrollTo(top, { disableFollow: true });
  s.internal = false;
};

// Wrappers are rebuilt from pi's prototype methods whenever a different load
// of this file (token) meets the object, so /reload replaces old hooks instead
// of stacking on them or leaving them in place.
function install(sv: ScrollViewLike & { __scrollFreezeBy?: object }, token: object): FreezeState {
  const s: FreezeState = sv.__scrollFreeze ?? { held: false, internal: false };
  sv.__scrollFreeze = s;
  if (sv.__scrollFreezeBy === token) return s;
  sv.__scrollFreezeBy = token;
  const proto = Object.getPrototypeOf(sv);

  for (const name of ["scrollTo", "scrollBy", "scrollToEnd", "scrollToStart"] as const) {
    const orig = (proto[name] as (...a: unknown[]) => unknown).bind(sv);
    (sv as any)[name] = (...args: unknown[]) => {
      if (!s.internal) { s.held = false; s.armedAt = undefined; s.targetBottom = undefined; } // user moved
      return orig(...args);
    };
  }

  const origLayout = (proto.updateLayout as ScrollViewLike["updateLayout"]).bind(sv);
  sv.updateLayout = (contentHeight, viewportHeight, requestRender) => {
    if (s.armedAt !== undefined && contentHeight > s.armedAt) {
      s.armedAt = undefined;
      s.held = true;
      s.targetBottom = contentHeight + TAIL_ROWS;
    }
    if (s.held && s.targetBottom !== undefined && contentHeight >= s.targetBottom) s.targetBottom = undefined;
    // Blank rows reserved below the prompt until real content fills them.
    const pad = s.held && s.targetBottom !== undefined ? s.targetBottom - contentHeight : 0;
    origLayout(contentHeight + pad, viewportHeight, requestRender);
    if (!s.held) return;
    let top = sv.scrollTop;
    if (s.targetBottom !== undefined) top = Math.max(top, s.targetBottom - viewportHeight);
    if (top !== sv.scrollTop || sv.isFollowingEnd) hold(sv, s, top);
  };
  return s;
}

// pi's renderer method (private in the .d.ts, plain at runtime).
type Compositor = (this: any, screen: string[], layout: unknown, width: number) => string[];

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

// pi draws the pill on the transcript's last row; when a blank row follows (the
// gap above the input border) it moves down onto that row. Method: learn the
// row from a first pass, swap it with the blank row below, let pi draw again,
// swap back; the click target moves down with it.
function lowerPill(tui: any, token: object): void {
  if (tui.__pillLoweredBy === token) return;
  const proto = Object.getPrototypeOf(tui);
  const orig: Compositor | undefined = proto?.compositeScrollToEndIndicator;
  if (typeof orig !== "function") return;
  tui.compositeScrollToEndIndicator = function (this: any, screen: string[], layout: unknown, width: number) {
    const plain = orig.call(this, screen, layout, width);
    const row = this.scrollToEndIndicatorRect?.row;
    if (row === undefined || row + 1 >= screen.length) return plain;
    if ((screen[row + 1] ?? "").replace(ANSI, "").trim() !== "") return plain;
    const swapped = [...screen];
    [swapped[row], swapped[row + 1]] = [swapped[row + 1], swapped[row]];
    const drawn = orig.call(this, swapped, layout, width);
    if (!this.scrollToEndIndicatorRect) return plain;
    [drawn[row], drawn[row + 1]] = [drawn[row + 1], drawn[row]];
    this.scrollToEndIndicatorRect.row = row + 1;
    return drawn;
  };
  tui.__pillLoweredBy = token;
}

export default function (pi: ExtensionAPI) {
  let tui: any; // live fullscreen TUI proxy; undefined outside fullscreen
  const token = {}; // identifies this load of the file

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    // Widget factory receives the TUI; renders nothing — pure capture point.
    ctx.ui.setWidget("scroll-freeze-capture", (captured: any) => {
      tui = captured;
      delete tui.__pillLiftedBy; // retire the earlier lift patch
      lowerPill(tui, token); // active from the start, not only after the first prompt
      return { render: () => [] as string[], dispose: () => {} } as any;
    });
  });

  pi.on("agent_start", () => {
    if (!tui || tui.mode !== "fullscreen") return;
    const sv: ScrollViewLike | undefined = tui.getPrimaryScrollView?.();
    if (!sv) return;
    delete tui.__pillLiftedBy; // retire the earlier lift patch
    lowerPill(tui, token); // idempotent; re-applies after a renderer swap or reload
    const s = install(sv, token);
    if (s.held) { // still parked from the last turn: bring the new prompt into view
      s.held = false;
      s.targetBottom = undefined;
      s.internal = true;
      sv.scrollToEnd();
      s.internal = false;
    }
    if (sv.isFollowingEnd) s.armedAt = sv.contentHeight;
  });
}
