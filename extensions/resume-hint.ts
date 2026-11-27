// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Resume hint on signal exit.
 *
 * pi prints "To resume this session: pi --session <id>" only on an interactive quit (Ctrl+D, /quit).
 * A SIGTERM/SIGHUP exit (an external kill, /done, window close) skips it, so the session id vanished from
 * the bottom of the terminal. This prints the same two lines at process exit when pi did not.
 * UI untouched; zero system-prompt tokens (no tool, no model-facing handler).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, writeSync } from "node:fs";

const quoteIfNeeded = (v: string): string => (v.length > 0 && !/[^a-zA-Z0-9_\-./~:@]/.test(v) ? v : `'${v.replace(/'/g, "'\\''")}'`);

export default function (pi: ExtensionAPI) {
	let command = "";
	let file = "";
	let printed = false;
	let installed = false;

	const install = (): void => {
		if (installed) return;
		installed = true;
		// Detect pi's own hint so a normal quit does not print it twice.
		const orig = process.stdout.write.bind(process.stdout) as (...a: any[]) => boolean;
		(process.stdout as any).write = (chunk: any, ...rest: any[]) => {
			try { if (String(chunk).includes("To resume this session")) printed = true; } catch { /* ignore */ }
			return orig(chunk, ...rest);
		};
		process.on("exit", () => {
			if (printed || !command || !existsSync(file) || !process.stdout.isTTY) return;
			try { writeSync(1, `\x1b[2mTo resume this session:\x1b[22m\n${command}\n`); } catch { /* terminal gone */ }
		});
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		try {
			const sm: any = ctx.sessionManager;
			const id: string | undefined = sm.getSessionId?.();
			if (!id) { command = ""; return; }
			const args = ["pi"];
			if (sm.usesDefaultSessionDir && !sm.usesDefaultSessionDir()) args.push("--session-dir", quoteIfNeeded(sm.getSessionDir()));
			args.push("--session", id);
			command = args.join(" ");
			file = sm.getSessionFile?.() ?? "";
			install();
		} catch { /* stale ctx */ }
	});
}
