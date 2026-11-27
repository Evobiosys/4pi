// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/** Latest-only filter: per family (name minus version/size/date tokens) keep only the highest version, across all providers. Pure. */
export interface VersionedModel { provider: string; id: string }

export function parseModelVersion(id: string): { family: string; version: number[] } | undefined {
  const base = (id.split("/").pop() ?? id).toLowerCase().replace(/:.*$/, "").replace(/-\d{8}$/, "").replace(/-(latest|preview|free)$/, "");
  const tokens = base.match(/[a-z]+|\d+(?:[.-]\d+)*(?![\d]*b\b)/g) ?? [];
  const nums = tokens.filter((t) => /^\d/.test(t));
  if (!nums.length) return undefined;
  const version = nums[0].split(/[.-]/).map(Number);
  const family = tokens.filter((t) => /^[a-z]+$/.test(t)).join("-");
  return family ? { family, version } : undefined;
}

export function cmp(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export function latestOnly<T extends VersionedModel>(models: T[]): T[] {
  const best = new Map<string, number[]>();
  const parsed = models.map((m) => ({ m, p: parseModelVersion(m.id) }));
  for (const { p } of parsed) {
    if (p && (!best.has(p.family) || cmp(p.version, best.get(p.family)!) > 0)) best.set(p.family, p.version);
  }
  return parsed.filter(({ p }) => !p || cmp(p.version, best.get(p.family)!) === 0).map(({ m }) => m);
}
