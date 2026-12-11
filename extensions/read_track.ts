// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
// What Jakob actually read on screen: per-line dwell credit → read / skimmed / scrolled / unseen.
// Pure logic (no IO), ported from CompleteChronology extension/dwell.js: dwell accrues only while the
// view is active and not being scrolled fast or moved by the session's own writing (auto-follow); a scroll burst ends 250 ms after the last scroll step.
// Credit model: during a still, active interval dt, each visible line gets dt × its share of the visible
// characters (a reader moves through the whole screen). A line counts read once its credit covers its
// characters at the reading rate, skimmed at the skimming rate. Spec: DEVLOG/read-track/spec_read_track.txt

export type Grade = "read" | "skimmed" | "scrolled" | "unseen";
export interface ReadProfile { readCps: number; skimCps: number; scrollRowsPerS: number; source: string }
// readCps 30 ≈ 300 wpm (top of Brysbaert 2019 range 175-300); skimCps 75 ≈ 750 wpm (Rayner et al. 2016: comprehension
// collapses at 500-750 wpm); scrollRowsPerS 40 ≈ dwell.js 1500 px/s cutoff at ~20 px per terminal row (rounded up).
export const DEFAULT_PROFILE: ReadProfile = { readCps: 30, skimCps: 75, scrollRowsPerS: 40, source: "defaults (Brysbaert 2019, Rayner 2016)" };
export interface FrameOpts { active: boolean; scrollTop?: number; following?: boolean }
export interface Classified { grade: Grade; read: number; skim: number; seen: number }

const MIN_KEY = 8, MAX_DT = 2000, BURST_END_MS = 250, MIN_STILL_MS = 1500, MIN_EPISODES = 15;
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const LEAD = /^(?:[>•\-·│|▸▪◦●○]\s*)+/;

export function normLine(s: string): string {
  return s.replace(OSC, "").replace(CSI, "").replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().replace(LEAD, "").trim();
}

// Faint (SGR 2) over the whole line; re-applied after every reset inside it (SGR 0, bare m, 22) so colours and
// backgrounds stay but the line reads grey.
export function dimLine(s: string): string {
  const out = s.replace(/\x1b\[([0-9;]*)m/g, (m, p: string) => (p === "" || p.split(";").some((x) => x === "0" || x === "22") ? m + "\x1b[2m" : m));
  const lead = /^(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))*/.exec(out)?.[0] ?? "";   // OSC 133 prompt marks stay first (prompt sidebar anchors on them)
  return `${lead}\x1b[2m${out.slice(lead.length)}\x1b[22m`;
}

export function profileFromEpisodes(eps: number[], base: ReadProfile): ReadProfile {
  const v = eps.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (v.length < MIN_EPISODES) return base;
  const mid = v.length >> 1;
  const median = v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
  const readCps = Math.min(45, Math.max(18, median * 1.25));
  return { ...base, readCps, skimCps: readCps * 2.5, source: `pi self-calibration n=${v.length}` };
}

export class ReadTracker {
  profile: ReadProfile;
  episodes: number[] = [];
  private cap: number;
  private credit = new Map<string, number>();   // key → credited ms (insertion order = recency)
  private lastT: number | undefined;
  private lastTop: number | undefined;
  private lastScrollT = -Infinity;
  private prevLines: string[] = [];
  private stillSince: number | undefined;
  private grey = new Set<string>();   // read lines that left the view since: drawn grey from then on (Jakob 2026-12-11)

  constructor(profile: ReadProfile = DEFAULT_PROFILE, cap = 20000) { this.profile = profile; this.cap = cap; }

  frame(lines: string[], t: number, o: FrameOpts): void {
    const keys = lines.map(normLine);
    const dt = this.lastT === undefined ? 0 : Math.min(MAX_DT, Math.max(0, t - this.lastT));
    let scrolling = this.lastT !== undefined && t - this.lastScrollT <= BURST_END_MS;
    const top = o.scrollTop;
    if (top !== undefined && this.lastTop !== undefined && top !== this.lastTop && o.following) {
      // The view moved because the session wrote (auto-follow), not because Jakob scrolled: pushed-in lines get no dwell
      // credit until the view rests again, focus or not, and no calibration episode comes of it (Jakob 2026-12-07).
      scrolling = true;
      this.lastScrollT = t;
      this.stillSince = t;
    } else if (top !== undefined && this.lastTop !== undefined && top !== this.lastTop) {
      const delta = top - this.lastTop;
      const v = dt > 0 ? (Math.abs(delta) * 1000) / dt : Infinity;
      scrolling = v > this.profile.scrollRowsPerS;
      this.recordEpisode(delta, lines.length, o.active);
      this.lastScrollT = t;
      this.stillSince = t;
    }
    if (!o.active) this.stillSince = undefined;
    else if (this.stillSince === undefined) this.stillSince = t;
    if (top !== undefined) this.lastTop = top;

    const visible = keys.filter((k) => k.length >= MIN_KEY);
    const total = visible.reduce((n, k) => n + k.length, 0);
    for (const k of visible) {
      const add = o.active && !scrolling && total > 0 ? (dt * k.length) / total : 0;
      const had = this.credit.get(k) ?? 0;
      this.credit.delete(k);
      this.credit.set(k, had + add);
    }
    const now = new Set(keys);
    for (const k of this.prevLines) if (!now.has(k) && k.length >= MIN_KEY && this.gradeKey(k) === "read") this.grey.add(k);
    while (this.credit.size > this.cap) { const old = this.credit.keys().next().value as string; this.credit.delete(old); this.grey.delete(old); }
    this.prevLines = keys;
    this.lastT = t;
  }

  // Still ≥1.5 s, then a small downward step: the rows that left the top were read in that time (a lower bound).
  private recordEpisode(delta: number, viewport: number, active: boolean): void {
    if (!active || delta <= 0 || delta > Math.max(1, viewport / 2)) return;
    if (this.stillSince === undefined || this.lastT === undefined) return;
    const still = this.lastT - this.stillSince;
    if (still < MIN_STILL_MS) return;
    const chars = this.prevLines.slice(0, delta).reduce((n, k) => n + k.length, 0);
    if (chars > 0) this.episodes.push(chars / (still / 1000));
  }

  private gradeKey(k: string): Grade {
    const c = this.credit.get(k);
    if (c === undefined) return "unseen";
    if (c >= (k.length / this.profile.readCps) * 1000) return "read";
    if (c >= (k.length / this.profile.skimCps) * 1000) return "skimmed";
    return "scrolled";
  }

  grade(line: string): Grade { return this.gradeKey(normLine(line)); }

  isGrey(line: string): boolean { return this.grey.has(normLine(line)); }
  isGreyKey(key: string): boolean { return this.grey.has(key); }

  private lift(k: string, cps: number): void {
    if (k.length < MIN_KEY) return;
    const need = (k.length / cps) * 1000, had = this.credit.get(k) ?? 0;
    this.credit.delete(k);
    this.credit.set(k, Math.max(had, need));
  }

  // Copying a line means Jakob engaged with it: read.
  markCopied(text: string): void { for (const l of text.split("\n")) this.lift(normLine(l), this.profile.readCps); }

  // A screenshot means he looked at the screen: at least skimmed.
  markScreenshot(lines: string[]): void { for (const l of lines) this.lift(normLine(l), this.profile.skimCps); }

  creditMs(line: string): number { return this.credit.get(normLine(line)) ?? 0; }

  classify(item: string): Classified {
    const it = normLine(item.replace(/\n/g, " "));
    const len = Math.max(1, it.length);
    let read = 0, skim = 0, seen = 0;
    for (const k of this.credit.keys()) {
      if (k.length < MIN_KEY || !it.includes(k)) continue;
      const g = this.gradeKey(k);
      seen += k.length;
      if (g === "read") read += k.length;
      else if (g === "skimmed") skim += k.length;
    }
    const f = (n: number) => Math.min(1, n / len);
    const r = { read: f(read), skim: f(skim), seen: f(seen) };
    const grade: Grade = r.read >= 0.8 ? "read" : r.read + r.skim >= 0.6 ? "skimmed" : r.seen > 0 ? "scrolled" : "unseen";
    return { grade, ...r };
  }

  toJSON(): { profile: ReadProfile; credit: [string, number][]; episodes: number[]; grey: string[] } {
    return { profile: this.profile, credit: [...this.credit.entries()], episodes: this.episodes, grey: [...this.grey] };
  }

  static fromJSON(j: unknown, profile?: ReadProfile): ReadTracker {
    const o = (j ?? {}) as { profile?: ReadProfile; credit?: [string, number][]; episodes?: number[]; grey?: string[] };
    const tr = new ReadTracker(profile ?? o.profile ?? DEFAULT_PROFILE);
    for (const [k, c] of o.credit ?? []) if (typeof k === "string" && typeof c === "number") tr.credit.set(k, c);
    for (const k of o.grey ?? []) if (typeof k === "string" && tr.credit.has(k)) tr.grey.add(k);
    tr.episodes = Array.isArray(o.episodes) ? o.episodes.filter((x) => typeof x === "number") : [];
    return tr;
  }
}
