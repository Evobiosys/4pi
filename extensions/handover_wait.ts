// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/** /handover go: waits until the session is completely quiet (turn, tool calls incl. subagents, queued messages), so it never interrupts work. */
export interface QuietProbe {
  waitForIdle(): Promise<void>;
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  settleMs?: number;
}

export const WAITING_TEXT = "Handing over when done";

/** Resolves true once quiet; false when `signal` aborts first (the user took the pending command back to edit it). */
export async function waitUntilQuiet(p: QuietProbe, notice: (text: string | undefined) => void, signal?: AbortSignal, text: string = WAITING_TEXT): Promise<boolean> {
  const quiet = () => p.isIdle() && !p.hasPendingMessages();
  if (quiet()) return true;
  notice(text);
  const aborted = new Promise<false>((r) => { if (signal?.aborted) r(false); else signal?.addEventListener("abort", () => r(false), { once: true }); });
  const settle = async (): Promise<true> => {
    do {
      await p.waitForIdle();
      await new Promise((r) => setTimeout(r, p.settleMs ?? 400));   // a follow-up or next turn may start right after idle
    } while (!quiet());
    return true;
  };
  try {
    return await Promise.race([settle(), aborted]);
  } finally {
    notice(undefined);
  }
}
