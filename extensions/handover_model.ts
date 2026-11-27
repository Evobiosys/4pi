// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Model designation for /handover: the new session can start on another model.
 *   /handover op go: <task>   /handover go-op: <task>   /handover go -op: <task>   → the named model
 *   /handover go-escalate: …  /handover go escalate: …  /handover escalate go: …  → one rank up
 * Names: Claude hai son op fab (latest at claude-bridge), tiers v h s o f (tiers.json). Escalate: haiku→sonnet→opus,
 * a tier model → the next tier (h→s→o); Fable / tier f are never reached by escalate (privacy gate: name them explicitly).
 */
export const CLAUDE_NAMES: Record<string, string> = { hai: "haiku", son: "sonnet", op: "opus", fab: "fable" };
export const TIER_NAMES = ["v", "h", "s", "o", "f"];
export const MODEL_NAMES = [...Object.keys(CLAUDE_NAMES), ...TIER_NAMES];
const CLAUDE_LADDER = ["haiku", "sonnet", "opus"];   // fable sits above: needs consent
const TIER_LADDER = ["h", "s", "o"];

export interface GoParse { go: boolean; target?: string; task: string }

/** `go[-name|-escalate|escalate]:` / `escalate go:` at the start of the args (colon optional when `go` ends the args: `fab go`); `forced` = the name from /handover-<name>. */
export function parseGo(args: string, forced?: string): GoParse {
  const p = parseGoExplicit(args, forced);
  if (p.go) return p;
  // "/handover op <text>" (also "op: <text>", "--op <text>", "escalate <text>") = go to that model, then <text> as the prompt
  const a = args.trim();
  const m = new RegExp(`^-{0,2}(${[...Object.keys(CLAUDE_NAMES), "escalate"].join("|")})(?::\\s*|\\s+|$)`, "i").exec(a);
  if (m) return { go: true, target: m[1].toLowerCase(), task: a.slice(m[0].length).trim() };
  return { go: true, target: forced, task: a };   // plain /handover = go; the typed text is the task
}

/** Like parseGo, but go:false unless `go` is spelled out (plain-text "handover …" must not fire on ordinary prose). */
export function parseGoExplicit(args: string, forced?: string): GoParse {
  const a = args.trim();
  const names = [...MODEL_NAMES, "escalate"].join("|");
  const m = new RegExp(`^(?:-{0,2}(${names})\\s+)?go(?:\\s*-{1,2}\\s*([a-z]+)|\\s+(escalate))?\\s*(?::\\s*|$)`, "i").exec(a);
  if (!m) return { go: false, target: forced, task: "" };
  const inline = (m[1] ?? m[3] ?? m[2])?.toLowerCase();
  return { go: true, target: inline ?? forced, task: a.slice(m[0].length).trim() };
}

export interface Ref { provider: string; id: string }
export interface TierPick { provider: string; model: string | null; active: boolean; fallback?: { provider: string; model: string } }
export type Tiers = Record<string, TierPick | undefined>;
export type Resolved = { ok: true; ref: Ref; label: string } | { ok: false; reason: string };

const latestClaude = (available: Ref[], family: string): Ref | undefined => {
  const ids = available.filter(m => m.provider === "claude-bridge" && m.id.startsWith(`claude-${family}`)).map(m => m.id)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const id = ids[ids.length - 1];   // ids carry the version (claude-fable-5-2): the highest sorts last, numerically (5-10 after 5-9)
  return id ? { provider: "claude-bridge", id } : undefined;
};

const familyOf = (id: string): string | undefined => /^claude-(haiku|sonnet|opus|fable)/.exec(id)?.[1];

const tierRef = (tiers: Tiers, k: string, available: Ref[]): Ref | undefined => {
  const t = tiers[k];
  if (!t?.active || !t.model) return undefined;
  const has = (r: Ref) => available.some(m => m.provider === r.provider && m.id === r.id);
  const picks: Ref[] = [{ provider: t.provider, id: t.model }];
  if (t.fallback) picks.push({ provider: t.fallback.provider, id: t.fallback.model });
  return picks.find(has);
};

/** Name → model; "escalate" → the rank above `current`. */
export function resolveTarget(name: string, current: Ref | undefined, available: Ref[], tiers: Tiers): Resolved {
  const n = name.toLowerCase();
  if (n === "escalate") return escalate(current, available, tiers);
  const fam = CLAUDE_NAMES[n];
  if (fam) { const r = latestClaude(available, fam); return r ? { ok: true, ref: r, label: r.id } : { ok: false, reason: `no ${fam} model at claude-bridge` }; }
  if (TIER_NAMES.includes(n)) { const r = tierRef(tiers, n, available); return r ? { ok: true, ref: r, label: `${n}: ${r.id}` } : { ok: false, reason: `tier ${n} has no usable model` }; }
  return { ok: false, reason: `unknown model name "${name}" (use ${MODEL_NAMES.join(" ")} or escalate)` };
}

function escalate(current: Ref | undefined, available: Ref[], tiers: Tiers): Resolved {
  if (!current) return { ok: false, reason: "escalate: current model unknown" };
  const fam = current.provider === "claude-bridge" ? familyOf(current.id) : undefined;
  if (fam) {
    if (fam === "fable") return { ok: false, reason: "escalate: already on Fable, the top" };
    const next = CLAUDE_LADDER[CLAUDE_LADDER.indexOf(fam) + 1];
    if (!next) return { ok: false, reason: "escalate: above Opus is Fable (non-EU); name it explicitly with go-fab" };
    const r = latestClaude(available, next);
    return r ? { ok: true, ref: r, label: r.id } : { ok: false, reason: `escalate: no ${next} model at claude-bridge` };
  }
  const cur = TIER_LADDER.findIndex(k => { const t = tiers[k]; return t?.model && ((t.provider === current.provider && t.model === current.id) || (t.fallback?.provider === current.provider && t.fallback.model === current.id)); });
  if (cur < 0 && current.provider !== "claude-bridge" && !TIER_LADDER.some(k => tiers[k]?.model === current.id)) {
    return { ok: false, reason: `escalate: ${current.id} is on no rank of the ladder` };
  }
  for (const k of TIER_LADDER.slice(cur + 1)) { const r = tierRef(tiers, k, available); if (r) return { ok: true, ref: r, label: `${k}: ${r.id}` }; }
  return { ok: false, reason: "escalate: above tier o is Fable (non-EU); name it explicitly with go-fab" };
}
