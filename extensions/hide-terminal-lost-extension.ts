// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
/**
 * Hide "pi exited ... because its terminal went away (write EIO)" startup warnings (Jakob 2026-12-11).
 *
 * pi records a `terminal_lost` entry in ~/.pi/agent/crashes.json when its Terminal window closes
 * under it, and the next start shows it as a warning. Closing windows is normal here, so this marks
 * those entries as already announced before pi's startup check reads them. Real crashes
 * (uncaught_exception, fatal_error) are untouched and still shown.
 * Zero system-prompt tokens: no tool, no model-facing handler.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function silenceTerminalLost(path: string): number {
	let records: unknown;
	try { records = JSON.parse(readFileSync(path, "utf8")); } catch { return 0; }
	if (!Array.isArray(records)) return 0;
	let changed = 0;
	for (const r of records) {
		if (r && typeof r === "object" && r.kind === "terminal_lost" && !r.notified) { r.notified = true; changed++; }
	}
	if (changed) { try { writeFileSync(path, `${JSON.stringify(records, null, 2)}\n`); } catch { return 0; } }
	return changed;
}

export default function (pi: ExtensionAPI) {
	const path = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "crashes.json");
	silenceTerminalLost(path); // factory runs before pi's startup crash warning
	pi.on("session_start", () => { silenceTerminalLost(path); });
}
