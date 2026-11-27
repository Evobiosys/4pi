// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// pi-claude-bridge models.ts must give future Claude models the context window Anthropic publishes.
import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

// Third-party file: skipped unless the pi-claude-bridge package is installed; nothing happens at import time without it.
const SRC = `${homedir()}/.pi/agent/npm/node_modules/pi-claude-bridge/src/models.ts`;
const have = existsSync(SRC);
const t = (name: string, fn: () => void) => test(name, { skip: have ? false : "pi-claude-bridge is not installed" }, fn);
const dir = have ? mkdtempSync(join(tmpdir(), "bridge-win-")) : "";
const winFile = join(dir, "w.json");
let m: any;
if (have) {
	copyFileSync(SRC, join(dir, "models.mts"));
	process.env.PI_CLAUDE_MODEL_WINDOWS = winFile;
	m = await import(join(dir, "models.mts"));
}
const S = { plan: "max" as const, longContextExtraUsage: false };
const docs = (models: object) => writeFileSync(winFile, JSON.stringify({ models }));

t("future model published at 1M gets [1m] and 1M", () => {
	docs({ "claude-fable-9-9": { name: "Claude Fable 9.9", contextWindow: 1_000_000, maxTokens: 128_000 } });
	assert.deepEqual(m.resolveClaudeCodeRuntimeModel({ id: "claude-fable-9-9" }, S), { cliModelId: "claude-fable-9-9[1m]", contextWindow: 1_000_000 });
});

t("future model published at 200K stays bare 200K", () => {
	docs({ "claude-fable-9-9": { contextWindow: 200_000 } });
	assert.deepEqual(m.resolveClaudeCodeRuntimeModel({ id: "claude-fable-9-9" }, S), { cliModelId: "claude-fable-9-9", contextWindow: 200_000 });
});

t("unknown and unpublished model keeps the safe 200K default", () => {
	docs({});
	assert.equal(m.resolveClaudeCodeRuntimeModel({ id: "claude-fable-9-9" }, S).contextWindow, 200_000);
});

t("missing windows file does not break resolution", () => {
	process.env.PI_CLAUDE_MODEL_WINDOWS = join(dir, "absent.json");
	assert.equal(m.resolveClaudeCodeRuntimeModel({ id: "claude-fable-9-9" }, S).contextWindow, 200_000);
	process.env.PI_CLAUDE_MODEL_WINDOWS = winFile;
});

t("forceTwoHundredK still wins over a published 1M", () => {
	docs({ "claude-fable-9-9": { contextWindow: 1_000_000 } });
	assert.equal(m.resolveClaudeCodeRuntimeModel({ id: "claude-fable-9-9" }, { ...S, forceTwoHundredK: ["claude-fable-9-9"] }).contextWindow, 200_000);
});

t("model missing from pi-ai catalog is synthesized with published name, window, output", () => {
	docs({ "claude-fable-9-9": { name: "Claude Fable 9.9", contextWindow: 1_000_000, maxTokens: 128_000 } });
	const built = m.buildModels([{ id: "claude-fable-5-1", name: "Claude Fable 5.1", contextWindow: 200_000, maxTokens: 64_000, reasoning: true, input: ["text"] }]);
	const f = built.find((x: any) => x.id === "claude-fable-9-9");
	assert.equal(f.name, "Claude Fable 9.9");
	assert.equal(f.contextWindow, 1_000_000);
	assert.equal(f.maxTokens, 128_000);
	assert.equal(built[0].id, "claude-fable-9-9", "newest sorts first");
});

t("brand-new family absent from catalog is still registered", () => {
	docs({ "claude-zeta-1-0": { name: "Claude Zeta 1.0", contextWindow: 1_000_000, maxTokens: 64_000 } });
	const built = m.buildModels([]);
	assert.equal(built[0].id, "claude-zeta-1-0");
	assert.equal(built[0].contextWindow, 1_000_000);
});
