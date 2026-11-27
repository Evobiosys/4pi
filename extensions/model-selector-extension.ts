// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// model-selector-extension.ts — extension-owned model selector on ctrl+l / /models.
//
// OUTLINER view: level 1 = PROVIDERS, grouped by host credit state with separator lines
//   (ready · auth + credit → token deals · verified → EU ranked → US-ok privacy → local →
//   other · pi catalog (folded) → others);
//   level 2 = a provider's models as indented sub-rows, expand/collapse outliner-style.
// Groups come from ~/.pi/agent/model-groups.json (re-read every open — edits apply without
// /reload). Deal listings from the published token-deals data.json (host → registry id via
// hosts.json); EU ranking from hosts.json overallRank.
//
// REORDERING (persisted to model-groups.json, so it sticks across opens):
//   mouse drag  — press on a provider row, drag, release on another provider/header/fold row:
//                 the provider moves within or BETWEEN groups (group membership = its `match`
//                 list, rewritten in place). Press on a model row, drag within its provider:
//                 reorders that provider's models (top-level `modelOrder`). While dragging at
//                 the top/bottom edge of the list window, it auto-scrolls (fast, ~16 rows/s).
//   keyboard    — ⌥⇧↑/↓ (⌘⇧↑/↓ where the terminal forwards ⌘) moves the hovered provider one
//                 place, crossing into the neighbouring group at a group's edge; on a model row
//                 it moves the model within its provider. Shared chord: move_keys.ts.
//   A group with `rank` orders by host rank (its `match` is membership only); dragging inside
//   it materialises the provider order into `match` and drops `rank` — the user owns the order.
//   Unranked groups order by explicit `match` position, then alpha.
//
// Other keys: ↑↓ move (headers skipped) · →/enter expand provider or fold · ←/enter collapse ·
// enter on a model selects it (session-only) · alt+d selects AND persists as default · type to
// search (everything auto-expands; enter on a provider picks its best match) · wheel scrolls ·
// click: provider toggles, fold expands, model selects · esc cancels. ✓ current, "· default".
//
// Mouse needs pi's fullscreen mode (the default tuiMode). Requires "app.model.select": [] in
// keybindings.json so ctrl+l is free. /model still opens the built-in selector (hardcoded).
//
// Duck-typing contract with model-tiers-extension: fields filteredModels (flat model list,
// display order), selectedIndex (hovered model; a provider/fold row maps to its first model),
// searchInput — opt+h/s/o/f pin the hovered model while this is open.
//
// Zero model tokens: registerShortcut + registerCommand + ui.custom only, never injected.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, fuzzyFilter, type Component, type KeybindingsManager, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { moveKeyDir } from "./move_keys.ts";

const SETTINGS_FILE = join(homedir(), ".pi", "agent", "settings.json");
const GROUPS_FILE = join(homedir(), ".pi", "agent", "model-groups.json");
// Optional token-deal data: env PI_MODEL_DEALS_DIR (holding config/hosts.json + data/data.json); absent = no deal listings/ranks.
const DEALS_DIR = process.env.PI_MODEL_DEALS_DIR;
const HOSTS_FILE = DEALS_DIR ? join(DEALS_DIR, "config", "hosts.json") : "";
const DEALS_DATA_FILE = DEALS_DIR ? join(DEALS_DIR, "data", "data.json") : "";
const MAX_VISIBLE = 16;
const EDGE_SCROLL_MS = 60; // auto-scroll tick while dragging at the window edge

interface Ref {
  provider: string;
  id: string;
}
interface Item {
  provider: string;
  id: string;
  model: any;
  group: number;
}
interface GroupDef {
  label: string;
  match?: string[];
  tierTags?: boolean;
  rank?: string;
  /** Whole group renders as one fold row until expanded. */
  collapsed?: boolean;
  /** Local-ISO lower/upper bound for when this group claims members (evaluated at open). */
  after?: string;
  until?: string;
}
interface GroupsConfig {
  raw: any;
  groups: GroupDef[];
  outOfTokens?: { providers?: string[]; until?: string };
  modelOrder: Record<string, string[]>;
}
type Row =
  | { kind: "header"; label: string; group: number }
  | { kind: "fold"; label: string; group: number; items: Item[] }
  | { kind: "provider"; provider: string; group: number; items: Item[] }
  | { kind: "model"; item: Item };
type Drag = { kind: "provider"; provider: string; group: number; to: number } | { kind: "model"; item: Item; to: number };

const DEFAULT_GROUPS: GroupDef[] = [
  { label: "ready · auth + credit", match: ["greenpt"] },
  { label: "token deals · verified", match: ["@tokendeals"], tierTags: true },
  { label: "EU · ranked", match: ["infomaniak", "privatemode-ai", "regolo-ai", "evroc", "berget", "ovhcloud", "scaleway", "mistral", "greenpt"], rank: "token-deals" },
  { label: "US-ok privacy", match: ["claude-bridge"] },
  { label: "local", match: ["ollama"] },
  { label: "other · pi catalog", match: ["@rest"], collapsed: true },
];
const DEFAULT_COMMENT =
  "Ordered groups for ctrl+l / /models. 'match': 'provider', 'provider/model', '@tokendeals' (providers with verified deal listings in the published token-deals data), '@rest' (unclaimed → collapsed catch-all). Explicit match order = display order; 'rank': 'token-deals' sorts the rest by overallRank in the token-deals hosts.json. 'collapsed': true = group renders as one fold row until expanded. Top-level 'outOfTokens' = { providers, until } transient note on those provider rows. 'modelOrder': { provider: [ids] } = per-provider model order. Drag-and-drop / ⌥⇧↑↓ in the picker rewrite 'match' and 'modelOrder' here. Re-read on every picker open.";

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** A group claims members only inside its [after, until) window (local time; absent = unbounded). */
function groupActive(g: GroupDef, now: number): boolean {
  const after = g.after ? new Date(g.after).getTime() : NaN;
  const until = g.until ? new Date(g.until).getTime() : NaN;
  if (!Number.isNaN(after) && now < after) return false;
  if (!Number.isNaN(until) && now >= until) return false;
  return true;
}

/** Groups config + transient out-of-tokens note + model order; self-heals with defaults. */
function loadGroupsConfig(): GroupsConfig {
  const parsed = readJson(GROUPS_FILE);
  const groups: GroupDef[] | undefined = parsed?.groups;
  if (Array.isArray(groups) && groups.every((g) => g && typeof g.label === "string")) {
    const mo = parsed.modelOrder && typeof parsed.modelOrder === "object" ? parsed.modelOrder : {};
    return { raw: parsed, groups, outOfTokens: parsed.outOfTokens, modelOrder: mo };
  }
  const raw = { _comment: DEFAULT_COMMENT, groups: DEFAULT_GROUPS, modelOrder: {} };
  try {
    if (!existsSync(GROUPS_FILE)) writeFileSync(GROUPS_FILE, JSON.stringify(raw, null, 2) + "\n");
  } catch {
    /* read-only fs — defaults still work in memory */
  }
  return { raw, groups: DEFAULT_GROUPS, modelOrder: {} };
}

/** Persist groups/modelOrder back, keeping every other key (_comment, outOfTokens) intact. */
function saveGroupsConfig(cfg: GroupsConfig): boolean {
  try {
    const out = { ...(cfg.raw ?? {}), groups: cfg.groups, modelOrder: cfg.modelOrder };
    if (!out._comment) out._comment = DEFAULT_COMMENT;
    writeFileSync(GROUPS_FILE, JSON.stringify(out, null, 2) + "\n");
    return true;
  } catch {
    return false;
  }
}

/** Providers with verified deal listings in the published token-deals data → listing count. */
function loadDealListings(): Map<string, number> {
  const map = new Map<string, number>();
  const hosts = readJson(HOSTS_FILE);
  const data = readJson(DEALS_DATA_FILE);
  const registryOf = new Map<string, string>();
  if (hosts && typeof hosts === "object") {
    for (const [name, h] of Object.entries<any>(hosts)) {
      if (!name.startsWith("_") && h?.registry) registryOf.set(name, String(h.registry));
    }
  }
  if (Array.isArray(data?.models)) {
    for (const m of data.models as any[]) {
      if (!m?.deal || !m?.host) continue;
      const provider = registryOf.get(String(m.host));
      if (provider) map.set(provider, (map.get(provider) ?? 0) + 1);
    }
  }
  return map;
}

/** registry id → overallRank from the token-deals hosts.json (lower wins). */
function loadHostRanks(): Map<string, number> {
  const map = new Map<string, number>();
  const hosts = readJson(HOSTS_FILE);
  if (hosts && typeof hosts === "object") {
    for (const h of Object.values<any>(hosts)) {
      if (h?.registry && typeof h.overallRank === "number") map.set(String(h.registry), h.overallRank);
    }
  }
  return map;
}

function readDefaultRef(): Ref | undefined {
  const s = readJson(SETTINGS_FILE);
  return s?.defaultProvider && s?.defaultModel ? { provider: s.defaultProvider, id: s.defaultModel } : undefined;
}

/** Persist default model to settings.json (same keys the built-in selector writes). */
function writeDefaultRef(ref: Ref): void {
  try {
    const data = readJson(SETTINGS_FILE) ?? {};
    data.defaultProvider = ref.provider;
    data.defaultModel = ref.id;
    writeFileSync(SETTINGS_FILE, JSON.stringify(data, null, 2) + "\n");
  } catch {
    /* best-effort; the session switch still happened */
  }
}

const isTag = (e: string) => e.startsWith("@");
/** Provider named by a match entry ("p" or "p/model"). */
const entryProvider = (e: string) => (isTag(e) ? undefined : e.split("/")[0]);

export class ProviderOutliner implements Component {
  searchInput: Input;
  /** Flat model list in display order (duck-typed by model-tiers). */
  filteredModels: Item[] = [];
  /** Index into filteredModels of the hovered model (provider/fold row → its first model). */
  selectedIndex = 0;

  private models: any[];
  private cfg!: GroupsConfig;
  private allModels: Item[] = [];
  private groupLabels: string[] = [];
  private groupTierTags: boolean[] = [];
  private groupCollapsed: boolean[] = [];
  private outOfTokens = new Set<string>();
  private dealListings = loadDealListings();
  private ranks = loadHostRanks();
  private expanded = new Set<string>();
  private expandedGroups = new Set<string>();
  private rows: Row[] = [];
  private cursorRow = 0;
  private scrollTop = 0;
  private searching = false;
  private currentRef: Ref | undefined;
  private defaultRef: Ref | undefined;
  private saveKeys: string;
  private displayName: (provider: string) => string;
  private lineTags: (number | undefined)[] = []; // rendered line y → row index (list lines only)
  private listTop = 0; // y of the first list line in the last render
  private listBottom = 0; // y of the last list line in the last render
  private drag: Drag | undefined;
  private edgeTimer: ReturnType<typeof setInterval> | undefined;
  private notice: string | undefined;
  private _focused = false;
  private closed = false;
  private tui: TUI;
  private theme: any;
  private kb: KeybindingsManager;
  private done: (model: any | undefined, persist: boolean) => void;

  // Plain assignments (no TS parameter properties): loads under strip-only type stripping too.
  constructor(tui: TUI, theme: any, kb: KeybindingsManager, done: (model: any | undefined, persist: boolean) => void, models: any[], displayName: (provider: string) => string) {
    this.tui = tui;
    this.theme = theme;
    this.kb = kb;
    this.done = done;
    this.models = models;
    this.defaultRef = readDefaultRef();
    this.displayName = displayName;
    this.searchInput = new Input();
    this.saveKeys = (this.kb as any).getEffectiveConfig?.()["app.models.save"] ?? "alt+d";
    this.rebuild();
  }

  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }

  // ── grouping ──────────────────────────────────────────────────────────────
  /** Recompute groups/order from the config (fresh read) and the model list. */
  private rebuild(): void {
    this.cfg = loadGroupsConfig();
    const groups = this.cfg.groups;
    const now = Date.now();
    const oot = this.cfg.outOfTokens;
    const ootUntil = oot?.until ? new Date(oot.until).getTime() : NaN;
    this.outOfTokens = new Set(
      (!Number.isNaN(ootUntil) && now >= ootUntil) || !Array.isArray(oot?.providers) ? [] : (oot?.providers ?? []).filter((p) => typeof p === "string"),
    );
    this.groupLabels = groups.map((g) => g.label);
    this.groupTierTags = groups.map((g) => !!g?.tierTags);
    this.groupCollapsed = groups.map((g) => !!g?.collapsed);
    while (this.groupLabels.length < groups.length + 1) this.groupLabels.push("others");
    this.groupTierTags.push(false);
    this.groupCollapsed.push(false);

    // First matching ACTIVE explicit group wins, then '@tokendeals' by provider, then '@rest';
    // leftover → implicit 'others' last.
    const matchEntry = (entry: string, ref: Ref): boolean =>
      isTag(entry) ? false : entry.includes("/") ? entry === `${ref.provider}/${ref.id}` : entry === ref.provider;
    const dealsIdx = groups.findIndex((g) => groupActive(g, now) && (g.match ?? []).includes("@tokendeals"));
    const restIdx = groups.findIndex((g) => groupActive(g, now) && (g.match ?? []).includes("@rest"));
    const seen = new Set<string>();
    this.allModels = [];
    for (const m of this.models) {
      if (!m?.provider || !m?.id) continue;
      const key = `${m.provider}/${m.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const ref = { provider: m.provider, id: m.id };
      let group = groups.findIndex((g) => groupActive(g, now) && (g.match ?? []).some((e) => matchEntry(e, ref)));
      if (group < 0 && dealsIdx >= 0 && this.dealListings.has(ref.provider)) group = dealsIdx;
      if (group < 0) group = restIdx >= 0 ? restIdx : groups.length;
      this.allModels.push({ provider: m.provider, id: m.id, model: m, group });
    }
    // Order: group → explicit match index → rank (if the group ranks) → provider alpha → modelOrder → id alpha.
    const explicitIdx = (g: number, p: string): number => {
      const i = (groups[g]?.match ?? []).findIndex((e) => entryProvider(e) === p);
      return i < 0 ? Number.POSITIVE_INFINITY : i;
    };
    const modelIdx = (p: string, id: string): number => {
      const i = (this.cfg.modelOrder[p] ?? []).indexOf(id);
      return i < 0 ? Number.POSITIVE_INFINITY : i;
    };
    this.allModels.sort((a, b) => {
      if (a.group !== b.group) return a.group - b.group;
      if (a.provider !== b.provider) {
        // A ranked group orders by host rank (its match list is membership only); once the user
        // drags inside it, placeProvider drops `rank` and the explicit match order takes over.
        if (groups[a.group]?.rank === "token-deals" && this.ranks.size) {
          const r = (this.ranks.get(a.provider) ?? 999) - (this.ranks.get(b.provider) ?? 999);
          if (r !== 0) return r;
        } else {
          const ea = explicitIdx(a.group, a.provider);
          const eb = explicitIdx(b.group, b.provider);
          if (ea !== eb) return Number.isFinite(ea) && Number.isFinite(eb) ? ea - eb : Number.isFinite(ea) ? -1 : 1;
        }
        return a.provider.localeCompare(b.provider);
      }
      const mi = modelIdx(a.provider, a.id) - modelIdx(b.provider, b.id);
      if (mi !== 0 && Number.isFinite(mi)) return mi;
      if (Number.isFinite(modelIdx(a.provider, a.id)) !== Number.isFinite(modelIdx(b.provider, b.id))) {
        return Number.isFinite(modelIdx(a.provider, a.id)) ? -1 : 1;
      }
      return a.id.localeCompare(b.id);
    });
    this.filter(this.searchInput.getValue(), true);
  }

  /** Providers of a group in display order (from allModels, not the filtered view). */
  private groupProviders(g: number): string[] {
    const out: string[] = [];
    for (const it of this.allModels) if (it.group === g && !out.includes(it.provider)) out.push(it.provider);
    return out;
  }

  // ── rows ─────────────────────────────────────────────────────────────────
  /** Rebuild the outliner rows from filteredModels. Search mode auto-expands everything. */
  private buildRows(): void {
    const rows: Row[] = [];
    const byGroup = new Map<number, Item[]>();
    for (const item of this.filteredModels) {
      const list = byGroup.get(item.group) ?? [];
      list.push(item);
      byGroup.set(item.group, list);
    }
    for (const [g, items] of [...byGroup.entries()].sort((a, b) => a[0] - b[0])) {
      const label = this.groupLabels[g] ?? "others";
      rows.push({ kind: "header", label, group: g });
      const folded = this.groupCollapsed[g] && !this.searching && !this.expandedGroups.has(label);
      if (folded) {
        rows.push({ kind: "fold", label, group: g, items });
        continue;
      }
      let current: { provider: string; items: Item[] } | undefined;
      const flush = () => {
        if (!current) return;
        rows.push({ kind: "provider", provider: current.provider, group: g, items: current.items });
        if (this.searching || this.expanded.has(current.provider)) for (const item of current.items) rows.push({ kind: "model", item });
        current = undefined;
      };
      for (const item of items) {
        if (!current || current.provider !== item.provider) {
          flush();
          current = { provider: item.provider, items: [] };
        }
        current.items.push(item);
      }
      flush();
    }
    this.rows = rows;
    this.cursorRow = Math.min(this.cursorRow, Math.max(0, rows.length - 1));
    this.clampScroll();
  }

  private clampScroll(): void {
    const max = Math.max(0, this.rows.length - MAX_VISIBLE);
    this.scrollTop = Math.max(0, Math.min(this.scrollTop, max));
  }

  /** Keep the cursor row inside the window (keys); the wheel/drag scroll freely. */
  private followCursor(): void {
    if (this.cursorRow < this.scrollTop) this.scrollTop = Math.max(0, this.cursorRow - 1);
    else if (this.cursorRow >= this.scrollTop + MAX_VISIBLE) this.scrollTop = this.cursorRow - MAX_VISIBLE + 2;
    this.clampScroll();
  }

  private firstSelectableRow(): number {
    const i = this.rows.findIndex((r) => r.kind !== "header");
    return i >= 0 ? i : 0;
  }

  /** Duck-typed selectedIndex: model row → that item; provider/fold row → first model under it. */
  private syncSelectedIndex(): void {
    const row = this.rows[this.cursorRow];
    if (!row || row.kind === "header") {
      this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.filteredModels.length - 1));
      return;
    }
    const first = row.kind === "model" ? row.item : row.kind === "fold" ? row.items[0] : this.filteredModels.find((m) => m.provider === row.provider);
    const idx = first ? this.filteredModels.indexOf(first) : -1;
    if (idx >= 0) this.selectedIndex = idx;
  }

  /** Next selectable (non-header) row index from `from`, stepping by delta, wrapping. */
  private step(from: number, delta: number): number {
    const n = this.rows.length;
    if (n === 0) return 0;
    let i = from;
    for (let s = 0; s < n; s++) {
      i = (i + delta + n) % n;
      if (this.rows[i].kind !== "header") return i;
    }
    return from;
  }

  private rowIndex(pred: (r: Row) => boolean): number {
    return this.rows.findIndex(pred);
  }

  private providerRow(provider: string): number {
    return this.rowIndex((r) => r.kind === "provider" && r.provider === provider);
  }

  private modelRow(ref: Ref): number {
    return this.rowIndex((r) => r.kind === "model" && r.item.provider === ref.provider && r.item.id === ref.id);
  }

  private setCursor(row: number): void {
    this.cursorRow = row >= 0 ? row : this.firstSelectableRow();
    this.followCursor();
    this.syncSelectedIndex();
    this.tui.requestRender();
  }

  /** Open on the current model: provider expanded, cursor on the model row (or its provider). */
  setCurrent(ref: Ref | undefined): void {
    this.currentRef = ref;
    if (ref) this.expanded.add(ref.provider);
    this.buildRows();
    const mr = ref ? this.modelRow(ref) : -1;
    this.setCursor(mr >= 0 ? mr : ref ? this.providerRow(ref.provider) : -1);
  }

  private same(a: { provider: string; id: string } | undefined, b: Ref | undefined): boolean {
    return !!a && !!b && a.provider === b.provider && a.id === b.id;
  }

  private filter(query: string, keepCursor = false): void {
    const q = query.trim();
    this.searching = q.length > 0;
    this.filteredModels = q
      ? fuzzyFilter(this.allModels, q, (item) => `${item.id} ${item.provider} ${item.model?.name ?? ""} ${this.groupLabels[item.group] ?? ""}`)
      : this.allModels;
    this.buildRows();
    if (!keepCursor) this.cursorRow = this.searching ? this.firstSelectableRow() : this.cursorRow;
    this.followCursor();
    this.syncSelectedIndex();
    this.tui.requestRender();
  }

  // ── reordering (persisted) ───────────────────────────────────────────────
  /** Move provider into group `g` at position `pos` among that group's providers. */
  private placeProvider(provider: string, g: number, pos: number): void {
    const groups = this.cfg.groups;
    if (g >= groups.length) {
      this.notice = "cannot move into the implicit 'others' group — add a group to model-groups.json first";
      return;
    }
    const list = this.groupProviders(g).filter((p) => p !== provider);
    list.splice(Math.max(0, Math.min(pos, list.length)), 0, provider);
    // Remove the provider's explicit entries from every group, then materialise the target
    // group's provider order (tags first — they still catch newcomers — then providers).
    for (const grp of groups) grp.match = (grp.match ?? []).filter((e) => entryProvider(e) !== provider);
    const target = groups[g];
    const tags = (target.match ?? []).filter(isTag);
    const extras = (target.match ?? []).filter((e) => !isTag(e) && !list.includes(entryProvider(e)!)); // e.g. configured-but-unavailable hosts
    target.match = [...tags, ...list, ...extras];
    delete target.rank; // the user now owns this group's order
    this.commit(`${this.displayName(provider)} → ${target.label}`);
    this.expandedGroups.add(target.label);
    this.rebuild();
    this.setCursor(this.providerRow(provider));
  }

  /** Move model to `pos` within its provider's list. */
  private placeModel(item: Item, pos: number): void {
    const ids = this.allModels.filter((m) => m.provider === item.provider && m.id !== item.id).map((m) => m.id);
    ids.splice(Math.max(0, Math.min(pos, ids.length)), 0, item.id);
    this.cfg.modelOrder[item.provider] = ids;
    this.commit(`${item.id} reordered`);
    this.expanded.add(item.provider);
    this.rebuild();
    this.setCursor(this.modelRow(item));
  }

  private commit(what: string): void {
    this.notice = saveGroupsConfig(this.cfg) ? `saved: ${what}` : `could not write ${GROUPS_FILE}`;
  }

  /** Keyboard move of the hovered row by dir (-1 up / 1 down). */
  private moveHovered(dir: -1 | 1): void {
    const row = this.rows[this.cursorRow];
    if (!row || row.kind === "header" || row.kind === "fold") return;
    if (row.kind === "model") {
      const ids = this.allModels.filter((m) => m.provider === row.item.provider).map((m) => m.id);
      const i = ids.indexOf(row.item.id);
      if (i + dir < 0 || i + dir >= ids.length) return;
      this.placeModel(row.item, i + dir);
      return;
    }
    const list = this.groupProviders(row.group);
    const i = list.indexOf(row.provider);
    if (i + dir >= 0 && i + dir < list.length) {
      this.placeProvider(row.provider, row.group, i + dir);
      return;
    }
    // Cross into the neighbouring configured group (end of the previous / start of the next).
    const g = row.group + dir;
    if (g < 0 || g >= this.cfg.groups.length) return;
    this.placeProvider(row.provider, g, dir < 0 ? this.groupProviders(g).length : 0);
  }

  /** Resolve a drop of drag `d` onto row `t`. */
  private dropAt(d: Drag, t: number): void {
    const target = this.rows[t];
    if (!target) return;
    if (d.kind === "model") {
      if (target.kind !== "model" || target.item.provider !== d.item.provider || target.item.id === d.item.id) return;
      const ids = this.allModels.filter((m) => m.provider === d.item.provider).map((m) => m.id);
      const from = ids.indexOf(d.item.id);
      const to = ids.indexOf(target.item.id);
      this.placeModel(d.item, to > from ? to : to);
      return;
    }
    if (target.kind === "provider" && target.provider === d.provider) return;
    if (target.kind === "header") {
      this.placeProvider(d.provider, target.group, 0);
      return;
    }
    if (target.kind === "fold") {
      this.placeProvider(d.provider, target.group, this.groupProviders(target.group).length);
      return;
    }
    const q = target.kind === "provider" ? target.provider : target.item.provider;
    const g = target.kind === "provider" ? target.group : target.item.group;
    const list = this.groupProviders(g);
    const from = list.indexOf(d.provider); // -1 when coming from another group
    let pos = list.filter((p) => p !== d.provider).indexOf(q);
    if (from >= 0 && from < list.indexOf(q)) pos += 1; // moving down within the group: land after q
    this.placeProvider(d.provider, g, pos);
  }

  // ── edge auto-scroll while dragging ──────────────────────────────────────
  private edgeScroll(dir: -1 | 1 | 0): void {
    if (dir === 0) {
      if (this.edgeTimer) clearInterval(this.edgeTimer);
      this.edgeTimer = undefined;
      return;
    }
    if (this.edgeTimer) return;
    this.edgeTimer = setInterval(() => {
      if (!this.drag || this.closed) return this.edgeScroll(0);
      const before = this.scrollTop;
      this.scrollTop += dir;
      this.clampScroll();
      if (this.scrollTop === before) return this.edgeScroll(0);
      this.drag.to = dir < 0 ? this.scrollTop : Math.min(this.rows.length - 1, this.scrollTop + MAX_VISIBLE - 1);
      this.cursorRow = this.drag.to;
      this.syncSelectedIndex();
      this.tui.requestRender();
    }, EDGE_SCROLL_MS);
  }

  // ── mouse ────────────────────────────────────────────────────────────────
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.closed) return undefined;
    if (event.type === "wheel" && event.wheelDelta) {
      this.scrollTop += event.wheelDelta;
      this.clampScroll();
      return { handled: true };
    }
    if (event.button !== "left") return undefined;
    const rowAt = (y: number): number => (y >= this.listTop && y <= this.listBottom ? this.lineTags[y] ?? -1 : -1);
    if (event.type === "press") {
      const r = rowAt(event.y);
      const row = this.rows[r];
      if (!row || row.kind === "header" || row.kind === "fold" || this.searching) return undefined;
      this.drag =
        row.kind === "provider" ? { kind: "provider", provider: row.provider, group: row.group, to: r } : { kind: "model", item: row.item, to: r };
      this.cursorRow = r;
      this.syncSelectedIndex();
      return { handled: true, capture: true };
    }
    if (event.type === "drag" || event.type === "release") {
      if (!this.drag) return undefined;
      if (event.type === "drag") {
        const edge: -1 | 1 | 0 = event.y <= this.listTop ? -1 : event.y >= this.listBottom ? 1 : 0;
        this.edgeScroll(edge);
        const r = rowAt(Math.max(this.listTop, Math.min(this.listBottom, event.y)));
        if (r >= 0) {
          this.drag.to = r;
          this.cursorRow = r;
          this.syncSelectedIndex();
        }
        return { handled: true };
      }
      this.edgeScroll(0);
      const d = this.drag;
      this.drag = undefined;
      const fromRow = d.kind === "provider" ? this.providerRow(d.provider) : this.modelRow(d.item);
      if (d.to !== fromRow) this.dropAt(d, d.to);
      return { handled: true, render: true };
    }
    if (event.type === "click") {
      const r = rowAt(event.y);
      const row = this.rows[r];
      if (!row || row.kind === "header") return undefined;
      this.cursorRow = r;
      if (row.kind === "model") this.close(row.item.model, false);
      else if (row.kind === "fold") this.expandFold(row);
      else this.toggleProvider(row);
      return { handled: true };
    }
    return undefined;
  }

  // ── expand / collapse ────────────────────────────────────────────────────
  private expandFold(row: Extract<Row, { kind: "fold" }>): void {
    this.expandedGroups.add(row.label);
    this.buildRows();
    this.setCursor(this.rowIndex((r) => r.kind === "provider" && r.group === row.group));
  }

  private toggleProvider(row: Extract<Row, { kind: "provider" }>): void {
    if (this.expanded.has(row.provider)) this.collapseProvider(row);
    else {
      this.expanded.add(row.provider);
      this.buildRows();
      this.setCursor(this.providerRow(row.provider) + 1);
    }
  }

  private collapseProvider(row: Extract<Row, { kind: "provider" }>): void {
    this.expanded.delete(row.provider);
    this.buildRows();
    this.setCursor(this.providerRow(row.provider));
  }

  /** ← on a provider in a fold-capable group re-folds the whole group. */
  private foldGroupOf(row: Extract<Row, { kind: "provider" }>): void {
    this.expandedGroups.delete(this.groupLabels[row.group] ?? "");
    this.expanded.delete(row.provider);
    this.buildRows();
    this.setCursor(this.rowIndex((r) => r.kind === "fold" && r.group === row.group));
  }

  // ── keyboard ─────────────────────────────────────────────────────────────
  handleInput(data: string): void {
    if (this.closed) return;
    this.notice = undefined;
    const mv = moveKeyDir(data);
    if (mv) {
      this.moveHovered(mv);
      return;
    }
    if (this.kb.matches(data, "tui.select.up")) return this.setCursor(this.step(this.cursorRow, -1));
    if (this.kb.matches(data, "tui.select.down")) return this.setCursor(this.step(this.cursorRow, +1));
    const row = this.rows[this.cursorRow];
    const prow = row?.kind === "provider" ? row : undefined;
    const frow = row?.kind === "fold" ? row : undefined;
    if (this.kb.matches(data, "tui.select.confirm")) {
      if (!row) return;
      if (row.kind === "model") this.close(row.item.model, false);
      else if (frow) this.expandFold(frow);
      else if (prow && this.searching) {
        const first = this.rows.find((r, i) => i > this.cursorRow && r.kind === "model" && r.item.provider === prow.provider);
        if (first && first.kind === "model") this.close(first.item.model, false);
      } else if (prow) this.toggleProvider(prow);
      return;
    }
    if (matchesKey(data, "right")) {
      if (frow) this.expandFold(frow);
      else if (prow && !this.expanded.has(prow.provider)) this.toggleProvider(prow);
      return;
    }
    if (matchesKey(data, "left")) {
      if (prow && this.groupCollapsed[prow.group]) this.foldGroupOf(prow);
      else if (prow && this.expanded.has(prow.provider)) this.collapseProvider(prow);
      else if (row?.kind === "model") {
        const pr = this.providerRow(row.item.provider);
        if (pr >= 0) this.collapseProvider(this.rows[pr] as Extract<Row, { kind: "provider" }>);
      }
      return;
    }
    if (this.kb.matches(data, "app.models.save")) {
      if (row?.kind === "model") this.close(row.item.model, true);
      return;
    }
    if (this.kb.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) return this.close(undefined, false);
    this.searchInput.handleInput(data);
    this.filter(this.searchInput.getValue());
  }

  // ── render ───────────────────────────────────────────────────────────────
  invalidate(): void {}

  render(width: number): string[] {
    const th = this.theme;
    const fg = (c: string, t: string): string => (th && typeof th.fg === "function" ? th.fg(c, t) : t);
    const lines: string[] = [];
    this.lineTags = [];
    const push = (s: string, tag?: number) => {
      lines.push(s);
      this.lineTags.push(tag);
    };
    push("");
    push(fg("muted", "  Models — pick a provider, then a model"));
    push("");
    for (const l of this.searchInput.render(width)) push(l);
    push("");
    const n = this.rows.length;
    this.listTop = lines.length;
    if (n === 0 || this.filteredModels.length === 0) {
      push(fg("muted", "  No matching models"));
    } else {
      const start = this.scrollTop;
      const end = Math.min(start + MAX_VISIBLE, n);
      const d = this.drag;
      for (let i = start; i < end; i++) {
        const row = this.rows[i];
        if (row.kind === "header") {
          const dash = "─".repeat(Math.max(4, 36 - row.label.length));
          push(fg("dim", `  ──── ${row.label} ${dash}`), i);
          continue;
        }
        const isCursor = i === this.cursorRow;
        const isDragged =
          !!d && ((d.kind === "provider" && row.kind === "provider" && row.provider === d.provider) || (d.kind === "model" && row.kind === "model" && this.same(row.item, d.item)));
        const isTarget = !!d && d.to === i && !isDragged;
        const cursor = isDragged ? fg("warning", "⇅ ") : isTarget ? fg("accent", "⤷ ") : isCursor ? fg("accent", "→ ") : "  ";
        if (row.kind === "fold") {
          const providers = new Set(row.items.map((m) => m.provider)).size;
          const name = isCursor ? fg("accent", row.label) : row.label;
          push(`${cursor} ${fg("dim", "▸ ")}${name}${fg("muted", ` (${providers} provider${providers === 1 ? "" : "s"} · ${row.items.length} models)`)}`, i);
          continue;
        }
        if (row.kind === "provider") {
          const open = this.searching || this.expanded.has(row.provider);
          const arrow = fg("dim", open ? "▾ " : "▸ ");
          const marker = this.currentRef?.provider === row.provider ? fg("accent", "✓ ") : "  ";
          const nameRaw = this.displayName(row.provider);
          const name = isDragged ? fg("warning", nameRaw) : isCursor ? fg("accent", nameRaw) : nameRaw;
          const count = fg("muted", ` ${row.items.length} model${row.items.length === 1 ? "" : "s"}`);
          const dealCount = this.dealListings.get(row.provider) ?? 0;
          const tag = this.groupTierTags[row.group] && dealCount > 0 ? fg("warning", ` · ${dealCount} verified deal${dealCount === 1 ? "" : "s"}`) : "";
          const oot = this.outOfTokens.has(row.provider) ? fg("warning", " · out of tokens") : "";
          const def = row.items.some((m) => this.same(m, this.defaultRef)) ? fg("muted", " · default") : "";
          push(`${cursor}${marker}${arrow}${name}${count}${tag}${oot}${def}`, i);
        } else {
          const item = row.item;
          const marker = this.same(item, this.currentRef) ? fg("accent", "✓ ") : "  ";
          const idText = isDragged ? fg("warning", item.id) : isCursor ? fg("accent", item.id) : item.id;
          const def = this.same(item, this.defaultRef) ? fg("muted", " · default") : "";
          push(`  ${cursor}${marker}${idText}${fg("muted", `  [${item.provider}]`)}${def}`, i);
        }
      }
      this.listBottom = lines.length - 1;
      if (start > 0 || end < n) push(fg("muted", `  (${this.cursorRow + 1}/${n} rows · ${this.filteredModels.length} models)`));
      const hovered = this.filteredModels[this.selectedIndex];
      if (hovered?.model?.name) push(fg("muted", `  Model Name: ${hovered.model.name}`));
    }
    if (this.listBottom < this.listTop) this.listBottom = this.listTop;
    push("");
    push(fg("dim", `  →/enter expand · ← collapse · enter select · ${this.saveKeys} set default · drag or ⌥⇧↑↓ move · esc cancel`));
    if (this.notice) push(fg(this.notice.startsWith("saved") ? "success" : "warning", `  ${this.notice}`));
    push("");
    return lines;
  }

  private close(model: any | undefined, persist: boolean): void {
    if (this.closed) return;
    this.closed = true;
    this.edgeScroll(0);
    this.done(model, persist);
  }

  dispose(): void {
    this.closed = true;
    this.edgeScroll(0);
  }
}

export default function (pi: ExtensionAPI) {
  async function openSelector(ctx: any): Promise<void> {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("model selector needs interactive mode", "warning");
      return;
    }
    const models = ctx.modelRegistry.getAvailable();
    if (!models.length) {
      ctx.ui.notify("No models available — use /login to add providers", "warning");
      return;
    }
    const displayName = (p: string): string => {
      try {
        return ctx.modelRegistry.getProviderDisplayName?.(p) ?? p;
      } catch {
        return p;
      }
    };
    await ctx.ui
      .custom((tui: TUI, theme: any, kb: KeybindingsManager, done: (r: { model: any; persist: boolean } | undefined) => void) => {
        const selector = new ProviderOutliner(tui, theme, kb, (model, persist) => done(model ? { model, persist } : undefined), models, displayName);
        selector.setCurrent(ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined);
        return selector as Component & { dispose?(): void };
      })
      .then(async (result: { model: any; persist: boolean } | undefined) => {
        if (!result) return;
        const { model, persist } = result;
        if (persist) writeDefaultRef({ provider: model.provider, id: model.id });
        const ok = await pi.setModel(model);
        ctx.ui.notify(ok ? `${persist ? "Default model" : "Model"}: ${model.provider}/${model.id}` : `Switch failed: no auth for ${model.provider}`, ok ? "info" : "error");
      });
  }

  const description = "Open model selector (provider outliner, grouped by credit state; drag / ⌥⇧↑↓ reorder)";
  pi.registerShortcut("ctrl+l", { description, handler: (ctx) => openSelector(ctx) });
  pi.registerCommand("models", { description, handler: async (_args, ctx) => openSelector(ctx) });
}
