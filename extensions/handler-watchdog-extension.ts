// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
/**
 * Handler watchdog: a session_start handler that never settles can no longer freeze a new pi session.
 *
 * pi awaits every extension's session_start handler in turn before its input loop starts; until then each submitted
 * prompt is parked in memory and the window looks dead. This wraps
 * ExtensionRunner.prototype.emit: before each session_start / session_shutdown emit, every handler gets a deadline
 * (20 s / 10 s). Past it pi continues, the handler keeps running in the background, and the slow extension is
 * reported once: pi's extension error line (which autofix-errors.ts routes to a fix session) plus a line in
 * ~/.pi/state/hung_handlers.jsonl.
 *
 * Token cost: zero (no tool, no prompt text, no pi.on handler reaching the model). Tests: handler_watchdog_test.ts.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ExtensionRunner, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { guardHandlers } from "./handler_watchdog.ts";

const FLAG = Symbol.for("4pi.watchdog.emit.wrapped");
const DEADLINES: Record<string, number> = { session_start: 20_000, session_shutdown: 10_000 };
const LOG_DIR = join(homedir(), ".pi", "state");

type Runner = { extensions: { path: string; handlers: Map<string, Function[]> }[]; emitError?(e: unknown): void; emit(event: { type: string }): Promise<unknown> };

export function installWatchdog(proto: Runner & { [FLAG]?: true }): void {
  if (proto[FLAG]) return;
  const orig = proto.emit;
  proto.emit = function (this: Runner, event: { type: string }) {
    const ms = DEADLINES[event?.type];
    if (ms) {
      try {
        guardHandlers(this.extensions ?? [], event.type, ms, (path, ev) => {
          const line = { ts: new Date().toISOString(), pid: process.pid, cwd: process.cwd(), extension: path, event: ev, deadlineMs: ms };
          try { mkdirSync(LOG_DIR, { recursive: true }); appendFileSync(join(LOG_DIR, "hung_handlers.jsonl"), JSON.stringify(line) + "\n"); } catch { /* best effort */ }
          try { this.emitError?.({ extensionPath: path, event: ev, error: `${ev} handler still running after ${ms / 1000} s; pi continued without waiting for it` }); } catch { /* best effort */ }
        });
      } catch { /* never block pi */ }
    }
    return orig.call(this, event);
  };
  proto[FLAG] = true;
}

export default function (_pi: ExtensionAPI) {
  installWatchdog((ExtensionRunner as unknown as { prototype: Runner }).prototype);
}
