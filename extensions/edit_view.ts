// Edit view (Jakob 2026-12-14): a ```edit fence (orig:/edited:/label:) renders as one copyable block with a 3-way toggle:
// edited (added chars on green background) | diff (removed red + strike, added green, inline) | original (grey). No left bar, no border chars.
// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
export type View = "edited" | "diff" | "original";
export const VIEWS: View[] = ["edited", "diff", "original"];
export type Op = { t: "eq" | "del" | "ins"; s: string };

const ESC = "\x1b[";
export const ADD_ON = `${ESC}42m${ESC}30m`;
export const ADD_OFF = `${ESC}39m${ESC}49m`;
export const DEL_ON = `${ESC}41m${ESC}30m${ESC}9m`;
export const DEL_OFF = `${ESC}29m${ESC}39m${ESC}49m`;
export const GREY_ON = `${ESC}90m`;
export const GREY_OFF = `${ESC}39m`;

const tokens = (s: string): string[] => s.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
const chars = (s: string): string[] => [...s];

/** Longest-common-subsequence diff of two sequences, as eq/del/ins ops (one op per element). */
function lcsDiff(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) ops.push({ t: "eq", s: a[i++] }), j++;
    else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) ops.push({ t: "del", s: a[i++] });
    else ops.push({ t: "ins", s: b[j++] });
  }
  while (i < n) ops.push({ t: "del", s: a[i++] });
  while (j < m) ops.push({ t: "ins", s: b[j++] });
  return ops;
}

const merge = (ops: Op[]): Op[] => {
  const out: Op[] = [];
  for (const op of ops) {
    const last = out[out.length - 1];
    if (last && last.t === op.t) last.s += op.s;
    else out.push({ ...op });
  }
  return out;
};

/** Word-level diff, refined to character level inside each replaced run (so "hier"→"Hier" shows only the H). Added spaces and dots show as their own ops. */
export function diff(orig: string, edited: string): Op[] {
  if (orig.length * edited.length > 4_000_000) return merge([{ t: "del", s: orig }, { t: "ins", s: edited }]);
  const coarse = lcsDiff(tokens(orig), tokens(edited));
  const out: Op[] = [];
  for (let k = 0; k < coarse.length; ) {
    if (coarse[k].t === "eq") {
      out.push(coarse[k++]);
      continue;
    }
    let del = "";
    let ins = "";
    while (k < coarse.length && coarse[k].t !== "eq") {
      if (coarse[k].t === "del") del += coarse[k].s;
      else ins += coarse[k].s;
      k++;
    }
    if (del && ins) {
      // Character refinement only when the two runs are alike (case change, typo); otherwise a clean replace reads better than interleaved letters.
      const fine = lcsDiff(chars(del), chars(ins));
      const same = fine.filter((o) => o.t === "eq").length;
      if (same * 2 >= Math.max(chars(del).length, chars(ins).length)) out.push(...fine);
      else out.push({ t: "del", s: del }, { t: "ins", s: ins });
    }
    else if (del) out.push({ t: "del", s: del });
    else out.push({ t: "ins", s: ins });
  }
  return merge(out);
}

/** Backslash-escapes markdown punctuation outside the ANSI codes; pi's marked drops the backslashes again, so copied text is clean. */
export const escapeMd = (text: string): string => text.replace(/[!-/:-@[-`{-~]/g, "\\$&");

/** One view of the text as an ANSI string (no markdown escaping, no border or prefix characters). */
export function renderView(view: View, orig: string, edited: string, esc: (s: string) => string = (s) => s): string {
  if (view === "original") return GREY_ON + esc(orig) + GREY_OFF;
  const ops = diff(orig, edited);
  return ops
    .map((op) => {
      if (op.t === "eq") return esc(op.s);
      if (op.t === "ins") return ADD_ON + esc(op.s) + ADD_OFF;
      return view === "diff" ? DEL_ON + esc(op.s) + DEL_OFF : "";
    })
    .join("");
}

export type EditFence = { orig: string; edited: string; label: string; score?: string };

/** Parses ```edit … ``` (closed or still streaming). Keys `orig:` `edited:` `label:` start a field; other lines continue the previous one. Undefined when orig or edited is missing. */
export function parseEditFence(fence: string): EditFence | undefined {
  const m = /^```edit[ \t]*\n([\s\S]*?)(?:\n```[ \t]*)?$/.exec(fence.replace(/\s+$/, ""));
  if (!m) return undefined;
  const fields: Record<string, string> = {};
  let key = "";
  for (const line of m[1].split("\n")) {
    const k = /^(orig|edited|label|score):[ \t]?(.*)$/.exec(line);
    if (k) {
      key = k[1];
      fields[key] = k[2];
    } else if (key) fields[key] += "\n" + line;
  }
  if (fields.orig === undefined || fields.edited === undefined) return undefined;
  return { orig: fields.orig, edited: fields.edited, label: (fields.label ?? "").trim(), ...(fields.score?.trim() ? { score: fields.score.trim() } : {}) };
}

const views = new Map<string, View>();
const idOf = (f: EditFence): string => {
  let h = 5381;
  for (const c of `${f.orig}\u0000${f.edited}\u0000${f.label}`) h = ((h * 33) ^ c.codePointAt(0)!) >>> 0;
  return h.toString(36);
};
export const EDIT_URL = /^pi-focus:edit\/([0-9a-z]+)\/(edited|diff|original)$/;

/** Click target: sets the view of block `id`. True when the url was ours. */
export function editViewClick(url: string): boolean {
  const m = EDIT_URL.exec(url);
  if (!m) return false;
  views.set(m[1], m[2] as View);
  return true;
}
export const viewOf = (fence: EditFence): View => views.get(idOf(fence)) ?? "edited";

/** Markdown for the whole block: label row (own line, click targets) then the text in the active view (own paragraph). `link(url, text)` wraps a clickable label; undefined = labels plain. */
export function renderEditBlock(fence: string, link?: (url: string, text: string) => string): string | undefined {
  const f = parseEditFence(fence);
  if (!f) return undefined;
  const id = idOf(f);
  const active = viewOf(f);
  const labels = VIEWS.map((v) => {
    const text = `[${v}]`;
    if (v === active) return `${ESC}1m${text}${ESC}22m`;
    return link ? `${ESC}4m${link(`pi-focus:edit/${id}/${v}`, text)}${ESC}24m` : text;
  }).join(" ");
  const score = f.score ? `  ${ESC}1;38;5;135mrecommend ${escapeMd(f.score)}${ESC}0m` : "";
  const head = (f.label ? escapeMd(f.label) + "  " : "") + labels + score;
  return `${head}\n\n${renderView(active, f.orig, f.edited, escapeMd)}\n`;
}
