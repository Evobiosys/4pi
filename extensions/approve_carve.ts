// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// ⏎ on a grey step written as "ctx: rest" approves only "ctx" (the context); the rest stays grey.
const MAX_CONTEXT = 40;

export function carveApproval(step: string, context: string): { context: string; step: string } | null {
  if (context.trim()) return null;
  const at = step.indexOf(":");
  if (at <= 0 || at > MAX_CONTEXT) return null;
  const ctx = step.slice(0, at).trim(), rest = step.slice(at + 1).trim();
  return ctx && rest ? { context: ctx, step: rest } : null;
}
