// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Voice answers in the pi question box: pure helpers (header, waveform, time ranges, ad-hoc keys) and the client of the
// Mac capture daemon (env PI_VOICE_CAPTURE, default ~/.pi/scripts/va_capture.py; interpreter env PI_PYTHON). No pi imports, no system-prompt tokens.

import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Mark { t_ms: number; qkey: string; kind: string }
export type HitId = "record" | "gui" | "stop" | "other";
export interface Hit { id: HitId; x0: number; x1: number }   // x1 exclusive, 0-based columns
export type Span = [number, number];
export interface AdhocQuestion { key: string; q: string; options: string[]; default: null; item_title: string }
export interface DaemonState { state: string; sid?: string; elapsed_ms?: number; gui_url?: string; error?: string | null; updated_epoch_ms?: number }

export const BARS = "▁▂▃▄▅▆▇█";
export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export const fmtClock = (ms: number): string => {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};
export const spinner = (tick: number): string => SPINNER[tick % SPINNER.length];

// RMS levels 0..1 → block bars (sqrt lifts quiet speech), newest last, left-padded to `width`.
// Level (RMS 0..1) -> bar height on a dB scale: -60 dBFS (and below) = floor, 0 dBFS = full; speech at ~-30 dBFS sits mid-height.
const FLOOR_DB = -60;
const barOf = (l: number): string => {
  const rms = Math.min(1, Math.max(0, l || 0));
  const db = rms > 0 ? 20 * Math.log10(rms) : FLOOR_DB;
  return BARS[Math.floor(Math.max(0, (db - FLOOR_DB) / -FLOOR_DB) * 7.999)];
};
export const waveform = (levels: number[], width: number): string => {
  const bars = levels.slice(-width).map(barOf).join("");
  return bars.padStart(width, " ");
};

// Each mark owns the time until the next mark (the last until endMs); adjacent spans of one question merge. Same rule as va_capture_core.ranges_from_marks.
export const rangesFromMarks = (marks: Mark[], endMs: number): Map<string, Span[]> => {
  const ordered = [...marks].sort((a, b) => a.t_ms - b.t_ms);
  const out = new Map<string, Span[]>();
  ordered.forEach((m, i) => {
    const stop = i + 1 < ordered.length ? Math.min(ordered[i + 1].t_ms, endMs) : endMs;
    if (m.t_ms >= stop) return;
    const spans = out.get(m.qkey) ?? [];
    out.set(m.qkey, spans);
    const last = spans[spans.length - 1];
    if (last && last[1] === m.t_ms) last[1] = stop; else spans.push([m.t_ms, stop]);
  });
  return out;
};
export const fmtRanges = (spans: Span[], nowMs: number | null): string =>
  spans.map(([a, b]) => `${fmtClock(a)}-${nowMs !== null && b === nowMs ? "now" : fmtClock(b)}`).join(", ");

// The top rule with right-aligned underlined labels: "────── Switch to GUI  Stop ───". Too narrow → plain rule, no hits.
// Top rule: optional one-line hint on the left ("── hint ───"), clickable labels right-aligned. A hint that does not fit is cut with "…".
export const headerRule = (w: number, labels: { id: HitId; text: string }[], paint: (s: string) => string, hint = ""): { line: string; hits: Hit[] } => {
  const tail = " " + labels.map((l) => l.text).join("  ") + " ───";
  const left = w - tail.length;
  if (left < 3) return { line: paint("─".repeat(w)), hits: [] };
  let x = left + 1;
  const hits = labels.map((l): Hit => { const h = { id: l.id, x0: x, x1: x + l.text.length }; x = h.x1 + 2; return h; });
  let lead = "─".repeat(left) + " ";
  const room = left - 5; // "── " + hint + " " + at least one "─"
  if (hint && room >= 4) {
    const hs = [...hint];
    const shown = hs.length <= room ? hint : hs.slice(0, room - 1).join("") + "…";
    lead = "── " + shown + " " + "─".repeat(left - 4 - [...shown].length) + " ";
  }
  const line = paint(lead) + labels.map((l) => paint(`\x1b[4m${l.text}\x1b[24m`)).join(paint("  ")) + paint(" ───");
  return { line, hits };
};

// Ad-hoc question keys: pi__<pi session id>__b<box nonce>q<group>, valid for the server's key regex. The nonce makes keys unique per box:
// the server stores answers per key, so two boxes of one pi session would otherwise read each other's answers.
export const sanitizeSid = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "pi";
export const newNonce = (): string => Array.from({ length: 6 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
export const keyPrefix = (pisid: string, nonce: string): string => `pi__${sanitizeSid(pisid)}__b${nonce}q`;
export const qkeyOf = (pisid: string, nonce: string, g: number): string => `${keyPrefix(pisid, nonce)}${g}`;
export const groupOfKey = (pisid: string, nonce: string, key: string): number => {
  const p = keyPrefix(pisid, nonce);
  return key.startsWith(p) && /^\d+$/.test(key.slice(p.length)) ? Number(key.slice(p.length)) : -1;
};
export const toAdhoc = (pisid: string, nonce: string, specs: { question: string; options: { label: string }[] }[], itemTitle = ""): AdhocQuestion[] =>
  specs.map((s, g) => ({ key: qkeyOf(pisid, nonce, g), q: s.question, options: s.options.map((o) => o.label), default: null, item_title: itemTitle }));

// Test seams: the real `open` of the GUI attach page (a user click opens the browser), the timer periods (render tick, state.json read, answers poll,
// focus-mark debounce) and the age after which a silent daemon counts as gone.
export const hooks = { stateMs: 1000, staleMs: 5000, focusMs: 300, open: (url: string): void => { spawn("open", [url], { detached: true, stdio: "ignore" }).unref(); }, tickMs: 100, pollMs: 3000 };

export const isStale = (s: DaemonState | null, now = Date.now()): boolean => !!s?.updated_epoch_ms && now - s.updated_epoch_ms > hooks.staleMs;

// Daemon client: unix socket in VA_CAPTURE_DIR (default ~/.cache/va-capture), JSON lines, dead socket → `ensure` once, retry.
export const daemon = (dirOverride?: string) => {
  const dir = dirOverride || process.env.VA_CAPTURE_DIR || join(homedir(), ".cache", "va-capture");
  const attempt = (msg: Record<string, unknown>, timeoutMs: number) => new Promise<any>((resolve, reject) => {
    const sock = createConnection(join(dir, "ctl.sock"));
    let buf = "";
    const timer = setTimeout(() => { sock.destroy(); reject(new Error("daemon timeout")); }, timeoutMs);
    sock.on("connect", () => sock.write(JSON.stringify(msg) + "\n"));
    sock.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) { clearTimeout(timer); sock.end(); try { resolve(JSON.parse(buf.slice(0, i))); } catch (e) { reject(e); } } });
    sock.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
  const ensure = () => new Promise<void>((resolve, reject) => {
    const override = process.env.VA_CAPTURE_CMD;
    const [bin, args] = override ? [override, ["ensure"]] : [process.env.PI_PYTHON ?? "python3", [process.env.PI_VOICE_CAPTURE ?? join(homedir(), ".pi", "scripts", "va_capture.py"), "ensure"]];
    execFile(bin, args, { timeout: 10_000 }, (err) => (err ? reject(err) : resolve()));
  });
  const read = (file: string): any => { try { return JSON.parse(readFileSync(join(dir, file), "utf8")); } catch { return null; } };
  return {
    async request(msg: Record<string, unknown>, timeoutMs = 3000): Promise<any> {
      try { return await attempt(msg, timeoutMs); } catch (e) {
        if (!["ENOENT", "ECONNREFUSED"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
        await ensure();
        return attempt(msg, timeoutMs);
      }
    },
    readState: (): DaemonState | null => read("state.json"),
    readLevels: (): { t_ms: number; levels: number[] } => { const l = read("levels.json"); return { t_ms: l?.t_ms ?? 0, levels: l?.levels ?? [] }; },
    readPartials: (sid: string): LiveRow[] => { const p = read("partials.json"); return p && p.sid === sid && Array.isArray(p.rows) ? p.rows : []; },
  };
};

// Live transcript rows (daemon partials.json, from the server's partial ASR passes) and their text per question.
export type LiveRow = { t0_ms: number; t1_ms: number; text: string; qkey: string | null };
export const liveTextByKey = (rows: LiveRow[]): Map<string, string> => {
  const by = new Map<string, LiveRow[]>();
  for (const r of rows) if (r.qkey && typeof r.text === "string" && r.text.trim()) (by.get(r.qkey) ?? by.set(r.qkey, []).get(r.qkey)!).push(r);
  const out = new Map<string, string>();
  for (const [k, rs] of by) out.set(k, rs.sort((a, b) => a.t0_ms - b.t0_ms).map((r) => r.text.trim()).join(" ").replace(/\s+/g, " "));
  return out;
};

// One-line instructions for the box's top rule.
// Never repeat a link label (Record/Stop/Switch to GUI) in the hint: the label stays the one place that word appears in the rule.
export const recHint = (s: "idle" | "starting" | "recording" | "finalizing"): string =>
  s === "idle" ? "" // idle: bare rule with the Record link only
  : s === "starting" ? "Starting the microphone… keep talking, nothing is lost"
  : s === "recording" ? "Listening: click a question to aim your words at it; live text appears under it; ⌥M ends"
  : "Finishing: the final transcript fills each question; review the lines, then Submit";
