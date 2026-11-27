// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/** Tier meanings (user's definitions). Pure text; shown by /tiers and the model picker. */
export const TIER_ORDER = ["f", "o", "s", "h", "v"] as const;

export const TIER_MEANINGS: Record<string, string> = {
  f: "hardest tasks, so important they may take time; seldom used; worth waiting and paying more for",
  o: "most powerful, for important big things with many moving parts",
  s: "daily driver",
  h: "general subagent for small scoped things (switch model when the work grows)",
  v: "specialized subagent",
};

export const TIER_LEGEND = "f hardest · o big · s daily · h small subagent · v specialist   ? info";

export function tiersInfoText(): string {
  return TIER_ORDER.map((t) => `${t}: ${TIER_MEANINGS[t]}`).join("\n") + "\nladder: h -> s -> o -> (ask) f\n/approve /unapprove /neutral [provider] [tiers] [flags] [note]: bless / veto / reset the current model, or with a provider first every model of it (bare `/approve <provider>` = all tiers, bare `/unapprove <provider>` = vetoed everywhere, bare `/neutral <provider>` removes only those flat entries); a flag veto only matters in queries using that flag (flags: eu teu private zdr green; teu implies private+zdr, not eu)\n/choices [n] lists the last model choices, /back [N] returns to the previous one (or entry N)\nnon-<x> (also not-<x>, no-<x>) excludes instead of includes, for any flag, provider, capability or model name: /s non-claude, /s eu non-green, /s non-vision; only non-eu and an explicit teu lift the EU-only default (claude is exempt from it, except with an explicit eu); unknown capability data counts as not-<x>";
}
