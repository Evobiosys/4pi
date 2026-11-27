// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import assert from "node:assert/strict";
import { stabilizeDroppedScreenshots } from "./screenshot_drop.ts";

const T = "/var/folders/zw/x/T/TemporaryItems/NSIRD_screencaptureui_mUzogR";

test("a dropped floating-thumbnail path is copied at once and replaced (escaped spaces, bracketed paste)", () => {
  const copied: [string, string][] = [];
  const copy = (from: string, to: string) => { copied.push([from, to]); };
  const raw = `\x1b[200~${T}/Screenshot\\ 2026-10-23\\ at\\ 13.32.15.png \x1b[201~`;
  const out = stabilizeDroppedScreenshots(raw, copy, () => "/tmp/pi-drop-1.png");
  assert.deepEqual(copied, [[`${T}/Screenshot 2026-10-23 at 13.32.15.png`, "/tmp/pi-drop-1.png"]]);
  assert.equal(out, "\x1b[200~/tmp/pi-drop-1.png \x1b[201~");
});

test("quoted path, non-screenshot text and a failing copy pass through unchanged", () => {
  const ok = () => {};
  assert.equal(stabilizeDroppedScreenshots(`'${T}/a b.png'`, ok, () => "/tmp/x.png"), "/tmp/x.png");
  assert.equal(stabilizeDroppedScreenshots("hello /tmp/a.png", ok, () => "/tmp/x.png"), "hello /tmp/a.png");
  const raw = `${T}/gone.png`;
  assert.equal(stabilizeDroppedScreenshots(raw, () => { throw new Error("ENOENT"); }, () => "/tmp/x.png"), raw);
});

import { pickScreenSlot, parsePngInfo, parseDisplays } from "./screenshot_drop.ts";

const DISPLAYS = parseDisplays({ SPDisplaysDataType: [{ spdisplays_ndrvs: [
  { _name: "Color LCD", _spdisplays_pixels: "3024 x 1964", spdisplays_display_type: "spdisplays_built-in-retina-lcd" },
  { _name: "External A", _spdisplays_pixels: "1920 x 1080" },
  { _name: "External B", _spdisplays_pixels: "1920 x 1200" },
] }] });

test("displays map to slots: built-in 1, externals 2 and 3 in name order", () => {
  assert.deepEqual(DISPLAYS.map((d) => d.slot), [1, 2, 3]);
});

test("slot: full-screen size wins; region shots fall back to the profile name", () => {
  assert.equal(pickScreenSlot({ w: 3024, h: 1964 }, DISPLAYS), 1);
  assert.equal(pickScreenSlot({ w: 1920, h: 1080 }, DISPLAYS), 2);
  assert.equal(pickScreenSlot({ w: 1920, h: 1200 }, DISPLAYS), 3);
  assert.equal(pickScreenSlot({ w: 500, h: 300, profile: "External A" }, DISPLAYS), 2);
  assert.equal(pickScreenSlot({ w: 500, h: 300, profile: "External B" }, DISPLAYS), 3);
  assert.equal(pickScreenSlot({ w: 500, h: 300, profile: "Display" }, DISPLAYS), 1);
  assert.equal(pickScreenSlot({ w: 500, h: 300, profile: "sRGB IEC61966-2.1" }, DISPLAYS), undefined);
});

function png(w: number, h: number, profile?: string): Buffer {
  const chunk = (t: string, d: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); return Buffer.concat([l, Buffer.from(t), d, Buffer.alloc(4)]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr)];
  if (profile) {
    const text = Buffer.concat([Buffer.alloc(12), Buffer.from(profile + "\0")]); text.writeUInt32BE(profile.length + 1, 8); text.write("desc", 0, "latin1");
    const icc = Buffer.alloc(144 + text.length); icc.writeUInt32BE(1, 128); icc.write("desc", 132, "latin1"); icc.writeUInt32BE(144, 136); icc.writeUInt32BE(text.length, 140); text.copy(icc, 144);
    parts.push(chunk("iCCP", Buffer.concat([Buffer.from("ICC Profile\0\0"), deflateSync(icc)])));
  }
  parts.push(chunk("IDAT", Buffer.from([1])));
  return Buffer.concat(parts);
}

test("png header parsing reads size and profile name", () => {
  assert.deepEqual(parsePngInfo(png(1130, 224, "Display")), { w: 1130, h: 224, profile: "Display" });
  assert.deepEqual(parsePngInfo(png(10, 20)), { w: 10, h: 20 });
  assert.equal(parsePngInfo(Buffer.from("not a png at all, really not")), undefined);
});

test("the slot suffix lands before the extension; unknown screen keeps the plain name", () => {
  const slotOf = (from: string) => (from.includes("ext") ? 2 : undefined);
  const mk = (n: string) => stabilizeDroppedScreenshots(`'${T}/${n}.png'`, () => {}, () => "/tmp/pi-drop-u.png", slotOf);
  assert.equal(mk("ext"), "/tmp/pi-drop-u_2.png");
  assert.equal(mk("odd"), "/tmp/pi-drop-u.png");
});
