// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Load/save helpers for the tier-flag JSON contracts (A-E). Pure Node, no pi imports.
 * Files we own (balances, approvals) self-heal: missing -> default written, malformed -> moved to
 * `.corrupt.<ts>` and default written. Files built elsewhere (catalog, provider_facts) and the derived
 * known cache are never overwritten on malformed input: empty default plus a clear problem string.
 */
import { copyFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Approval, Approvals, Balance, Catalog, ProviderFact, TierRules } from "./tier_query.ts";

export const TD_DIR = process.env.TOKEN_DEALS_DIR ?? join(homedir(), ".pi", "token-deals");
const PI = join(homedir(), ".pi", "agent");
export const PATHS = {
  catalog: join(TD_DIR, "state", "catalog.json"),
  providerFacts: join(TD_DIR, "config", "provider_facts.json"),
  tierRules: join(TD_DIR, "config", "tier_rules.json"),
  balances: join(PI, "provider-balances.json"),
  approvals: join(PI, "model-approvals.json"),
  known: join(PI, "model-known.json"),
  deployed: join(TD_DIR, "state", "tokens_deployed.json"),
};
/** a parse error on a file written this recently may be a half-written read, not corruption */
const FRESH_WRITE_MS = 3000, RETRY_MS = 300;
const sleepMs = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const ageMs = (path: string) => { try { return Date.now() - statSync(path).mtimeMs; } catch { return Infinity; } };

export interface Loaded<T> { data: T; problems: string[] }
interface Spec<T> { path: string; fallback: () => T; normalize: (raw: unknown) => T | undefined; heal: boolean; hint: string }

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

export function saveJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

function load<T>(s: Spec<T>): Loaded<T> {
  if (!existsSync(s.path)) {
    if (s.heal) {
      try { saveJson(s.path, s.fallback()); return { data: s.fallback(), problems: [`${s.path} missing — created empty`] }; } catch { /* fall through */ }
    }
    return { data: s.fallback(), problems: [`${s.path} missing — ${s.hint}`] };
  }
  let raw: unknown;
  const parse = () => JSON.parse(readFileSync(s.path, "utf8"));
  let err: Error | undefined;
  try { raw = parse(); } catch (e) { err = e as Error; }
  const transient = !!err && ageMs(s.path) < FRESH_WRITE_MS;
  if (transient) {
    sleepMs(RETRY_MS);
    try { raw = parse(); err = undefined; } catch (e) { err = e as Error; }
  }
  if (err) {
    const why = `not valid JSON (${err.message.slice(0, 80)})`;
    // still unreadable right after a write: never self-heal (a writer may be mid-rename); retry on the next load
    return transient ? { data: s.fallback(), problems: [`${s.path} ${why} — just written, left untouched`] } : malformed(s, why);
  }
  const data = s.normalize(raw);
  return data === undefined ? malformed(s, "unexpected structure") : { data, problems: [] };
}

function malformed<T>(s: Spec<T>, why: string): Loaded<T> {
  if (s.heal) {
    try {
      const bak = `${s.path}.corrupt.${new Date().toISOString().replace(/[:.]/g, "-")}`;
      renameSync(s.path, bak);
      saveJson(s.path, s.fallback());
      return { data: s.fallback(), problems: [`${s.path} ${why} — moved to ${bak}, reset to empty`] };
    } catch { /* fall through */ }
  }
  return { data: s.fallback(), problems: [`${s.path} ${why} — ${s.hint}`] };
}

export const loadCatalog = (path = PATHS.catalog): Loaded<Catalog> => load<Catalog>({
  path, heal: false, hint: "run build_catalog.py",
  fallback: () => ({ rows: [] }),
  normalize: (r) => (isObj(r) && Array.isArray(r.rows) ? ({ ...r, rows: r.rows.filter((x: any) => isObj(x) && typeof x.provider === "string" && typeof x.modelId === "string") } as unknown as Catalog) : undefined),
});

export const loadProviderFacts = (path = PATHS.providerFacts): Loaded<Record<string, ProviderFact>> => load({
  path, heal: false, hint: "seed provider_facts.json",
  fallback: () => ({}),
  normalize: (r) => (isObj(r) ? Object.fromEntries(Object.entries(r).filter(([k, v]) => !k.startsWith("_") && isObj(v))) as Record<string, ProviderFact> : undefined),
});

export const loadTierRules = (path = PATHS.tierRules): Loaded<TierRules> => {
  const l = load<{ fAllowsEuFree: boolean }>({
    path, heal: false, hint: "using fAllowsEuFree=false",
    fallback: () => ({ fAllowsEuFree: false }),
    normalize: (r) => (isObj(r) ? { fAllowsEuFree: r.fAllowsEuFree === true } : undefined),
  });
  return l;
};

export const loadBalances = (path = PATHS.balances): Loaded<Record<string, Balance>> => load({
  path, heal: true, hint: "no balances known",
  fallback: () => ({}),
  normalize: (r) => (isObj(r) ? Object.fromEntries(Object.entries(r).filter(([, v]) => isObj(v))) as unknown as Record<string, Balance> : undefined),
});

const cleanApprovals = (l: unknown): Approval[] => (Array.isArray(l) ? l.filter((a: any) => isObj(a) && typeof a.provider === "string" && typeof a.id === "string") as Approval[] : []);

/**
 * Merge entries of one list that share provider + id (+ scope: a flat provider-wide entry, id '*' without tiers/flags, is its own scope).
 * Newest `at` wins (and its note, falling back to the newest non-empty one); tiers/flags are the union. Lists are never mixed.
 */
export function dedupeApprovals(list: Approval[]): { list: Approval[]; merged: number } {
  const slots = new Map<string, Approval>();
  let merged = 0;
  for (const a of list) {
    const flat = a.id === "*" && !a.tiers?.length && !a.flags?.length;
    const k = `${a.provider}\u0000${a.id}\u0000${flat ? "flat" : ""}`, prev = slots.get(k);
    if (!prev) { slots.set(k, a); continue; }
    merged++;
    const [newer, older] = (a.at ?? "") >= (prev.at ?? "") ? [a, prev] : [prev, a];
    slots.set(k, {
      ...older, ...newer,
      tiers: [...new Set([...(prev.tiers ?? []), ...(a.tiers ?? [])])], flags: [...new Set([...(prev.flags ?? []), ...(a.flags ?? [])])],
      note: newer.note || older.note || "",
    });
  }
  return { list: [...slots.values()], merged };
}

/** {approved, unapproved, note}. The pre-round-3 schema {approved} is migrated and duplicates merged in place (one write, backup `.bak.<ts>` first). */
export const loadApprovals = (path = PATHS.approvals): Loaded<Required<Approvals>> => {
  let merged = 0;
  const l = load<Required<Approvals>>({
    path, heal: true, hint: "no approvals known",
    fallback: () => ({ approved: [], unapproved: [], note: "" }),
    normalize: (r) => {
      if (!(isObj(r) && Array.isArray(r.approved))) return undefined;
      const ap = dedupeApprovals(cleanApprovals(r.approved)), un = dedupeApprovals(cleanApprovals(r.unapproved));
      merged = ap.merged + un.merged;
      return { approved: ap.list, unapproved: un.list, note: typeof r.note === "string" ? r.note : "" };
    },
  });
  if (!l.problems.length && existsSync(path)) {
    try {
      const raw = JSON.parse(readFileSync(path, "utf8"));
      const legacy = isObj(raw) && (!Array.isArray(raw.unapproved) || typeof raw.note !== "string");
      if (legacy || merged) {
        copyFileSync(path, `${path}.bak.${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "_")}`);
        saveJson(path, l.data);
        if (legacy) l.problems.push(`${path} migrated to {approved, unapproved, note} (backup kept)`);
        if (merged) l.problems.push(`${path}: merged ${merged} duplicate approval entr${merged === 1 ? "y" : "ies"} (backup kept)`);
      }
    } catch { /* unreadable: the load above already reported */ }
  }
  return l;
};

/** Open research suggestions (TD/state/research/suggestions.json); research writes there, never to approvals. Missing/malformed = none. */
export function loadSuggestions(path = join(TD_DIR, "state", "research", "suggestions.json")): string[] {
  try {
    const r = JSON.parse(readFileSync(path, "utf8"));
    const list: unknown[] = Array.isArray(r) ? r : Array.isArray(r?.suggestions) ? r.suggestions : [];
    return list.filter((x) => !(isObj(x) && (x.status === "done" || x.status === "dismissed" || x.open === false))).map((x) => {
      if (typeof x === "string") return x;
      if (!isObj(x)) return String(x);
      const who = [x.provider, x.id ?? x.model].filter((v) => typeof v === "string").join("/");
      const what = [x.action, x.tier, x.flag, x.text, x.reason, x.note].filter((v) => typeof v === "string" && v).join(" ");
      return `${who}${who && what ? ": " : ""}${what}` || JSON.stringify(x);
    });
  } catch { return []; }
}

/** Slugs of provider pages live at evobiosys.org/tokens/<slug>/ (written by deploy); missing file -> none. */
export function loadDeployedSlugs(path = PATHS.deployed): string[] {
  try {
    const r = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(r?.slugs) ? r.slugs.filter((x: unknown): x is string => typeof x === "string") : [];
  } catch { return []; }
}

export const saveApprovals = (a: Approvals, path = PATHS.approvals): void => saveJson(path, a);
export const saveBalances = (b: Record<string, Balance>, path = PATHS.balances): void => saveJson(path, b);
