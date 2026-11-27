// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Typed-ahead gate: text the user typed into the input box while the handover was written is not lost and not sent to
 * the old session. The new session waits while there is text; ⏎ (consumed) or AFK releases it and takes the text.
 */
export interface TypedUi {
  getText(): string;
  clear(): void;
  widget(lines?: string[]): void;
  onEnter(cb: () => void): () => void;   // returns the unsubscribe; the key is consumed
  afk(): boolean;
  /** "Done typing?" box; the signal aborts when the box is no longer needed. With it, ⏎ never dispatches. */
  ask?: (signal?: AbortSignal) => Promise<"start" | "wait">;
  onDone?(cb: () => void): () => void;   // the visible [ Done ] button
}

export const PURPLE = (t: string): string => `\x1b[35m${t}\x1b[39m`;

export function typedAhead(ui: TypedUi, pollMs = 250, idleMs = 20_000): Promise<string> {
  const text = () => ui.getText().trim();
  if (!text()) return Promise.resolve("");
  return new Promise((resolve) => {
    const bar = PURPLE("-----------------------------------------------");
    let ac: AbortController | undefined, waiting = false, last = ui.getText(), lastAt = Date.now();
    const finish = (take: boolean) => {
      clearInterval(poll); unsub(); unDone?.(); ac?.abort(); ui.widget(undefined);
      const t = take ? text() : "";
      if (t) ui.clear();
      resolve(t);
    };
    const offer = async () => {
      if (!ui.ask || ac) return;
      waiting = false; ui.widget([bar, PURPLE("⏳ HANDOVER READY - answer the \"Done typing?\" box")]);
      const mine = ac = new AbortController();
      const a = await ui.ask(mine.signal);
      if (ac !== mine) return;   // finished meanwhile
      ac = undefined;
      if (a === "start") finish(true);
      else { waiting = true; lastAt = Date.now(); ui.widget([bar, PURPLE(`⏳ HANDOVER READY - keep typing; the box returns after ${Math.round(idleMs / 1000)} s without a key, or press [ Done ] (alt+⏎)`)]); }
    };
    const unsub = ui.onEnter(() => { if (!ui.ask) finish(true); });   // with the box, ⏎ is consumed and ignored
    const unDone = ui.onDone?.(() => { if (waiting) void offer(); });
    const poll = setInterval(() => {
      if (ui.afk()) { finish(true); return; }
      if (!text()) { finish(false); return; }
      if (ui.getText() !== last) { last = ui.getText(); lastAt = Date.now(); }
      if (waiting && Date.now() - lastAt >= idleMs) void offer();
    }, pollMs);
    if (ui.afk()) finish(true);
    else if (ui.ask) void offer();
    else ui.widget([bar, PURPLE("⏳ HANDOVER READY - the new session waits while you type. ⏎ starts it with your text added (AFK starts it by itself)")]);
  });
}
