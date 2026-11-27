// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Day-based pi session ids: pi<yymmdd> (first of the day), then pi<yymmdd>b, c .. z, aa, ab .. zz, aaa ...
// (no clock time in the id on purpose). Replaces pi's UUIDv7 for fresh sessions only; resumed
// sessions keep their id. Must load BEFORE the other extensions (first in settings.json "packages"),
// because they read the session id in their own session_start.
// Uniqueness: an id is reserved by creating ~/.pi/agent/session-ids/<id> (O_EXCL), so two pi windows
// started in the same instant cannot share one. A reservation whose session never wrote a file is released on exit.
// Zero model tokens: one pi.on handler pair, nothing injected.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, openSync, closeSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const HOME = homedir();
const RESERVE_DIR = join(HOME, ".pi", "agent", "session-ids");
const SESSIONS_DIR = join(HOME, ".pi", "agent", "sessions");
const TIME_ID = /^pi\d{6}([a-z]+|_\d{2}(\d{2}(_\d{2})?)?[a-z]?)?$/;   // day ids, plus legacy time ids (pi000000_1227)
const p2 = (n: number) => String(n).padStart(2, "0");
const MAX_SUFFIX_LEN = 3;   // b..z, aa..zz, aaa..zzz: far more than a day needs

function* suffixes(): Generator<string> {   // "", b..z, aa..az, ba.. zz, aaa ..
  yield "";
  for (const c of "bcdefghijklmnopqrstuvwxyz") yield c;
  for (let len = 2; len <= MAX_SUFFIX_LEN; len++) {
    for (let n = 0; n < 26 ** len; n++) {
      let s = "";
      for (let k = n, i = 0; i < len; i++, k = Math.floor(k / 26)) s = String.fromCharCode(97 + (k % 26)) + s;
      yield s;
    }
  }
}

export function candidates(d: Date): string[] {
  const day = `pi${p2(d.getFullYear() % 100)}${p2(d.getMonth() + 1)}${p2(d.getDate())}`;
  return [...suffixes()].map(s => day + s);
}

function onDisk(id: string): boolean {   // a session file <iso>_<id>.jsonl in any project dir
  try { return readdirSync(SESSIONS_DIR).some(d => { try { return readdirSync(join(SESSIONS_DIR, d)).some(f => f.endsWith(`_${id}.jsonl`)); } catch { return false; } }); } catch { return false; }
}

export function reserveId(now: Date = new Date(), dir: string = RESERVE_DIR, taken: (id: string) => boolean = onDisk): string {
  mkdirSync(dir, { recursive: true });
  for (const id of candidates(now)) {
    if (taken(id)) continue;
    try { closeSync(openSync(join(dir, id), "wx")); return id; } catch (e: any) { if (e?.code !== "EEXIST") throw e; }
  }
  throw new Error("no free session id");
}

export default function (pi: ExtensionAPI) {
  let reserved = "";
  pi.on("session_start", async (e, ctx) => {
    if (e.reason !== "startup" && e.reason !== "new") return;
    if (process.argv.includes("--session-id")) return;   // explicit id from the user wins
    try {
      const sm: any = ctx.sessionManager;
      const cur: string = sm.getSessionId?.() ?? "";
      if (!cur || TIME_ID.test(cur) || !sm.isPersisted?.()) return;
      const file: string | undefined = sm.getSessionFile?.();
      const msgs = (sm.getEntries?.() ?? []).filter((x: any) => x.type === "message").length;   // setup entries (model, thinking level) don't count
      if ((file && existsSync(file)) || msgs > 0) return;   // already has content → not fresh
      const id = reserveId();
      sm.newSession({ id, parentSession: sm.getHeader?.()?.parentSession });
      reserved = id;
    } catch { /* keep pi's own id */ }
  });
  pi.on("session_shutdown", async (_e, ctx) => {
    if (!reserved) return;
    try { const f = (ctx.sessionManager as any).getSessionFile?.(); if (!f || !existsSync(f)) unlinkSync(join(RESERVE_DIR, reserved)); } catch { /* ignore */ }
    reserved = "";
  });
}
