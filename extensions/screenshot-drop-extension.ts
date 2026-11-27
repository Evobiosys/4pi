// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Drag the macOS floating screenshot thumbnail into pi: the temp file is copied the moment its path arrives, before macOS removes it.
// Zero model tokens: onTerminalInput only.
import { copyFileSync, openSync, readSync, closeSync } from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stabilizeDroppedScreenshots, parseDisplays, parsePngInfo, pickScreenSlot, type Display } from "./screenshot_drop.ts";

export default function (pi: ExtensionAPI) {
  let unsub: (() => void) | undefined;
  let displays: Display[] = [];
  const readHead = (path: string) => { const fd = openSync(path, "r"); try { const b = Buffer.alloc(8192); return b.subarray(0, readSync(fd, b, 0, b.length, 0)); } finally { closeSync(fd); } };
  const slotOf = (from: string) => { try { const i = parsePngInfo(readHead(from)); return i && pickScreenSlot(i, displays); } catch { return undefined; } };
  const refreshDisplays = () => execFile("system_profiler", ["-json", "SPDisplaysDataType"], (err, out) => { if (!err) try { displays = parseDisplays(JSON.parse(out)); } catch { /* keep old */ } });
  pi.on("session_start", async (_e, ctx) => {
    unsub?.();
    refreshDisplays();
    try {
      unsub = ctx.ui.onTerminalInput?.((data) => {
        if (!data.includes("NSIRD_screencaptureui_")) return undefined;
        refreshDisplays();
        const out = stabilizeDroppedScreenshots(data, copyFileSync, () => join(tmpdir(), `pi-drop-${randomUUID()}.png`), slotOf);
        return out === data ? undefined : { data: out };
      });
    } catch { /* non-interactive: nothing to hook */ }
  });
  pi.on("session_shutdown", async () => { try { unsub?.(); } catch { /* ignore */ } unsub = undefined; });
}
