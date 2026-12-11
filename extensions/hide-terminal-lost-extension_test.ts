// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silenceTerminalLost } from "./hide-terminal-lost-extension.ts";

const dir = mkdtempSync(join(tmpdir(), "htl-"));
const p = join(dir, "crashes.json");
writeFileSync(p, JSON.stringify([
	{ kind: "terminal_lost", timestamp: "t", message: "write EIO" },
	{ kind: "uncaught_exception", timestamp: "t", message: "boom" },
	{ kind: "terminal_lost", timestamp: "t", message: "write EIO", notified: true },
]));
assert.equal(silenceTerminalLost(p), 1);
const out = JSON.parse(readFileSync(p, "utf8"));
assert.equal(out[0].notified, true);
assert.equal(out[1].notified, undefined, "real crashes stay visible");
assert.equal(silenceTerminalLost(p), 0, "idempotent");
assert.equal(silenceTerminalLost(join(dir, "missing.json")), 0);
writeFileSync(p, "not json");
assert.equal(silenceTerminalLost(p), 0);
console.log("ok hide-terminal-lost");
