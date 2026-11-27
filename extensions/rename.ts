// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * /rename — alias for the built-in /name command that ALSO sets the SesPrio fields.
 *
 * Sets or shows the session display name (whole string, as /name does). On top, the name is read as
 * the SesPrio composite "context, sub: step":
 *   /rename Billing                 -> context = Billing
 *   /rename Billing, relay          -> context = Billing, sub = relay
 *   /rename Billing, relay: fix ack -> context = Billing, sub = relay, step = fix ack
 * Only the given fields change (theonething's "sesprio:set" patches; origins = user = approved).
 * Separators are ", " and ": " (comma / colon followed by a space), so URLs and times stay intact.
 *
 * Token cost: zero (registerCommand only; nothing reaches the model).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface RenameFields { context: string; sub?: string; step?: string }

/** "ctx, sub: step" -> fields. The FIRST ", " ends the context, the FIRST ": " after it starts the step. */
export function parseRenameFields(name: string): RenameFields {
  let head = name, step: string | undefined;
  const colon = name.indexOf(": ");
  if (colon >= 0) { head = name.slice(0, colon); step = name.slice(colon + 2); }
  let context = head, sub: string | undefined;
  const comma = head.indexOf(", ");
  if (comma >= 0) { context = head.slice(0, comma); sub = head.slice(comma + 2); }
  const t = (s: string) => s.trim();
  const out: RenameFields = { context: t(context) };
  if (sub !== undefined && t(sub)) out.sub = t(sub);
  if (step !== undefined && t(step)) out.step = t(step);
  return out;
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("rename", {
    description: "Set/show the session name AND the SesPrio fields: 'ctx, sub: step' (usage: /rename [ctx[, sub][: step]])",
    handler: async (args, ctx) => {
      const name = args.trim();

      if (!name) {
        const current = pi.getSessionName();
        ctx.ui.notify(current ? `Session name: ${current}` : "Usage: /rename <ctx[, sub][: step]>", current ? "info" : "warning");
        return;
      }

      pi.setSessionName(name);
      const stored = pi.getSessionName();
      if (stored !== name) {
        ctx.ui.notify(`Session name normalized from ${JSON.stringify(name)} to ${JSON.stringify(stored)}`, "warning");
      }

      const f = parseRenameFields(name);
      const origins: Record<string, "user"> = { context: "user" };
      if (f.sub !== undefined) origins.sub = "user";
      if (f.step !== undefined) origins.step = "user";
      pi.events.emit("sesprio:set", { ...f, origins });   // theonething-extension patches the SesPrio line

      const parts = [`context ${f.context}`, f.sub !== undefined ? `sub ${f.sub}` : "", f.step !== undefined ? `step ${f.step}` : ""].filter(Boolean);
      ctx.ui.notify(`Session name set: ${stored ?? name} · ${parts.join(" · ")}`, "info");
    },
  });
}
