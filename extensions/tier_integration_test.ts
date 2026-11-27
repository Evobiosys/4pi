// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runTierCommand, splitCommandArgs, runApprovalCommand, parseApprovalArgs, applyApproval, approvalsReport, ExpandFlips, toggleMouseHandler, runLatestClaude, latestClaude, renderChoice, balanceText, claimFreshness, recordResearch, recordResearchStored, parseResearchOutput, loadResearchSources, runDetached,
  refreshBalancesIfDue, balancesScript, submitSettledEditor, type CmdEnv, type ChoiceData, type Inputs, type Paint,
} from "./tier_commands.ts";
import { buildProviderIndex, type Approval, type Approvals, type CatalogRow } from "./tier_query.ts";
import { PI_TUI_URL } from "./test_pi_pkg.ts";

const row = (provider: string, modelId: string, o: Partial<CatalogRow> = {}): CatalogRow => ({
  provider, modelId, name: modelId, tier: "s", score: 30, value: 4, valueBest: 4, free: false, context: 128_000, modelUrl: `https://m/${modelId}`, ...o,
});
const facts = (o: object = {}) => ({ eu: false, teu: false, private: false, green: false, verifiedAt: "2026-10-10", verifiedBy: "research:x", disputed: null, ...o });
const INP = (): Inputs => ({
  catalog: { rows: [
    row("evroc", "glm", { valueBest: 6 }), row("nvidia", "free-glm", { free: true, valueBest: 9 }),
    row("infomaniak", "mistral", { inPi: false, valueBest: 5 }), row("berget", "kimi", { valueBest: 7 }),
    row("claude-bridge", "claude-sonnet-5", { value: null, valueBest: null }), row("claude-bridge", "claude-sonnet-5-5", { value: null, valueBest: null, name: "Claude Sonnet 5.5" }),
  ] },
  providerFacts: {
    evroc: facts({ name: "evroc", eu: true, slug: "evroc" }), nvidia: facts({ name: "NVIDIA", slug: "nvidia" }),
    infomaniak: facts({ name: "Infomaniak", eu: true, green: true, slug: "infomaniak" }), berget: facts({ name: "Berget", eu: true, slug: "berget", verifiedBy: "seed" }),
    "claude-bridge": facts({ name: "Claude", slug: "claude" }),
  },
  balances: {
    evroc: { hasTokens: true, balance: 100, currency: "EUR", lastChecked: "2026-10-14" }, nvidia: { hasTokens: true, kind: "free", lastChecked: "2026-10-14" },
    infomaniak: { hasTokens: null }, berget: { hasTokens: false, lastChecked: "2026-10-14" }, "claude-bridge": { hasTokens: true, kind: "subscription", lastChecked: "2026-10-14" },
  },
  approvals: { approved: [], unapproved: [], note: "" }, known: { known: [] }, rules: { fAllowsEuFree: false }, problems: [], deployedSlugs: ["evroc", "infomaniak", "berget"],
});

function mkEnv(over: Partial<CmdEnv> = {}, inp: Inputs = INP()) {
  const log = { switched: [] as string[], entries: [] as ChoiceData[], research: [] as [string[], boolean][], saved: [] as Required<Approvals>[] };
  const env: CmdEnv = {
    now: () => new Date("2026-10-14T12:00:00Z"),
    loadInputs: async () => inp,
    current: () => ({ provider: "evroc", id: "glm" }),
    switchTo: async (p, id) => { log.switched.push(`${p}/${id}`); return true; },
    appendChoice: (d) => log.entries.push(d),
    spawnResearch: (p, e) => log.research.push([p, e]),
    freshnessDue: (p) => p,
    saveApprovals: (a) => log.saved.push(a),
    isSandboxProvider: (p) => p === "nvidia" || p === "openrouter",
    legacy: async () => false,
    ...over,
  };
  return { env, log };
}

const P: Paint = { dim: (x) => x, link: (t, u) => `<${u}>${t}</>` };
const lines = (d: ChoiceData, expanded = false) => renderChoice(d, expanded, P);

test("ok: switches, one entry with link data, no research when facts are fresh", async () => {
  const { env, log } = mkEnv();
  const o = await runTierCommand("s", "-eu", env);
  assert.equal(o.status, "ok");
  assert.deepEqual(log.switched, ["evroc/glm"]);
  assert.equal(log.entries.length, 1);
  const d = log.entries[0];
  assert.equal(d.provider, "evroc");
  assert.equal(d.providerUrl, "https://evobiosys.org/tokens/evroc/");
  assert.equal(d.modelUrl, "https://m/glm");
  assert.equal(d.balance, "€100 left, checked 2026-10-14");
  assert.deepEqual(log.research, []);
});

test("seed-verified provider pick triggers background (non-explicit) research", async () => {
  const { env, log } = mkEnv();
  const o = await runTierCommand("s", "-eu -buy", env);
  assert.deepEqual(log.switched, ["berget/kimi"]);
  assert.equal(o.status, "ok");
  assert.deepEqual(log.research, [[["berget"], false]]);
});

test("sign-up-needed: no switch, entry carries the billing short link", async () => {
  const { env, log } = mkEnv();
  const o = await runTierCommand("s", "-green -buy", env);
  assert.equal(o.status, "sign-up-needed");
  assert.equal(o.switched, false);
  assert.deepEqual(log.switched, []);
  assert.equal(log.entries[0].providerUrl, "https://evobiosys.org/tokens/infomaniak/");
  assert.match(lines(log.entries[0])[0], /sign-up needed/);
});

test("no-tokens-but-matches: collapsed counts only, expanded lists with links", async () => {
  const { env, log } = mkEnv();
  const o = await runTierCommand("s", "-berget", env);
  assert.equal(o.status, "no-tokens-but-matches");
  assert.deepEqual(log.switched, []);
  const d = log.entries[0];
  assert.deepEqual(lines(d), ["/s berget: found 1 model(s) at 1 provider(s) without tokens"]);
  const ex = lines(d, true).join("\n");
  assert.match(ex, /<https:\/\/m\/kimi>kimi<\/> by <https:\/\/evobiosys\.org\/tokens\/berget\/>Berget<\/>/);
});

test("amendment 7: free non-EU pick is flagged sandboxed; warns when provider is not in SANDBOX_PROVIDERS", async () => {
  const a = mkEnv();
  const o = await runTierCommand("s", "-free", a.env);
  assert.equal(o.data.sandboxed, true);
  assert.deepEqual(a.log.switched, ["nvidia/free-glm"]);
  assert.ok(!o.data.reasoning.some((r) => r.includes("not jailed")));
  const b = mkEnv({ isSandboxProvider: () => false });
  const o2 = await runTierCommand("s", "-free", b.env);
  assert.ok(o2.data.reasoning.some((r) => r.includes("not jailed")));
});

test("unresolvable top candidate falls through to the next ranked one", async () => {
  const tried: string[] = [];
  const { env } = mkEnv({ switchTo: async (p, id) => { tried.push(`${p}/${id}`); return p !== "berget"; } });
  const o = await runTierCommand("s", "-eu -buy", env);
  assert.deepEqual(tried, ["berget/kimi", "evroc/glm"]);
  assert.equal(o.pick?.provider, "evroc");
  assert.match(o.data.reasoning[0], /skipped unavailable in pi: berget\/kimi/);
});

test("fallback to a later candidate: reasoning is rebuilt for the model really used, header says why", async () => {
  const { env } = mkEnv({ switchTo: async (p) => p !== "berget" });
  const o = await runTierCommand("s", "-eu -buy", env);
  assert.match(o.data.reasoning[0], /^reasoning below is for glm; skipped unavailable in pi: berget\/kimi/);
  const text = o.data.reasoning.join("\n");
  assert.match(text, /valueBest 6 = best of 2 valued eu s-tier candidate\(s\)/);   // berget dropped: 2 of 3 left
  assert.doesNotMatch(text, /Berget|seed values/);
});

test("provider link falls back to billingUrl when the slug is not deployed", async () => {
  const inp = INP();
  inp.deployedSlugs = [];
  inp.providerFacts.evroc.billingUrl = "https://evroc.com/billing";
  const { env, log } = mkEnv({}, inp);
  await runTierCommand("s", "-eu", env);
  assert.equal(log.entries[0].providerUrl, "https://evroc.com/billing");
});

test("all candidates unavailable -> error entry, no switch", async () => {
  const { env, log } = mkEnv({ switchTo: async () => false });
  const o = await runTierCommand("s", "-eu", env);
  assert.equal(o.status, "error");
  assert.equal(o.switched, false);
  assert.equal(log.entries.length, 1);
});

test("missing catalog: plain uses legacy; flagged gives a clear error", async () => {
  const empty = { ...INP(), catalog: { rows: [] }, problems: ["/x/catalog.json missing — run build_catalog.py"] };
  let legacyCalls = 0;
  const a = mkEnv({ legacy: async () => { legacyCalls++; return true; } }, empty);
  const o = await runTierCommand("s", "", a.env);
  assert.equal(legacyCalls, 1);
  assert.equal(o.switched, true);
  assert.equal(a.log.entries.length, 0);
  const b = mkEnv({ legacy: async () => { legacyCalls++; return true; } }, empty);
  const o2 = await runTierCommand("s", "-eu", b.env);
  assert.equal(legacyCalls, 1);
  assert.equal(o2.status, "error");
  assert.match(o2.data.reasoning.join(" "), /build_catalog/);
});

test("unknown flag / hard f rule produce entries without switching", async () => {
  const { env, log } = mkEnv();
  assert.equal((await runTierCommand("s", "-gemma", env)).status, "unknown-token");
  assert.equal((await runTierCommand("f", "-eu", env)).status, "blocked");
  assert.deepEqual(log.switched, []);
  assert.match(lines(log.entries[1])[0], /^\/f eu: no EU\/free f model yet/);
  const none = await runTierCommand("o", "-eu -buy", mkEnv().env);
  assert.equal(none.status, "none");
  assert.match(lines(none.data)[0], /^\/o eu buy: no o-tier model matches eu$/); // not the generic "buy:" line
});

test("old '/<tier> approve|unapprove|neutral' only hints at the global commands", async () => {
  const { env, log } = mkEnv();
  const msgs: string[] = [];
  const o = await runTierCommand("s", "approve", { ...env, notify: (m) => msgs.push(m) });
  assert.equal(o.status, "error");
  assert.match(msgs[0], /use the global \/approve/);
  assert.equal(log.saved.length, 0);
  assert.deepEqual(log.switched, []);
});

test("parseApprovalArgs: leading tiers/flags consumed, first unknown word starts the note", () => {
  assert.deepEqual(parseApprovalArgs("s great for refactors"), { tiers: ["s"], flags: [], note: "great for refactors" });
  assert.deepEqual(parseApprovalArgs("great"), { tiers: [], flags: [], note: "great" });
  assert.deepEqual(parseApprovalArgs("S EU h zdr Teu good one"), { tiers: ["s", "h"], flags: ["eu", "zdr", "teu"], note: "good one" });
  assert.deepEqual(parseApprovalArgs("great s eu"), { tiers: [], flags: [], note: "great s eu" });   // only LEADING words are consumed
  assert.deepEqual(parseApprovalArgs("s s eu eu"), { tiers: ["s"], flags: ["eu"], note: "" });
  assert.deepEqual(parseApprovalArgs("  "), { tiers: [], flags: [], note: "" });
  assert.deepEqual(parseApprovalArgs("Keep CASE here").note, "Keep CASE here");
});

test("/approve: defaults = catalog tier + provider flags; note and date stored; repeated approve is idempotent", async () => {
  const inp = INP();
  const a = mkEnv({}, inp);
  await runApprovalCommand("approve", "great for refactors", a.env);
  assert.deepEqual(a.log.saved[0].approved, [{ provider: "evroc", id: "glm", tiers: ["s"], flags: ["eu"], at: "2026-10-14", note: "great for refactors" }]);
  assert.deepEqual(a.log.saved[0].unapproved, []);
  inp.approvals = a.log.saved[0];
  await runApprovalCommand("approve", "s", a.env);
  assert.equal(a.log.saved[1].approved.length, 1);
  assert.deepEqual(a.log.saved[1].approved[0].tiers, ["s"]);
  assert.equal(a.log.saved[1].approved[0].note, "great for refactors");        // empty note keeps the old one
  inp.approvals = a.log.saved[1];
  await runApprovalCommand("approve", "o h zdr second opinion", a.env);
  const e = a.log.saved[2].approved[0];
  assert.deepEqual(e.tiers, ["s", "o", "h"]);
  assert.deepEqual(e.flags, ["eu", "zdr"]);
  assert.equal(e.note, "second opinion");
});

test("/unapprove s = never s; /unapprove eu = not an eu model; approve afterwards wins again; /neutral restores", async () => {
  const inp = INP();
  const a = mkEnv({}, inp);
  await runApprovalCommand("approve", "s eu", a.env);
  inp.approvals = a.log.saved.at(-1)!;
  await runApprovalCommand("unapprove", "eu not really eu", a.env);
  let st = a.log.saved.at(-1)!;
  assert.deepEqual(st.approved[0].flags, []);                                      // veto removes the approved flag
  assert.deepEqual(st.approved[0].tiers, ["s"]);
  assert.deepEqual(st.unapproved, [{ provider: "evroc", id: "glm", tiers: [], flags: ["eu"], at: "2026-10-14", note: "not really eu" }]);
  inp.approvals = st;
  const afterVeto = await runTierCommand("s", "-eu", mkEnv({}, inp).env);
  assert.notEqual(afterVeto.pick?.modelId, "glm");                                 // evroc/glm no longer an eu model
  await runApprovalCommand("neutral", "eu", a.env);
  st = a.log.saved.at(-1)!;
  assert.deepEqual(st.unapproved, []);
  inp.approvals = st;
  assert.equal((await runTierCommand("s", "-eu", mkEnv({}, inp).env)).pick?.modelId, "glm");
  await runApprovalCommand("unapprove", "s", a.env);
  st = a.log.saved.at(-1)!;
  assert.deepEqual(st.approved, []);                                               // tier s was its only tier
  assert.deepEqual(st.unapproved[0].tiers, ["s"]);
  inp.approvals = st;
  assert.notEqual((await runTierCommand("s", "-eu", mkEnv({}, inp).env)).pick?.modelId, "glm");
  await runApprovalCommand("neutral", "", a.env);                                  // none = entry removed everywhere
  assert.deepEqual(a.log.saved.at(-1), { approved: [], unapproved: [], note: "" });
  inp.approvals = a.log.saved.at(-1)!;
  assert.equal((await runTierCommand("s", "-eu", mkEnv({}, inp).env)).pick?.modelId, "glm");
});

test("approval commands: no current model, model without catalog tier, corrupt-empty lists", async () => {
  const none = mkEnv({ current: () => undefined });
  assert.equal((await runApprovalCommand("approve", "s", none.env)).status, "error");
  assert.equal(none.log.saved.length, 0);
  const stranger = mkEnv({ current: () => ({ provider: "x", id: "unknown" }) });
  const o = await runApprovalCommand("approve", "great", stranger.env);
  assert.equal(o.status, "error");
  assert.match(o.data.reasoning[0], /no tier in the catalog/);
  assert.equal(stranger.log.saved.length, 0);
  assert.equal((await runApprovalCommand("approve", "s fine", stranger.env)).status, "approval");   // explicit tier works for any model
  const inp = INP();
  (inp as any).approvals = { approved: [] };                                                           // legacy shape without unapproved
  const legacy = mkEnv({}, inp);
  await runApprovalCommand("unapprove", "s", legacy.env);
  assert.equal(legacy.log.saved[0].unapproved.length, 1);
});

test("applyApproval: neutral with tiers/flags trims, never leaves an empty entry", () => {
  const cur = { provider: "p", id: "m" };
  const lists = { approved: [{ provider: "p", id: "m", tiers: ["s", "h"], flags: ["eu"], at: "d" }], unapproved: [{ provider: "p", id: "m", tiers: ["o"], flags: ["zdr"], at: "d" }], note: "keep" };
  const r = applyApproval("neutral", cur, { tiers: ["h"], flags: ["zdr"], note: "" }, lists, "d2");
  assert.deepEqual(r.approved[0].tiers, ["s"]);
  assert.deepEqual(r.unapproved[0], { provider: "p", id: "m", tiers: ["o"], flags: [], at: "d" });
  assert.equal(r.note, "keep");
  const r2 = applyApproval("neutral", cur, { tiers: ["o"], flags: [], note: "" }, r, "d3");
  assert.deepEqual(r2.unapproved, []);
  const r3 = applyApproval("neutral", cur, { tiers: ["s"], flags: [], note: "" }, r2, "d4");
  assert.deepEqual(r3.approved, []);
});

test("/tiers report: approved / unapproved with notes, suggestions", () => {
  const txt = approvalsReport({ approved: [{ provider: "a", id: "m", tiers: ["s"], flags: ["eu"], at: "2026-10-14", note: "great" }, { provider: "b", id: "n", tiers: ["h"], flags: [], at: "2026-10-13", note: "seed" }], unapproved: [{ provider: "c", id: "o", tiers: [], flags: ["eu"], at: "2026-10-12", note: "US owner" }], note: "" }, ["greenpt: unapprove eu"]);
  assert.match(txt, /approved \(2\)\n  a\/m · s \+eu · 2026-10-14 · great\n  b\/n · h · 2026-10-13\n/);
  assert.match(txt, /unapproved \(1\)\n  c\/o · \+eu · 2026-10-12 · US owner/);
  assert.match(txt, /open research suggestions \(1\)\n  greenpt: unapprove eu/);
  assert.match(approvalsReport({ approved: [], unapproved: [] }, []), /open research suggestions \(0\)/);
});

test("plain /s = latest used s model; non-EU used model: warning + sandbox; claude-bridge: Claude-subscription warning", async () => {
  const inp = INP();
  inp.known = { known: [{ provider: "nvidia", id: "free-glm", lastUsed: "2026-10-14T09:00:00Z" }, { provider: "evroc", id: "glm", lastUsed: "2026-10-10T09:00:00Z" }] };
  const a = mkEnv({}, inp);
  const o = await runTierCommand("s", "", a.env);
  assert.deepEqual(a.log.switched, ["nvidia/free-glm"]);
  assert.equal(o.data.sandboxed, true);
  assert.ok(o.data.reasoning.some((r) => /⚠️ sandboxed \(non-EU host\)/.test(r)));
  assert.ok(!o.data.reasoning.some((r) => r.includes("not jailed")));
  inp.known = { known: [{ provider: "claude-bridge", id: "claude-sonnet-5-5", lastUsed: "2026-10-14T10:00:00Z" }] };
  const b = mkEnv({}, inp);
  const o2 = await runTierCommand("s", "", b.env);
  assert.deepEqual(b.log.switched, ["claude-bridge/claude-sonnet-5-5"]);
  assert.equal(o2.data.sandboxed, false);
  assert.ok(o2.data.reasoning.includes("⚠️ non-EU, not sandboxed (subscription)"));
  const c = mkEnv({}, INP());                                                      // nothing used or approved: best EU, no warning
  await runTierCommand("s", "", c.env);
  assert.deepEqual(c.log.switched, ["evroc/glm"]);
});

test("/son /op /fab /hai: switch only, no chosen line, one-line notify", async () => {
  const { env, log } = mkEnv();
  const msgs: string[] = [];
  const avail = [{ provider: "claude-bridge", id: "claude-sonnet-5-5" }];
  const o = await runLatestClaude("sonnet", avail, { ...env, notify: (m) => msgs.push(m) });
  assert.deepEqual(log.switched, ["claude-bridge/claude-sonnet-5-5"]);
  assert.equal(log.entries.length, 0);
  assert.equal(o.status, "ok");
  assert.deepEqual(msgs, ["claude-sonnet-5-5 (claude-bridge)"]);
  assert.equal((await runLatestClaude("haiku", avail, { ...env, notify: (m) => msgs.push(m) })).status, "error");
  assert.equal(log.entries.length, 0);
  assert.equal(msgs.length, 2);
});

test("ExpandFlips: click flips one entry over the global ctrl+o state; keyed by entry object, not id", () => {
  const f = new ExpandFlips();
  const a = { id: "x" }, b = { id: "x" };                // same id, distinct entries
  assert.equal(f.effective(a, false), false);
  f.toggle(a);
  assert.equal(f.effective(a, false), true);
  assert.equal(f.effective(b, false), false);
  assert.equal(f.effective(a, true), false);          // ctrl+o expands all: the flipped one collapses (inverse)
  f.toggle(a);
  assert.equal(f.effective(a, true), true);
});

test("toggleMouseHandler: link under the pointer opens (undefined for press+click); text toggles", async () => {
  const tui: any = await import(PI_TUI_URL);
  const lines = [`ab ${tui.hyperlink("model", "https://m/x")} cd`, "plain"];   // link covers columns 3..7
  let n = 0;
  const h = toggleMouseHandler(() => lines, tui.getOsc8LinkAtColumn, () => n++);
  const ev = (type: string, x: number, y: number, button = "left") => ({ type, button, x, y, width: 40 });
  for (const t of ["press", "click"]) assert.equal(h(ev(t, 4, 0)), undefined, `${t} on link`);
  assert.equal(n, 0);
  assert.deepEqual(h(ev("press", 0, 0)), { handled: true, render: false });
  assert.deepEqual(h(ev("click", 0, 0)), { handled: true, render: true });         // text before the link
  assert.deepEqual(h(ev("click", 12, 0)), { handled: true, render: true });        // text after the link
  assert.deepEqual(h(ev("click", 2, 1)), { handled: true, render: true });
  assert.equal(n, 3);
  assert.equal(h(ev("click", 0, 0, "right")), undefined);
});

test("switchTo receives the query's per-model sandbox verdict (eu-vetoed model on an EU provider)", async () => {
  const inp = INP();
  inp.approvals = { approved: [], unapproved: [{ provider: "evroc", id: "glm", tiers: [], flags: ["eu"], at: "2026-10-14" }], note: "" };
  const seen: [string, boolean | undefined][] = [];
  const { env } = mkEnv({ switchTo: async (p, id, sb) => { seen.push([`${p}/${id}`, sb]); return true; } }, inp);
  const o = await runTierCommand("s", "-evroc", env);
  assert.equal(o.status, "ok");
  assert.deepEqual(seen, [["evroc/glm", true]]);                                   // evroc is not in the provider jail set
  const plain = mkEnv({ switchTo: async (p, id, sb) => { seen.push([`${p}/${id}`, sb]); return true; } });
  await runTierCommand("s", "-eu", plain.env);
  assert.deepEqual(seen.at(-1), ["evroc/glm", false]);
});

test("/approve auto-filled flags skip vetoed flags; typed flags clear a veto", async () => {
  const inp = INP();
  inp.approvals = { approved: [], unapproved: [{ provider: "evroc", id: "glm", tiers: [], flags: ["eu"], at: "2026-10-13" }], note: "" };
  const a = mkEnv({}, inp);
  await runApprovalCommand("approve", "s", a.env);
  const st = a.log.saved[0];
  assert.deepEqual(st.approved[0].flags, []);                                      // eu auto-fill skipped
  assert.deepEqual(st.unapproved[0].flags, ["eu"]);                                // veto intact
  await runApprovalCommand("approve", "s eu", a.env);
  const st2 = a.log.saved[1];
  assert.deepEqual(st2.approved[0].flags, ["eu"]);                                 // typed flag clears the veto
  assert.deepEqual(st2.unapproved, []);
});

test("research flag spawns an explicit run for the providers involved", async () => {
  const { env, log } = mkEnv();
  await runTierCommand("s", "-eu -research", env);
  assert.deepEqual(log.research, [[["evroc"], true]]);
});

test("/son-style: latest claude-bridge version only", async () => {
  const avail = [
    { provider: "claude-bridge", id: "claude-sonnet-4-6" }, { provider: "claude-bridge", id: "claude-sonnet-5" },
    { provider: "claude-bridge", id: "claude-sonnet-5-5" }, { provider: "other", id: "claude-sonnet-9" }, { provider: "claude-bridge", id: "claude-opus-5-5" },
  ];
  assert.equal(latestClaude(avail, "sonnet")?.id, "claude-sonnet-5-5");
  assert.equal(latestClaude(avail, "haiku"), undefined);
});

test("renderChoice: collapsed one dim line with two links; expanded adds reasoning", () => {
  const d: ChoiceData = { status: "ok", tier: "s", args: "eu", at: "2026-10-14", model: "GLM", modelUrl: "https://m/x", provider: "evroc", providerUrl: "https://evobiosys.org/tokens/evroc/", balance: "€100 left, checked 2026-10-14", reasoning: ["why 1", "why 2"] };
  assert.deepEqual(lines(d), ["<https://m/x>GLM</> by <https://evobiosys.org/tokens/evroc/>evroc</> chosen (€100 left, checked 2026-10-14)"]);
  assert.deepEqual(lines(d, true).slice(1), ["  · why 1", "  · why 2"]);
  assert.equal(renderChoice({ ...d, modelUrl: null, providerUrl: null }, false, P)[0].includes("<"), false);
});

test("balanceText variants", () => {
  assert.equal(balanceText(undefined), "balance unknown");
  assert.equal(balanceText({ hasTokens: true, kind: "subscription", lastChecked: "2026-10-14" }), "subscription, checked 2026-10-14");
  assert.equal(balanceText({ hasTokens: false, lastChecked: "2026-10-14" }), "no tokens, checked 2026-10-14");
  assert.equal(balanceText({ hasTokens: true, balance: 2.64, currency: "USD", lastChecked: "2026-10-14" }), "$2.64 left, checked 2026-10-14");
});

test("freshness claim: once per provider per day, O_EXCL stamp files", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "tier-")), "fresh");
  assert.deepEqual(claimFreshness(["a", "b", "a"], "2026-10-14", dir), ["a", "b"]);
  assert.deepEqual(claimFreshness(["a", "c"], "2026-10-14", dir), ["c"]);
  assert.deepEqual(claimFreshness(["a"], "2026-10-15", dir), ["a"]);
  assert.deepEqual(readdirSync(dir).sort(), ["a.2026-10-14", "a.2026-10-15", "b.2026-10-14", "c.2026-10-14"]);
});

test("two concurrent sessions claiming the same provider: exactly one wins", async () => {
  const dir = join(mkdtempSync(join(tmpdir(), "tier-")), "fresh");
  const code = `import { claimFreshness } from ${JSON.stringify(new URL("./tier_commands.ts", import.meta.url).href)};
    process.stdout.write(JSON.stringify(claimFreshness(["p", "q"], "2026-10-14", process.argv[1])));`;
  const run = () => new Promise<string[]>((res, rej) => execFile(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code, dir], (e, out) => (e ? rej(e) : res(JSON.parse(out)))));
  const [x, y] = await Promise.all([run(), run()]);
  assert.deepEqual([...x, ...y].sort(), ["p", "q"]);   // each provider claimed once in total
});

test("recordResearchStored re-reads the file (no startup snapshot)", () => {
  const f = join(mkdtempSync(join(tmpdir(), "tier-")), "fresh.json");
  const fail = { ok: false, status: "timeout", changes: [] };
  recordResearchStored("p", fail, false, f);
  writeFileSync(f, JSON.stringify({ p: { failures: 1 }, other: { failures: 5 } }));   // another session wrote meanwhile
  recordResearchStored("p", fail, false, f);
  const st = JSON.parse(readFileSync(f, "utf8"));
  assert.equal(st.p.failures, 2);
  assert.equal(st.other.failures, 5);
});

test("background notifications: only new dispute or 3rd failure", () => {
  const st = {};
  const fail = { ok: false, status: "timeout", changes: [] };
  assert.deepEqual(recordResearch(st, "p", fail, false), []);
  assert.deepEqual(recordResearch(st, "p", fail, false), []);
  assert.equal(recordResearch(st, "p", fail, false).length, 1);
  assert.deepEqual(recordResearch(st, "p", fail, false), []); // 4th: already told
  const ok = { ok: true, status: "ok", changes: ["confirmed hq='NL'", "DISPUTE green: curated False vs claim True"] };
  assert.equal(recordResearch(st, "p", ok, false).length, 1);
  assert.deepEqual(recordResearch(st, "p", ok, false), []); // same dispute again
  const ex = recordResearch(st, "p", ok, true);
  assert.match(ex[0], /no verdict changed · 1 confirmed · open dispute/);
});

test("parseResearchOutput", () => {
  const out = 'noise\n{"provider":"x","status":"ok","changes":["confirmed hq=\'NL\'"]}\n';
  assert.deepEqual(parseResearchOutput(out, 0), { status: "ok", changes: ["confirmed hq='NL'"], ok: true });
  assert.equal(parseResearchOutput(out, 1).ok, false);
  assert.equal(parseResearchOutput("", null).ok, false);
});

test("research.py 'no-sources' (exit 3) and 'already-running' are skips, not failures", () => {
  const ns = parseResearchOutput('{"status":"no-sources","changes":[]}', 3);
  assert.deepEqual(ns, { status: "no-sources", changes: [], ok: false, skipped: true });
  assert.equal(parseResearchOutput('{"status":"already-running"}', 0).skipped, true);
  const st = {};
  for (let i = 0; i < 4; i++) assert.deepEqual(recordResearch(st, "p", ns, false), []);
  assert.deepEqual(recordResearch(st, "p", ns, true), ["no research sources for p"]);
  const ar = parseResearchOutput('{"status":"already-running"}', 0);
  assert.deepEqual(recordResearch(st, "p", ar, true), ["research for p already running (another session) — results land in provider facts"]);
  assert.deepEqual(recordResearch(st, "p", ar, false), []);
  assert.equal((st as Record<string, { failures?: number }>).p.failures, undefined);
});

test("only providers in research_sources.json are researched; loader reads providers keys", async () => {
  const f = join(mkdtempSync(join(tmpdir(), "tier-")), "rs.json");
  writeFileSync(f, JSON.stringify({ providers: { berget: {}, evroc: {} }, models: {} }));
  assert.deepEqual([...loadResearchSources(f)].sort(), ["berget", "evroc"]);
  assert.equal(loadResearchSources(join(tmpdir(), "nope.json")).size, 0);
  const { env, log } = mkEnv({ researchable: (p) => p === "evroc" });
  await runTierCommand("s", "-eu -buy -research", env);   // berget (seed) wins but has no sources
  assert.ok(log.research.every(([ps]) => ps.every((p) => p === "evroc")));
});

test("explicit research run: providers it covers get no extra freshness run", async () => {
  const { env, log } = mkEnv();
  await runTierCommand("s", "-eu -buy -research", env);
  const all = log.research.flatMap(([ps]) => ps);
  assert.equal(all.length, new Set(all).size, `duplicate spawn in ${JSON.stringify(log.research)}`);
  assert.ok(log.research.some(([, ex]) => ex));
});

test("killing a timed-out research run takes its process group down", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tier-"));
  const pidf = join(dir, "pid");
  const done = new Promise<void>((res) => runDetached("sh", ["-c", `sleep 30 & echo $! > ${pidf}; wait`], () => res(), 300));
  await done;
  const pid = Number(readFileSync(pidf, "utf8"));
  await new Promise((r) => setTimeout(r, 100));
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  if (alive) process.kill(pid, "SIGKILL");
  assert.equal(alive, false, "grandchild survived the group kill");
});

// needs the balance-refresh scripts dir (env TOKEN_DEALS_DIR); skipped when absent
test("balances refresh at most every 6 h", { skip: !existsSync(balancesScript()) }, () => {
  const stamp = join(mkdtempSync(join(tmpdir(), "tier-")), "stamp.json");
  const calls: string[][] = [];
  const run = (c: string, a: string[]) => calls.push([c, ...a]);
  assert.equal(refreshBalancesIfDue(1_000_000_000_000, stamp, run), true);
  assert.equal(refreshBalancesIfDue(1_000_000_000_000 + 5 * 3_600_000, stamp, run), false);
  assert.equal(refreshBalancesIfDue(1_000_000_000_000 + 6 * 3_600_000, stamp, run), true);
  assert.equal(calls.length, 2);
  assert.match(calls[0][1], /refresh_balances\.py$/);
  assert.equal(JSON.parse(readFileSync(stamp, "utf8")).at, 1_000_000_000_000 + 6 * 3_600_000);
  writeFileSync(stamp, "garbage");
  assert.equal(refreshBalancesIfDue(7 * 3_600_000, stamp, run), true);
});

// ---- EU-only default through the command layer ----
test("/s with unresolvable EU picks errors out; it never falls to Claude or nvidia", async () => {
  const tried: string[] = [];
  const { env, log } = mkEnv({ switchTo: async (p) => { tried.push(p); return false; } });
  const o = await runTierCommand("s", "-buy", env);
  assert.equal(o.status, "error");
  assert.ok(!tried.includes("claude-bridge") && !tried.includes("nvidia"), tried.join());
  assert.equal(log.switched.length, 0);
});

test("fallback from an EU provider never lands on non-EU even under `free`", async () => {
  const inp = INP();
  inp.catalog.rows.push(row("evroc", "free-eu", { free: true, valueBest: 10 }));
  const tried: string[] = [];
  const { env } = mkEnv({ switchTo: async (p, id) => { tried.push(`${p}/${id}`); return p !== "evroc"; } }, inp);
  const o = await runTierCommand("s", "-free", env);
  assert.equal(o.status, "error");
  assert.deepEqual(tried.filter((t) => t.startsWith("nvidia")), []);
});

test("/s free still reaches nvidia (sandboxed); /f is still Fable", async () => {
  const { env } = mkEnv();
  const o = await runTierCommand("s", "-free", env);
  assert.equal(o.pick?.provider, "nvidia");
  assert.equal(o.data.sandboxed, true);
  const inp = INP();
  inp.catalog.rows.push(row("claude-bridge", "claude-fable-5-1", { tier: "f", value: null, valueBest: null }));
  const f = mkEnv({}, inp);
  const of = await runTierCommand("f", "-best", f.env);
  assert.deepEqual(f.log.switched, ["claude-bridge/claude-fable-5-1"]);
  assert.equal(of.status, "ok");
});

test("'research running' only when a run spawned; unresearchable explicit provider is notified", async () => {
  const none = mkEnv({ researchable: () => false });
  const msgs: string[] = [];
  const o = await runTierCommand("s", "-eu -research", { ...none.env, notify: (m) => msgs.push(m) });
  assert.equal(none.log.research.filter(([, ex]) => ex).length, 0);
  assert.ok(!o.data.reasoning.some((l) => /research running/.test(l)));
  assert.ok(msgs.some((m) => /^no research sources for /.test(m)), msgs.join());
  const some = mkEnv();
  const o2 = await runTierCommand("s", "-eu -research", some.env);
  assert.ok(o2.data.reasoning.some((l) => /^research running: /.test(l)));
});

// ---- provider-wide approvals (id '*') ----
const PNAMES = INP();
const idx = () => buildProviderIndex(PNAMES.providerFacts, PNAMES.catalog.rows, PNAMES.balances);

test("parseApprovalArgs with provider token: first word only; note parsing follows the flags", () => {
  assert.deepEqual(parseApprovalArgs("evroc eu s good one", idx()), { provider: "evroc", tiers: ["s"], flags: ["eu"], note: "good one" });
  assert.deepEqual(parseApprovalArgs("Claude s", idx()), { provider: "claude-bridge", tiers: ["s"], flags: [], note: "" });   // alias, case-insensitive
  assert.deepEqual(parseApprovalArgs("NVIDIA zdr", idx()).provider, "nvidia");                                                  // facts name
  assert.equal(parseApprovalArgs("s evroc", idx()).provider, undefined);                                                        // not first: part of the note
  assert.deepEqual(parseApprovalArgs("s evroc", idx()).note, "evroc");
  assert.equal(parseApprovalArgs("evroc eu").provider, undefined);                                                              // no index: legacy behaviour
  assert.deepEqual(parseApprovalArgs("great note", idx()), { tiers: [], flags: [], note: "great note" });
});

test("/unapprove <provider> <flag>: provider-wide entry {provider, id:'*'}; /neutral removes it", async () => {
  const a = mkEnv();
  const o = await runApprovalCommand("unapprove", "evroc eu not really EU", a.env);
  assert.equal(o.status, "approval");
  assert.match(o.data.reasoning[0], /evroc \(all models\) · flag eu · note: not really EU/);
  const st = a.log.saved[0];
  assert.deepEqual(st.unapproved, [{ provider: "evroc", id: "*", tiers: [], flags: ["eu"], at: "2026-10-14", note: "not really EU" }]);
  const inp = INP(); inp.approvals = st;
  const b = mkEnv({}, inp);
  await runApprovalCommand("neutral", "evroc eu", b.env);
  assert.deepEqual(b.log.saved[0].unapproved, []);
  // end to end: vetoed provider-wide drops out of eu queries, still usable by name
  const c = mkEnv({}, inp);
  assert.notEqual((await runTierCommand("s", "-eu", c.env)).pick?.provider, "evroc");
  assert.equal((await runTierCommand("s", "-evroc", c.env)).pick?.provider, "evroc");
});

test("provider-wide unapprove trims earlier model approvals of that provider; later model /approve wins again; /tiers lists 'X (all models)'", async () => {
  const inp = INP();
  inp.approvals = { approved: [{ provider: "evroc", id: "glm", tiers: ["s"], flags: ["eu"], at: "2026-10-10", note: "keep me" }], unapproved: [], note: "" };
  const a = mkEnv({}, inp);
  await runApprovalCommand("unapprove", "evroc eu", a.env);
  const st = a.log.saved[0];
  assert.deepEqual(st.approved[0].flags, []);                                      // eu trimmed, tier s and note kept
  assert.deepEqual(st.approved[0].tiers, ["s"]);
  assert.match(approvalsReport(st, [], { evroc: "evroc" }), /evroc \(all models\) · \+eu/);
  assert.match(approvalsReport(st, [], { evroc: "GreenPT" }), /GreenPT \(all models\)/);
  assert.match(approvalsReport(st, []), /evroc \(all models\)/);                  // no names given: provider id
  inp.approvals = st;
  const b = mkEnv({}, inp);
  await runApprovalCommand("approve", "s eu", b.env);                              // model-specific approval wins over the provider veto
  const st2 = b.log.saved[0];
  assert.deepEqual(st2.approved[0].flags, ["eu"]);
  assert.equal(st2.unapproved.length, 1);                                          // provider-wide veto intact
  inp.approvals = st2;
  assert.equal((await runTierCommand("s", "-eu", mkEnv({}, inp).env)).pick?.modelId, "glm");
});

test("approve with an auto-filled flag list honours a provider-wide veto", async () => {
  const inp = INP();
  inp.approvals = { approved: [], unapproved: [{ provider: "evroc", id: "*", tiers: [], flags: ["eu"], at: "2026-10-13" }], note: "" };
  const a = mkEnv({}, inp);
  await runApprovalCommand("approve", "s", a.env);
  assert.deepEqual(a.log.saved[0].approved[0].flags, []);
});

test("provider-wide /approve needs no current model; legacy and corrupt lists do not break it", async () => {
  const a = mkEnv({ current: () => undefined });
  const o = await runApprovalCommand("approve", "evroc s", a.env);
  assert.equal(o.status, "approval");
  assert.deepEqual(a.log.saved[0].approved, [{ provider: "evroc", id: "*", tiers: ["s"], flags: [], at: "2026-10-14", note: "" }]);
  const inp = INP();
  (inp as any).approvals = { approved: [] };                                       // legacy shape
  const b = mkEnv({}, inp);
  assert.equal((await runApprovalCommand("unapprove", "evroc green", b.env)).status, "approval");
  assert.equal(b.log.saved[0].unapproved[0].id, "*");
});

// ---------- round 5: flat provider-wide entries + explicit effect messages ----------

async function run(kind: "approve" | "unapprove" | "neutral", args: string, approvals?: Approvals, over: Partial<CmdEnv> = {}) {
  const inp = INP();
  if (approvals) inp.approvals = approvals as Required<Approvals>;
  const msgs: string[] = [];
  const a = mkEnv({ notify: (m) => msgs.push(m), ...over }, inp);
  const o = await runApprovalCommand(kind, args, a.env);
  return { o, msgs, saved: a.log.saved.at(-1), a };
}

test("flat provider-wide entries: bare /approve /unapprove <provider> write {tiers:[],flags:[]}; messages say so", async () => {
  const ap = await run("approve", "evroc");
  assert.deepEqual(ap.saved?.approved, [{ provider: "evroc", id: "*", tiers: [], flags: [], at: "2026-10-14", note: "" }]);
  assert.match(ap.msgs[0], /^Approved all evroc models for every tier \(provider-wide\)\. .*Undo: \/neutral evroc\.$/);
  const un = await run("unapprove", "evroc");
  assert.deepEqual(un.saved?.unapproved, [{ provider: "evroc", id: "*", tiers: [], flags: [], at: "2026-10-14", note: "" }]);
  assert.match(un.msgs[0], /^Unapproved all evroc models \(provider-wide\): none of them is picked by any query\. Undo: \/neutral evroc\.$/);
  // end to end through the query: flat veto drops evroc from plain /s eu, flat approve survives a re-run as "nothing changed"
  const inp = INP(); inp.approvals = un.saved as Required<Approvals>;
  assert.notEqual((await runTierCommand("s", "-eu", mkEnv({}, inp).env)).pick?.provider, "evroc");
  const again = await run("approve", "evroc", ap.saved);
  assert.match(again.msgs[0], /^Nothing changed: all evroc models already approved \(provider-wide\)\.$/);
});

test("/neutral <provider> bare removes only the flat entries; specific ones stay; /neutral <provider> <flag> removes that one", async () => {
  const lists: Approvals = {
    approved: [{ provider: "evroc", id: "*", tiers: [], flags: [], at: "2026-10-10" }],
    unapproved: [{ provider: "evroc", id: "*", tiers: [], flags: [], at: "2026-10-10" }, { provider: "evroc", id: "*", tiers: [], flags: ["green"], at: "2026-10-11" }],
  };
  const bare = await run("neutral", "evroc", lists);
  assert.deepEqual(bare.saved?.approved, []);
  assert.deepEqual(bare.saved?.unapproved, [{ provider: "evroc", id: "*", tiers: [], flags: ["green"], at: "2026-10-11" }]);
  assert.match(bare.msgs[0], /^\/neutral: removed 2 entries \(approved \(all\); unapproved \(all\)\) for all evroc models; nothing else changed\.$/);
  const spec = await run("neutral", "evroc green", lists);
  assert.deepEqual(spec.saved?.unapproved, [{ provider: "evroc", id: "*", tiers: [], flags: [], at: "2026-10-10" }]);    // flat veto kept
  assert.match(spec.msgs[0], /removed 1 entry \(unapproved green\)/);
  // only specific entries present: bare neutral changes nothing and says so
  const only = await run("neutral", "evroc", { approved: [], unapproved: [{ provider: "evroc", id: "*", tiers: [], flags: ["green"], at: "2026-10-11" }] });
  assert.equal(only.saved?.unapproved.length, 1);
  assert.match(only.msgs[0], /nothing to change: all evroc models has no flat provider-wide entry; specific ones stay/);
});

test("flat approve and specific unapprove coexist for one provider (both lists, both scopes)", async () => {
  const a = await run("approve", "evroc");
  const b = await run("unapprove", "evroc green", a.saved);
  assert.equal(b.saved?.approved.length, 1);
  assert.equal(b.saved?.unapproved.length, 1);
  const c = await run("unapprove", "evroc", b.saved);                                // flat veto: replaces the flat approval only
  assert.deepEqual(c.saved?.approved, []);
  assert.deepEqual(c.saved?.unapproved.map((e) => e.flags), [["green"], []]);
  assert.equal(c.saved?.unapproved.length, 2);
});

test("messages: model approve/unapprove/neutral, undo hints, and 'nothing to change'", async () => {
  const ap = await run("approve", "");
  assert.match(ap.msgs[0], /^Approved glm for s \(flags: eu\)\. \/s approved and \/s eu approved can now pick it\. Undo: \/neutral s eu\.$/);
  const again = await run("approve", "", ap.saved);
  assert.match(again.msgs[0], /^Nothing changed: glm already approved for s \(flags: eu\)\.$/);
  const unf = await run("unapprove", "green");
  assert.match(unf.msgs[0], /^Unapproved glm for flag green: it drops out of queries that use green; plain \/s, \/s eu etc\. still pick it\. Undo: \/neutral green\.$/);
  const unt = await run("unapprove", "s");
  assert.match(unt.msgs[0], /^Unapproved glm for s: it never gets picked for s, with or without flags\. Undo: \/neutral s\.$/);
  const ne = await run("neutral", "s", unt.saved);
  assert.match(ne.msgs[0], /^\/neutral: removed 1 entry \(unapproved s\) for glm; nothing else changed\.$/);
  const nothing = await run("neutral", "s");
  assert.match(nothing.msgs[0], /^\/neutral: nothing to change: glm has no s entry\.$/);
  const noneAtAll = await run("neutral", "");
  assert.match(noneAtAll.msgs[0], /nothing to change: glm has no approval or veto entry/);
  const fail = await run("approve", "s", undefined, { current: () => undefined });
  assert.equal(fail.o.status, "error");
  assert.match(fail.msgs[0], /no current model to approve/);
});

// ---------- /<tier> -flags prompt: dash marks flags, the rest runs as a prompt after the switch ----------

test("splitCommandArgs: leading dash tokens are flags, the rest is the prompt (case kept)", () => {
  assert.deepEqual(splitCommandArgs("test"), { flags: [], prompt: "test" });
  assert.deepEqual(splitCommandArgs("test 2"), { flags: [], prompt: "test 2" });
  assert.deepEqual(splitCommandArgs("-eu -non-free Fix the -bug"), { flags: ["eu", "non-free"], prompt: "Fix the -bug" });
  assert.deepEqual(splitCommandArgs("->200k  -1m"), { flags: [">200k", "1m"], prompt: "" });
  assert.deepEqual(splitCommandArgs(""), { flags: [], prompt: "" });
});

test("/s test 2: switches to the tier pick and sends 'test 2' as prompt", async () => {
  const sent: string[] = [];
  const { env, log } = mkEnv({ sendPrompt: (t) => sent.push(t) });
  const o = await runTierCommand("s", "test 2", env);
  assert.equal(o.status, "ok");
  assert.equal(log.switched.length, 1);
  assert.deepEqual(sent, ["test 2"]);
});

test("/s -eu hello: dash flag filters, prompt runs; undashed eu is prompt text, not a flag", async () => {
  const sent: string[] = [];
  const a = mkEnv({ sendPrompt: (t) => sent.push(t) });
  await runTierCommand("s", "-eu hello", a.env);
  assert.deepEqual(a.log.switched, ["evroc/glm"]);
  assert.deepEqual(sent, ["hello"]);
  const b = mkEnv({ sendPrompt: (t) => sent.push(t) });
  const o = await runTierCommand("s", "eu", b.env);
  assert.equal(o.data.args, "");
  assert.equal(sent[1], "eu");
});

test("no prompt when the switch fails or none was given", async () => {
  const sent: string[] = [];
  const f = mkEnv({ sendPrompt: (t) => sent.push(t), switchTo: async () => false });
  await runTierCommand("s", "hello", f.env);
  const g = mkEnv({ sendPrompt: (t) => sent.push(t) });
  await runTierCommand("s", "-eu", g.env);
  assert.deepEqual(sent, []);
});

test("/op test: switches to latest opus-family model and sends 'test'", async () => {
  const sent: string[] = [];
  const avail = [{ provider: "claude-bridge", id: "claude-opus-5-5" }];
  const { env, log } = mkEnv({ sendPrompt: (t) => sent.push(t) });
  const o = await runLatestClaude("opus", avail, env, "test");
  assert.equal(o.status, "ok");
  assert.deepEqual(log.switched, ["claude-bridge/claude-opus-5-5"]);
  assert.deepEqual(sent, ["test"]);
  const none = mkEnv({ sendPrompt: (t) => sent.push(t) });
  await runLatestClaude("fable", avail, none.env, "x");
  assert.deepEqual(sent, ["test"]);
});

test("submitSettledEditor: text typed after a bare switch is submitted once it stops changing", async () => {
  let now = 0;
  const frames = ["", "", "fix", "fix the", "fix the bug", "fix the bug", "fix the bug", "fix the bug", "fix the bug"];
  let i = 0;
  const cleared: number[] = [], sent: string[] = [];
  const ok = await submitSettledEditor({
    getText: () => frames[Math.min(i, frames.length - 1)],
    clearText: () => cleared.push(now),
    submit: (t) => sent.push(t),
    sleep: async (ms) => { now += ms; i++; },
    now: () => now, pollMs: 500, quietMs: 1000, maxMs: 10_000,
  });
  assert.equal(ok, true);
  assert.deepEqual(sent, ["fix the bug"]);
  assert.equal(cleared.length, 1);
});

test("submitSettledEditor: gives up after maxMs when nothing is typed, submits nothing", async () => {
  let now = 0;
  const sent: string[] = [];
  const ok = await submitSettledEditor({
    getText: () => "  ", clearText: () => {}, submit: (t) => sent.push(t),
    sleep: async (ms) => { now += ms; }, now: () => now, pollMs: 500, quietMs: 1000, maxMs: 3000,
  });
  assert.equal(ok, false);
  assert.deepEqual(sent, []);
});

test("submitSettledEditor: a draft already in the box (auto-unstash on the switch) is never submitted", async () => {
  let now = 0;
  const sent: string[] = [];
  const ok = await submitSettledEditor({
    getText: () => "unstashed draft", clearText: () => {}, submit: (t) => sent.push(t),
    sleep: async (ms) => { now += ms; }, now: () => now, pollMs: 500, quietMs: 1000, maxMs: 5000,
  });
  assert.equal(ok, false);
  assert.deepEqual(sent, []);
});
