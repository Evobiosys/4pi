// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
// Handler watchdog core: pi awaits extension handlers one after another, so ONE session_start handler that never
// settles keeps pi from reaching its input loop and every prompt piles up in memory. A guarded handler gets a deadline; past it pi moves on,
// the handler keeps running in the background and the extension path is reported.

const GUARDED = Symbol.for("4pi.watchdog.guarded");

/** Runs f; resolves undefined once `ms` pass without f settling (late() called once). Errors propagate. */
export function withDeadline(f: () => unknown, ms: number, late: () => void): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let done = false;
    const t = setTimeout(() => { if (done) return; done = true; try { late(); } catch { /* never throw from the watchdog */ } resolve(undefined); }, ms);
    t.unref?.();
    Promise.resolve().then(f).then(
      (v) => { if (done) return; done = true; clearTimeout(t); resolve(v); },
      (e) => { if (done) return; done = true; clearTimeout(t); reject(e); },
    );
  });
}

type Ext = { path: string; handlers: Map<string, Function[]> };

/** Wraps every handler of `type` in each extension once (idempotent) with withDeadline. */
export function guardHandlers(exts: readonly Ext[], type: string, ms: number, late: (path: string, event: string) => void): void {
  for (const ext of exts) {
    const list = ext.handlers?.get(type);
    if (!list) continue;
    for (let i = 0; i < list.length; i++) {
      const h = list[i] as Function & { [GUARDED]?: true };
      if (h[GUARDED]) continue;
      const g = ((...args: unknown[]) => withDeadline(() => h(...args), ms, () => late(ext.path, type))) as Function & { [GUARDED]?: true };
      g[GUARDED] = true;
      list[i] = g;
    }
  }
}
