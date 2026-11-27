// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/** The dots left of the SesPrio line: … an open item of yours · ‥ only agent-written (#aigen) open items · · only archived items · "" empty roadmap. */
export function roadmapDots(items: { done: boolean; suggested?: boolean; llm?: boolean }[]): "" | "…" | "‥" | "·" {
  const open = items.filter(i => !i.done && !i.suggested);
  if (open.some(i => !i.llm)) return "…";
  if (open.length) return "‥";
  return items.length ? "·" : "";
}
