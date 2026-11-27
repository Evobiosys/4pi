// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { inflateSync } from "node:zlib";
// macOS keeps a dragged floating-thumbnail screenshot only in a temp NSIRD_screencaptureui_* folder until the thumbnail closes.
// Copy it to a stable path the moment its path is pasted, so the agent can still read it later.
const EXT = String.raw`\.(?:png|jpe?g|gif|webp|heic|tiff?)`;
const TMP = String.raw`/[^\s'"]*?/TemporaryItems/NSIRD_screencaptureui_[^/\s'"]+/`;
// quoted (spaces literal) | shell-escaped (spaces as "\ ")
const DROP_RE = new RegExp(String.raw`'(${TMP}[^']*?${EXT})'|"(${TMP}[^"]*?${EXT})"|(${TMP}(?:\\.|[^\s\\])+?${EXT})(?=\s|$|\x1b)`, "g");

export interface PngInfo { w: number; h: number; profile?: string }
export interface Display { slot: number; w: number; h: number; name: string }

// Slots: 1 = built-in screen, 2.. = external displays in stable (name-sorted) order.
export function parseDisplays(profile: any): Display[] {
  const found: { w: number; h: number; name: string; builtIn: boolean }[] = [];
  for (const gpu of profile?.SPDisplaysDataType ?? []) for (const d of gpu.spdisplays_ndrvs ?? []) {
    const name: string = d._name ?? "";
    const [w, h] = String(d._spdisplays_pixels ?? "").match(/\d+/g)?.map(Number) ?? [];
    if (w && h) found.push({ w, h, name, builtIn: /built-in/i.test(d.spdisplays_display_type ?? "") });
  }
  const external = found.filter((d) => !d.builtIn).sort((a, b) => a.name.localeCompare(b.name));
  const builtIn = found.filter((d) => d.builtIn).slice(0, 1).map(({ w, h, name }) => ({ slot: 1, w, h, name }));
  return [...builtIn, ...external.map(({ w, h, name }, i) => ({ slot: i + 2, w, h, name }))];   // slot 1 stays the built-in screen even when it is closed
}

// The iCCP keyword is a constant ("ICC Profile"); the real display name sits in the inflated profile's 'desc' tag.
function iccDescription(chunk: Buffer): string | undefined {
  try {
    const icc = inflateSync(chunk.subarray(chunk.indexOf(0) + 2));
    for (let i = 0, n = icc.readUInt32BE(128); i < n; i++) {
      const o = 132 + i * 12;
      if (icc.toString("latin1", o, o + 4) !== "desc") continue;
      const at = icc.readUInt32BE(o + 4), type = icc.toString("latin1", at, at + 4);
      if (type === "desc") return icc.toString("latin1", at + 12, at + 12 + icc.readUInt32BE(at + 8)).replace(/\0+$/, "");
      if (type === "mluc") { const len = icc.readUInt32BE(at + 20), off = icc.readUInt32BE(at + 24); return icc.subarray(at + off, at + off + len).swap16().toString("utf16le"); }
    }
  } catch { /* unreadable profile: no name */ }
  return undefined;
}

export function parsePngInfo(buf: Buffer): PngInfo | undefined {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return undefined;
  const info: PngInfo = { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  for (let at = 33; at + 8 <= buf.length; ) {
    const len = buf.readUInt32BE(at), type = buf.toString("latin1", at + 4, at + 8);
    if (type === "iCCP") { info.profile = iccDescription(buf.subarray(at + 8, at + 8 + len)); break; }
    if (type === "IDAT") break;
    at += 12 + len;
  }
  return info;
}

// Full-screen shots match a display by pixel size; region shots by the embedded colour-profile name (Display P3 = laptop).
export function pickScreenSlot(info: PngInfo, displays: Display[]): number | undefined {
  const bySize = displays.filter((d) => d.w === info.w && d.h === info.h);
  if (bySize.length === 1) return bySize[0].slot;
  const p = info.profile?.toLowerCase();
  if (!p) return undefined;
  const named = displays.find((d) => p.includes(d.name.toLowerCase()) || d.name.toLowerCase().includes(p));
  if (named) return named.slot;
  return /^(display( p3)?|color lcd|built-in.*)$/.test(p) ? displays.find((d) => d.slot === 1)?.slot : undefined;
}

export function stabilizeDroppedScreenshots(data: string, copy: (from: string, to: string) => void, newPath: () => string, slotOf?: (from: string) => number | undefined): string {
  return data.replace(DROP_RE, (whole, q1?: string, q2?: string, esc?: string) => {
    const from = (q1 ?? q2 ?? esc ?? "").replace(/\\(.)/g, "$1");
    let to = newPath();
    const slot = slotOf?.(from);
    if (slot) to = to.replace(/(\.\w+)$/, `_${slot}$1`);
    try { copy(from, to); } catch { return whole; }
    return to;
  });
}
