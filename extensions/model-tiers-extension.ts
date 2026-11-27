// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// model-tiers-extension.ts — tier hotkeys inside pi's model selector (ctrl+l and /model menu).
//
// While the model selector is open (hovering a model):
//   opt+h / opt+s / opt+o / opt+f → pin the hovered model as that tier's default (single)
//   opt+v                         → toggle the hovered model in the v pool (several models)
//
// The keys are consumed ONLY while the model selector is open. Everywhere else they keep
// their normal meaning (editor: alt+f word-right, alt+s stash menu, …) — the raw-input
// listener returns without consuming when the selector component isn't found.
//
// Store: ~/.pi/agent/model-tiers.json  →  { h:{provider,id}, s:{…}, o:{…}, f:{…}, v:[{…}] }
// Inspect with /tiers.
//
// Zero model tokens: onTerminalInput + setWidget + registerCommand only, never injected.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, matchesKey, type TUI } from "@earendil-works/pi-tui";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { tiersInfoText } from "./tier_info.ts";
import { approvalsReport } from "./tier_commands.ts";
import { loadApprovals, loadProviderFacts, loadSuggestions } from "./stores.ts";

const TIER_KEYS = ["alt+h", "alt+s", "alt+o", "alt+f", "alt+v"] as const;
const STORE_PATH = join(homedir(), ".pi", "agent", "model-tiers.json");

type Ref = { provider: string; id: string };
type Store = { h?: Ref; s?: Ref; o?: Ref; f?: Ref; v?: Ref[] };

let ui: any; // ExtensionUIContext (tui mode)
let tui: TUI | undefined;
let unsubInput: (() => void) | undefined;

function readStore(): Store {
  try {
    return JSON.parse(readFileSync(STORE_PATH, "utf8")) as Store;
  } catch {
    return {};
  }
}

function writeStore(store: Store): void {
  try {
    writeFileSync(STORE_PATH, JSON.stringify(store, null, 2) + "\n");
  } catch {
    ui?.notify?.("model-tiers: could not write store", "error");
  }
}

function refKey(m: Ref): string {
  return `${m.provider}/${m.id}`;
}

// Duck-typed ModelSelectorComponent hunt: the one component in the tree that has a
// filteredModels array, a selectedIndex, and a searchInput. Covers the normal tree AND
// ctx.ui.custom overlays (they live in tui.overlayStack, not children). Survives pi updates
// as long as those field names hold; a miss simply means "not open" → keys pass through.
function findModelSelector(root: any, depth = 0): any {
  if (!root || depth > 25) return undefined;
  if (Array.isArray(root.filteredModels) && typeof root.selectedIndex === "number" && root.searchInput) return root;
  for (const child of root.children ?? []) {
    const hit = findModelSelector(child, depth + 1);
    if (hit) return hit;
  }
  for (const entry of root.overlayStack ?? []) {
    const hit = findModelSelector(entry?.component, depth + 1);
    if (hit) return hit;
  }
  return undefined;
}

function hoveredModel(): Ref | undefined {
  const sel = tui ? findModelSelector(tui) : undefined;
  const model = sel?.filteredModels?.[sel.selectedIndex]?.model;
  if (!model || typeof model.provider !== "string" || typeof model.id !== "string") return undefined;
  return { provider: model.provider, id: model.id };
}

function applyTier(tier: string, ref: Ref): void {
  const store = readStore();
  if (tier === "v") {
    const pool = store.v ?? [];
    const i = pool.findIndex((m) => m.provider === ref.provider && m.id === ref.id);
    if (i >= 0) {
      pool.splice(i, 1);
      ui?.notify?.(`tier v − ${refKey(ref)} (${pool.length} in pool)`, "info");
    } else {
      pool.push(ref);
      ui?.notify?.(`tier v + ${refKey(ref)} (${pool.length} in pool)`, "info");
    }
    store.v = pool;
  } else {
    const cur = store[tier as "h" | "s" | "o" | "f"];
    const same = cur && cur.provider === ref.provider && cur.id === ref.id;
    store[tier as "h" | "s" | "o" | "f"] = ref;
    ui?.notify?.(same ? `tier ${tier} = ${refKey(ref)} (unchanged)` : `tier ${tier} → ${refKey(ref)}`, "info");
  }
  writeStore(store);
}

function handleRawInput(data: string): { consume: boolean } | undefined {
  if (!tui) return undefined;
  const key = TIER_KEYS.find((k) => matchesKey(data, k));
  if (!key) return undefined;
  const sel = findModelSelector(tui);
  if (!sel) return undefined; // selector not open → key keeps its normal meaning
  const ref = hoveredModel();
  if (!ref) {
    ui?.notify?.("model-tiers: no model hovered", "warning");
    return { consume: true };
  }
  applyTier(key.slice(4), ref);
  return { consume: true };
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_e, ctx) => {
    if (ctx.mode !== "tui") return;
    ui = ctx.ui;
    tui = undefined;
    try {
      // The widget factory runs synchronously inside setWidget — capture the TUI, then remove.
      ui.setWidget("model-tiers-capture", (t: TUI) => {
        tui = t;
        return new Container();
      });
      ui.setWidget("model-tiers-capture", undefined);
    } catch {
      /* non-interactive or API drift — hotkeys stay off, keys unaffected */
    }
    try {
      unsubInput = ui.onTerminalInput?.(handleRawInput);
    } catch {
      /* ditto */
    }
  });

  pi.on("session_shutdown", async () => {
    try {
      unsubInput?.();
    } catch {
      /* ignore */
    }
    unsubInput = undefined;
    ui = undefined;
    tui = undefined;
  });

  pi.registerCommand("tiers", {
    description: "Show pinned tier models (h/s/o/f single, v pool), approved/unapproved lists and open research suggestions",
    handler: async (_args, ctx) => {
      const store = readStore();
      const lines: string[] = [];
      for (const t of ["h", "s", "o", "f"] as const) {
        lines.push(`tier ${t}: ${store[t] ? refKey(store[t]!) : "(none)"}`);
      }
      lines.push(`tier v (${store.v?.length ?? 0}): ${store.v?.length ? store.v.map(refKey).join(", ") : "(empty pool)"}`);
      lines.push("", tiersInfoText(), "");
      try { lines.push(approvalsReport(loadApprovals().data, loadSuggestions(), Object.fromEntries(Object.entries(loadProviderFacts().data).map(([k, v]) => [k, v.name ?? k]))), ""); } catch { /* stores unreadable: skip the lists */ }
      lines.push("pin: opt+h/s/o/f · pool: opt+v — while hovering a model in ctrl+l or /model");
      if (ctx.mode === "tui") ctx.ui.notify(lines.join("\n"), "info");
      else console.log(lines.join("\n"));
    },
  });
}
