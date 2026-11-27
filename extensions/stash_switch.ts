// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Model switch (/op, /s ...) unstashes the newest own draft into the input box; it never sends it, the user sends
// it (a bare switch no longer sends the stash). Events between the extensions:
//   tier_models emits "stash:switch-hold" before a switch command, "stash:switch-release" {send} after it.

/** Index of the newest own draft; drafts imported from a predecessor carry a `[piYYMMDD..] ` prefix and stay stashed. */
export function newestOwnIndex(stack: readonly string[], unmark: (s: string) => string): number {
  let i = stack.length - 1;
  while (i >= 0 && /^\[pi\d{6}\w*\] /.test(unmark(stack[i]))) i--;
  return i;
}

export type GateAction = "unstash" | "none";

/** Decides what the stash does on a model change, depending on whether a switch command is running. */
export class SwitchGate {
  private holding = false;
  private switched = false;

  hold(): void { this.holding = true; this.switched = false; }

  /** model_select: inside a command the box refill waits for release(); otherwise refill at once. */
  onModelSelect(): "unstash" | "defer" {
    if (!this.holding) return "unstash";
    this.switched = true;
    return "defer";
  }

  /** End of the command: a model change happened → refill the box with the newest own draft; never send. */
  release(_bare?: boolean): GateAction {
    const switched = this.switched;
    this.holding = false;
    this.switched = false;
    return switched ? "unstash" : "none";
  }
}
