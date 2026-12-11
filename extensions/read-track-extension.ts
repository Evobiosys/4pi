// SPDX-License-Identifier: LicenseRef-AMPL-1.0 OR AGPL-3.0-or-later
// Read tracking (Jakob 2026-12-07): pi watches which transcript lines stay on screen long enough to be read,
// so a final report can leave out what he already read, grey what he skimmed and repeat in white what he only
// scrolled past. Dwell counts only while this Terminal window has focus (xterm focus events) and keyboard/mouse
// were used in the last minute (HID idle). Logic: read_track.ts (ported from CompleteChronology dwell.js).
// Tool read_check gives the model the grades. State: ~/.pi/state/read_track/<sid>.json (60 s + shutdown);
// calibration episodes (numbers only) ~/.pi/state/reading_episodes.jsonl → ~/.pi/state/reading_profile.json.
// Grey (Jakob 2026-12-11): a line graded read turns faint once it leaves the view and stays faint when he scrolls
// back, so the boundary grey→white marks where he stopped reading. Copying a line marks it read; a screenshot taken
// while this window has focus lifts the visible lines to skimmed.
// Model tokens: the read_check tool (name + description + schema, ~90 tokens); nothing else.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PROFILE, ReadTracker, dimLine, normLine, profileFromEpisodes, type ReadProfile } from "./read_track.ts";

const STATE = process.env.PI_READ_TRACK_STATE ?? join(homedir(), ".pi", "state");   // override for tests
const EPISODES = join(STATE, "reading_episodes.jsonl");
const PROFILE = join(STATE, "reading_profile.json");
const TICK_MS = 500, IDLE_POLL_MS = 5000, IDLE_LIMIT_S = 60, SAVE_MS = 60000;
const FOCUS_IN = "\x1b[I", FOCUS_OUT = "\x1b[O";

function loadProfile(): ReadProfile {
  try {
    const eps = readFileSync(EPISODES, "utf8").split("\n").filter(Boolean).map((l) => Number(JSON.parse(l).cps));
    const p = profileFromEpisodes(eps, DEFAULT_PROFILE);
    if (p !== DEFAULT_PROFILE) { mkdirSync(STATE, { recursive: true }); writeFileSync(PROFILE, JSON.stringify(p, null, 2)); }
    return p;
  } catch { return DEFAULT_PROFILE; }
}

const SHOT_NAME = /^(Screenshot|Screen Shot|Bildschirmfoto|Bildschirmaufnahme)/;
function screenshotDir(): string {
  try {
    const out = execFileSync("/usr/bin/defaults", ["read", "com.apple.screencapture", "location"], { encoding: "utf8", timeout: 2000 }).trim();
    if (out) return out.replace(/^~/, homedir());
  } catch { /* default */ }
  return join(homedir(), "Desktop");
}

/** Wrap the transcript ScrollView's CHILD render (the layout engine draws the child directly, not ScrollView.render) so lines the tracker marked grey draw faint. Returns the unwrap function. */
export function wrapGrey(sv: any, tracker: () => ReadTracker): () => void {
  if (sv.__readTrackGrey) return sv.__readTrackGrey;
  const orig = sv.render;
  const keyCache = new Map<string, string>();
  sv.render = function (width: number) {
    const lines: string[] = orig.call(this, width);
    const tr = tracker();
    return lines.map((l) => {
      let k = keyCache.get(l);
      if (k === undefined) { if (keyCache.size > 20000) keyCache.clear(); k = normLine(l); keyCache.set(l, k); }
      return tr.isGreyKey(k) ? dimLine(l) : l;
    });
  };
  const undo = () => { sv.render = orig; delete sv.__readTrackGrey; };
  sv.__readTrackGrey = undo;
  return undo;
}

/** Depth-first search for the transcript ScrollView under the layout root (other extensions wrap the root). */
export function findScrollView(root: any, depth = 0): any {
  if (!root || depth > 6) return undefined;
  if (typeof root.scrollTo === "function" && typeof root.getContentWidth === "function" && "viewportHeight" in root) return root;
  const kids: any[] = [...(Array.isArray(root.children) ? root.children : []), ...(Array.isArray(root.items) ? root.items.map((i: any) => i?.component ?? i) : [])];
  for (const k of kids) { const hit = findScrollView(k?.component ?? k, depth + 1); if (hit) return hit; }
  return undefined;
}

export default function (pi: ExtensionAPI, opts: { pollIdle?: boolean; watchScreenshots?: boolean; screenshotDir?: string } = {}) {
  let tracker = new ReadTracker(DEFAULT_PROFILE);
  let sid = "";
  let focused = true;
  let idleS = 0;
  let timers: ReturnType<typeof setInterval>[] = [];
  let savedEpisodes = 0;
  let unwrap: (() => void) | undefined;
  let unwraps: (() => void)[] = [];
  let shotWatch: FSWatcher | undefined;
  let visible: string[] = [];

  const stateFile = () => join(STATE, "read_track", `${sid || "unknown"}.json`);
  const save = () => {
    try {
      mkdirSync(join(STATE, "read_track"), { recursive: true });
      writeFileSync(stateFile(), JSON.stringify(tracker.toJSON()), { mode: 0o600 });
      const fresh = tracker.episodes.slice(savedEpisodes);
      if (fresh.length) appendFileSync(EPISODES, fresh.map((cps) => JSON.stringify({ ts: new Date().toISOString(), cps: Math.round(cps * 10) / 10 })).join("\n") + "\n");
      savedEpisodes = tracker.episodes.length;
    } catch { /* best effort */ }
  };
  const pollIdle = () => {
    if (opts.pollIdle === false) return;
    execFile("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-d", "4"], { timeout: 3000 }, (err, out) => {
      if (err) return;
      const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(out);
      if (m) idleS = Number(m[1]) / 1e9;
    });
  };
  const stop = () => { for (const t of timers) clearInterval(t); timers = []; unwrap?.(); unwrap = undefined; for (const u of unwraps) u(); unwraps = []; shotWatch?.close(); shotWatch = undefined; };

  pi.registerTool({
    name: "read_check",
    label: "Read check",
    description: "Before a final report: grades each candidate report item by what Jakob actually read on screen this session (dwell-based). read → leave it out; skimmed → grey (one > quote line); scrolled/unseen → full white text.",
    parameters: { type: "object", properties: { items: { type: "array", items: { type: "string", description: "report item text, as it appeared earlier in the session" } } }, required: ["items"] } as any,
    async execute(_id: string, params: { items: string[] }) {
      const lines = params.items.map((it, i) => {
        const c = tracker.classify(it);
        return `${i + 1}. ${c.grade} (read ${Math.round(c.read * 100)}%, skimmed ${Math.round(c.skim * 100)}%, on screen ${Math.round(c.seen * 100)}%)`;
      });
      lines.push(`profile: ${tracker.profile.readCps} chars/s read, ${tracker.profile.skimCps} skim (${tracker.profile.source})`);
      return { content: [{ type: "text" as const, text: lines.join("\n") }], details: undefined };
    },
  });

  pi.on("session_start", async (_e, ctx) => {
    stop();
    sid = ctx.sessionManager.getSessionId?.() ?? "";
    const profile = loadProfile();
    try { tracker = ReadTracker.fromJSON(JSON.parse(readFileSync(stateFile(), "utf8")), profile); } catch { tracker = new ReadTracker(profile); }
    savedEpisodes = tracker.episodes.length;
    if (ctx.mode !== "tui") return;
    ctx.ui.setWidget("read-track", (tui: any) => {
      if (typeof tui.handleViewportInput === "function" && !unwrap) {
        const orig = tui.handleViewportInput;
        tui.handleViewportInput = function (data: string) {
          if (data === FOCUS_IN) focused = true;
          else if (data === FOCUS_OUT) focused = false;
          return orig.call(this, data);
        };
        unwrap = () => { tui.handleViewportInput = orig; };
      }
      if (typeof tui.copyTextToClipboard === "function" && !tui.__readTrackCopy) {
        const origCopy = tui.copyTextToClipboard;
        tui.copyTextToClipboard = function (text: string) { try { tracker.markCopied(String(text)); } catch { /* ignore */ } return origCopy.call(this, text); };
        tui.__readTrackCopy = true;
        unwraps.push(() => { tui.copyTextToClipboard = origCopy; delete tui.__readTrackCopy; });
      }
      if (opts.watchScreenshots !== false) {
        try {
          shotWatch = watch(opts.screenshotDir ?? screenshotDir(), (_ev, name) => {
            if (name && SHOT_NAME.test(String(name)) && focused) tracker.markScreenshot(visible);
          });
        } catch { /* folder missing: no screenshot signal */ }
      }
      pollIdle();
      timers.push(setInterval(pollIdle, IDLE_POLL_MS));
      timers.push(setInterval(save, SAVE_MS));
      timers.push(setInterval(() => {
        try {
          const sv = findScrollView(tui.layoutRoot);
          const frame: unknown = tui.currentLayout?.lines;
          if (!sv || !Array.isArray(frame)) return;
          const lines = frame.slice(0, Math.max(0, sv.viewportHeight)).map(String);
          visible = lines;
          const child = sv.child ?? sv.children?.[0];
          if (child && !child.__readTrackGrey) unwraps.push(wrapGrey(child, () => tracker));
          tracker.frame(lines, performance.now(), { active: focused && idleS < IDLE_LIMIT_S, scrollTop: sv.scrollTop, following: sv.isFollowingEnd !== false });
        } catch { /* never break the TUI */ }
      }, TICK_MS));
      return { render: () => [], invalidate: () => {}, dispose: () => { save(); stop(); } } as any;
    });
  });

  pi.on("session_shutdown", async () => { save(); stop(); });
}
