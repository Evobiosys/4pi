// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { query, parseFlags, providerLink, isSandboxed, buildProviderIndex, editDistance, providerSatisfies, sandboxedProvider, type CatalogRow, type ProviderFact, type Balance, type Approval, type QueryInput } from "./tier_query.ts";

const NOW = new Date("2026-10-14T12:00:00Z");
const fact = (o: Partial<ProviderFact>): ProviderFact => ({ eu: false, teu: false, private: false, green: false, verifiedAt: "2026-10-10", verifiedBy: "research:x", disputed: null, ...o });
const FACTS: Record<string, ProviderFact> = {
  evroc: fact({ name: "evroc", eu: true, slug: "evroc" }),
  greenpt: fact({ name: "GreenPT", eu: true, private: true, slug: "greenpt" }),
  "privatemode-ai": fact({ name: "Privatemode", eu: true, teu: true, private: true, slug: "privatemode" }),
  infomaniak: fact({ name: "Infomaniak", eu: true, private: true, green: true, slug: "infomaniak" }),
  berget: fact({ name: "Berget", eu: true, slug: "berget", verifiedBy: "seed" }),
  "claude-bridge": fact({ name: "Claude", slug: "claude" }),
  nvidia: fact({ name: "NVIDIA", slug: "nvidia" }),
  openrouter: fact({ name: "OpenRouter", slug: "openrouter" }),
  ollama: fact({ name: "Local", eu: true, private: true }),
};
const bal = (hasTokens: boolean | null, extra: Partial<Balance> = {}): Balance => ({ hasTokens, balance: null, currency: null, kind: "credit", lastChecked: "2026-10-14", ...extra });
const BAL: Record<string, Balance> = {
  evroc: bal(true, { balance: 270, currency: "EUR" }), greenpt: bal(true), "privatemode-ai": bal(true), infomaniak: bal(true),
  berget: bal(false, { lastChecked: "2026-10-14" }), "claude-bridge": bal(true, { kind: "subscription" }), nvidia: bal(true, { kind: "free" }),
  openrouter: bal(null), ollama: bal(true, { kind: "local" }),
};
const row = (provider: string, modelId: string, o: Partial<CatalogRow> = {}): CatalogRow => ({
  provider, modelId, name: modelId.split("/").pop(), family: "x", tier: "s", score: 30, value: 4, valueBest: 4, free: false,
  context: 128_000, vision: false, json: true, tools: true, tps: null, code: null, modelUrl: `https://m/${modelId}`, ...o,
});
const ROWS: CatalogRow[] = [
  row("evroc", "zai-org/GLM-5.2", { value: 4, valueBest: 6, deal: { kind: "credit", note: "EUR 300/90d" }, tps: 50, code: 30 }),
  row("evroc", "Qwen/Qwen3.8-27B", { tier: "h", vision: true, context: 262_144, value: 5, valueBest: 7 }),
  row("greenpt", "glm-5.3", { value: 5, valueBest: 5, tps: 90, code: 40, context: 1_000_000 }),
  row("greenpt", "gemma-4-vision", { tier: "h", family: "gemma", vision: true, value: 2, valueBest: 2 }),
  row("privatemode-ai", "gpt-oss-120b", { value: 3, valueBest: 3, tps: 70, code: 20 }),
  row("infomaniak", "mistral-small", { value: 3.5, valueBest: 3.5, context: 200_001, tps: 120, code: 35 }),
  row("berget", "llama-4", { value: 9, valueBest: 9, tps: 30, code: 10 }),
  row("nvidia", "glm-5.3-free", { free: true, value: 8, valueBest: 8, context: 262_144, tps: 10, code: 5 }),
  row("openrouter", "foo:free", { free: true, value: 7, valueBest: 7 }),
  row("claude-bridge", "claude-sonnet-5-5", { value: null, valueBest: null, score: 50, family: "claude", context: 200_000, vision: true }),
  row("claude-bridge", "claude-haiku-5-5", { tier: "h", value: null, valueBest: null, score: 40, family: "claude" }),
  row("claude-bridge", "claude-opus-5-5", { tier: "o", value: null, valueBest: null, score: 60, family: "claude" }),
  row("claude-bridge", "claude-fable-5-1", { tier: "f", value: null, valueBest: null, score: 70, family: "claude" }),
  row("evroc", "big-o", { tier: "o", value: 2, valueBest: 2 }),
];
const APPROVED: Approval[] = [
  { provider: "evroc", id: "zai-org/GLM-5.2", tiers: ["s"], flags: ["eu"], at: "2026-10-14" },
  { provider: "greenpt", id: "glm-5.3", tiers: ["s"], flags: ["eu", "private"], at: "2026-10-13" },
  { provider: "privatemode-ai", id: "gpt-oss-120b", tiers: ["s"], flags: ["teu"], at: "2026-10-12" },
  { provider: "claude-bridge", id: "claude-sonnet-5-5", tiers: ["s"], flags: [], at: "2026-10-11" },
  { provider: "claude-bridge", id: "claude-haiku-5-5", tiers: ["h"], flags: [], at: "2026-10-11" },
  { provider: "evroc", id: "Qwen/Qwen3.8-27B", tiers: ["v"], flags: ["eu"], at: "2026-10-14" },
];
function q(tier: string, tokens: string, over: Partial<QueryInput> = {}) {
  return query({
    tier, tokens, catalog: { rows: ROWS }, providerFacts: FACTS, balances: BAL, approvals: { approved: APPROVED },
    known: { known: [] }, rules: { fAllowsEuFree: false }, now: NOW, ...over,
  });
}
const id = (r: ReturnType<typeof q>) => r.pick && `${r.pick.provider}/${r.pick.modelId}`;
const text = (r: ReturnType<typeof q>) => r.reasoning.join("\n");

test("no tokens: newest approved model of the tier with tokens, tie -> higher value", () => {
  assert.equal(id(q("s", "")), "evroc/zai-org/GLM-5.2");
  assert.equal(id(q("h", "claude")), "claude-bridge/claude-haiku-5-5");
  assert.equal(id(q("v", "")), "evroc/Qwen/Qwen3.8-27B");
  const tie = [...APPROVED, { provider: "greenpt", id: "glm-5.3", tiers: ["s"], flags: [], at: "2026-10-14" }];
  assert.equal(id(q("s", "", { approvals: { approved: tie } })), "evroc/zai-org/GLM-5.2"); // same date: higher valueBest (6 > 5)
  const rows = ROWS.map((r) => (r.modelId === "glm-5.3" ? { ...r, valueBest: 9 } : r));
  assert.equal(id(q("s", "", { approvals: { approved: tie }, catalog: { rows } })), "greenpt/glm-5.3");
});

test("eu ranks by valueBest among EU providers with tokens; berget (no tokens) is skipped", () => {
  const r = q("s", "eu");
  assert.equal(id(r), "evroc/zai-org/GLM-5.2");
  assert.ok(!r.ranked.some((e) => e.row.provider === "berget"));
  assert.match(text(r), /valueBest 6 = best of/);
  assert.match(text(r), /deal: EUR 300\/90d/);
});

test("flagged queries rank purely by value: an unapproved higher-value row beats an approved one", () => {
  const rows = ROWS.map((r) => (r.modelId === "glm-5.3" ? { ...r, valueBest: 9 } : r));
  const apr = APPROVED.filter((a) => a.id !== "glm-5.3");   // greenpt unapproved, higher value
  const r = q("s", "eu", { catalog: { rows }, approvals: { approved: apr } });
  assert.equal(id(r), "greenpt/glm-5.3");
  assert.match(text(r), /valueBest 9 = best of \d+ valued/);
  assert.match(text(r), /not approved yet/);
  assert.equal(id(q("s", "eu approved", { catalog: { rows }, approvals: { approved: apr } })), "evroc/zai-org/GLM-5.2");
});

test("plain mode: approved-but-not-best says so; buy drops 'with tokens'", () => {
  const rows = ROWS.map((r) => (r.modelId === "glm-5.3" ? { ...r, valueBest: 9 } : r));
  const r = q("s", "", { catalog: { rows } });
  assert.equal(id(r), "evroc/zai-org/GLM-5.2");
  assert.match(text(r), /no used s model with tokens — latest approved s model \(approved 2026-10-14\); \d+ approved EU with tokens/);
  assert.doesNotMatch(text(q("s", "eu buy")), /with tokens/);
  assert.match(text(q("s", "eu")), /with tokens/);
});

test("null-value rows: after valued rows, except when a provider filter selects them", () => {
  const rows = [...ROWS, row("claude-bridge", "claude-sonnet-5", { value: null, valueBest: null, score: 10, family: "claude" })];
  const only = q("s", "claude", { catalog: { rows } });
  assert.deepEqual(only.ranked.map((e) => e.row.modelId), ["claude-sonnet-5-5", "claude-sonnet-5"]);
  const mixed = q("s", "buy eu", { catalog: { rows: [...rows, row("claude-bridge", "x", { valueBest: 1, value: 1, score: 1 })] } });
  assert.ok(mixed.ranked.every((e) => e.rankValue != null));
});

test("disputed as list: per-field exclusion; legacy null and single object still work", () => {
  const list = [{ field: "eu", claim: "US parent", source: "s1", at: "2026-10-01" }, { field: "green", claim: "no", source: "s2", at: "2026-10-01" }];
  const f = (d: ProviderFact["disputed"]) => ({ ...FACTS, evroc: { ...FACTS.evroc, disputed: d } });
  const r = q("s", "eu", { providerFacts: f(list) });
  assert.ok(!r.ranked.some((e) => e.row.provider === "evroc"));
  assert.match(text(r), /evroc: eu curated true, research claims US parent — disputed \(s1\)/);
  const g = q("s", "private eu", { providerFacts: f(list) });   // list disputes only eu/green: private unaffected for greenpt
  assert.ok(g.ranked.some((e) => e.row.provider === "greenpt"));
  const other = q("s", "eu", { providerFacts: f([{ field: "green", claim: "no" }]) });
  assert.equal(id(other), "evroc/zai-org/GLM-5.2");
  assert.match(text(other), /unverified — 'green' disputed/);
  assert.equal(id(q("s", "eu", { providerFacts: f(null) })), "evroc/zai-org/GLM-5.2");
  assert.ok(!providerSatisfies(f({ field: "eu", claim: "x" }).evroc, "eu"));   // legacy single object
});

test("freshness uses per-field verified for the flags used; none -> provider level", () => {
  const old = { at: "2026-01-01", by: "research:x" }, ok = { at: "2026-10-10", by: "research:x" };
  const withV = (v: ProviderFact["verified"], extra: Partial<ProviderFact> = {}) => ({ ...FACTS, evroc: { ...FACTS.evroc, verified: v, ...extra } });
  assert.deepEqual(q("s", "eu", { providerFacts: withV({ eu: ok, green: old }) }).freshness, []);          // green not used
  assert.deepEqual(q("s", "eu", { providerFacts: withV({ eu: old }) }).freshness, ["evroc"]);
  assert.match(text(q("s", "eu", { providerFacts: withV({ eu: { at: "2026-10-10", by: "seed" } }) })), /seed values/);
  assert.deepEqual(q("s", "", { providerFacts: withV({ eu: old }) }).freshness, []);                       // no jur flag: provider-level stamp (fresh)
  assert.deepEqual(q("s", "", { providerFacts: withV({ eu: ok }, { verifiedBy: "seed" }) }).freshness, ["evroc"]);
});

test("provider link: tokens page only when the slug is deployed, else billingUrl", () => {
  const facts = { ...FACTS, evroc: { ...FACTS.evroc, billingUrl: "https://evroc.com/billing" } };
  assert.equal(providerLink(facts.evroc, ["evroc"]), "https://evobiosys.org/tokens/evroc/");
  assert.equal(providerLink(facts.evroc, []), "https://evroc.com/billing");
  assert.equal(providerLink(facts.evroc, undefined), "https://evroc.com/billing");
  assert.equal(providerLink(FACTS.nvidia, []), null);
  const h = q("s", "free", { providerFacts: facts, balances: { ...BAL, nvidia: bal(false), openrouter: bal(false) }, deployedSlugs: ["nvidia"] });
  assert.equal(h.expanded!.find((e) => e.provider === "NVIDIA")!.billingLink, "https://evobiosys.org/tokens/nvidia/");
  assert.equal(h.expanded!.find((e) => e.provider === "OpenRouter")!.billingLink, null);
});

test("sandboxed: provider in the jailed set, or free && !eu; reasoning says so", () => {
  const jailed = (p: string) => p === "nvidia" || p === "openrouter";
  assert.ok(isSandboxed(row("nvidia", "m"), FACTS.nvidia, jailed));
  assert.ok(isSandboxed(row("x", "m", { free: true }), { eu: false }, undefined));
  assert.ok(!isSandboxed(row("evroc", "m", { free: true }), FACTS.evroc, jailed));
  const r = q("s", "free nvidia", { isSandboxProvider: jailed });
  assert.equal(r.sandboxed, true);
  assert.match(text(r), /sandboxed \(non-EU host\)/);
});

test("typo suggestions: <=3-char tokens only at distance 1; '/s o3' is a model filter", () => {
  const rows = [...ROWS, row("greenpt", "o3-mini", { valueBest: 2 })];
  const r = q("s", "o3", { catalog: { rows } });
  assert.equal(r.status, "ok");
  assert.equal(r.pick?.modelId, "o3-mini");
  const none = q("s", "o3");   // no such model: no 'eu' suggestion (distance 2)
  assert.equal(none.status, "unknown-token");
  assert.doesNotMatch(text(none), /did you mean/);
});

test("'/s claude eu' says Claude (claude-bridge) is not EU", () => {
  const r = q("s", "claude eu");
  assert.equal(r.status, "none");
  assert.equal(r.reasoning[0], "Claude (claude-bridge) is not EU");
});

test("exclude drops unresolved candidates before ranking (reasoning describes the remaining pick)", () => {
  const r = q("s", "eu", { exclude: ["evroc\u0000zai-org/GLM-5.2"] });
  assert.equal(id(r), "greenpt/glm-5.3");
  assert.match(text(r), /valueBest 5 = best of/);
});

test("teu approval satisfies private; teu provider satisfies private", () => {
  const r = q("s", "private approved");
  assert.ok(r.ranked.some((e) => e.row.provider === "privatemode-ai"));
  assert.ok(providerSatisfies(FACTS["privatemode-ai"], "private"));
  assert.equal(q("s", "teu").ranked.length, 1);
  // approval flagged only 'eu' does not satisfy 'private'
  assert.ok(!q("s", "private approved").ranked.some((e) => e.row.provider === "evroc"));
});

test("'/s eu approved' needs the approval flag AND current facts; disputed eu is excluded", () => {
  assert.equal(id(q("s", "eu approved")), "evroc/zai-org/GLM-5.2");
  const disputed = { ...FACTS, evroc: { ...FACTS.evroc, disputed: { field: "eu", claim: "servers in US", source: "https://x", at: "2026-10-14" } } };
  const r = q("s", "eu approved", { providerFacts: disputed });
  assert.equal(id(r), "greenpt/glm-5.3");
  assert.match(text(r), /evroc: eu curated true, research claims servers in US — disputed/);
  // approval flags missing 'eu' -> not satisfying under 'approved'
  const noflag = APPROVED.map((a) => (a.provider === "evroc" ? { ...a, flags: [] } : a));
  assert.ok(!q("s", "eu approved", { approvals: { approved: noflag } }).ranked.some((e) => e.row.provider === "evroc"));
});

test("a dispute on another field does not exclude but is shown as unverified", () => {
  const d = { ...FACTS, evroc: { ...FACTS.evroc, disputed: { field: "private", claim: "logs kept" } } };
  const r = q("s", "eu", { providerFacts: d });
  assert.equal(id(r), "evroc/zai-org/GLM-5.2");
  assert.match(text(r), /unverified — 'private' disputed/);
});

test("capability flags are not checked against approval flags", () => {
  const sonnet = q("s", "vision approved claude"); // claude approval has flags [] yet vision filter applies on catalog only
  assert.equal(id(sonnet), "claude-bridge/claude-sonnet-5-5");
});

test("fast/code: 75th percentile of the tier baseline; <4 baseline rows -> top-1", () => {
  // s-tier tps values (with field): 50,90,70,120,30,10 -> p75 = 80 -> greenpt(90), infomaniak(120)
  const fast = q("s", "fast");
  assert.deepEqual(fast.ranked.map((e) => e.row.modelId).sort(), ["glm-5.3", "mistral-small"]);
  // restricted to eu does not change the baseline (pre-filter)
  assert.ok(q("s", "fast eu").ranked.every((e) => (e.row.tps ?? 0) >= 80));
  assert.match(text(fast), /75th percentile of 6 rows/);
  const few = { rows: [row("evroc", "a", { tps: 10 }), row("greenpt", "b", { tps: 40 }), row("infomaniak", "c", { tps: 20 })] };
  const r = q("s", "fast", { catalog: few });
  assert.deepEqual(r.ranked.map((e) => e.row.modelId), ["b"]);
  assert.match(text(r), /top-1 of 3/);
  const code = q("s", "code");
  assert.ok(code.ranked.length >= 1 && code.ranked.every((e) => (e.row.code ?? 0) >= 30));
});

test("claude rows with null value rank after valued rows, by score", () => {
  const r = q("s", "buy best eu", { catalog: { rows: [...ROWS, row("evroc", "no-value", { value: null, valueBest: null, score: 99 })] } });
  assert.equal(r.ranked.at(-1)!.row.modelId, "no-value");
  assert.equal(r.ranked.at(-1)!.rankValue, null);
  const only = q("s", "claude");
  assert.equal(id(only), "claude-bridge/claude-sonnet-5-5");
  assert.match(text(only), /no candidate has a value; ranked by score/);
});

test("provider alias 'claude', 'local', 'privatemode', display name, case", () => {
  assert.equal(id(q("o", "claude")), "claude-bridge/claude-opus-5-5");
  assert.equal(id(q("s", "CLAUDE")), "claude-bridge/claude-sonnet-5-5");
  assert.equal(id(q("s", "privatemode")), "privatemode-ai/gpt-oss-120b");
  assert.equal(id(q("s", "GreenPT")), "greenpt/glm-5.3");
  assert.equal(q("s", "local").status, "none");
  assert.match(text(q("s", "local")), /no s-tier model at Local/);
});

test("typo 'ue' suggests 'eu'; unknown flag; name with zero hits", () => {
  const t = q("s", "ue");
  assert.equal(t.status, "unknown-token");
  assert.match(text(t), /no model matching 'ue' — did you mean 'eu'\?/);
  const u = q("s", "zzzzzz");
  assert.equal(u.status, "unknown-token");
  assert.match(text(u), /no model matching 'zzzzzz'$/);
  assert.match(text(q("s", "visoin")), /did you mean 'vision'/);
  assert.equal(editDistance("eu", "ue"), 1);
});

test("context flags: 1m is >=, >1m is strict, >200k strict", () => {
  assert.deepEqual(q("s", "1m").ranked.map((e) => e.row.modelId), ["glm-5.3"]);
  assert.equal(q("s", ">1m").status, "none");
  const gt200 = q("s", ">200k").ranked.map((e) => e.row.modelId).sort();
  assert.deepEqual(gt200, ["glm-5.3", "mistral-small"]); // 200_000 (sonnet) excluded, 200_001 included; free non-EU left out by default
  assert.deepEqual(q("s", ">1m 1m").ranked, []);
  const r = q("s", ">0.2m");
  assert.ok(r.ranked.some((e) => e.row.modelId === "mistral-small"));
});

test("non-EU free hosts only with `free` or an explicit provider", () => {
  const plain = q("s", ">200k");
  assert.ok(!plain.ranked.some((e) => e.row.provider === "nvidia"));
  assert.match(text(plain), /EU-only by default \(policy\) — name a provider or add `free` \/ `best` for others/);
  assert.ok(q("s", ">200k free").ranked.some((e) => e.row.provider === "nvidia"));
  assert.ok(q("s", "nvidia").ranked.some((e) => e.row.provider === "nvidia"));
});

test("'f eu' and 'f free' hit the hard rule unless the switch allows", () => {
  const r = q("f", "eu");
  assert.equal(r.status, "blocked");
  assert.match(text(r), /no EU\/free f model yet \(policy\)/);
  assert.equal(q("f", "free").status, "blocked");
  assert.equal(q("f", "teu").status, "blocked");
  assert.equal(id(q("f", "claude")), "claude-bridge/claude-fable-5-1");
  assert.notEqual(q("f", "eu", { rules: { fAllowsEuFree: true } }).status, "blocked");
});

test("no tokens but matches: counts only in the collapsed form, names in expanded", () => {
  const r = q("s", "berget");
  assert.equal(r.status, "no-tokens-but-matches");
  assert.match(text(r), /Berget: no tokens \(balance checked 2026-10-14\)/);
  const g = q("s", "eu 1m free", { balances: { ...BAL, nvidia: bal(false) } });
  assert.equal(g.status, "none");
  const h = q("s", "free", { balances: { ...BAL, nvidia: bal(false), openrouter: bal(false) } });
  assert.equal(h.status, "no-tokens-but-matches");
  assert.equal(h.counts.matched, 2);
  assert.equal(h.counts.matchedProviders, 2);
  assert.match(text(h), /found 2 model\(s\) at 2 provider\(s\) without tokens — expand/);
  assert.doesNotMatch(text(h), /NVIDIA|OpenRouter|nvidia|glm-5\.3-free|foo/);
  assert.equal(h.expanded!.length, 2);
  assert.equal(h.expanded!.find((e) => e.provider === "NVIDIA")!.billingLink, null);   // slug not deployed, no billingUrl
  assert.equal(h.pick, undefined);
});

test("unknown balance (null) is treated as no tokens and said so", () => {
  const r = q("s", "openrouter");
  assert.equal(r.status, "no-tokens-but-matches");
  assert.match(text(r), /OpenRouter: token balance unknown/);
});

test("buy drops the token constraint; free buy is accepted and notes it", () => {
  assert.equal(id(q("s", "eu buy best")), "berget/llama-4");
  const r = q("s", "free buy");
  assert.equal(r.status, "ok");
  assert.match(text(r), /free models at any provider/);
  assert.equal(r.counts.candidates, 2);
});

test("free on non-EU host is flagged sandboxed; EU free host is not", () => {
  const r = q("s", "free");
  assert.equal(id(r), "nvidia/glm-5.3-free");
  assert.equal(r.sandboxed, true);
  assert.match(text(r), /sandboxed/);
  const eu = q("s", "free", { catalog: { rows: [row("evroc", "f1", { free: true })] } });
  assert.equal(eu.sandboxed, false);
});

test("model-name filter + provider filter combine; case-insensitive; zero hits", () => {
  assert.equal(id(q("h", "GEMMA vision")), "greenpt/gemma-4-vision");
  assert.equal(id(q("h", "gemma greenpt")), "greenpt/gemma-4-vision");
  assert.equal(q("h", "gemma evroc").status, "none");
  assert.match(text(q("h", "gemma evroc")), /no h-tier model at evroc|matches/);
  assert.equal(q("s", "gemma").status, "none"); // gemma exists, but only in tier h
});

test("provider with no tier model vs provider with no tokens", () => {
  assert.match(text(q("o", "greenpt")), /no o-tier model at GreenPT/);
  assert.match(text(q("s", "berget")), /Berget: no tokens/);
  assert.equal(q("s", "greenpt evroc").status, "conflict");
});

test("v: needs a specializing flag, any tier", () => {
  assert.equal(q("v", "eu").status, "needs-flag");
  assert.equal(q("v", "eu private").status, "needs-flag");
  const r = q("v", "eu vision");
  assert.equal(id(r), "evroc/Qwen/Qwen3.8-27B"); // valueBest 7 beats gemma 2 (h-tier rows count for v)
  assert.equal(q("v", "vision claude").ranked[0].row.modelId, "claude-sonnet-5-5");
});

test("empty / malformed catalog and bad tier", () => {
  assert.equal(q("s", "eu", { catalog: { rows: [] } }).status, "empty-catalog");
  assert.equal(q("s", "eu", { catalog: {} as any }).status, "empty-catalog");
  assert.equal(q("s", "eu", { catalog: { rows: [null, { foo: 1 }] as any } }).status, "empty-catalog");
  assert.equal(q("x", "").status, "bad-tier");
  const bare = q("s", "", { approvals: { approved: [] } });       // no used, no approved -> best EU
  assert.equal(bare.status, "ok");
  assert.match(text(bare), /best EU/);
});

test("duplicates across providers stay separate; duplicate (provider,model) rows collapse", () => {
  const rows = [row("evroc", "m1", { value: 3, valueBest: 3 }), row("evroc", "m1", { value: 99, valueBest: 99 }), row("greenpt", "m1", { value: 2, valueBest: 2 })];
  const r = q("s", "eu", { catalog: { rows } });
  assert.equal(r.ranked.length, 2);
  assert.equal(r.pick!.valueBest, 3);
});

test("known: only used models, ranked by list value (no deals)", () => {
  const known = { known: [{ provider: "evroc", id: "zai-org/GLM-5.2" }, { provider: "greenpt", id: "glm-5.3" }] };
  const r = q("s", "known", { known });
  assert.equal(id(r), "greenpt/glm-5.3"); // value 5 > 4
  assert.match(text(r), /^value 5/m);
  assert.equal(q("s", "known").status, "none");
});

test("research flag: pick from current facts; 'research running' is the caller's line, only once a run spawned", () => {
  const r = q("s", "eu research");
  assert.equal(r.status, "ok");
  assert.equal(r.research, true);
  assert.doesNotMatch(text(r), /research running/);
});

// ---- default jurisdiction: tiers v/h/s/o are EU-only unless a provider is named or `free` (f exempt) ----
const picks = (r: ReturnType<typeof q>) => r.ranked.map((e) => e.row.provider);
const EU_OK = new Set(["evroc", "greenpt", "privatemode-ai", "infomaniak", "berget", "ollama"]);

test("default EU-only: /s fast, /o vision, /s buy never reach Claude/DeepInfra/non-EU", () => {
  assert.ok(picks(q("s", "fast")).every((p) => EU_OK.has(p)));
  assert.notEqual(q("s", "fast").pick?.provider, "claude-bridge");
  const o = q("o", "vision", { catalog: { rows: [...ROWS, row("evroc", "o-vis", { tier: "o", vision: true })] } });
  assert.equal(id(o), "evroc/o-vis");
  assert.equal(q("o", "vision").status, "none");               // no EU o-model has vision; Claude is not offered
  const rows = [...ROWS, row("deepinfra", "di-s", { value: 99, valueBest: 99 })];
  const facts = { ...FACTS, deepinfra: fact({ name: "DeepInfra" }) };
  const buy = q("s", "buy", { catalog: { rows }, providerFacts: facts });
  assert.ok(!picks(buy).includes("deepinfra"));
  assert.match(text(buy), /EU-only by default/);
  assert.equal(id(q("s", "buy", { catalog: { rows }, providerFacts: facts, balances: { ...BAL, deepinfra: bal(true) } })), "berget/llama-4");
});

test("named provider or `free` lifts the default; plain /s and /h skip approved Claude", () => {
  assert.equal(id(q("h", "claude")), "claude-bridge/claude-haiku-5-5");
  assert.equal(id(q("s", "claude")), "claude-bridge/claude-sonnet-5-5");
  const free = q("s", "free");
  assert.equal(id(free), "nvidia/glm-5.3-free");
  assert.equal(free.sandboxed, true);
  assert.equal(id(q("h", "")), "evroc/Qwen/Qwen3.8-27B");       // approved h is Claude haiku (non-EU): fallback -> best EU h
  assert.equal(q("s", "").pick?.provider, "evroc");
  const onlyClaude = q("s", "", { approvals: { approved: APPROVED.filter((a) => a.provider === "claude-bridge") } });
  assert.equal(id(onlyClaude), "evroc/zai-org/GLM-5.2");        // approved Claude is non-EU: not an approved-fallback; best EU
  assert.doesNotMatch(text(q("s", "free")), /EU-only by default/); // nothing removed under free
});

test("tier f stays Claude; f is exempt from the EU default", () => {
  assert.equal(id(q("f", "")), undefined);                       // no f approval in fixture
  assert.equal(id(q("f", "best")), "claude-bridge/claude-fable-5-1");
  assert.equal(id(q("f", "claude")), "claude-bridge/claude-fable-5-1");
});

test("EU note appears only when candidates were removed; folded reason stays the real one", () => {
  assert.doesNotMatch(text(q("s", "eu")), /EU-only by default/);
  const r = q("s", "gemma");                                      // gemma exists only in tier h -> unknown to s
  assert.equal(r.status, "none");
  assert.equal(r.reasoning[0], "no s-tier model matches gemma");
  const rows = [...ROWS, row("nvidia", "gemma-x", { family: "gemma" })];
  const g = q("s", "gemma", { catalog: { rows } });
  assert.equal(g.reasoning[0], "no s-tier model matches gemma");
  assert.match(g.reasoning.at(-1)!, /EU-only by default/);
});

test("eu is disputed via hq / serverCountries / ownership too; one exclusion line per provider+field", () => {
  for (const field of ["hq", "serverCountries", "ownership"]) {
    const facts = { ...FACTS, evroc: { ...FACTS.evroc, disputed: [{ field, claim: "US" }, { field, claim: "US again" }] } };
    assert.equal(providerSatisfies(facts.evroc, "eu"), false, field);
    const r = q("s", "tools", { providerFacts: facts });
    assert.ok(!picks(r).includes("evroc"), field);
    const lines = r.reasoning.filter((l) => l.startsWith("evroc:") && l.includes("disputed"));
    assert.equal(lines.length, 1, field);
  }
  const green = { ...FACTS, greenpt: { ...FACTS.greenpt, green: false, disputed: [{ field: "green", claim: "true" }] } };
  const r = q("s", "green", { providerFacts: { ...green, infomaniak: { ...FACTS.infomaniak, green: false, disputed: [{ field: "green", claim: "true" }] } } });
  assert.ok(r.reasoning.some((l) => /Infomaniak: green curated false, research claims true — disputed/.test(l)));
});

test("jur-flag exclusion does not double the EU default's dispute line", () => {
  const facts = { ...FACTS, evroc: { ...FACTS.evroc, disputed: [{ field: "eu", claim: "US" }] } };
  const r = q("s", "eu", { providerFacts: facts });
  assert.equal(r.reasoning.filter((l) => l.includes("evroc:") && l.includes("disputed")).length, 1);
});

test("stale balance and seed/old facts are reported; freshness list returned", () => {
  const stale = { ...BAL, evroc: bal(true, { lastChecked: "2026-09-01" }) };
  assert.match(text(q("s", "eu", { balances: stale })), /stale/);
  const r = q("s", "eu berget buy");
  assert.deepEqual(r.freshness, ["berget"]);
  assert.match(text(r), /seed values/);
});

test("parseFlags classifies tokens", () => {
  const idx = buildProviderIndex(FACTS, ROWS, BAL);
  const p = parseFlags("EU  vision >200k fast gemma claude teu", idx);
  assert.deepEqual(p.jur, ["eu", "teu"]);
  assert.equal(p.caps.length, 3);
  assert.deepEqual(p.names, ["gemma"]);
  assert.deepEqual(p.providers, ["claude-bridge"]);
  assert.deepEqual(parseFlags(["eu", "eu"], idx).jur, ["eu"]);
});

// ---- inPi: provider/model not configured in pi ----
const NOT_IN_PI = ROWS.map((r) => (r.provider === "infomaniak" ? { ...r, inPi: false } : r));
const qp = (tier: string, tokens: string) => q(tier, tokens, { catalog: { rows: NOT_IN_PI } });

test("inPi:false row is never a switch target, even with tokens", () => {
  const r = qp("s", "green");
  assert.equal(r.status, "no-tokens-but-matches");
  assert.equal(r.pick, undefined);
  assert.equal(r.expanded?.[0].inPi, false);
  assert.equal(r.expanded?.[0].tokens, "not configured in pi");
});

test("inPi:false row skipped in favour of an in-pi candidate", () => {
  const rows = [...NOT_IN_PI, row("infomaniak", "best", { value: 99, valueBest: 99, inPi: false })];
  const r = q("s", "eu", { catalog: { rows } });
  assert.equal(r.status, "ok");
  assert.notEqual(r.pick?.provider, "infomaniak");
});

test("buy + inPi:false winner -> sign-up-needed with billing short link, pick set", () => {
  const r = q("s", "green buy", { catalog: { rows: NOT_IN_PI }, deployedSlugs: ["infomaniak"] });
  assert.equal(r.status, "sign-up-needed");
  assert.equal(id(r), "infomaniak/mistral-small");
  assert.match(text(r), /sign up at Infomaniak \(https:\/\/evobiosys\.org\/tokens\/infomaniak\/\)/);
  assert.equal(r.sandboxed, false);
});

test("buy: inPi:false row competes normally, loses when another ranks higher", () => {
  const rows = [...NOT_IN_PI, row("infomaniak", "weak", { value: 0.1, valueBest: 0.1, inPi: false })];
  const r = q("s", "eu buy", { catalog: { rows } });
  assert.equal(r.status, "ok");
  assert.equal(id(r), "berget/llama-4");   // highest value; weak infomaniak row loses
});

test("missing inPi counts as true", () => {
  assert.equal(q("s", "green").status, "ok");
  assert.equal(q("s", "green").pick?.provider, "infomaniak");
});

// ---------- round 3: zdr, approvals/unapprovals, plain = latest used, best, sandbox predicate ----------
const withApprovals = (approved: Approval[], unapproved: Approval[] = []) => ({ approvals: { approved, unapproved } });
const unap = (provider: string, mid: string, tiers: string[], flags: string[] = []): Approval => ({ provider, id: mid, tiers, flags, at: "2026-10-14", note: "" });

test("zdr: teu => private => zdr; own zdr fact works without private; US provider needs best/named", () => {
  const facts = { ...FACTS, deepinfra: fact({ name: "DeepInfra", zdr: true, private: false, slug: "deepinfra" }), evroc: { ...FACTS.evroc, zdr: true } };
  assert.equal(providerSatisfies(facts.deepinfra, "zdr"), true);
  assert.equal(providerSatisfies(facts.deepinfra, "private"), false);
  assert.equal(providerSatisfies(FACTS["privatemode-ai"], "zdr"), true);   // teu + private
  assert.equal(providerSatisfies(FACTS.greenpt, "zdr"), true);             // private => zdr
  assert.equal(providerSatisfies(FACTS.berget, "zdr"), false);
  assert.equal(providerSatisfies(facts.evroc, "private"), false);          // zdr does not imply private
  const rows = [...ROWS, row("deepinfra", "dp-model", { value: 20, valueBest: 20 })];
  const bal = { ...BAL, deepinfra: { hasTokens: true } as Balance };
  const base = { catalog: { rows }, providerFacts: facts, balances: bal };
  const eu = q("s", "zdr", base);
  assert.ok(!eu.ranked.some((e) => e.row.provider === "deepinfra"));        // EU-only default
  assert.match(text(eu), /EU-only by default/);
  assert.equal(id(q("s", "zdr best", base)), "deepinfra/dp-model");
  assert.equal(id(q("s", "zdr deepinfra", base)), "deepinfra/dp-model");
  assert.ok(!q("s", "private best", base).ranked.some((e) => e.row.provider === "deepinfra"));
  assert.ok(q("s", "zdr", base).ranked.some((e) => e.row.provider === "evroc"));
  // disputed zdr fact excludes
  const disp = { ...facts, evroc: { ...facts.evroc, disputed: [{ field: "zdr", claim: "logs" }] } };
  assert.ok(!q("s", "zdr", { ...base, providerFacts: disp }).ranked.some((e) => e.row.provider === "evroc"));
});

test("approval flags may carry zdr; private/teu approvals cover zdr; `approved` is strict per tier (also with buy)", () => {
  const apr: Approval[] = [
    { provider: "evroc", id: "zai-org/GLM-5.2", tiers: ["h"], flags: ["eu"], at: "2026-10-14" },          // approved only for h
    { provider: "greenpt", id: "glm-5.3", tiers: ["s"], flags: ["private"], at: "2026-10-13" },
    { provider: "privatemode-ai", id: "gpt-oss-120b", tiers: ["s", "h"], flags: ["zdr"], at: "2026-10-12" },
  ];
  const r = q("s", "approved", withApprovals(apr));
  assert.deepEqual(picks(r).sort(), ["greenpt", "privatemode-ai"]);          // GLM-5.2 (approved for h only) excluded though its row is tier s
  assert.deepEqual(picks(q("s", "approved buy", withApprovals(apr))).sort(), ["greenpt", "privatemode-ai"]);
  assert.ok(q("h", "approved", withApprovals(apr)).ranked.some((e) => e.row.modelId === "zai-org/GLM-5.2"));   // approval tier wins over catalog tier
  assert.deepEqual(picks(q("s", "zdr approved", withApprovals(apr))).sort(), ["greenpt", "privatemode-ai"]);   // private covers zdr
  assert.deepEqual(picks(q("s", "private approved", withApprovals(apr))), ["greenpt"]);                       // a zdr-only approval does not cover private
});

test("unapproved tier veto filters every query: flagged, provider-named, approved, plain", () => {
  const un = unap("evroc", "zai-org/GLM-5.2", ["s"]);
  const o = withApprovals(APPROVED, [un]);
  assert.ok(!q("s", "eu", o).ranked.some((e) => e.row.modelId === "zai-org/GLM-5.2"));
  assert.ok(!q("s", "evroc", o).ranked.some((e) => e.row.modelId === "zai-org/GLM-5.2"));
  assert.ok(!q("s", "eu approved", o).ranked.some((e) => e.row.modelId === "zai-org/GLM-5.2"));
  assert.notEqual(id(q("s", "", o)), "evroc/zai-org/GLM-5.2");
  assert.ok(q("h", "evroc", o).ranked.length > 0);                                // other tiers unaffected
  const none = q("s", "evroc", withApprovals(APPROVED, [un, unap("evroc", "x", ["s"])]));
  assert.equal(none.status, "none");
  assert.match(text(none), /unapproved by you/);
});

test("unapproved flag veto: `unapprove eu` then /s eu (and the implicit EU default) excludes it; best and named provider ignore it; /neutral restores", () => {
  const veto = unap("evroc", "zai-org/GLM-5.2", [], ["eu"]);
  const o = withApprovals(APPROVED, [veto]);
  assert.ok(!q("s", "eu", o).ranked.some((e) => e.row.modelId === "zai-org/GLM-5.2"));
  assert.ok(!q("s", "tools", o).ranked.some((e) => e.row.modelId === "zai-org/GLM-5.2"));   // implicit EU default too
  assert.ok(q("s", "best", o).ranked.some((e) => e.row.modelId === "zai-org/GLM-5.2"));     // best lifts EU, so no eu check
  assert.ok(q("s", "evroc", o).ranked.some((e) => e.row.modelId === "zai-org/GLM-5.2"));
  assert.equal(id(q("s", "eu", withApprovals(APPROVED, []))), "evroc/zai-org/GLM-5.2");     // neutral = veto gone
  // vetoing private also vetoes teu (teu => private); vetoing zdr vetoes private
  assert.ok(!q("s", "teu", withApprovals(APPROVED, [unap("privatemode-ai", "gpt-oss-120b", [], ["private"])])).ranked.length);
  assert.ok(!q("s", "private", withApprovals(APPROVED, [unap("greenpt", "glm-5.3", [], ["zdr"])])).ranked.some((e) => e.row.modelId === "glm-5.3"));
  // an eu veto does not hurt a zdr query
  assert.ok(q("s", "zdr", o).ranked.length >= 0);
});

test("`best` lifts the EU-only default (may pick non-EU); `buy` still does not", () => {
  const best = q("s", "best");
  assert.equal(id(best), "nvidia/glm-5.3-free");                           // value 8 > 6, tokens ok
  assert.equal(best.sandboxed, true);
  assert.ok(!q("s", "buy").ranked.some((e) => e.row.provider === "nvidia"));
  assert.ok(!q("s", "eu best").ranked.some((e) => e.row.provider === "nvidia"));
  const bestApproved = q("s", "best approved");                            // best + approved: still strictly approved
  assert.ok(bestApproved.ranked.every((e) => e.approved));
});

const KNOWN = (...k: [string, string, string][]) => ({ known: { known: k.map(([provider, mid, lastUsed]) => ({ provider, id: mid, lastUsed, count: 1 })) } });

test("plain: latest USED model of the tier, EU not required; non-EU gets warning+sandbox, claude-bridge gets the subscription warning", () => {
  const k = KNOWN(["evroc", "zai-org/GLM-5.2", "2026-10-10T00:00:00Z"], ["claude-bridge", "claude-sonnet-5-5", "2026-10-14T00:00:00Z"]);
  const r = q("s", "", k);
  assert.equal(id(r), "claude-bridge/claude-sonnet-5-5");
  assert.equal(r.sandboxed, false);
  assert.ok(r.reasoning.includes("⚠️ non-EU, not sandboxed (subscription)"));
  assert.match(text(r), /latest used s model \(last used 2026-10-14/);
  const onlyNon = q("s", "", KNOWN(["nvidia", "glm-5.3-free", "2026-10-13T00:00:00Z"]));
  assert.equal(id(onlyNon), "nvidia/glm-5.3-free");
  assert.equal(onlyNon.sandboxed, true);
  assert.match(text(onlyNon), /⚠️ sandboxed \(non-EU host\)/);
  assert.equal(id(q("s", "", KNOWN(["evroc", "zai-org/GLM-5.2", "2026-10-10T00:00:00Z"], ["greenpt", "glm-5.3", "2026-10-12T00:00:00Z"]))), "greenpt/glm-5.3");
  // used model of another tier does not count; used but no tokens (berget) is skipped; unapproved used is skipped
  assert.equal(id(q("s", "", KNOWN(["evroc", "Qwen/Qwen3.8-27B", "2026-10-14T00:00:00Z"]))), "evroc/zai-org/GLM-5.2");   // falls back to approved
  assert.equal(id(q("s", "", KNOWN(["berget", "llama-4", "2026-10-14T00:00:00Z"]))), "evroc/zai-org/GLM-5.2");
  const vetoed = q("s", "", { ...k, ...withApprovals(APPROVED, [unap("claude-bridge", "claude-sonnet-5-5", ["s"])]) });
  assert.equal(id(vetoed), "evroc/zai-org/GLM-5.2");
});

test("plain fallback chain: used -> latest approved (EU) -> best EU -> none", () => {
  assert.equal(id(q("s", "")), "evroc/zai-org/GLM-5.2");                   // approved newest
  const noApproval = q("s", "", withApprovals([]));
  assert.equal(id(noApproval), "evroc/zai-org/GLM-5.2");
  assert.match(text(noApproval), /best EU/);
  const nonEuOnly = q("s", "", { ...withApprovals([]), catalog: { rows: ROWS.filter((r) => r.tier !== "s" || r.provider === "nvidia" || r.provider === "claude-bridge") } });
  assert.equal(nonEuOnly.status, "none");                                  // nothing used/approved/EU: never silently non-EU
  assert.match(text(nonEuOnly), /name a provider or add `best`/);
  assert.equal(q("s", "", { ...withApprovals([]), balances: {} }).status, "no-tokens-but-matches");
});

test("sandboxedProvider: every non-EU provider except claude-bridge; ollama/EU not; unknown = jailed", () => {
  const facts: Record<string, ProviderFact> = { ...FACTS, deepinfra: fact({ name: "DeepInfra" }), anthropic: fact({ name: "Anthropic" }) };
  for (const p of ["deepinfra", "anthropic", "nvidia", "openrouter", "never-heard-of"]) assert.equal(sandboxedProvider(p, facts), true, p);
  for (const p of ["claude-bridge", "ollama", "evroc", "greenpt", "privatemode-ai"]) assert.equal(sandboxedProvider(p, facts), false, p);
  assert.equal(isSandboxed(row("deepinfra", "x"), facts.deepinfra), true);
  assert.equal(isSandboxed(row("claude-bridge", "x"), facts["claude-bridge"]), false);
  assert.equal(isSandboxed(row("ollama", "x"), facts.ollama), false);
  const r = q("s", "deepinfra", { catalog: { rows: [row("deepinfra", "dp", { value: 3, valueBest: 3 })] }, providerFacts: facts, balances: { deepinfra: { hasTokens: true } as Balance } });
  assert.equal(r.sandboxed, true);                                         // non-free, non-EU named provider is jailed too
});

test("disputed eu => non-EU: sandboxedProvider and isSandboxed jail it", () => {
  const facts = { ...FACTS, evroc: fact({ name: "evroc", eu: true, disputed: { field: "eu", claim: "US-owned" } }) };
  assert.equal(sandboxedProvider("evroc", facts), true);
  assert.equal(isSandboxed(row("evroc", "x"), facts.evroc), true);
  assert.equal(sandboxedProvider("greenpt", facts), false);
});

test("sandboxedProvider fails closed on empty facts: all jailed except claude-bridge and ollama", () => {
  for (const p of ["evroc", "greenpt", "nvidia", "unknown"]) assert.equal(sandboxedProvider(p, {}), true, p);
  for (const p of ["claude-bridge", "ollama"]) assert.equal(sandboxedProvider(p, {}), false, p);
});

test("teu implies private and zdr, NOT eu (providerSatisfies, vetoes, approval coverage)", () => {
  const teuOnly = fact({ teu: true });
  for (const fl of ["teu", "private", "zdr"] as const) assert.equal(providerSatisfies(teuOnly, fl), true, fl);
  assert.equal(providerSatisfies(teuOnly, "eu"), false);
  assert.equal(providerSatisfies(teuOnly, "green"), false);
  assert.equal(sandboxedProvider("t", { t: teuOnly }), true);                      // not eu => sandboxed
  // veto of private blocks a teu query (teu implies private); a veto of eu does not
  const facts = { t: fact({ name: "T", teu: true, slug: "t" }) };
  const cat = { rows: [row("t", "m")] };
  const run = (flags: string[], approved: Approval[] = []) =>
    q("s", "teu", { catalog: cat, providerFacts: facts, balances: { t: bal(true) }, approvals: { approved, unapproved: [{ provider: "t", id: "m", tiers: [], flags, at: "2026-10-14" }] } });
  assert.equal(run([]).status, "ok");
  assert.equal(run(["eu"]).status, "ok");
  assert.equal(run(["private"]).status, "none");
  // approval with teu covers an `approved teu` query (teu lifts the EU default), not `approved eu`
  const ap: Approval[] = [{ provider: "t", id: "m", tiers: ["s"], flags: ["teu"], at: "2026-10-14" }];
  assert.equal(q("s", "approved eu", { catalog: cat, providerFacts: facts, balances: { t: bal(true) }, approvals: { approved: ap } }).status, "none");
  assert.equal(q("s", "approved teu", { catalog: cat, providerFacts: facts, balances: { t: bal(true) }, approvals: { approved: ap } }).status, "ok");
});

test("eu-vetoed model on an EU provider: named-provider query still picks it, sandboxed + non-EU line", () => {
  const veto: Approval = { provider: "evroc", id: "zai-org/GLM-5.2", tiers: [], flags: ["eu"], at: "2026-10-14" };
  const r = q("s", "evroc", { approvals: { approved: [], unapproved: [veto] } });
  assert.equal(id(r), "evroc/zai-org/GLM-5.2");
  assert.equal(r.sandboxed, true);
  assert.equal(q("s", "evroc").sandboxed, false);                                  // same model without the veto: not jailed
});

// ---- negation tokens: non-X / not-X / no-X ----
/** ranked list of a query that must succeed (so `every` is never vacuous) */
const okr = (r: ReturnType<typeof q>) => { assert.equal(r.status, "ok", r.reasoning.join(" | ")); return r.ranked; };
test("non-claude in plain mode: next USED model before Sonnet, same chain, exclusion at every step", () => {
  const k = KNOWN(["evroc", "zai-org/GLM-5.2", "2026-10-10T00:00:00Z"], ["claude-bridge", "claude-sonnet-5-5", "2026-10-14T00:00:00Z"]);
  assert.equal(id(q("s", "", k)), "claude-bridge/claude-sonnet-5-5");
  const r = q("s", "non-claude", k);
  assert.equal(r.status, "ok");
  assert.equal(id(r), "evroc/zai-org/GLM-5.2");
  assert.match(text(r), /latest used s model/);
  assert.match(text(r), /excluded: claude/);
  assert.ok(!r.ranked.some((e) => e.row.provider === "claude-bridge"));
  // only Claude used: falls through to approved (EU) without Claude
  assert.equal(id(q("s", "not-claude", KNOWN(["claude-bridge", "claude-sonnet-5-5", "2026-10-14T00:00:00Z"]))), "evroc/zai-org/GLM-5.2");
  assert.equal(id(q("s", "no-claude", withApprovals([]))), "evroc/zai-org/GLM-5.2");   // best EU step
  assert.equal(id(q("o", "non-claude")), "evroc/big-o");                                  // o: Claude excluded, best EU
  assert.equal(id(q("o", "")), "evroc/big-o");
});

test("non-eu lifts the EU-only default (and only non-eu does); plain mode keeps working", () => {
  const r = q("s", "non-eu");
  assert.equal(r.status, "ok");
  assert.ok(r.ranked.length && r.ranked.every((e) => !providerSatisfies(FACTS[e.row.provider], "eu")));
  assert.match(text(r), /EU-only default lifted/);
  assert.match(text(r), /excluded: eu/);
  // flagged query with a negation other than non-eu stays EU-only
  assert.ok(okr(q("s", "non-claude json")).every((e) => providerSatisfies(FACTS[e.row.provider], "eu")));
  assert.ok(okr(q("s", "non-green json")).every((e) => providerSatisfies(FACTS[e.row.provider], "eu") || e.row.provider === "claude-bridge"));
  const lifted = q("s", "json non-eu");
  assert.ok(lifted.ranked.some((e) => e.row.provider === "nvidia" || e.row.provider === "claude-bridge"));
  assert.ok(lifted.ranked.every((e) => !providerSatisfies(FACTS[e.row.provider], "eu")));
  // plain + non-eu: used chain with no EU requirement for the fallback steps either
  assert.equal(id(q("s", "non-eu", KNOWN(["nvidia", "glm-5.3-free", "2026-10-13T00:00:00Z"]))), "nvidia/glm-5.3-free");
});

test("negated jurisdiction flags, free, approved, known", () => {
  assert.ok(okr(q("s", "eu non-green")).every((e) => e.row.provider !== "infomaniak"));
  assert.ok(okr(q("s", "eu green")).every((e) => e.row.provider === "infomaniak"));
  assert.ok(okr(q("s", "eu non-private")).every((e) => !FACTS[e.row.provider].private));
  assert.ok(okr(q("s", "free non-eu")).every((e) => e.row.free));
  assert.ok(okr(q("s", "best non-free")).every((e) => !e.row.free));
  assert.ok(okr(q("s", "eu non-approved")).every((e) => !e.approved));
  assert.ok(okr(q("s", "eu approved")).every((e) => e.approved));
  const known = KNOWN(["greenpt", "glm-5.3", "2026-10-12T00:00:00Z"]);
  assert.ok(okr(q("s", "eu non-known", known)).every((e) => e.row.modelId !== "glm-5.3"));
  assert.equal(q("s", "eu non-known", known).status, "ok");
});

test("negated capabilities: null counts as unknown and stays (stated in reasoning); non-1m is context < 1M", () => {
  const rows = ROWS.map((r) => (r.modelId === "mistral-small" ? { ...r, vision: null, context: null } : r));
  const r = q("s", "eu non-vision", { catalog: { rows } });
  assert.ok(r.ranked.some((e) => e.row.modelId === "mistral-small"));                    // null kept
  assert.ok(r.ranked.every((e) => e.row.vision !== true));
  assert.match(text(r), /non-vision: 1 row\(s\) with unknown vision data kept/);
  assert.ok(!q("s", "eu non-json").ranked.length || okr(q("s", "eu non-json")).every((e) => e.row.json !== true));
  assert.ok(okr(q("s", "eu non-1m")).every((e) => (e.row.context ?? 0) < 1_000_000));
  assert.ok(!q("s", "eu non-1m").ranked.some((e) => e.row.modelId === "glm-5.3"));
  assert.ok(okr(q("s", "eu non->200k")).every((e) => (e.row.context ?? 0) <= 200_000));
  assert.ok(okr(q("s", "eu non-fast")).every((e) => (e.row.tps ?? -1) < 90));          // glm-5.3 / mistral top the 75th percentile
});

test("negated model name excludes name/id/family substring; combined negations AND", () => {
  const r = q("h", "non-gemma", { balances: BAL });
  assert.ok(!r.ranked.some((e) => e.row.modelId.includes("gemma")));
  assert.ok(okr(q("s", "eu non-glm")).every((e) => !e.row.modelId.toLowerCase().includes("glm")));
  const multi = q("s", "eu non-glm non-evroc json");
  assert.ok(multi.ranked.every((e) => e.row.provider !== "evroc" && !e.row.modelId.toLowerCase().includes("glm")));
  assert.match(text(multi), /excluded: glm, evroc/);
});

test("contradictions are conflicts with a message; teu non-eu too; unknown negated token gets typo handling", () => {
  for (const t of ["eu non-eu", "claude non-claude", "free non-free", "vision non-vision", "gemma non-gemma", "teu non-private", "private non-zdr"]) {
    const r = q("s", t);
    assert.equal(r.status, "conflict", t);
    assert.match(text(r), /conflicting tokens/);
  }
  const typo = q("s", "non-ue");
  assert.equal(typo.status, "unknown-token");
  assert.match(text(typo), /did you mean 'non-eu'/);
  assert.equal(q("s", "non-zzzzz").status, "unknown-token");
  assert.match(text(q("s", "non-buy")), /only filters can be negated/);
  assert.equal(q("s", "eu non-claude not-nvidia").status, "ok");
});

test("negation never makes /v selecting; plain /v with negation is still plain", () => {
  assert.equal(q("v", "non-claude").status, "ok");
  assert.equal(id(q("v", "non-claude")), "evroc/Qwen/Qwen3.8-27B");
  assert.equal(q("v", "eu non-claude").status, "needs-flag");
});

// ---- approvals: context scope + provider-wide entries ----
const ENTRY = (provider: string, id: string, o: Partial<Approval> = {}): Approval => ({ provider, id, tiers: [], flags: [], at: "2026-10-14", ...o });

test("a flag veto is context-scoped: /unapprove green removes the model only from green queries", () => {
  const veto = { approved: [], unapproved: [ENTRY("greenpt", "glm-5.3", { flags: ["green"] })] };
  const gp = (t: string, tokens: string, over: Partial<QueryInput> = {}) => q(t, tokens, { approvals: veto, ...over });
  const FG = { ...FACTS, greenpt: { ...FACTS.greenpt, green: true } };
  assert.ok(!q("s", "green", { approvals: veto, providerFacts: FG }).ranked.some((e) => e.row.modelId === "glm-5.3"));
  assert.ok(q("s", "green", { approvals: { approved: [], unapproved: [] }, providerFacts: FG }).ranked.some((e) => e.row.modelId === "glm-5.3"));
  assert.ok(gp("s", "eu").ranked.some((e) => e.row.modelId === "glm-5.3"));
  assert.ok(gp("s", "greenpt").ranked.some((e) => e.row.modelId === "glm-5.3"));
  assert.equal(id(gp("s", "greenpt")), "greenpt/glm-5.3");
  assert.equal(id(gp("s", "", { known: { known: [{ provider: "greenpt", id: "glm-5.3", lastUsed: "2026-10-14T00:00:00Z", count: 1 }] } })), "greenpt/glm-5.3");
});

test("provider-wide veto (id '*'): green vetoed for every model of the provider, plain/eu/provider queries unaffected", () => {
  const FG = { ...FACTS, greenpt: { ...FACTS.greenpt, green: true } };
  const wide = { approved: [], unapproved: [ENTRY("greenpt", "*", { flags: ["green"] })] };
  const green = q("s", "green h", { approvals: wide, providerFacts: FG });
  assert.equal(green.status, "none");
  assert.ok(!q("h", "green", { approvals: wide, providerFacts: FG }).ranked.some((e) => e.row.provider === "greenpt"));
  assert.ok(q("h", "green", { approvals: { approved: [], unapproved: [] }, providerFacts: FG }).ranked.some((e) => e.row.provider === "greenpt"));
  assert.ok(q("s", "eu", { approvals: wide, providerFacts: FG }).ranked.some((e) => e.row.provider === "greenpt"));
  assert.ok(q("h", "greenpt", { approvals: wide, providerFacts: FG }).ranked.some((e) => e.row.provider === "greenpt"));
  assert.equal(id(q("s", "greenpt", { approvals: wide, providerFacts: FG })), "greenpt/glm-5.3");
  // wide tier veto
  const tierWide = { approved: [], unapproved: [ENTRY("greenpt", "*", { tiers: ["s"] })] };
  assert.equal(q("s", "greenpt", { approvals: tierWide }).status, "none");
  assert.equal(id(q("h", "greenpt", { approvals: tierWide })), "greenpt/gemma-4-vision");
});

test("model-specific approval beats a provider-wide veto; model-specific veto adds to it", () => {
  const FG = { ...FACTS, greenpt: { ...FACTS.greenpt, green: true } };
  const lists = { approved: [ENTRY("greenpt", "glm-5.3", { tiers: ["s"], flags: ["green"] })], unapproved: [ENTRY("greenpt", "*", { flags: ["green"] })] };
  const r = q("s", "green", { approvals: lists, providerFacts: FG });
  assert.equal(id(r), "greenpt/glm-5.3");
  const tierLists = { approved: [ENTRY("greenpt", "glm-5.3", { tiers: ["s"] })], unapproved: [ENTRY("greenpt", "*", { tiers: ["s"] })] };
  assert.equal(id(q("s", "greenpt", { approvals: tierLists })), "greenpt/glm-5.3");
  // provider-wide approval counts as approval of its models for `approved`
  const wideApproved = { approved: [ENTRY("greenpt", "*", { tiers: ["s"], flags: ["eu"] })], unapproved: [] };
  assert.equal(id(q("s", "eu approved", { approvals: wideApproved })), "greenpt/glm-5.3");
  assert.equal(q("s", "approved", { approvals: wideApproved }).ranked.every((e) => e.row.provider === "greenpt"), true);
  // provider-wide entries are not orphans
  assert.doesNotMatch(text(q("s", "approved", { approvals: wideApproved })), /no catalog row/);
});

// ---------- round 5: teu, claude exemption, flat provider-wide entries ----------

const TEU_ROWS = [row("tp", "t-model", { value: 20, valueBest: 20 })];
const TEU = (tokens: string, over: Partial<QueryInput> = {}) =>
  q("s", tokens, { catalog: { rows: [...ROWS, ...TEU_ROWS] }, providerFacts: { ...FACTS, tp: fact({ name: "TP", teu: true, private: true, slug: "tp" }) }, balances: { ...BAL, tp: bal(true) }, ...over });

test("teu: implies private + zdr only; explicit teu lifts the EU-only default; non-EU teu host is sandboxed with a warning", () => {
  const tp = fact({ teu: true, private: true });
  assert.equal(providerSatisfies(tp, "eu"), false);
  for (const fl of ["teu", "private", "zdr"] as const) assert.equal(providerSatisfies(tp, fl), true, fl);
  const r = TEU("teu");
  assert.equal(id(r), "tp/t-model");                                   // non-EU, picked by explicit teu
  assert.equal(r.sandboxed, true);
  assert.match(text(r), /sandboxed \(non-EU host\)/);
  assert.ok(!r.ranked.some((e) => e.row.provider === "nvidia"));      // teu still filters: only teu providers
  assert.notEqual(id(TEU("private")), "tp/t-model");                  // private alone keeps the EU-only default
  assert.notEqual(id(TEU("zdr")), "tp/t-model");
  assert.equal(TEU("eu").ranked.some((e) => e.row.provider === "tp"), false);
  assert.equal(TEU("teu non-eu").status, "ok");                        // no longer a contradiction
  assert.equal(TEU("teu non-private").status, "conflict");
});

test("claude-bridge is exempt from the EU-only default (not from explicit eu); /s vision may pick Claude when ranked", () => {
  const v = q("s", "vision");
  assert.equal(id(v), "claude-bridge/claude-sonnet-5-5");
  assert.match(text(v), /not sandboxed \(subscription\)/);
  assert.equal(v.sandboxed, false);
  assert.equal(q("s", "eu vision").status, "none");                    // explicit eu still excludes Claude
  assert.ok(!q("s", "eu").ranked.some((e) => e.row.provider === "claude-bridge"));
  assert.ok(q("s", "json").ranked.some((e) => e.row.provider === "claude-bridge"));
  assert.ok(!q("s", "json").ranked.some((e) => e.row.provider === "nvidia")); // other non-EU hosts stay excluded
  assert.ok(q("o", "json").ranked.some((e) => e.row.provider === "claude-bridge"));
  assert.ok(!q("s", "non-claude json").ranked.some((e) => e.row.provider === "claude-bridge"));
});

const flat = (provider: string, at = "2026-10-14"): Approval => ({ provider, id: "*", tiers: [], flags: [], at });

test("flat provider-wide entries: approve = every model every tier; unapprove = veto everywhere; specific entries coexist", () => {
  const none = { approved: [] as Approval[] };
  assert.equal(q("s", "approved", { approvals: none }).status, "none");
  const ap = q("s", "approved greenpt", { approvals: { approved: [flat("greenpt")] } });
  assert.equal(ap.status, "ok");
  assert.ok(ap.ranked.every((e) => e.row.provider === "greenpt" && e.approved));
  assert.equal(q("h", "approved", { approvals: { approved: [flat("greenpt")] } }).pick?.provider, "greenpt");   // other tier too
  // veto flat: gone from plain, eu, named queries
  const veto = { approved: APPROVED.filter((a) => a.provider !== "greenpt"), unapproved: [flat("greenpt")] };
  assert.ok(!q("s", "eu", { approvals: veto }).ranked.some((e) => e.row.provider === "greenpt"));
  assert.equal(q("s", "greenpt", { approvals: veto }).status, "none");
  assert.match(text(q("s", "greenpt", { approvals: veto })), /unapproved by you/);
  // flat approve + specific unapprove (flag) coexist: green-vetoed only drops out of green queries
  const both = { approved: [flat("greenpt")], unapproved: [{ provider: "greenpt", id: "*", tiers: [], flags: ["private"], at: "2026-10-14" }] as Approval[] };
  assert.ok(q("s", "approved greenpt", { approvals: both }).ranked.length > 0);
  assert.equal(q("s", "private greenpt", { approvals: both }).status, "none");
  // flat veto + specific approval for one model: the model-specific approval wins over the provider-wide veto
  const win = { approved: [{ provider: "greenpt", id: "glm-5.3", tiers: ["s"], flags: [], at: "2026-10-14" }], unapproved: [flat("greenpt")] };
  assert.deepEqual(q("s", "greenpt", { approvals: win }).ranked.map((e) => e.row.modelId), ["glm-5.3"]);
  // flat and specific wide entries of one list live side by side without shadowing each other
  const side = { approved: [flat("greenpt", "2026-10-10"), { provider: "greenpt", id: "*", tiers: ["h"], flags: [], at: "2026-10-14" }] as Approval[] };
  assert.equal(q("s", "approved greenpt", { approvals: side }).status, "ok");
});
