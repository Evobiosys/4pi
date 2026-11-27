// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Tier flag query engine. Pure: no pi imports, no I/O.
 * Candidate rule: strict tier match on catalog `tier`; `v` takes any tier but needs a selecting flag.
 * No flags = latest USED model of the tier (model-known), else latest approved, else best EU; EU not required for
 * the used model (non-EU: warning + sandbox). Flagged queries rank by valueBest (`known`: value), EU-only unless
 * `best` / `free` / a named provider. `approved` = approved for THIS tier. Unapproved entries filter everywhere.
 * `non-X` / `not-X` / `no-X` negate any token (exclude instead of include); only `non-eu` lifts the EU-only default.
 * Approval entries are context-scoped (a flag veto matters only in queries using that flag) and may be provider-wide (id '*').
 */

export type Tier = "v" | "h" | "s" | "o" | "f";
const TIERS: readonly string[] = ["v", "h", "s", "o", "f"];

export interface CatalogRow {
  provider: string; modelId: string; name?: string; creator?: string; family?: string;
  tier?: string | null; score?: number | null; value?: number | null; valueBest?: number | null;
  priceIn?: number | null; priceOut?: number | null; free?: boolean;
  deal?: { kind?: string; note?: string; effectivePriceOut?: number | null } | null;
  context?: number | null; vision?: boolean | null; json?: boolean | null; tools?: boolean | null;
  tps?: number | null; code?: number | null; inPi?: boolean; openWeight?: boolean | null; release?: string | null; modelUrl?: string | null;
}
export interface Catalog { generated?: string; fit?: { a: number; b: number }; rows: CatalogRow[] }
export interface Disputed { field: string; claim?: string; source?: string; at?: string }
export interface ProviderFact {
  name?: string; hq?: string; eu?: boolean; teu?: boolean; private?: boolean; zdr?: boolean | null; green?: boolean;
  billingUrl?: string | null; slug?: string; verifiedAt?: string | null; verifiedBy?: string | null;
  disputed?: Disputed | Disputed[] | null; notes?: string;
  /** per-field verification stamps (research.py); absent on legacy entries */
  verified?: Record<string, { at?: string; by?: string }> | null;
}
export interface Balance {
  hasTokens: boolean | null; balance?: number | null; currency?: string | null; kind?: string;
  source?: string; lastChecked?: string | null; note?: string;
}
export interface Approval { provider: string; id: string; tiers?: string[]; flags?: string[]; at?: string; note?: string }
export interface Approvals { approved: Approval[]; unapproved?: Approval[]; note?: string }
export interface KnownEntry { provider: string; id: string; lastUsed?: string; count?: number }
export interface TierRules { fAllowsEuFree: boolean }

export interface QueryInput {
  tier: string;
  tokens: string | string[];
  catalog: Catalog;
  providerFacts: Record<string, ProviderFact>;
  balances: Record<string, Balance>;
  approvals: Approvals;
  known: { known: KnownEntry[] };
  rules: TierRules;
  now?: Date;
  /** slugs with a deployed evobiosys.org/tokens/<slug>/ page (deployed-slugs file); none -> link billingUrl */
  deployedSlugs?: string[];
  /** providers pi jails (SANDBOX_PROVIDERS in tier_models.ts) */
  isSandboxProvider?: (provider: string) => boolean;
  /** "provider\0id" keys to leave out (candidates pi could not resolve) */
  exclude?: string[];
}

export type Status =
  | "ok" | "none" | "no-tokens-but-matches" | "blocked" | "unknown-token" | "needs-flag"
  | "conflict" | "bad-tier" | "empty-catalog" | "sign-up-needed";

export interface RankedEntry { row: CatalogRow; approved: boolean; hasTokens: boolean | null; rankValue: number | null }
export interface ExpandedEntry { model: string; provider: string; modelUrl: string | null; billingLink: string | null; tokens: string; inPi?: boolean }
export interface Counts { tierRows: number; matched: number; matchedProviders: number; candidates: number }
export interface QueryResult {
  status: Status; pick?: CatalogRow; ranked: RankedEntry[]; reasoning: string[]; counts: Counts;
  expanded?: ExpandedEntry[];
  /** pick is a free model on a non-EU provider: caller must run it sandboxed */
  sandboxed?: boolean;
  /** providers whose facts used by this query are seed/unverified/older than 30 days (background check candidates) */
  freshness: string[];
  research?: boolean;
}

// ---------- flag parsing ----------

export type JurFlag = "eu" | "teu" | "private" | "zdr" | "green";
export type CapFlag =
  | { kind: "ctx-min"; n: number; raw: string }   // 1m: context >= n
  | { kind: "ctx-gt"; n: number; raw: string }    // >200k: context > n
  | { kind: "bool"; field: "vision" | "json" | "tools"; raw: string }
  | { kind: "pct"; field: "tps" | "code"; raw: string };

/** Negated tokens (`non-X`): the same kinds as the positive ones; `raw` = the user's tokens without prefix, `unsupported` = negated buy/best/research/nested. */
export interface Negations {
  jur: JurFlag[]; free: boolean; approved: boolean; known: boolean; caps: CapFlag[]; providers: string[]; names: string[];
  raw: string[]; unsupported: string[];
}
export interface ParsedFlags {
  jur: JurFlag[]; free: boolean; buy: boolean; best: boolean; approved: boolean; known: boolean; research: boolean;
  caps: CapFlag[]; providers: string[]; names: string[]; neg: Negations;
}

export const JUR_FLAGS: readonly JurFlag[] = ["eu", "teu", "private", "zdr", "green"];
const JUR: readonly string[] = JUR_FLAGS;
const KEYWORDS = ["eu", "teu", "private", "zdr", "green", "free", "buy", "best", "approved", "known", "research", "1m", "vision", "json", "tools", "fast", "code"];
const ALIASES: Record<string, string> = { claude: "claude-bridge", privatemode: "privatemode-ai", local: "ollama" };

/** lower-cased provider key (id, alias, display name, slug) -> pi provider id */
export function buildProviderIndex(facts: Record<string, ProviderFact>, rows: CatalogRow[], balances: Record<string, Balance>): Map<string, string> {
  const idx = new Map<string, string>();
  const ids = new Set<string>([...Object.keys(facts), ...Object.keys(balances), ...rows.map((r) => r.provider)]);
  for (const id of ids) idx.set(id.toLowerCase(), id);
  for (const [id, f] of Object.entries(facts)) {
    if (f?.name && !idx.has(f.name.toLowerCase())) idx.set(f.name.toLowerCase(), id);
    if (f?.slug && !idx.has(f.slug.toLowerCase())) idx.set(f.slug.toLowerCase(), id);
  }
  for (const [alias, id] of Object.entries(ALIASES)) idx.set(alias, id);
  return idx;
}

export function splitTokens(input: string | string[]): string[] {
  const raw = Array.isArray(input) ? input.flatMap((t) => String(t).split(/\s+/)) : String(input ?? "").split(/\s+/);
  const out: string[] = [];
  for (const t of raw.map((x) => x.trim().toLowerCase()).filter(Boolean)) if (!out.includes(t)) out.push(t);
  return out;
}

function parseCtx(tok: string): CapFlag | undefined {
  if (tok === "1m") return { kind: "ctx-min", n: 1_000_000, raw: tok };
  const m = /^>(\d+(?:\.\d+)?)([km])$/.exec(tok);
  if (!m) return undefined;
  return { kind: "ctx-gt", n: Number(m[1]) * (m[2] === "m" ? 1_000_000 : 1_000), raw: tok };
}

/** Classify tokens. Anything that is not a flag/provider lands in `names` (model-name substring candidates). */
export function parseFlags(input: string | string[], providers: Map<string, string>): ParsedFlags {
  const neg: Negations = { jur: [], free: false, approved: false, known: false, caps: [], providers: [], names: [], raw: [], unsupported: [] };
  const p: ParsedFlags = { jur: [], free: false, buy: false, best: false, approved: false, known: false, research: false, caps: [], providers: [], names: [], neg };
  for (const t of splitTokens(input)) {
    const m = providers.has(t) ? null : /^(?:non|not|no)-(.+)$/.exec(t);
    if (m) {
      const n = parseFlags(m[1], providers);
      neg.raw.push(m[1]);
      neg.jur.push(...n.jur.filter((x) => !neg.jur.includes(x)));
      neg.free ||= n.free; neg.approved ||= n.approved; neg.known ||= n.known;
      neg.caps.push(...n.caps); neg.providers.push(...n.providers.filter((x) => !neg.providers.includes(x))); neg.names.push(...n.names);
      if (n.buy || n.best || n.research || n.neg.raw.length) neg.unsupported.push(t);
      continue;
    }
    if (JUR.includes(t)) p.jur.push(t as JurFlag);
    else if (t === "free") p.free = true;
    else if (t === "buy") p.buy = true;
    else if (t === "best") p.best = true;
    else if (t === "approved") p.approved = true;
    else if (t === "known") p.known = true;
    else if (t === "research") p.research = true;
    else if (t === "vision" || t === "json" || t === "tools") p.caps.push({ kind: "bool", field: t, raw: t });
    else if (t === "fast") p.caps.push({ kind: "pct", field: "tps", raw: t });
    else if (t === "code") p.caps.push({ kind: "pct", field: "code", raw: t });
    else {
      const ctx = parseCtx(t);
      if (ctx) p.caps.push(ctx);
      else if (providers.has(t)) {
        const id = providers.get(t)!;
        if (!p.providers.includes(id)) p.providers.push(id);
      } else p.names.push(t);
    }
  }
  return p;
}

/** Optimal-string-alignment distance (a transposition counts 1). */
export function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

function suggest(tok: string, maxDist: number): string | undefined {
  let best: string | undefined, bd = Infinity;
  for (const k of KEYWORDS) {
    const dist = editDistance(tok, k);
    if (dist <= maxDist && dist < bd) { best = k; bd = dist; }
  }
  return best;
}

// ---------- helpers ----------

const DAY = 86_400_000;
const norm = (s: unknown) => String(s ?? "").toLowerCase();
const disputes = (f?: ProviderFact): Disputed[] => (f?.disputed ? (Array.isArray(f.disputed) ? f.disputed : [f.disputed]) : []);
/** a dispute on any of these fields puts the `eu` fact in doubt */
const EU_FIELDS = ["eu", "hq", "serverCountries", "ownership"];
const flagOfField = (field: string): string => (EU_FIELDS.includes(field) ? "eu" : field);
const isDisputed = (f: ProviderFact | undefined, flag: string) => disputes(f).some((d) => flagOfField(String(d?.field)) === flag);

/** Direct implications: teu => private; private => zdr. teu is NOT eu (a TEU host may sit outside the EU). */
const IMPLIES: Partial<Record<JurFlag, JurFlag[]>> = { teu: ["private"], private: ["zdr"] };
/** `flag` plus everything it implies (transitive): an unapproved (vetoed) member of this set disqualifies a query for `flag`. */
export const implied = (flag: JurFlag): JurFlag[] => [...new Set([flag, ...(IMPLIES[flag] ?? []).flatMap(implied)])];
/** Flags that, when true, satisfy `flag` (itself plus everything that implies it). */
const IMPLIED_BY: Record<JurFlag, JurFlag[]> = Object.fromEntries(
  JUR_FLAGS.map((fl) => [fl, JUR_FLAGS.filter((x) => implied(x).includes(fl))]),
) as Record<JurFlag, JurFlag[]>;
/** A veto carrying any of these flags blocks `flag` (vetoing private also blocks teu, which implies private). */
export const vetoBlocks = (vetoFlags: readonly string[] | undefined, flag: JurFlag): boolean => implied(flag).some((x) => vetoFlags?.includes(x));

/** Provider satisfies a jurisdiction flag now: fact true and not disputed; teu implies private implies zdr. */
export function providerSatisfies(f: ProviderFact | undefined, flag: JurFlag): boolean {
  if (!f) return false;
  const own = f[flag] === true && !isDisputed(f, flag);
  const stronger = IMPLIED_BY[flag].filter((x) => x !== flag);
  return own || stronger.some((x) => providerSatisfies(f, x));
}

/** pi jails every non-EU (or disputed-EU) provider except the Claude subscription. Unknown provider = non-EU. */
export function sandboxedProvider(provider: string, facts: Record<string, ProviderFact>): boolean {
  if (provider === "claude-bridge") return false;
  // fail closed: no facts at all (unreadable/malformed file) jails everything except ollama (local)
  if (!Object.keys(facts).length) return provider !== "ollama";
  return !providerSatisfies(facts[provider], "eu");
}

/** Provider page for humans: our token page only once deployed, else the provider's own billing URL. */
export function providerLink(f: ProviderFact | undefined, deployed: readonly string[] | undefined): string | null {
  if (f?.slug && deployed?.includes(f.slug)) return `https://evobiosys.org/tokens/${f.slug}/`;
  return f?.billingUrl ?? null;
}

/** Model must run jailed: pi's injected predicate says so, or the facts-based rule (non-EU, not the user's subscription) does. */
export function isSandboxed(r: CatalogRow, f: ProviderFact | undefined, jailed?: (p: string) => boolean, euVetoed = false): boolean {
  return !!jailed?.(r.provider) || (r.provider !== "claude-bridge" && (euVetoed || !providerSatisfies(f, "eu")));
}

const FLAG_NAME: Record<JurFlag, string> = { eu: "EU", teu: "TEU (EU-owned)", private: "private", zdr: "zero-data-retention", green: "green" };

/** Why facts need a re-check: per-field `verified` for the fields the query used, provider level without them. */
function staleness(f: ProviderFact, fields: string[], now: Date): "seed" | "old" | undefined {
  const stale = (at?: string, by?: string): "seed" | "old" | undefined => {
    if (!at || by === "seed") return "seed";
    return !Number.isFinite(Date.parse(at)) || now.getTime() - Date.parse(at) > 30 * DAY ? "old" : undefined;
  };
  if (f.verified && typeof f.verified === "object" && fields.length) {
    let worst: "seed" | "old" | undefined;
    for (const k of fields) {
      const v = stale(f.verified[k]?.at, f.verified[k]?.by);
      if (v === "seed") return "seed";
      worst = worst ?? v;
    }
    return worst;
  }
  return stale(f.verifiedAt ?? undefined, f.verifiedBy ?? undefined);
}

function approvalCovers(a: Approval, flag: JurFlag): boolean {
  const fl = a.flags ?? [];
  return IMPLIED_BY[flag].some((x) => fl.includes(x));
}

/** Flat provider-wide entry: id '*' with no tiers and no flags = every model, every tier. */
export const isFlatEntry = (a: Approval | undefined): boolean => !!a && a.id === "*" && !a.tiers?.length && !a.flags?.length;
const FLAT = "*flat";
const tierCovers = (a: Approval | undefined, tier: string): boolean => !!a && (!!a.tiers?.includes(tier) || isFlatEntry(a));

/** Latest entry per model (by `at`); a provider-wide entry has id '*' (see `wideOf`), a flat one is indexed apart (see `flatOf`). */
function indexApprovals(list: Approval[] | undefined): Map<string, Approval> {
  const m = new Map<string, Approval>();
  for (const a of list ?? []) {
    if (!a || typeof a.provider !== "string" || typeof a.id !== "string") continue;
    const k = keyOf(a.provider, isFlatEntry(a) ? FLAT : a.id), prev = m.get(k);
    if (!prev || (a.at ?? "") > (prev.at ?? "")) m.set(k, a);
  }
  return m;
}

function percentile(vals: number[], q: number): number {
  const s = [...vals].sort((a, b) => a - b);
  const pos = (s.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const fmtCtx = (n: number) => (n >= 1_000_000 ? `${n / 1_000_000}m` : `${n / 1_000}k`);
const keyOf = (provider: string, id: string) => `${provider}\u0000${id}`;
const emptyCounts = (tierRows = 0): Counts => ({ tierRows, matched: 0, matchedProviders: 0, candidates: 0 });

function balanceNote(b: Balance | undefined, now: Date): string {
  if (!b || b.hasTokens == null) return "token balance unknown";
  const bal = b.balance != null ? ` ${b.balance} ${b.currency ?? ""}`.trimEnd() + " left," : "";
  const stale = b.lastChecked && now.getTime() - Date.parse(b.lastChecked) > 7 * DAY ? " — stale" : "";
  return `${b.hasTokens ? "tokens ok" : "no tokens"}${bal ? " ·" + bal : ""} checked ${b.lastChecked ?? "never"}${stale}`;
}

function rankValue(r: CatalogRow, known: boolean): number | null {
  return num(known ? r.value : r.valueBest ?? r.value);
}

/** valued rows first (by value desc), null-value rows after by score (unless a provider filter selected them); deterministic tie-break. */
function compareRanked(a: RankedEntry, b: RankedEntry, nullLast: boolean): number {
  if (nullLast && (a.rankValue != null) !== (b.rankValue != null)) return a.rankValue != null ? -1 : 1;
  if (a.rankValue != null && b.rankValue != null && a.rankValue !== b.rankValue) return b.rankValue - a.rankValue;
  const sa = num(a.row.score) ?? -Infinity, sb = num(b.row.score) ?? -Infinity;
  if (sa !== sb) return sb - sa;
  return keyOf(a.row.provider, a.row.modelId).localeCompare(keyOf(b.row.provider, b.row.modelId));
}

// ---------- query ----------

export function query(inp: QueryInput): QueryResult {
  const now = inp.now ?? new Date();
  const tier = norm(inp.tier);
  const reasoning: string[] = [];
  const base = (status: Status, counts = emptyCounts()): QueryResult => ({ status, ranked: [], reasoning, counts, freshness: [] });

  if (!TIERS.includes(tier)) { reasoning.push(`unknown tier '${inp.tier}' (use v h s o f)`); return base("bad-tier"); }
  const facts = inp.providerFacts ?? {}, balances = inp.balances ?? {};
  const rows: CatalogRow[] = [];
  const seen = new Set<string>();
  for (const r of inp.catalog?.rows ?? []) {
    if (!r || typeof r.provider !== "string" || typeof r.modelId !== "string") continue;
    const k = keyOf(r.provider, r.modelId);
    if (!seen.has(k)) { seen.add(k); rows.push(r); }
  }
  if (!rows.length) { reasoning.push("catalog is empty or missing — run build_catalog.py"); return base("empty-catalog"); }

  const pidx = buildProviderIndex(facts, rows, balances);
  const f = parseFlags(inp.tokens, pidx);
  const label = (id: string) => facts[id]?.name ?? id;
  /** "Claude (claude-bridge)": facts name without its parenthetical, then the pi id */
  const plainName = (id: string) => {
    const n = (facts[id]?.name ?? id).replace(/\s*\(.*\)\s*$/, "").trim() || id;
    return n.toLowerCase() === id.toLowerCase() ? id : `${n} (${id})`;
  };
  const link = (pid: string) => providerLink(facts[pid], inp.deployedSlugs);

  const neg = f.neg;
  if (neg.unsupported.length) {
    reasoning.push(`${neg.unsupported.map((t) => `'${t}'`).join(", ")}: only filters can be negated (not buy, best, research)`);
    return base("unknown-token");
  }
  // typo / unknown name tokens (negated ones too: `non-zzz`)
  for (const [n, shown] of [...f.names.map((x) => [x, x] as const), ...neg.names.map((x) => [x, `non-${x}`] as const)]) {
    const short = suggest(n, 1);
    const hit = rows.some((r) => [r.name, r.modelId, r.family].some((s) => norm(s).includes(n)));
    if ((n.length <= 3 && short) || !hit) {
      const sug = short ?? (n.length <= 3 ? undefined : suggest(n, 2));
      reasoning.push(`no model matching '${shown}'` + (sug ? ` — did you mean '${shown.slice(0, shown.length - n.length)}${sug}'?` : ""));
      return base("unknown-token");
    }
  }
  if (new Set(f.providers).size > 1) {
    reasoning.push(`conflicting providers: ${f.providers.map(label).join(" and ")} (tokens are AND-combined)`);
    return base("conflict");
  }
  // contradictions: a token and its negation (teu vs non-private too: teu implies private)
  const clash = [
    ...f.jur.flatMap((x) => neg.jur.filter((y) => implied(x).includes(y)).map((y) => (x === y ? [x, `non-${y}`] : [x, `non-${y} (implied by ${x})`]))),
    ...(f.free && neg.free ? [["free", "non-free"]] : []), ...(f.approved && neg.approved ? [["approved", "non-approved"]] : []),
    ...(f.known && neg.known ? [["known", "non-known"]] : []),
    ...f.caps.flatMap((c) => neg.caps.filter((d) => d.raw === c.raw).map((d) => [c.raw, `non-${d.raw}`])),
    ...f.providers.filter((x) => neg.providers.includes(x)).map((x) => [label(x), `non-${label(x)}`]),
    ...f.names.filter((x) => neg.names.includes(x)).map((x) => [x, `non-${x}`]),
  ];
  if (clash.length) {
    reasoning.push(`conflicting tokens: ${clash.map(([a, b]) => `${a} and ${b}`).join("; ")} (tokens are AND-combined, nothing can satisfy both)`);
    return base("conflict");
  }
  const excludedLine = neg.raw.length ? [`excluded: ${neg.raw.join(", ")}`] : [];
  const hasSpec = f.jur.length + f.caps.length + f.names.length + f.providers.length > 0 || f.free || f.buy || f.best || f.approved || f.known;
  const selecting = f.caps.length + f.names.length + f.providers.length > 0 || f.free || f.known;

  // hard rule: no EU/free f model
  if (tier === "f" && !inp.rules?.fAllowsEuFree && (f.free || f.jur.includes("eu") || f.jur.includes("teu"))) {
    reasoning.push("no EU/free f model yet (policy)");
    return base("blocked");
  }
  if (tier === "v" && hasSpec && !selecting) {
    reasoning.push("/v needs a specializing flag besides eu/teu/private/green (e.g. vision, json, tools, 1m, a model name or provider)");
    return base("needs-flag");
  }

  const approvalOf = indexApprovals(inp.approvals?.approved);
  const vetoOf = indexApprovals(inp.approvals?.unapproved);
  const orphan = [...approvalOf.values()].filter((a) => a.id !== "*" && a.tiers?.includes(tier) && !seen.has(keyOf(a.provider, a.id))).length;
  // model-specific entry first, then the provider-wide one (id '*'); a model-specific approval beats a provider-wide veto
  const specOf = (m: Map<string, Approval>, r: CatalogRow) => m.get(keyOf(r.provider, r.modelId));
  const wideOf = (m: Map<string, Approval>, r: CatalogRow) => m.get(keyOf(r.provider, "*"));
  const flatOf = (m: Map<string, Approval>, r: CatalogRow) => m.get(keyOf(r.provider, FLAT));
  const approvedRow = (r: CatalogRow) => [specOf(approvalOf, r), wideOf(approvalOf, r), flatOf(approvalOf, r)].find((a) => tierCovers(a, tier)) ?? specOf(approvalOf, r) ?? wideOf(approvalOf, r);
  const approvedFor = (r: CatalogRow) => tierCovers(approvedRow(r), tier);
  const approvedCovers = (r: CatalogRow, flag: JurFlag) => [specOf(approvalOf, r), wideOf(approvalOf, r)].some((a) => !!a && approvalCovers(a, flag));
  /** user unapproved this model (or its provider) for this tier (whole-tier veto) */
  const tierVetoed = (r: CatalogRow) => specOf(vetoOf, r)?.tiers?.includes(tier) ? true : specOf(approvalOf, r)?.tiers?.includes(tier) ? false : !!wideOf(vetoOf, r)?.tiers?.includes(tier) || !!flatOf(vetoOf, r);
  /** user vetoed a flag this one needs (unapprove eu => never an eu model, but only in queries using eu or a flag implying it) */
  const flagVetoed = (r: CatalogRow, flag: JurFlag) => {
    if (vetoBlocks(specOf(vetoOf, r)?.flags, flag)) return true;
    const a = specOf(approvalOf, r);
    return !(a && approvalCovers(a, flag)) && vetoBlocks(wideOf(vetoOf, r)?.flags, flag);
  };
  const knownOf = new Map((inp.known?.known ?? []).map((k) => [keyOf(k.provider, k.id), k] as const));
  const modeDesc: string[] = [];
  const plain = !hasSpec;

  let pool: CatalogRow[];
  if (plain) pool = rows.filter((r) => r.tier === tier || approvedFor(r));
  else if (f.approved) {
    pool = rows.filter(approvedFor);
    if (orphan) reasoning.push(`${orphan} approved ${tier} model(s) have no catalog row (ignored)`);
  } else pool = tier === "v" ? rows : rows.filter((r) => r.tier === tier);
  const vetoed = pool.filter(tierVetoed).length;
  pool = pool.filter((r) => !tierVetoed(r));
  const tierRows = pool.length;
  const counts = emptyCounts(tierRows);

  // negated provider (`non-claude`): left out before anything else, so every plain-mode step honours it
  if (neg.providers.length) {
    pool = pool.filter((r) => !neg.providers.includes(r.provider));
    modeDesc.push(...neg.providers.map((p) => `non-${p}`));
  }

  // provider restriction
  if (f.providers.length) {
    const pid = f.providers[0];
    pool = pool.filter((r) => r.provider === pid);
    modeDesc.push(`at ${label(pid)}`);
    if (!pool.length) {
      reasoning.push(`no ${tier}-tier model at ${label(pid)}`);
      if (vetoed) reasoning.push(`${vetoed} ${tier}-tier model(s) unapproved by you (/neutral to undo)`);
      reasoning.push(...excludedLine);
      return { ...base("none", counts) };
    }
  }

  // jurisdiction flags (current facts, disputes exclude)
  const excluded = new Map<string, Set<JurFlag>>();
  const checkFreshness = new Set<string>();
  let explained = false;
  /** `exemptClaude`: the Claude subscription passes the EU-only default, never an explicit `eu` */
  const keepSatisfying = (flag: JurFlag, exemptClaude = false) => {
    pool = pool.filter((r) => {
      if (exemptClaude && r.provider === "claude-bridge") return true;
      const ok = providerSatisfies(facts[r.provider], flag) && !flagVetoed(r, flag);
      if (!ok && isDisputed(facts[r.provider], flag)) excluded.set(r.provider, (excluded.get(r.provider) ?? new Set()).add(flag));
      return ok;
    });
  };
  for (const flag of f.jur) {
    const before = pool.length;
    keepSatisfying(flag);
    modeDesc.push(flag);
    if (f.providers.length && before && !pool.length && !excluded.size) {
      reasoning.push(`${plainName(f.providers[0])} is not ${FLAG_NAME[flag]}`);
      explained = true;
    }
  }
  // negated jurisdiction (`non-green`): provider does NOT satisfy the flag (an unverified/disputed fact counts as not satisfied)
  for (const flag of neg.jur) {
    pool = pool.filter((r) => !(providerSatisfies(facts[r.provider], flag) && !flagVetoed(r, flag)));
    modeDesc.push(`non-${flag}`);
  }
  // Flagged queries on v/h/s/o are EU-only by default (policy): non-EU providers only when named, with `free`, `best`, `teu` or `non-eu`; `buy` does not lift it. claude-bridge and f are exempt (an explicit `eu` still excludes claude).
  let euNote = "";
  const tail: string[] = [...excludedLine];
  if (neg.jur.includes("eu")) tail.push("non-eu: EU-only default lifted, EU hosts excluded");
  if (!plain && tier !== "f" && !f.free && !f.best && !f.providers.length && !f.jur.includes("eu") && !f.jur.includes("teu") && !neg.jur.includes("eu")) {
    const before = pool.length;
    keepSatisfying("eu", true);
    if (pool.length < before) euNote = "EU-only by default (policy) — name a provider or add `free` / `best` for others";
  }
  // one line per provider and disputed field: curated value vs the research claim
  const said = new Set<string>();
  for (const [pid, flags] of excluded) {
    for (const d of disputes(facts[pid])) {
      const k = `${pid}\u0000${d.field}`;
      if (!flags.has(flagOfField(d.field) as JurFlag) || said.has(k)) continue;
      said.add(k);
      const cur = (facts[pid] as Record<string, unknown>)[d.field];
      tail.push(`${label(pid)}: ${d.field} curated ${cur === undefined ? "unset" : JSON.stringify(cur)}, research claims ${d.claim ?? "(no detail)"} — disputed${d.source ? ` (${d.source})` : ""}`);
    }
  }

  if (f.free) { pool = pool.filter((r) => r.free === true); modeDesc.push("free"); }
  if (neg.free) { pool = pool.filter((r) => r.free !== true); modeDesc.push("non-free"); }
  if (f.known) { pool = pool.filter((r) => knownOf.has(keyOf(r.provider, r.modelId))); modeDesc.push("known"); }
  if (neg.known) { pool = pool.filter((r) => !knownOf.has(keyOf(r.provider, r.modelId))); modeDesc.push("non-known"); }
  if (f.approved) {
    pool = pool.filter((r) => approvedFor(r) && f.jur.every((fl) => approvedCovers(r, fl)));
    modeDesc.push("approved");
  }
  if (neg.approved) { pool = pool.filter((r) => !approvedFor(r)); modeDesc.push("non-approved"); }
  const hasName = (r: CatalogRow, n: string) => [r.name, r.modelId, r.family].some((s) => norm(s).includes(n));
  for (const n of f.names) { pool = pool.filter((r) => hasName(r, n)); modeDesc.push(n); }
  for (const n of neg.names) { pool = pool.filter((r) => !hasName(r, n)); modeDesc.push(`non-${n}`); }

  // capabilities; fast/code baseline = all rows of the tier carrying the field (before the other filters)
  const tierPool = (tier === "v" ? rows : rows.filter((r) => r.tier === tier)).filter((r) => !tierVetoed(r));
  for (const c of f.caps) {
    if (c.kind === "ctx-min") pool = pool.filter((r) => (num(r.context) ?? -1) >= c.n);
    else if (c.kind === "ctx-gt") pool = pool.filter((r) => (num(r.context) ?? -1) > c.n);
    else if (c.kind === "bool") pool = pool.filter((r) => r[c.field] === true);
    else {
      const vals = tierPool.map((r) => num(r[c.field])).filter((x): x is number => x != null);
      if (!vals.length) pool = [];
      else {
        const thr = vals.length < 4 ? Math.max(...vals) : percentile(vals, 0.75);
        pool = pool.filter((r) => (num(r[c.field]) ?? -Infinity) >= thr);
        reasoning.push(`${c.raw}: ${c.field} >= ${Math.round(thr * 10) / 10} (${vals.length < 4 ? `top-1 of ${vals.length} ${tier}-tier rows with data` : "75th percentile of " + vals.length + " rows"})`);
      }
    }
    modeDesc.push(c.raw);
  }
  // negated capabilities: unknown (null) data is not a "yes", so those rows stay
  for (const c of neg.caps) {
    const field = c.kind === "ctx-min" || c.kind === "ctx-gt" ? "context" : c.field;
    const unknown = pool.filter((r) => r[field] == null).length;
    if (c.kind === "ctx-min") pool = pool.filter((r) => (num(r.context) ?? -1) < c.n);
    else if (c.kind === "ctx-gt") pool = pool.filter((r) => (num(r.context) ?? -1) <= c.n);
    else if (c.kind === "bool") pool = pool.filter((r) => r[c.field] !== true);
    else {
      const vals = tierPool.map((r) => num(r[c.field])).filter((x): x is number => x != null);
      const thr = !vals.length ? Infinity : vals.length < 4 ? Math.max(...vals) : percentile(vals, 0.75);
      pool = pool.filter((r) => (num(r[c.field]) ?? -Infinity) < thr);
    }
    if (unknown) tail.push(`non-${c.raw}: ${unknown} row(s) with unknown ${field} data kept (unknown counts as not ${c.raw})`);
    modeDesc.push(`non-${c.raw}`);
  }

  counts.matched = pool.length;
  counts.matchedProviders = new Set(pool.map((r) => r.provider)).size;

  // token constraint
  // inPi:false (provider not configured in pi; missing = true) is never a switch target without `buy`
  const tokenOk = (r: CatalogRow) => balances[r.provider]?.hasTokens === true && r.inPi !== false;
  const skip = new Set(inp.exclude ?? []);
  let candidates = (f.buy ? pool : pool.filter(tokenOk)).filter((r) => !skip.has(keyOf(r.provider, r.modelId)));
  const euOk = (r: CatalogRow) => providerSatisfies(facts[r.provider], "eu") && !flagVetoed(r, "eu");
  // plain /<tier>: latest USED model (EU not required) -> latest approved (EU) -> best EU
  type PlainSource = "used" | "approved" | "best-eu";
  let plainSource: PlainSource | undefined;
  if (plain && candidates.length) {
    const used = candidates.filter((r) => knownOf.has(keyOf(r.provider, r.modelId)));
    const eu = neg.jur.includes("eu") ? () => true : euOk; // `non-eu` lifts the EU requirement of the fallback steps too
    const approvedEu = candidates.filter((r) => approvedFor(r) && eu(r));
    const bestEu = candidates.filter(eu);
    if (used.length) { plainSource = "used"; candidates = used; }
    else if (approvedEu.length) { plainSource = "approved"; candidates = approvedEu; }
    else if (bestEu.length) { plainSource = "best-eu"; candidates = bestEu; }
    else {
      reasoning.push(`no used, approved or EU ${tier}-tier model with tokens (${candidates.length} non-EU candidate(s): name a provider or add \`best\`)`);
      reasoning.push(...tail);
      return base("none", counts);
    }
  }
  counts.candidates = candidates.length;
  if (f.buy) reasoning.push(f.free ? "buy + free: free models at any provider (signup may still be needed)" : "buy: token constraint dropped");

  const staleBy = new Map<string, "seed" | "old">();
  const freshWarn = (pid: string) => {
    const fa = facts[pid];
    if (!fa) return;
    const why = staleness(fa, f.jur, now);
    if (why) { checkFreshness.add(pid); staleBy.set(pid, why); }
  };

  if (!candidates.length) {
    if (!pool.length) {
      if (!explained) reasoning.push(`no ${tier}-tier model matches ${modeDesc.join(" ") || "the flags"}`);
      if (vetoed) reasoning.push(`${vetoed} ${tier}-tier model(s) unapproved by you (/neutral to undo)`);
      reasoning.push(...tail, ...(euNote ? [euNote] : []));
      return base("none", counts);
    }
    if (f.providers.length) {
      const pid = f.providers[0];
      const b = balances[pid];
      reasoning.push(b?.hasTokens == null ? `${label(pid)}: token balance unknown (never checked)` : `${label(pid)}: no tokens (balance checked ${b.lastChecked ?? "never"})`);
    }
    reasoning.push(`found ${counts.matched} model(s) at ${counts.matchedProviders} provider(s) without tokens — expand`);
    reasoning.push(...tail, ...(euNote ? [euNote] : []));
    const expanded: ExpandedEntry[] = pool.map((r) => ({
      model: r.name ?? r.modelId, provider: label(r.provider), modelUrl: r.modelUrl ?? null,
      billingLink: link(r.provider),
      tokens: r.inPi === false ? "not configured in pi" : balanceNote(balances[r.provider], now),
      inPi: r.inPi !== false,
    }));
    return { ...base("no-tokens-but-matches", counts), expanded };
  }

  const ranked: RankedEntry[] = candidates.map((row) => ({
    row, approved: !!approvedRow(row), hasTokens: balances[row.provider]?.hasTokens ?? null, rankValue: rankValue(row, f.known),
  }));
  const usedOf = (r: CatalogRow) => knownOf.get(keyOf(r.provider, r.modelId));
  if (plainSource === "used") {
    ranked.sort((a, b) => (usedOf(b.row)?.lastUsed ?? "").localeCompare(usedOf(a.row)?.lastUsed ?? "") || (usedOf(b.row)?.count ?? 0) - (usedOf(a.row)?.count ?? 0) || compareRanked(a, b, true));
  } else if (plainSource === "approved") {
    ranked.sort((a, b) => (approvedRow(b.row)?.at ?? "").localeCompare(approvedRow(a.row)?.at ?? "") || compareRanked(a, b, true));
  } else if (plain) ranked.sort((a, b) => compareRanked(a, b, true));
  else ranked.sort((a, b) => compareRanked(a, b, f.providers.length === 0));

  const top = ranked[0], pick = top.row, pf = facts[pick.provider];
  const metric = f.known ? "value" : "valueBest";
  const desc = modeDesc.join(" ");
  const withTok = f.buy ? "" : " with tokens";
  const bestV = ranked.reduce<RankedEntry | undefined>((m, e) => (e.rankValue != null && (!m || e.rankValue > m.rankValue!) ? e : m), undefined);
  if (plainSource === "used") {
    const u = usedOf(pick);
    reasoning.push(`latest used ${tier} model (last used ${(u?.lastUsed ?? "?").slice(0, 10)}, ${u?.count ?? 0}x); ${ranked.length} used ${tier}-tier model(s) with tokens`);
  } else if (plainSource === "approved") {
    reasoning.push(`no used ${tier} model with tokens — latest approved ${tier} model (approved ${approvedRow(pick)?.at ?? "?"}); ${ranked.length} approved EU${withTok}`);
  } else if (plainSource === "best-eu") {
    reasoning.push(`no used or approved ${tier} model with tokens — best EU: ${top.rankValue != null ? `valueBest ${top.rankValue}` : `score ${num(pick.score) ?? "n/a"}`} of ${ranked.length} EU ${tier}-tier candidate(s)`);
  } else if (top.rankValue != null && top.rankValue === bestV?.rankValue) reasoning.push(`${metric} ${top.rankValue} = best of ${ranked.filter((e) => e.rankValue != null).length} valued ${desc ? desc + " " : ""}${tier}-tier candidate(s)${withTok}`);
  else if (top.rankValue != null) reasoning.push(`${metric} ${top.rankValue}; best value would be ${bestV!.row.name ?? bestV!.row.modelId} (${bestV!.rankValue})`);
  else reasoning.push(`no candidate has a value; ranked by score (${num(pick.score) ?? "n/a"}) among ${ranked.length} ${desc ? desc + " " : ""}${tier}-tier candidate(s)`);
  if (!f.known && pick.deal) reasoning.push(`${label(pick.provider)} deal: ${pick.deal.note ?? pick.deal.kind ?? "active"}${plain ? "" : " (included in valueBest)"}`);
  const signUp = pick.inPi === false;
  if (!top.approved && !plain && !signUp) reasoning.push(`not approved yet — /approve ${tier} to bless it`);
  for (const c of f.caps) {
    if (c.kind === "bool") reasoning.push(`${c.field}: yes (catalog)`);
    else if (c.kind === "ctx-min" || c.kind === "ctx-gt") reasoning.push(`context ${fmtCtx(num(pick.context) ?? 0)} ${c.kind === "ctx-gt" ? ">" : ">="} ${fmtCtx(c.n)}`);
  }
  if (f.approved && f.jur.length) reasoning.push(`approved as: ${f.jur.join(", ")}`);
  reasoning.push(`${label(pick.provider)}: ${balanceNote(balances[pick.provider], now)}`);
  freshWarn(pick.provider);
  const billing = link(pick.provider);
  if (signUp) reasoning.push(`sign up at ${label(pick.provider)}${billing ? ` (${billing})` : ""} — not configured in pi yet, no switch`);
  if (pf) for (const d of disputes(pf).filter((x) => !f.jur.includes(x.field as JurFlag))) reasoning.push(`${label(pick.provider)}: unverified — '${d.field}' disputed (${d.claim ?? "no detail"})`);
  if (f.jur.length && checkFreshness.has(pick.provider)) reasoning.push(`${label(pick.provider)} facts ${staleBy.get(pick.provider) === "seed" ? "are seed values (unresearched)" : "older than 30 days"}`);
  const nonEu = !signUp && (!providerSatisfies(pf, "eu") || flagVetoed(pick, "eu"));
  const sandboxed = !signUp && isSandboxed(pick, pf, inp.isSandboxProvider, flagVetoed(pick, "eu"));
  if (sandboxed) reasoning.push(`${plain ? "⚠️ " : ""}sandboxed (non-EU host): public tools only`);
  else if (nonEu) reasoning.push(pick.provider === "claude-bridge" ? "⚠️ non-EU, not sandboxed (subscription)" : "⚠️ non-EU, not sandboxed");
  reasoning.push(...tail, ...(euNote ? [euNote] : []));

  const expanded: ExpandedEntry[] | undefined = signUp
    ? [{ model: pick.name ?? pick.modelId, provider: label(pick.provider), modelUrl: pick.modelUrl ?? null, billingLink: billing, tokens: "not configured in pi", inPi: false }]
    : undefined;
  return { status: signUp ? "sign-up-needed" : "ok", expanded, pick, ranked, reasoning, counts, sandboxed, freshness: [...checkFreshness], research: f.research || undefined };
}
