// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Typed shorthand in a step field: "ctx: step", ", sub: step", "ctx, sub: step".
// A field left out of the result stays as it was (", sub: step" keeps the context); "ctx: step" resets sub.
export interface TypedFields { context?: string; sub?: string; step: string }
const MAX_HEAD_WORDS = 3;   // per part: longer heads are prose ("note that this: …"), not a frame

export function splitTyped(text: string): TypedFields {
  const at = text.indexOf(": ");
  if (at < 0) return { step: text };
  const head = text.slice(0, at), step = text.slice(at + 2);
  if (!step.trim() || head.includes("\n")) return { step: text };
  const parts = head.split(",").map(s => s.trim());
  if (parts.length > 2 || parts.some(p => p.split(/\s+/).filter(Boolean).length > MAX_HEAD_WORDS)) return { step: text };
  const [a, b] = parts;
  if (parts.length === 2) return a ? { context: a, sub: b, step } : b ? { sub: b, step } : { step: text };
  return a ? { context: a, sub: "", step } : { step: text };
}
