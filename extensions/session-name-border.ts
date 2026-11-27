// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Session Name Border — show the session name in the editor's top border, Claude-Code style.
 *
 *   ──────────────────────────────────────────────────────────────── test ─
 *   ❯
 *   ───────────────────────────────────────────────────────────────────────
 *
 * - Idle: session name right-aligned at the end of the top border (`─…─ name ─`),
 *   rendered in the editor's border color so it reads as part of the rule.
 * - Working: the embedded working-status indicator keeps the top border (existing
 *   behavior); the name returns once idle.
 * - Scrolled (↑ N more): the scroll indicator stays on the left, the name on the
 *   right when both fit; otherwise the scroll indicator wins.
 * - No session name (or too narrow) → the default border.
 *
 * Re-renders on `session_info_changed` (e.g. /name, /rename) so the border tracks
 * renames live. Coexists with session-uuid-footer (footer) — different component.
 */

import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";

class NamedBorderEditor extends CustomEditor {
	private readonly getName: () => string;
	private statusActive = false;

	constructor(tui: any, theme: any, keybindings: any, getName: () => string) {
		super(tui, theme, keybindings, { embedWorkingStatus: true });
		this.getName = getName;
	}

	/** Track whether a working/compaction/status indicator currently owns the border. */
	setWorkingStatusIndicator(indicator: any): void {
		super.setWorkingStatusIndicator(indicator);
		this.statusActive = indicator != null;
	}

	/** Hidden rows that hold only whitespace need no "↑/↓ N more" label. */
	private effectiveHidden(dir: "above" | "below", n: number): number {
		if (n <= 0) return 0;
		try {
			const lines: Array<{ text: string }> = (this as any).layoutText((this as any).lastWidth);
			const hidden = dir === "above" ? lines.slice(0, n) : lines.slice(lines.length - n);
			if (hidden.length === n && hidden.every((l) => l.text.trim() === "")) return 0;
		} catch { /* layout unavailable: keep pi's count */ }
		return n;
	}

	/** Bottom border (the rule right above SesPrio): `── … ───` when the roadmap holds an open item
	 *  (flag published by theonething-extension on globalThis; the dots sit in the line itself). */
	protected renderBottomBorder(width: number, hiddenLineCount: number): string {
		hiddenLineCount = this.effectiveHidden("below", hiddenLineCount);
		if (width < 8 || !(globalThis as any).__piRoadmapDots) return super.renderBottomBorder(width, hiddenLineCount);
		const dots = (typeof (globalThis as any).__piRoadmapDots === "string" ? (globalThis as any).__piRoadmapDots : "…") as string;   // …/‥/· by what the roadmap holds
		if (hiddenLineCount > 0) {   // "↓ N more" is shown: the dots still sit at the left end (the label is centred), so the roadmap stays one click away
			const plain = super.renderBottomBorder(width, hiddenLineCount).replace(/\x1b\[[0-9;]*m/g, "");
			return /^─{5}/.test(plain) ? this.borderColor("── … " + plain.slice(5)) : super.renderBottomBorder(width, hiddenLineCount);
		}
		return this.borderColor(`── ${dots} ` + "─".repeat(width - 5));
	}

	protected renderTopBorder(width: number, hiddenLineCount: number): string {
		hiddenLineCount = this.effectiveHidden("above", hiddenLineCount);
		// While the agent is working, the embedded working-status indicator owns the top border.
		if (this.embedWorkingStatus && this.statusActive && width > 0) {
			return super.renderTopBorder(width, hiddenLineCount);
		}

		const name = this.getName();
		const nameWidth = visibleWidth(name);
		// Room for " name ─" (nameWidth + 3) plus at least one leading ─.
		if (nameWidth === 0 || width < nameWidth + 4) {
			return super.renderTopBorder(width, hiddenLineCount);
		}

		const right = ` ${name} ─`;
		const rightWidth = nameWidth + 3;

		if (hiddenLineCount > 0) {
			// Match pi's scroll-border label shape (` ↑ N more `).
			const scroll = ` ↑ ${hiddenLineCount} more `;
			const sw = visibleWidth(scroll);
			if (sw + rightWidth + 1 <= width) {
				const fill = width - sw - rightWidth; // >= 1, separates label and name
				return this.borderColor(scroll + "─".repeat(fill)) + this.borderColor(right);
			}
			return super.renderTopBorder(width, hiddenLineCount);
		}

		const fill = width - rightWidth; // >= 1
		return this.borderColor("─".repeat(fill)) + this.borderColor(right);
	}
}

export default function (pi: ExtensionAPI) {
	let extCtx: ExtensionContext | undefined;
	let tuiRef: { requestRender: () => void } | null = null;

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		extCtx = ctx;
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			tuiRef = tui;
			(globalThis as any).__piRequestRender = () => tui.requestRender();
			return new NamedBorderEditor(tui, theme, keybindings, () => extCtx?.sessionManager.getSessionName() ?? "");
		});
	});

	// Re-render when the session name changes (/name, /rename, /clear-name).
	pi.on("session_info_changed", () => tuiRef?.requestRender());
}
