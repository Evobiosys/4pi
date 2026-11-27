// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Draft autosave — persists the unsent editor text so it survives crashes and
 * window closes, and restores it when the session resumes.
 *
 * - On every keystroke (debounced 400 ms trailing, 1 s cap during fast typing)
 *   writes `ctx.ui.getEditorText()` to `<sessionDir>/<sessionId>.draft` (mode 0600).
 *   An empty editor deletes the file.
 * - On the `input` event (interactive submit / queued follow-up) the draft is
 *   consumed → file deleted.
 * - On `session_start` ("startup" covers --continue/--resume/fresh; "resume"
 *   covers mid-session /resume) the draft is read back into the editor. Skipped
 *   for "new"/"fork" (new session id, no draft) and "reload" (editor preserved).
 * - Exposes extension status "draft" = "saved" when a recoverable draft is on
 *   disk; the custom footer renders it as `|saved|` in the expanded statusline.
 *
 * Interactive TUI only — no-op in json/print/rpc modes and `--no-session` runs.
 *
 * Token cost: zero in model context. This is a TUI/disk-only extension: it
 * registers `pi.on()` lifecycle handlers and `ctx.ui.onTerminalInput()` — none
 * of which are injected into the system prompt. The slash commands it would
 * register (none) and its .ts source never reach the model. Only
 * `pi.on()`/`appendSystemPrompt`/`registerTool`/skills/context-files touch
 * context; this uses none of those.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "draft";
const SAVE_DEBOUNCE_MS = 400;
const SAVE_MAX_WAIT_MS = 1000;

export default function (pi: ExtensionAPI) {
	let ui: ExtensionUIContext | undefined;
	let draftFile: string | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let lastSave = 0;
	let hasDraft = false;
	let inputRegistered = false;

	function flush(): void {
		if (timer) { clearTimeout(timer); timer = null; }
		const cur = ui;
		if (!cur || !draftFile) return;
		let text = "";
		try { text = cur.getEditorText() ?? ""; } catch { return; }
		if (text.trim().length === 0) {
			try { rmSync(draftFile, { force: true }); } catch { /* ignore */ }
			if (hasDraft) { hasDraft = false; try { cur.setStatus(STATUS_KEY, undefined); } catch { /* ignore */ } }
		} else {
			try { mkdirSync(dirname(draftFile), { recursive: true }); writeFileSync(draftFile, text, { mode: 0o600 }); } catch { /* ignore */ }
			if (!hasDraft) { hasDraft = true; try { cur.setStatus(STATUS_KEY, "saved"); } catch { /* ignore */ } }
		}
		lastSave = Date.now();
	}

	function scheduleSave(): void {
		if (timer) clearTimeout(timer);
		const elapsed = Date.now() - lastSave;
		const delay = Math.min(SAVE_DEBOUNCE_MS, Math.max(0, SAVE_MAX_WAIT_MS - elapsed));
		timer = setTimeout(() => { timer = null; flush(); }, delay);
	}

	pi.on("session_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		ui = ctx.ui;
		const dir = ctx.sessionManager.getSessionDir();
		const id = ctx.sessionManager.getSessionId();
		draftFile = dir && id ? join(dir, `${id}.draft`) : null;
		if (!inputRegistered) {
			inputRegistered = true;
			ctx.ui.onTerminalInput(() => { scheduleSave(); return undefined; });
		}
		// Reconcile with the draft file on disk. The editor is restored only on a
		// fresh load (startup/resume); reload preserves the editor, and new/fork have
		// a new session id with no draft. The status always reflects disk reality so
		// it cannot go stale across reload or session replacement.
		let onDisk = "";
		if (draftFile) { try { if (existsSync(draftFile)) onDisk = readFileSync(draftFile, "utf8"); } catch { /* ignore */ } }
		if ((event.reason === "startup" || event.reason === "resume") && onDisk.length > 0) {
			try { ctx.ui.setEditorText(onDisk); } catch { /* ignore */ }
		}
		const nowHasDraft = onDisk.length > 0;
		if (nowHasDraft !== hasDraft) {
			hasDraft = nowHasDraft;
			try { ctx.ui.setStatus(STATUS_KEY, nowHasDraft ? "saved" : undefined); } catch { /* ignore */ }
		}
	});

	pi.on("input", (event) => {
		// Only an interactive submit (or queued follow-up) consumes the editor draft;
		// rpc/extension-sourced input doesn't touch the user's typed draft.
		if (event.source !== "interactive") return;
		if (timer) { clearTimeout(timer); timer = null; }
		if (draftFile) { try { rmSync(draftFile, { force: true }); } catch { /* ignore */ } }
		if (hasDraft) { hasDraft = false; try { ui?.setStatus(STATUS_KEY, undefined); } catch { /* ignore */ } }
	});

	pi.on("session_shutdown", () => { flush(); });
}
