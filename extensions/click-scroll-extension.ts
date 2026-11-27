// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Click the input editor's scroll borders to move through the textbox.
//
// When a long prompt overflows the editor viewport, pi draws
// "── ↑ N more ──" in the top border (and "↓ N more" in the bottom).
// These are plain text — not clickable. This extension subclasses the
// editor and turns a border click into a rapid-click burst that SCROLLS THE
// VIEWPORT (the visible field moves, not just the cursor):
//   1 click  → viewport scrolls 1 line
//   2 clicks → scrolls 1 more line (2 total)
//   3 clicks → scrolls all the way (top for ↑, bottom for ↓)
// Clicks within BURST_MS of the last click count as one burst. A click after
// a BURST_MS gap starts a fresh burst. Each click is applied immediately.
//
// How the viewport is moved: pi's editor ties the viewport to the cursor —
// render() re-clamps scrollOffset to keep the cursor visible, so a plain
// cursor move only scrolls when the cursor hits the viewport edge (the
// cursor slides within the visible field instead). To force the field to
// move, we shift BOTH the cursor (by N visual lines, via moveToVisualLine)
// AND scrollOffset (by N), so the cursor keeps the same visual row and the
// whole field shifts under it. render()'s clamp is then a no-op.
//
// Only acts on the scroll indicator itself — top border only while "↑ N more"
// is shown (scrollOffset > 0), bottom border only while "↓ N more" is shown
// (content below the viewport). Clicks anywhere else pass through unchanged.
// The press on an indicator border is also claimed ({handled:true}) so the
// renderer's drag-to-select / release-to-copy never starts on those two
// lines — otherwise the 2nd rapid click flashes a word selection and any
// tiny mouse jiggle copies it to the clipboard.
//
// Mouse only works in fullscreen (alt-screen) mode; in regular mode the
// terminal owns the mouse, so clicks go to the terminal, not pi.
//
// Zero model tokens — TUI only. No system-prompt cost.

import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { wheelStep } from "./wheel_step.ts";

// Multi-click window. Clicks closer than this join the same burst.
const BURST_MS = 500;
// Touchpad wheel over the editor: at most one line per this many ms.
const WHEEL_MS = 60;

// Editor keeps scrollOffset, renderedVisibleLineCount, buildVisualLineMap,
// findCurrentVisualLine, and moveToVisualLine private in its .d.ts. They are
// plain runtime fields/methods, so reach them via a cast.
interface EditorInternals {
  scrollOffset: number;
  renderedVisibleLineCount: number;
  lastWidth: number;
  buildVisualLineMap(width: number): { length: number }[];
  findCurrentVisualLine(visualLines: unknown[]): number;
  moveToVisualLine(visualLines: unknown[], current: number, target: number): void;
}

class ClickScrollEditor extends CustomEditor {
  /** Keep the working spinner in the top border, as session-name-border.ts does; whichever editor loads last must embed it. */
  constructor(tui: any, theme: any, keybindings: any) {
    super(tui, theme, keybindings, { embedWorkingStatus: true });
  }

  /** Bottom rule above SesPrio: `── … ───` while the roadmap holds an open item (flag set by theonething-extension). */
  protected renderBottomBorder(width: number, hiddenLineCount: number): string {
    if (width < 8 || !(globalThis as any).__piRoadmapDots) return super.renderBottomBorder(width, hiddenLineCount);
		const dots = (typeof (globalThis as any).__piRoadmapDots === "string" ? (globalThis as any).__piRoadmapDots : "…") as string;   // …/‥/· by what the roadmap holds
		if (hiddenLineCount > 0) {   // "↓ N more" is shown: the dots still sit at the left end (the label is centred), so the roadmap stays one click away
			const plain = super.renderBottomBorder(width, hiddenLineCount).replace(/\x1b\[[0-9;]*m/g, "");
			return /^─{5}/.test(plain) ? this.borderColor("── … " + plain.slice(5)) : super.renderBottomBorder(width, hiddenLineCount);
		}
    return this.borderColor(`── ${dots} ` + "─".repeat(width - 5));
  }
  // Per-border rapid-click state.
  #topBurst = 0;
  #topAt = 0;
  #bottomBurst = 0;
  #bottomAt = 0;

  #wheelAt = 0;

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel") {
      // Overflowing prompt: the wheel scrolls the field line by line. Otherwise fall through to the transcript.
      const ed = this as unknown as EditorInternals;
      const total = ed.buildVisualLineMap(ed.lastWidth).length;
      if (total <= ed.renderedVisibleLineCount) return super.handleMouse(event);
      const step = wheelStep(event.wheelDelta ?? 0, Date.now(), this.#wheelAt, WHEEL_MS);
      this.#wheelAt = step.at;
      if (step.lines) this.#shiftViewport(step.lines, total);
      return { handled: true };
    }
    if (event.button !== "left")
      return super.handleMouse(event);

    const e = this as unknown as EditorInternals;
    const onTop = event.y === 0;
    const bottomRow = e.renderedVisibleLineCount + 1;
    const onBottom = event.y === bottomRow;

    if (event.type === "press") {
      // Claim the press on an indicator border so the renderer's text
      // selection (drag-to-select / release-to-copy) never starts there.
      // Without this, the 2nd rapid click creates a word selection that
      // copyOnSelect dumps to the clipboard on any tiny mouse jiggle. The
      // release on the same cell still synthesizes a "click" (handled below)
      // so the burst scroll isn't affected.
      if (onTop && e.scrollOffset > 0)
        return { handled: true, focus: true };
      if (onBottom && (globalThis as any).__piRoadmapDots && event.x >= 2 && event.x <= 5)
        return { handled: true, focus: true };   // claim the press on the dots so no text selection starts
      if (onBottom) {
        const total = e.buildVisualLineMap(e.lastWidth).length;
        if (e.scrollOffset + e.renderedVisibleLineCount < total)
          return { handled: true, focus: true };
      }
      return super.handleMouse(event);
    }

    if (event.type !== "click")
      return super.handleMouse(event);

    // the `…` in the bottom rule opens the roadmap (hook published by theonething-extension)
    if (onBottom && (globalThis as any).__piRoadmapDots && event.x >= 2 && event.x <= 5 && typeof (globalThis as any).__piOpenRoadmap === "function") {
      (globalThis as any).__piOpenRoadmap();
      return { handled: true, focus: true };
    }

    const visualLines = e.buildVisualLineMap(e.lastWidth);
    const total = visualLines.length;

    // Top border (local y === 0): only while "↑ N more" is shown.
    if (onTop && e.scrollOffset > 0) {
      this.#burstScroll("top", /* up */ true, total);
      return { handled: true, focus: true };
    }
    // Bottom border: only while "↓ N more" is shown (content below viewport).
    if (onBottom && e.scrollOffset + e.renderedVisibleLineCount < total) {
      this.#burstScroll("bottom", /* up */ false, total);
      return { handled: true, focus: true };
    }
    return super.handleMouse(event);
  }

  /**
   * Apply a rapid-click burst on one border that SCROLLS the viewport.
   * 1st click → 1 line, 2nd → 1 more line, 3rd → all the way to the edge.
   * The cursor is shifted by the same delta so it keeps its visual row and
   * render()'s keep-cursor-visible clamp leaves scrollOffset where we set it.
   */
  #burstScroll(border: "top" | "bottom", up: boolean, total: number): void {
    const now = Date.now();
    const prevAt = border === "top" ? this.#topAt : this.#bottomAt;
    const inBurst = now - prevAt < BURST_MS;
    if (border === "top") {
      if (!inBurst) this.#topBurst = 0;
      this.#topBurst++;
      this.#topAt = now;
    } else {
      if (!inBurst) this.#bottomBurst = 0;
      this.#bottomBurst++;
      this.#bottomAt = now;
    }
    const burst = border === "top" ? this.#topBurst : this.#bottomBurst;

    const delta = burst >= 3
      ? up ? -(this as unknown as EditorInternals).scrollOffset : Infinity   // 3rd+ click: all the way to the edge
      : up ? -1 : 1;
    this.#shiftViewport(delta, total);
  }

  /** Scroll the field by `delta` visual lines (clamped; Infinity = to the end), cursor keeping its row. */
  #shiftViewport(delta: number, total: number): void {
    const e = this as unknown as EditorInternals;
    const visualLines = e.buildVisualLineMap(e.lastWidth);
    const cur = e.findCurrentVisualLine(visualLines);
    const maxScroll = Math.max(0, total - e.renderedVisibleLineCount);
    const newScroll = Math.max(0, Math.min(maxScroll, e.scrollOffset + delta));
    const moved = newScroll - e.scrollOffset;
    if (moved === 0) return;
    const newCur = Math.max(0, Math.min(total - 1, cur + moved));
    e.moveToVisualLine(visualLines, cur, newCur);
    e.scrollOffset = newScroll; // render()'s clamp is a no-op: cursor kept its row
    this.tui.requestRender();
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    ctx.ui.setEditorComponent(
      (tui, theme, keybindings) => { (globalThis as any).__piRequestRender = () => tui.requestRender(); return new ClickScrollEditor(tui, theme, keybindings); },
    );
  });
}
