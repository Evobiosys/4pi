// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// model_selector_test.ts — drives the real ProviderOutliner (grouping, drag-and-drop, edge
// auto-scroll, ⌥⇧/⌘⇧ moves, persistence) against a scratch HOME it sets up itself.
// Run (from this directory):
//   node --experimental-strip-types model_selector_test.ts
// Self-contained: points HOME at /tmp/pi-ms-home (fixture model-groups.json + fixture token-deal data via
// env PI_MODEL_DEALS_DIR) BEFORE importing the
// extension, and registers a resolve hook mapping @earendil-works/* to pi's node_modules. Nothing
// outside the scratch HOME is written.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { PI_PARENT_URL } from "./test_pi_pkg.ts";

const HOME = "/tmp/pi-ms-home";
mkdirSync(join(HOME, ".pi", "agent"), { recursive: true });
const grp = (label: string, match: string[], extra: Record<string, unknown> = {}) => ({ label, match, ...extra });
writeFileSync(join(HOME, ".pi", "agent", "model-groups.json"), JSON.stringify({ groups: [
  grp("ready · auth + credit", ["greenpt"]), grp("token deals · verified", ["@tokendeals"], { tierTags: true }),
  grp("EU · ranked", ["infomaniak", "evroc", "berget", "greenpt"], { rank: "token-deals" }),
  grp("US-ok privacy", ["claude-bridge"]), grp("local", ["ollama"]), grp("other · pi catalog", ["@rest"], { collapsed: true }),
] }));
// fixture token-deal data (env PI_MODEL_DEALS_DIR): ranks for EU hosts, deal listings for nvidia + openrouter
const DEALS = join(HOME, "deals");
mkdirSync(join(DEALS, "config"), { recursive: true });
mkdirSync(join(DEALS, "data"), { recursive: true });
writeFileSync(join(DEALS, "config", "hosts.json"), JSON.stringify({
  "Host Berget": { registry: "berget", overallRank: 4 }, "Host Evroc": { registry: "evroc", overallRank: 8 },
  "Host Nvidia": { registry: "nvidia", overallRank: 21 }, "Host OpenRouter": { registry: "openrouter", overallRank: 21 },
}));
writeFileSync(join(DEALS, "data", "data.json"), JSON.stringify({ models: [{ host: "Host Nvidia", deal: true }, { host: "Host OpenRouter", deal: true }] }));
process.env.PI_MODEL_DEALS_DIR = DEALS;
writeFileSync(join(HOME, ".pi", "agent", "settings.json"), "{}\n");
process.env.HOME = HOME; // os.homedir() reads $HOME at call time; the extension resolves its paths at import
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith("@earendil-works/")) {
      return next(spec, { ...ctx, parentURL: PI_PARENT_URL });
    }
    return next(spec, ctx);
  },
});
const { matchesKey } = await import("@earendil-works/pi-tui");
const { ProviderOutliner } = await import("./model-selector-extension.ts");
const { moveKeyDir } = await import("./move_keys.ts");
const { homedir } = await import("node:os");

assert.equal(homedir(), HOME, "refusing to run against the real HOME");
const GROUPS = join(homedir(), ".pi", "agent", "model-groups.json");
const cfg = () => JSON.parse(readFileSync(GROUPS, "utf8"));

const tui = { requestRender() {} } as any;
const theme = { fg: (_c: string, t: string) => t } as any;
const kb = { matches: (d: string, k: string) => matchesKey(d, k as any), getEffectiveConfig: () => ({}) } as any;
const models = [
  { provider: "greenpt", id: "glm-5.3", name: "GLM-5.3" }, { provider: "greenpt", id: "glm-5.3-flash", name: "GLM-5.3-Flash" },
  { provider: "claude-bridge", id: "claude-fable-5-1" },
  { provider: "nvidia", id: "z-ai/glm-5.3" }, { provider: "nvidia", id: "nvidia/nemotron-3.5-lightning-30b-a3b" }, { provider: "nvidia", id: "minimaxai/minimax-m3" },
  { provider: "openrouter", id: "google/gemma-4-31b-it:free" }, { provider: "openrouter", id: "inclusionai/ling-3.0-flash-sante:free" },
  { provider: "evroc", id: "zai-org/GLM-5.2" }, { provider: "evroc", id: "moonshotai/Kimi-K3" },
  { provider: "berget", id: "moonshotai/Kimi-K3" }, { provider: "berget", id: "zai-org/GLM-5.3-Flash" }, { provider: "berget", id: "google/gemma-4-31B-it" },
  { provider: "ollama", id: "qwen2.5-coder:7b" },
  { provider: "weirdhost", id: "some/model" },
];

let picked: any;
const open = () => {
  const s = new ProviderOutliner(tui, theme, kb, (m) => (picked = m), models, (p) => p);
  s.setCurrent({ provider: "greenpt", id: "glm-5.3" });
  return s;
};
const priv = (s: any) => s as { rows: any[]; cursorRow: number; scrollTop: number; lineTags: (number | undefined)[]; listTop: number; listBottom: number; edgeTimer: unknown; drag: unknown };
const outline = (s: any): string[] => {
  const out: string[] = [];
  for (const r of priv(s).rows) out.push(r.kind === "header" ? `# ${r.label}` : r.kind === "fold" ? `  [fold] ${r.label}` : r.kind === "provider" ? `  ${r.provider}` : `    ${r.item.id}`);
  return out;
};
const providersOf = (s: any, label: string): string[] => {
  const rows = priv(s).rows;
  const h = rows.findIndex((r) => r.kind === "header" && r.label === label);
  const out: string[] = [];
  for (let i = h + 1; i < rows.length && rows[i].kind !== "header"; i++) if (rows[i].kind === "provider") out.push(rows[i].provider);
  return out;
};
/** Rendered y of a row (after a render). */
const yOf = (s: any, row: number): number => {
  s.render(100);
  const y = priv(s).lineTags.indexOf(row);
  assert.ok(y >= 0, `row ${row} is not in the visible window`);
  return y;
};
const rowOf = (s: any, pred: (r: any) => boolean): number => {
  const i = priv(s).rows.findIndex(pred);
  assert.ok(i >= 0, "row not found");
  return i;
};
const mouse = (s: any, type: string, y: number, extra: Record<string, unknown> = {}) =>
  s.handleMouse({ type, button: "left", x: 2, y, screenX: 2, screenY: y, width: 100, height: 40, shift: false, alt: false, ctrl: false, ...extra });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 1. key chord decoding
assert.equal(moveKeyDir("\x1b[1;4A"), -1, "alt+shift+up");
assert.equal(moveKeyDir("\x1b[1;10B"), 1, "super+shift+down / Apple Terminal meta+shift");
assert.equal(moveKeyDir("\x1b\x1b[1;2A"), -1, "Apple Terminal ESC-prefixed shift+up");
assert.equal(moveKeyDir("\x1b[A"), 0, "plain up is not a move");

// 2. initial grouping (evroc in EU after berget by rank; nvidia/openrouter in deals; fold at the bottom)
let s = open();
assert.deepEqual(providersOf(s, "token deals · verified"), ["nvidia", "openrouter"]);
assert.deepEqual(providersOf(s, "EU · ranked"), ["berget", "evroc"]);
assert.deepEqual(providersOf(s, "local"), ["ollama"]);
assert.ok(priv(s).rows.some((r) => r.kind === "fold" && r.label === "other · pi catalog"), "rest group is folded");
assert.equal(priv(s).rows[priv(s).cursorRow].kind, "model", "opens on the current model row");

// 3. keyboard: ⌥⇧↓ on berget moves it below evroc and persists an explicit EU order
priv(s).cursorRow = rowOf(s, (r) => r.kind === "provider" && r.provider === "berget");
s.handleInput("\x1b[1;4B");
assert.deepEqual(providersOf(s, "EU · ranked"), ["evroc", "berget"]);
const eu = cfg().groups.find((g: any) => g.label === "EU · ranked").match;
assert.ok(eu.indexOf("evroc") < eu.indexOf("berget"), `EU match materialised: ${eu}`);
assert.equal(priv(s).rows[priv(s).cursorRow].provider, "berget", "cursor follows the moved provider");

// 4. keyboard: ⌥⇧↓ on the LAST provider of EU crosses into the next group (US-ok privacy) at its top
s.handleInput("\x1b[1;4B");
assert.deepEqual(providersOf(s, "US-ok privacy"), ["berget", "claude-bridge"]);
assert.ok(!cfg().groups.find((g: any) => g.label === "EU · ranked").match.includes("berget"), "removed from EU match");
assert.ok(cfg().groups.find((g: any) => g.label === "US-ok privacy").match.includes("berget"), "added to US-ok match");
// and back up: ⌥⇧↑ twice → top of US-ok then end of EU
s.handleInput("\x1b[1;4A");
assert.deepEqual(providersOf(s, "EU · ranked"), ["evroc", "berget"]);

// 5. mouse drag: evroc onto the "local" header → first in local
s = open();
let from = rowOf(s, (r) => r.kind === "provider" && r.provider === "evroc");
let to = rowOf(s, (r) => r.kind === "header" && r.label === "local");
let r1 = mouse(s, "press", yOf(s, from));
assert.ok(r1?.capture, "press on a provider captures the drag");
mouse(s, "drag", yOf(s, to));
mouse(s, "release", yOf(s, to));
assert.deepEqual(providersOf(s, "local"), ["evroc", "ollama"]);
assert.deepEqual(providersOf(s, "EU · ranked"), ["berget"]);

// 6. mouse drag: a model within its provider (greenpt: glm-5.3 below glm-5.3-flash) → modelOrder persisted
s = open();
from = rowOf(s, (r) => r.kind === "model" && r.item.id === "glm-5.3");
to = rowOf(s, (r) => r.kind === "model" && r.item.id === "glm-5.3-flash");
mouse(s, "press", yOf(s, from));
mouse(s, "drag", yOf(s, to));
mouse(s, "release", yOf(s, to));
assert.deepEqual(cfg().modelOrder.greenpt, ["glm-5.3-flash", "glm-5.3"]);
assert.deepEqual(outline(s).slice(0, 4), ["# ready · auth + credit", "  greenpt", "    glm-5.3-flash", "    glm-5.3"]);
// dropping a model on another provider's row is a no-op
from = rowOf(s, (r) => r.kind === "model" && r.item.id === "glm-5.3");
to = rowOf(s, (r) => r.kind === "provider" && r.provider === "nvidia");
mouse(s, "press", yOf(s, from));
mouse(s, "drag", yOf(s, to));
mouse(s, "release", yOf(s, to));
assert.deepEqual(cfg().modelOrder.greenpt, ["glm-5.3-flash", "glm-5.3"], "cross-provider model drop ignored");

// 7. edge auto-scroll: expand everything so rows > window, drag to the bottom edge, timer scrolls
s = open();
for (const p of ["nvidia", "openrouter", "berget", "evroc", "ollama"]) (s as any).expanded.add(p);
(s as any).expandedGroups.add("other · pi catalog");
(s as any).buildRows();
assert.ok(priv(s).rows.length > 16, `need more rows than the window: ${priv(s).rows.length}`);
from = rowOf(s, (r) => r.kind === "provider" && r.provider === "greenpt");
mouse(s, "press", yOf(s, from));
mouse(s, "drag", priv(s).listBottom); // pointer at the bottom edge
assert.ok(priv(s).edgeTimer, "edge timer armed");
const before = priv(s).scrollTop;
await sleep(230);
assert.ok(priv(s).scrollTop > before, `auto-scrolled down: ${before} → ${priv(s).scrollTop}`);
mouse(s, "drag", Math.floor((priv(s).listTop + priv(s).listBottom) / 2)); // back inside → stops
assert.equal(priv(s).edgeTimer, undefined, "timer cleared when the pointer leaves the edge");
mouse(s, "release", Math.floor((priv(s).listTop + priv(s).listBottom) / 2));
assert.equal(priv(s).drag, undefined);

// 8. click: provider toggles, model selects
s = open();
to = rowOf(s, (r) => r.kind === "provider" && r.provider === "nvidia");
mouse(s, "click", yOf(s, to), { clickCount: 1 });
assert.ok((s as any).expanded.has("nvidia"), "click expands a provider");
to = rowOf(s, (r) => r.kind === "model" && r.item.id === "z-ai/glm-5.3");
mouse(s, "click", yOf(s, to), { clickCount: 1 });
assert.equal(picked?.id, "z-ai/glm-5.3", "click on a model selects it");

// 9. duck contract: hovering a provider row maps selectedIndex to its first model
s = open();
priv(s).cursorRow = rowOf(s, (r) => r.kind === "provider" && r.provider === "nvidia");
(s as any).syncSelectedIndex();
assert.equal(s.filteredModels[s.selectedIndex].provider, "nvidia");

console.log("model_selector_test: all assertions passed");
console.log(outline(open()).join("\n"));
