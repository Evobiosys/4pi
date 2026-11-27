// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Handler logic for /<tier> [flags], approve/unapprove, /son /op /fab /hai, background research and the
 * tier-choice line. No pi imports: everything impure arrives through `CmdEnv`, so tier_integration_test.ts
 * can drive it. Wired up in ~/.pi/agent/extensions/tier_models.ts. Zero model tokens: results go to
 * pi.appendEntry (never sendMessage).
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { latestOnly } from "./model_latest.ts";
import { readKnown } from "./model_known.ts";
import { TD_DIR, loadApprovals, loadBalances, loadCatalog, loadDeployedSlugs, loadProviderFacts, loadTierRules, saveJson } from "./stores.ts";
import {
  JUR_FLAGS, buildProviderIndex, isFlatEntry, providerLink, providerSatisfies, query, splitTokens, vetoBlocks,
  type Approval, type Approvals, type Balance, type Catalog, type CatalogRow, type Counts, type ExpandedEntry, type JurFlag,
  type KnownEntry, type ProviderFact, type QueryResult, type Status, type TierRules,
} from "./tier_query.ts";

export const PYTHON = process.env.PI_PYTHON ?? "python3";
export const FRESHNESS_FILE = join(homedir(), ".pi", "agent", "tier-freshness.json");
/** one empty stamp file per provider per day: <provider>.<YYYY-MM-DD>, created O_EXCL so concurrent sessions never both spawn */
export const FRESH_STAMP_DIR = join(homedir(), ".pi", "agent", "tier-freshness");
export const BALANCES_STAMP = join(homedir(), ".pi", "agent", "balances-refresh.json");
const BALANCES_EVERY_MS = 6 * 3_600_000;
const RESEARCH_KILL_MS = 11 * 60_000;

export interface Inputs {
  catalog: Catalog; providerFacts: Record<string, ProviderFact>; balances: Record<string, Balance>;
  approvals: Approvals; known: { known: KnownEntry[] }; rules: TierRules; problems: string[];
  /** slugs with a deployed tokens page; missing = none */
  deployedSlugs?: string[];
}

/** Data of one `tier-choice` session entry (rendered by `renderChoice`; never enters LLM context). */
export interface ChoiceData {
  status: Status | "error" | "approval";
  tier: string; args: string; at: string;
  model?: string; modelUrl?: string | null; provider?: string; providerUrl?: string | null; balance?: string;
  reasoning: string[]; counts?: Counts; expanded?: ExpandedEntry[]; sandboxed?: boolean;
}

export interface CmdEnv {
  now(): Date;
  loadInputs(): Promise<Inputs>;
  current(): { provider: string; id: string } | undefined;
  /** find the model in pi's registry and setModel; false when unresolvable/unavailable. `sandboxed` = the query's per-model verdict (set before the switch so model_select jails it) */
  switchTo(provider: string, id: string, sandboxed?: boolean): Promise<boolean>;
  appendChoice(d: ChoiceData): void;
  /** detached research.py runs; `explicit` = user asked (always report changes) */
  spawnResearch(providers: string[], explicit: boolean): void;
  /** providers (subset) this session claims for today's check (atomic across sessions) */
  freshnessDue(providers: string[]): string[];
  /** research.py has sources for this provider (research_sources.json); missing = yes */
  researchable?(provider: string): boolean;
  /** after a successful switch, put the trailing text into the input box (never sent, Enter sends); missing = drop it */
  sendPrompt?(text: string): void;
  /** user-visible one-liner (ctx.ui.notify) */
  notify?(msg: string): void;
  saveApprovals(a: Required<Approvals>): void;
  isSandboxProvider(provider: string): boolean;
  /** old tiers.json pick/fallback logic; only when the catalog is missing */
  legacy(tier: string): Promise<boolean>;
}

export interface Outcome { status: ChoiceData["status"]; switched: boolean; data: ChoiceData; pick?: CatalogRow }

// ---------- helpers ----------

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
export const billingLink = (f: ProviderFact | undefined, deployed?: readonly string[]): string | null => providerLink(f, deployed);

/** Local balance text, e.g. "€100 left, checked 2026-10-14". */
export function balanceText(b: Balance | undefined): string {
  if (!b) return "balance unknown";
  const cur = b.currency === "EUR" ? "€" : b.currency === "USD" ? "$" : b.currency ? `${b.currency} ` : "";
  const when = b.lastChecked ? `, checked ${b.lastChecked}` : "";
  if (b.balance != null) return `${cur}${b.balance} left${when}`;
  if (b.hasTokens == null) return "balance unknown";
  if (!b.hasTokens) return `no tokens${when}`;
  return b.kind && b.kind !== "credit" && b.kind !== "wallet" ? `${b.kind}${when}` : `tokens ok${when}`;
}

export async function loadRealInputs(): Promise<Inputs> {
  const catalog = loadCatalog(), facts = loadProviderFacts(), rules = loadTierRules(), bal = loadBalances(), app = loadApprovals();
  const known = (await readKnown()) ?? { known: [] };
  return {
    catalog: catalog.data, providerFacts: facts.data, balances: bal.data, approvals: app.data, known, rules: rules.data, deployedSlugs: loadDeployedSlugs(),
    problems: [...catalog.problems, ...facts.problems, ...rules.problems, ...bal.problems, ...app.problems],
  };
}

function choiceFrom(res: QueryResult, inp: Inputs, tier: string, args: string, at: string, pick?: CatalogRow): ChoiceData {
  const p = pick ?? res.pick;
  const f = p ? inp.providerFacts[p.provider] : undefined;
  return {
    status: res.status, tier, args, at, reasoning: [...res.reasoning], counts: res.counts, expanded: res.expanded, sandboxed: res.sandboxed,
    ...(p ? { model: p.name ?? p.modelId, modelUrl: p.modelUrl ?? null, provider: f?.name ?? p.provider, providerUrl: billingLink(f, inp.deployedSlugs), balance: balanceText(inp.balances[p.provider]) } : {}),
  };
}

const errorData = (tier: string, args: string, at: string, lines: string[]): ChoiceData => ({ status: "error", tier, args, at, reasoning: lines });

// ---------- /<tier> [args] ----------

/** `-eu -non-free fix the bug`: leading dash tokens are flags (dash stripped), everything after them is the prompt (case kept). */
export function splitCommandArgs(raw: string): { flags: string[]; prompt: string } {
  const words = String(raw ?? "").trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length && words[i].length > 1 && words[i].startsWith("-")) i++;
  return { flags: words.slice(0, i).map((w) => w.slice(1)), prompt: words.slice(i).join(" ") };
}

export async function runTierCommand(tier: string, rawArgs: string, env: CmdEnv): Promise<Outcome> {
  const { flags, prompt } = splitCommandArgs(rawArgs);
  const tokens = splitTokens(flags);
  const args = tokens.join(" ");
  const at = isoDay(env.now());
  const done = (data: ChoiceData, switched = false, pick?: CatalogRow): Outcome => {
    env.appendChoice(data);
    return { status: data.status, switched, data, pick };
  };
  const sub = prompt.split(" ")[0].toLowerCase();
  if (!tokens.length && (sub === "approve" || sub === "unapprove" || sub === "neutral")) {
    const d = errorData(tier, args, at, [`/${tier} ${sub} moved: use the global /${sub} [tiers] [flags] [note] (acts on the current model)`]);
    env.notify?.(d.reasoning[0]);
    return { status: d.status, switched: false, data: d };
  }

  const inp = await env.loadInputs();
  if (!inp.catalog.rows.length) {
    if (!tokens.length && (await env.legacy(tier))) {
      if (prompt) env.sendPrompt?.(prompt);
      return { status: "ok", switched: true, data: errorData(tier, args, at, ["legacy tiers.json pick (catalog missing)"]) };
    }
    return done(errorData(tier, args, at, [...inp.problems.filter((p) => /catalog/.test(p)), "catalog is empty or missing — run build_catalog.py"]));
  }
  const ask = (exclude: string[]) => query({ tier, tokens, ...inp, now: env.now(), isSandboxProvider: env.isSandboxProvider, exclude });
  const first = ask([]);
  const notes = inp.problems.filter((p) => !/created empty/.test(p)).map((p) => `store: ${p}`);

  // explicit `research`: run for the involved providers; the freshness check below skips those
  const wanted = first.research ? involved(first) : [];
  const explicit = researchable(wanted, env);
  for (const p of wanted.filter((x) => !explicit.includes(x))) env.notify?.(`no research sources for ${p}`);
  if (explicit.length) env.spawnResearch(explicit, true);
  if (first.status === "sign-up-needed") {
    const d = choiceFrom(first, inp, tier, args, at);
    if (explicit.length) d.reasoning.push(`research running: ${explicit.join(", ")}`);
    d.reasoning.push(...notes);
    maybeFreshness(first, env, explicit);
    return done(d);
  }
  if (first.status !== "ok") { const d = choiceFrom(first, inp, tier, args, at); d.reasoning.push(...notes); return done(d); }

  // switch to the best candidate pi can resolve; after a miss, re-query without it so the reasoning describes the model really used
  let res = first, used: CatalogRow | undefined;
  const skipped: string[] = [], skipKeys: string[] = [];
  let euOnly = false;
  for (let i = 0; i < 25 && res.status === "ok" && res.pick; i++) {
    const row = res.pick;
    if (await env.switchTo(row.provider, row.modelId, res.sandboxed === true)) { used = row; break; }
    skipped.push(`${row.provider}/${row.modelId}`);
    skipKeys.push(`${row.provider}\u0000${row.modelId}`);
    // never fall from an EU provider to a non-EU one: leave every non-EU row out of the re-query
    if (euProvider(inp, row.provider) && !euOnly) {
      euOnly = true;
      for (const r of inp.catalog.rows) if (!euProvider(inp, r.provider)) skipKeys.push(`${r.provider}\u0000${r.modelId}`);
    }
    res = ask(skipKeys);
  }
  if (!used) {
    return done(errorData(tier, args, at, [`no candidate is available in pi (tried ${skipped.slice(0, 3).join(", ")}${skipped.length > 3 ? ", …" : ""}) — log in or check models.json`, ...notes]));
  }
  const final = choiceFrom(res, inp, tier, args, at, used);
  if (skipped.length) final.reasoning.unshift(`reasoning below is for ${used.name ?? used.modelId}; skipped unavailable in pi: ${skipped.join(", ")}`);
  if (res.sandboxed && !env.isSandboxProvider(used.provider)) final.reasoning.push(`⚠️ non-EU model but ${used.provider} is not jailed by tier_models.ts: not sandboxed`);
  if (explicit.length) final.reasoning.push(`research running: ${explicit.join(", ")}`);
  final.reasoning.push(...notes);
  maybeFreshness(res, env, explicit);
  if (prompt) env.sendPrompt?.(prompt);
  return done(final, true, used);
}

const euProvider = (inp: Inputs, provider: string) => providerSatisfies(inp.providerFacts[provider], "eu");
const researchable = (ids: string[], env: CmdEnv) => ids.filter((p) => env.researchable?.(p) ?? true);

/** providers behind a query: top ranked distinct providers, else the pick */
function involved(res: QueryResult): string[] {
  const ids = new Set<string>();
  for (const e of res.ranked) { ids.add(e.row.provider); if (ids.size >= 3) break; }
  if (!ids.size && res.pick) ids.add(res.pick.provider);
  return [...ids];
}

/** background check for stale-fact providers; skips those the explicit run of this command already covers */
function maybeFreshness(res: QueryResult, env: CmdEnv, covered: string[]): void {
  const due = env.freshnessDue(researchable(res.freshness, env).filter((p) => !covered.includes(p)));
  if (due.length) env.spawnResearch(due, false);
}

// ---------- /approve /unapprove /neutral ----------

export type ApprovalKind = "approve" | "unapprove" | "neutral";
const TIER_LETTERS = ["v", "h", "s", "o", "f"];

/**
 * Optional first word = provider (id/alias/name via `providers`) -> provider-wide entry. Then leading tier letters / flag
 * words are consumed; the first other word starts the free-text note (case kept).
 */
export function parseApprovalArgs(raw: string, providers?: Map<string, string>): { provider?: string; tiers: string[]; flags: JurFlag[]; note: string } {
  const words = String(raw ?? "").trim().split(/\s+/).filter(Boolean);
  const tiers: string[] = [], flags: JurFlag[] = [];
  const first = words[0]?.toLowerCase();
  const provider = first && !TIER_LETTERS.includes(first) && !(JUR_FLAGS as readonly string[]).includes(first) ? providers?.get(first) : undefined;
  let i = provider ? 1 : 0;
  for (; i < words.length; i++) {
    const w = words[i].toLowerCase();
    if (TIER_LETTERS.includes(w)) { if (!tiers.includes(w)) tiers.push(w); }
    else if ((JUR_FLAGS as readonly string[]).includes(w)) { if (!flags.includes(w as JurFlag)) flags.push(w as JurFlag); }
    else break;
  }
  return { ...(provider ? { provider } : {}), tiers, flags, note: words.slice(i).join(" ") };
}

const uniq = <T,>(l: T[]) => [...new Set(l)];
const sameModel = (a: Approval, p: string, id: string) => a.provider === p && a.id === id;

/** Pure list update: act on one model (or provider-wide); both lists keep one entry per model and scope (a flat provider-wide entry is its own scope; idempotent). */
export function applyApproval(kind: ApprovalKind, cur: { provider: string; id: string }, a: { tiers: string[]; flags: string[]; note: string }, lists: Approvals, at: string): Required<Approvals> {
  const flat = cur.id === "*" && !a.tiers.length && !a.flags.length;
  const inSlot = (x: Approval) => sameModel(x, cur.provider, cur.id) && (cur.id !== "*" || isFlatEntry(x) === flat);
  const take = (l: Approval[] | undefined) => (l ?? []).find(inSlot);
  const rest = (l: Approval[] | undefined) => (l ?? []).filter((x) => !inSlot(x));
  const ap = take(lists.approved), un = take(lists.unapproved);
  const minus = (l: string[] | undefined, drop: string[]) => (l ?? []).filter((x) => !drop.includes(x));
  const mk = (e: Approval | undefined, tiers: string[], flags: string[]): Approval => ({ provider: cur.provider, id: cur.id, tiers, flags, at, note: a.note || e?.note || "" });
  let approved = rest(lists.approved), unapproved = rest(lists.unapproved);
  if (kind === "approve") {
    // approving wins over an earlier veto of the same tier/flag
    const un2 = un && { ...un, tiers: minus(un.tiers, a.tiers), flags: minus(un.flags, a.flags) };
    if (un2 && (flat ? false : un2.tiers!.length || un2.flags!.length)) unapproved = [...unapproved, un2];
    approved = [...approved, mk(ap, uniq([...(ap?.tiers ?? []), ...a.tiers]), uniq([...(ap?.flags ?? []), ...a.flags]))];
  } else if (kind === "unapprove") {
    const ap2 = ap && { ...ap, tiers: minus(ap.tiers, a.tiers), flags: minus(ap.flags, a.flags) };
    if (ap2 && !flat && ap2.tiers!.length) approved = [...approved, ap2];
    // a provider-wide veto is the later word: it also trims earlier model-specific approvals of that provider (a later model-specific /approve wins again)
    if (cur.id === "*") {
      const trimmed = (x: Approval): Approval => ({ ...x, tiers: minus(x.tiers, a.tiers), flags: minus(x.flags, a.flags) });
      approved = approved.map((x) => (x.provider === cur.provider && x.id !== "*" ? trimmed(x) : x)).filter((x) => x.tiers!.length || x.provider !== cur.provider || x.id === "*");
    }
    unapproved = [...unapproved, mk(un, uniq([...(un?.tiers ?? []), ...a.tiers]), uniq([...(un?.flags ?? []), ...a.flags]))];
  } else {
    const none = !a.tiers.length && !a.flags.length;
    const trim = (e: Approval | undefined, needTiers: boolean): Approval[] => {
      if (!e || none) return [];
      const t = minus(e.tiers, a.tiers), f = minus(e.flags, a.flags);
      return (needTiers ? t.length : t.length || f.length) ? [{ ...e, tiers: t, flags: f }] : [];
    };
    approved = [...approved, ...trim(ap, true)];
    unapproved = [...unapproved, ...trim(un, false)];
  }
  return { approved, unapproved, note: lists.note ?? "" };
}

/** What `neutral` took out: entries of this model/provider (per list) whose tiers/flags shrank or that vanished. */
function removedBy(before: Approvals, after: Approvals, cur: { provider: string; id: string }): string[] {
  const out: string[] = [];
  for (const list of ["approved", "unapproved"] as const) {
    for (const b of (before[list] ?? []).filter((x) => sameModel(x, cur.provider, cur.id))) {
      const a = (after[list] ?? []).find((x) => sameModel(x, cur.provider, cur.id) && isFlatEntry(x) === isFlatEntry(b));
      const lost = [...(b.tiers ?? []).filter((t) => !a?.tiers?.includes(t)), ...(b.flags ?? []).filter((f) => !a?.flags?.includes(f))];
      if (lost.length || (!a && isFlatEntry(b))) out.push(`${list} ${lost.join(" ") || "(all)"}`);
    }
  }
  return out;
}

const stripAt = (a: Approvals) => JSON.stringify([a.approved, a.unapproved].map((l) => (l ?? []).map(({ at: _at, ...x }) => x)));
const list = (l: string[]) => l.join(", ");

/** One user-visible message per outcome: exactly what changed and what it means. */
function approvalMessage(kind: ApprovalKind, name: string, wide: boolean, tiers: string[], flags: string[], before: Approvals, after: Approvals, cur: { provider: string; id: string }, parsedProvider?: string, tierHint?: string): string {
  const flat = wide && !tiers.length && !flags.length;
  const what = [list(tiers), flags.length ? (tiers.length ? `(flags: ${list(flags)})` : `${flags.length > 1 ? "flags" : "flag"} ${list(flags)}`) : ""].filter(Boolean).join(" ");
  const scopeArgs = [...(parsedProvider ? [parsedProvider] : []), ...tiers, ...flags].join(" ");
  const undo = `Undo: /neutral${scopeArgs ? ` ${scopeArgs}` : ""}.`;
  const same = stripAt(before) === stripAt(after);
  const subj = wide ? `all ${name.replace(/ \(all models\)$/, "")} models` : name;
  const firstTier = tiers[0] ?? tierHint ?? "s";
  if (kind === "neutral") {
    const gone = removedBy(before, after, cur);
    if (!gone.length) {
      return flat
        ? `/neutral: nothing to change: ${subj} has no flat provider-wide entry; specific ones stay (/neutral ${parsedProvider} <tier|flag> removes one).`
        : `/neutral: nothing to change: ${name} has no ${what || "approval or veto"} entry.`;
    }
    return `/neutral: removed ${gone.length} entr${gone.length === 1 ? "y" : "ies"} (${gone.join("; ")}) for ${subj}; nothing else changed.`;
  }
  if (same) return `Nothing changed: ${subj} ${kind === "approve" ? "already approved" : "already unapproved"}${flat ? " (provider-wide)" : what ? ` for ${what}` : ""}.`;
  if (kind === "approve") {
    const use = flat ? `/${firstTier} approved (and any tier's) can now pick any of them`
      : [tiers.length ? `/${firstTier} approved` : "", ...flags.map((f) => `/${firstTier} ${f} approved`)].filter(Boolean).join(" and ") + " can now pick " + (wide ? "them" : "it");
    return `Approved ${subj}${flat ? " for every tier (provider-wide)" : what ? ` for ${what}${wide ? " (provider-wide)" : ""}` : ""}. ${use}. ${undo}`;
  }
  const tierPart = flat ? `none of them is picked by any query` : tiers.length ? `${wide ? "they never get" : "it never gets"} picked for ${list(tiers)}, with or without flags` : "";
  const flagPart = flags.length ? `${wide ? "they drop" : "it drops"} out of queries that use ${list(flags)}; plain /${firstTier}, /${firstTier} eu etc. still pick ${wide ? "them" : "it"}` : "";
  return `Unapproved ${subj}${flat ? " (provider-wide)" : what ? ` for ${what}${wide ? " (provider-wide)" : ""}` : ""}: ${[tierPart, flagPart].filter(Boolean).join("; ")}. ${undo}`;
}

export async function runApprovalCommand(kind: ApprovalKind, rawArgs: string, env: CmdEnv): Promise<Outcome> {
  const at = isoDay(env.now());
  const fail = (line: string): Outcome => {
    const d = errorData(kind, rawArgs.trim(), at, [line]);
    env.appendChoice(d);
    env.notify?.(line);
    return { status: d.status, switched: false, data: d };
  };
  const inp = await env.loadInputs();
  const parsed = parseApprovalArgs(rawArgs, buildProviderIndex(inp.providerFacts, inp.catalog.rows, inp.balances));
  // a provider token makes the entry provider-wide (id '*'); otherwise it acts on the current model
  const cur = parsed.provider ? { provider: parsed.provider, id: "*" } : env.current();
  if (!cur) return fail(`no current model to ${kind}`);
  const wide = cur.id === "*";
  const pname = inp.providerFacts[cur.provider]?.name ?? cur.provider;
  const name = wide ? `${pname} (all models)` : inp.catalog.rows.find((r) => r.provider === cur.provider && r.modelId === cur.id)?.name ?? `${cur.provider}/${cur.id}`;
  let tiers = parsed.tiers, flags: string[] = parsed.flags;
  if (!wide && (kind !== "neutral" || tiers.length)) {
    if (!tiers.length && !(kind === "unapprove" && flags.length)) {
      tiers = uniq(inp.catalog.rows.filter((r) => r.provider === cur.provider && r.modelId === cur.id).map((r) => r.tier ?? "").filter((t) => TIER_LETTERS.includes(t)));
      if (!tiers.length) return fail(`${name} has no tier in the catalog: name one, e.g. /${kind} s`);
    }
  }
  // auto-filled flags never clear a veto: only flags the user typed do
  if (kind === "approve" && !flags.length && !wide) {
    const veto = [cur.id, "*"].flatMap((id) => inp.approvals.unapproved?.find((x) => sameModel(x, cur.provider, id))?.flags ?? []);
    flags = JUR_FLAGS.filter((j) => providerSatisfies(inp.providerFacts[cur.provider], j) && !vetoBlocks(veto, j));
  }
  const next = applyApproval(kind, cur, { tiers, flags, note: parsed.note }, inp.approvals, at);
  env.saveApprovals(next);
  const scope = [tiers.length ? `tier ${tiers.join(",")}` : "", flags.length ? `flag ${flags.join(",")}` : ""].filter(Boolean).join(" + ") || (wide ? "all tiers (provider-wide)" : "everything");
  const verb = { approve: "approved", unapprove: "unapproved", neutral: "neutral (removed from both lists)" }[kind];
  const msg = approvalMessage(kind, name, wide, tiers, flags, inp.approvals, next, cur, parsed.provider, inp.catalog.rows.find((r) => r.provider === cur.provider && r.modelId === cur.id)?.tier ?? undefined);
  const d: ChoiceData = {
    status: "approval", tier: kind, args: rawArgs.trim(), at, model: name,
    reasoning: [`${verb}: ${name} · ${scope}${parsed.note ? ` · note: ${parsed.note}` : ""} · ${at}`],
  };
  env.appendChoice(d);
  env.notify?.(msg);
  return { status: "approval", switched: false, data: d };
}

/** /tiers addendum: approved / unapproved lists with notes + open research suggestions. */
export function approvalsReport(a: Approvals, suggestions: string[], providerNames: Record<string, string> = {}): string {
  const line = (e: Approval) => `  ${e.id === "*" ? `${providerNames[e.provider] ?? e.provider} (all models)` : `${e.provider}/${e.id}`} · ${[...(e.tiers ?? []), ...(e.flags ?? []).map((f) => `+${f}`)].join(" ") || "(all)"} · ${e.at ?? "?"}${e.note && e.note !== "seed" ? ` · ${e.note}` : ""}`;
  const out = [`approved (${a.approved.length})`, ...a.approved.map(line), `unapproved (${a.unapproved?.length ?? 0})`, ...(a.unapproved ?? []).map(line)];
  out.push(`open research suggestions (${suggestions.length})`, ...suggestions.map((s) => `  ${s}`));
  return out.join("\n");
}

// ---------- /son /op /fab /hai ----------

export const CLAUDE_COMMANDS: Record<string, string> = { son: "sonnet", op: "opus", fab: "fable", hai: "haiku" };

/** `fix the bug! fab` / `... ! s eu vision`: text after the last "!" made only of a model command plus flag words. A leading "!" is pi's bash prefix, never matched. */
export function parseBangModel(raw: string, tiers: ReadonlySet<string>): { text: string; command: string; args: string } | null {
  const i = raw.lastIndexOf("!");
  if (i <= 0) return null;
  const text = raw.slice(0, i).trimEnd();
  const words = raw.slice(i + 1).trim().split(/\s+/).filter(Boolean);
  if (!text || !words.length || words.length > 9) return null;
  const command = words[0].replace(/^[/-]/, "").toLowerCase();
  if (!tiers.has(command) && !(command in CLAUDE_COMMANDS)) return null;
  if (!words.slice(1).every((w) => /^-?[a-z0-9>.<-]+$/i.test(w))) return null;
  return { text, command, args: words.slice(1).map((w) => (w.startsWith("-") ? w : `-${w}`)).join(" ") };
}

export function latestClaude(available: { provider: string; id: string }[], family: string): { provider: string; id: string } | undefined {
  return latestOnly(available.filter((m) => m.provider === "claude-bridge" && m.id.startsWith(`claude-${family}`)))[0];
}

/** Switch only: no chosen line, no model tokens; at most a one-line notify. */
export async function runLatestClaude(family: string, available: { provider: string; id: string }[], env: CmdEnv, prompt = ""): Promise<Outcome> {
  const at = isoDay(env.now());
  const fail = (line: string): Outcome => {
    env.notify?.(line);
    return { status: "error", switched: false, data: errorData("claude", family, at, [line]) };
  };
  const m = latestClaude(available, family);
  if (!m) return fail(`no ${family} model at claude-bridge`);
  if (!(await env.switchTo(m.provider, m.id))) return fail(`${m.id} is not available in pi (log in to claude-bridge?)`);
  env.notify?.(`${m.id} (claude-bridge)`);
  if (prompt.trim()) env.sendPrompt?.(prompt.trim());
  return { status: "ok", switched: true, data: { status: "ok", tier: "claude", args: family, at, model: m.id, provider: m.provider, reasoning: [] } };
}

/** After a bare model switch, dictation may still be typing the task into the editor: submit it once it stops changing.
 *  Text already in the box when the switch ends (a stash auto-unstashed by the model change) is never submitted; only a change after that counts as typed. */
export async function submitSettledEditor(o: {
  getText(): string; clearText(): void; submit(text: string): void; sleep(ms: number): Promise<void>; now(): number;
  pollMs?: number; quietMs?: number; maxMs?: number;
}): Promise<boolean> {
  const { pollMs = 300, quietMs = 1500, maxMs = 15_000 } = o;
  const start = o.now();
  const baseline = o.getText();
  let last = baseline, changedAt = start;
  while (o.now() - start < maxMs) {
    await o.sleep(pollMs);
    const cur = o.getText();
    if (cur !== last) { last = cur; changedAt = o.now(); continue; }
    if (cur !== baseline && cur.trim() && o.now() - changedAt >= quietMs) {
      o.clearText();
      o.submit(cur.trim());
      return true;
    }
  }
  return false;
}

// ---------- rendering (pure; links and colour injected) ----------

export interface Paint { dim(s: string): string; link(text: string, url: string): string }

const dimLink = (p: Paint, text: string, url?: string | null) => p.dim(url ? p.link(text, url) : text);

/** Collapsed: one dim line. Expanded: + reasoning lines and (for no-tokens/sign-up) the candidate list with links. */
export function renderChoice(d: ChoiceData, expanded: boolean, p: Paint): string[] {
  const out: string[] = [];
  const label = d.args ? `/${d.tier} ${d.args}` : `/${d.tier}`;
  if ((d.status === "ok" || d.status === "sign-up-needed") && d.model) {
    const tail = d.status === "ok" ? "chosen" : "sign-up needed";
    out.push(`${dimLink(p, d.model, d.modelUrl)}${p.dim(" by ")}${dimLink(p, d.provider ?? "?", d.providerUrl)}${p.dim(` ${tail}`)}${d.balance && d.status === "ok" ? p.dim(` (${d.balance})`) : ""}`);
  } else if (d.status === "no-tokens-but-matches") {
    out.push(p.dim(`${label}: found ${d.counts?.matched ?? d.expanded?.length ?? 0} model(s) at ${d.counts?.matchedProviders ?? 0} provider(s) without tokens`));
  } else if (d.status === "approval") {
    out.push(p.dim(d.reasoning[0] ?? d.status));
  } else {
    out.push(p.dim(`${label}: ${d.reasoning.find((r) => !/^buy[: ]/.test(r)) ?? d.reasoning[0] ?? d.status}`));
  }
  if (!expanded) return out;
  for (const r of d.reasoning) out.push(p.dim(`  · ${r}`));
  for (const e of d.expanded ?? []) {
    out.push(`${p.dim("  – ")}${dimLink(p, e.model, e.modelUrl)}${p.dim(" by ")}${dimLink(p, e.provider, e.billingLink)}${p.dim(` · ${e.tokens}`)}`);
  }
  return out;
}

// ---------- background research: freshness gate + result handling ----------

export interface FreshEntry { day?: string; failures?: number; lastDispute?: string }
export type FreshState = Record<string, FreshEntry>;
export interface ResearchResult { status?: string; changes: string[]; ok: boolean; /** 'no-sources' / 'already-running': nothing ran, neither success nor failure */ skipped?: boolean }

export function loadFresh(path = FRESHNESS_FILE): FreshState {
  try { const r = JSON.parse(readFileSync(path, "utf8")); return r && typeof r === "object" && !Array.isArray(r) ? r : {}; } catch { return {}; }
}

/** Providers this session may research today: claims `<provider>.<day>` with O_EXCL, so exactly one session wins. */
export function claimFreshness(providers: string[], today: string, dir = FRESH_STAMP_DIR): string[] {
  const won: string[] = [];
  try { mkdirSync(dir, { recursive: true }); } catch { return []; }
  for (const p of new Set(providers)) {
    try { closeSync(openSync(join(dir, `${p.replace(/[^\w.-]/g, "_")}.${today}`), "wx")); won.push(p); } catch { /* EEXIST: another session has it (or dir unwritable: skip, never block) */ }
  }
  return won;
}

/** Parse research.py's last stdout line (one JSON summary object). */
export function parseResearchOutput(stdout: string, code: number | null): ResearchResult {
  const line = stdout.trim().split("\n").filter(Boolean).pop() ?? "";
  try {
    const j = JSON.parse(line);
    if (code === 3 || j.status === "no-sources" || j.status === "already-running") return { status: String(j.status ?? `exit ${code}`), changes: [], ok: false, skipped: true };
    return { status: String(j.status ?? ""), changes: Array.isArray(j.changes) ? j.changes.map(String) : [], ok: code === 0 && (j.status === "ok" || j.status === "all-rejected") };
  } catch { return { status: code === 0 ? "unparsed" : `exit ${code}`, changes: [], ok: false, skipped: code === 3 }; }
}

/**
 * Update failure/dispute memory; return the notifications to show. Background runs notify only on a NEW
 * dispute or the 3rd failure in a row; explicit runs (`/<tier> research`) always report.
 */
export function recordResearch(state: FreshState, provider: string, r: ResearchResult, explicit: boolean): string[] {
  const e = (state[provider] ??= {});
  const msgs: string[] = [];
  if (r.skipped) {
    if (explicit && r.status === "already-running") msgs.push(`research for ${provider} already running (another session) — results land in provider facts`);
    else if (explicit && r.status === "no-sources") msgs.push(`no research sources for ${provider}`);
    return msgs;
  }
  if (!r.ok) {
    e.failures = (e.failures ?? 0) + 1;
    if (explicit || e.failures === 3) msgs.push(`research ${provider}: failed${e.failures > 1 ? ` ${e.failures} times in a row` : ""} (${r.status || "no result"})`);
    return msgs;
  }
  e.failures = 0;
  const disputes = r.changes.filter((c) => c.startsWith("DISPUTE"));
  const fresh = disputes.filter((c) => c !== e.lastDispute);
  if (disputes.length) e.lastDispute = disputes[disputes.length - 1];
  if (fresh.length) msgs.push(`research ${provider}: new dispute — ${fresh.join("; ")}`);
  if (explicit) {
    const changed = r.changes.filter((c) => !c.startsWith("confirmed") && !c.startsWith("DISPUTE"));
    const confirmed = r.changes.length - changed.length - disputes.length;
    if (changed.length || !fresh.length) msgs.push(`research ${provider}: ${changed.length ? "changed " + changed.join("; ") : "no verdict changed"} · ${confirmed} confirmed${!fresh.length && disputes.length ? " · open dispute: " + disputes.join("; ") : ""}`);
  }
  return msgs;
}

/** Re-reads the state file right before the update, so concurrent sessions don't overwrite each other with a startup snapshot. */
export function recordResearchStored(provider: string, r: ResearchResult, explicit: boolean, path = FRESHNESS_FILE): string[] {
  const state = loadFresh(path);
  const msgs = recordResearch(state, provider, r, explicit);
  saveJson(path, state);
  return msgs;
}

/** providers research.py has sources for (research_sources.json `providers`) */
export function loadResearchSources(path = join(TD_DIR, "config", "research_sources.json")): Set<string> {
  try { const r = JSON.parse(readFileSync(path, "utf8")); return new Set(r?.providers && typeof r.providers === "object" ? Object.keys(r.providers) : []); } catch { return new Set(); }
}

/** Spawn a detached child; with `onDone` collects stdout (capped) and reports on exit. Never throws. */
export function runDetached(cmd: string, args: string[], onDone?: (r: { code: number | null; stdout: string }) => void, killMs = RESEARCH_KILL_MS): void {
  try {
    const child = spawn(cmd, args, { detached: true, stdio: onDone ? ["ignore", "pipe", "ignore"] : "ignore", env: { ...process.env, TOKEN_DEALS_ROOT: TD_DIR } });
    child.on("error", () => onDone?.({ code: null, stdout: "" }));
    if (onDone) {
      let out = "";
      child.stdout?.on("data", (b: Buffer) => { if (out.length < 65_536) out += b.toString(); });
      (child.stdout as { unref?: () => void } | null)?.unref?.(); // a pipe must not keep a non-interactive pi (-p) alive
      const timer = setTimeout(() => {
        // the detached child leads its own process group: signal the group so python's children die too
        try { process.kill(-child.pid!, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch { /* gone */ } }
      }, killMs);
      timer.unref();
      child.on("close", (code) => { clearTimeout(timer); onDone({ code, stdout: out }); });
    }
    child.unref();
  } catch { onDone?.({ code: null, stdout: "" }); }
}

export const researchScript = () => join(TD_DIR, "scripts", "research.py");
export const balancesScript = () => join(TD_DIR, "scripts", "refresh_balances.py");

/** At most every 6 h: refresh balances detached. Returns whether it ran. */
export function refreshBalancesIfDue(now: number, stampPath = BALANCES_STAMP, run: (cmd: string, args: string[]) => void = (c, a) => runDetached(c, a)): boolean {
  let last = 0;
  try { last = Number(JSON.parse(readFileSync(stampPath, "utf8")).at) || 0; } catch { /* first run */ }
  if (now - last < BALANCES_EVERY_MS || !existsSync(balancesScript())) return false;
  saveJson(stampPath, { at: now });
  run(PYTHON, [balancesScript()]);
  return true;
}

// ---------- click-to-expand state (fullscreen mouse; ctrl+o still flips all) ----------

/** Per-entry flip over pi's global expanded state: a click flips one entry, ctrl+o changes the base for all. Keyed by the entry object (ids may repeat or be missing). */
export class ExpandFlips {
  private flipped = new WeakMap<object, boolean>();
  effective(entry: object, base: boolean): boolean { return base !== (this.flipped.get(entry) === true); }
  toggle(entry: object): void { this.flipped.set(entry, this.flipped.get(entry) !== true); }
}

/** Minimal mouse event shape the toggle handler reads (pi-tui TuiMouseEvent subset). */
export interface ToggleMouseEvent { type: string; button: string; x: number; y: number; width: number }

/**
 * Click-to-toggle handler for a rendered entry. A link (OSC 8) under the pointer wins: return undefined for press and
 * click so the renderer opens it. `linkAt` = pi-tui getOsc8LinkAtColumn, injected to keep this file free of pi imports.
 */
export function toggleMouseHandler(render: (width: number) => string[], linkAt: (line: string, col: number) => string | undefined, toggle: () => void) {
  return (ev: ToggleMouseEvent): { handled: true; render: boolean } | undefined => {
    if (ev.button !== "left") return undefined;
    const line = render(ev.width)[ev.y];
    if (line !== undefined && linkAt(line, ev.x) !== undefined) return undefined;
    if (ev.type === "press") return { handled: true, render: false }; // claim it: no drag-select / copy-on-select on a toggle click
    if (ev.type !== "click") return undefined;
    toggle();
    return { handled: true, render: true };
  };
}
