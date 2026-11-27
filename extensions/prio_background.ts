// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Declared 1Prio session: tint this Terminal tab's background blue (Apple Terminal). A session that was 1Prio and got demoted turns light grey; one never declared keeps the standard colour; quit restores.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);
export type Rgb = [number, number, number];
const BLUE: Rgb = [3000, 8000, 26000];

const GREY: Rgb = [16000, 16000, 16000];
export type PrioMode = "none" | "blue" | "grey";

export const greyTint = (c: Rgb): Rgb => c.map((v, i) => Math.round((v + GREY[i]) / 2)) as Rgb;
export const nextPrioMode = (cur: PrioMode, self: boolean): PrioMode => self ? "blue" : cur === "none" ? "none" : "grey";
export const blueTint = (c: Rgb): Rgb => c.map((v, i) => Math.round((v + BLUE[i]) / 2)) as Rgb;
export function parseRgb16(s: string): Rgb | null {
  const m = s.match(/^\s*(\d+),\s*(\d+),\s*(\d+)\s*$/);
  return m ? [+m[1], +m[2], +m[3]] : null;
}

let orig: Rgb | null = null;   // this tab's colour before tinting
let mode: PrioMode = "none";
const tabScript = (body: string, tty: string) => `tell application "Terminal"\nrepeat with w in windows\nrepeat with t in tabs of w\nif tty of t is "${tty}" then\n${body}\nend if\nend repeat\nend repeat\nend tell`;

async function myTty(): Promise<string> {
  const { stdout } = await run("ps", ["-o", "tty=", "-p", String(process.pid)]);
  const t = stdout.trim(); return t && t !== "??" ? "/dev/" + t : "";
}

/** self=true → blue; self=false → light grey if this session was 1Prio before, else untouched; "restore" → original colour. Best-effort, no-op outside Apple Terminal. */
export async function setPrioBackground(self: boolean | "restore"): Promise<void> {
  if (process.env.TERM_PROGRAM !== "Apple_Terminal") return;
  const next: PrioMode = self === "restore" ? "none" : nextPrioMode(mode, self);
  if (next === mode) return;
  try {
    const tty = await myTty(); if (!tty) return;
    if (next !== "none" && !orig) orig = parseRgb16((await run("osascript", ["-e", tabScript("return background color of t", tty)])).stdout);
    if (next !== "none" && !orig) return;
    const c = next === "blue" ? blueTint(orig!) : next === "grey" ? greyTint(orig!) : orig;
    if (c) await run("osascript", ["-e", tabScript(`set background color of t to {${c.join(", ")}}`, tty)]);
    mode = next;
  } catch { /* best-effort */ }
}
