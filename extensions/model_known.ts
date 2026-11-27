// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * Incremental scanner: pi session jsonl -> model-known.json (contract E).
 * Sources: `model_change` entries ({provider, modelId}) and assistant messages (message.provider/model).
 * Per-file byte offsets (extra key `offsets`) let grown files be read from where we stopped;
 * a shrunk file forces a full rebuild (counts cannot be subtracted).
 */
import { open, readdir, rename, stat, writeFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface KnownModel { provider: string; id: string; lastUsed: string; count: number }
export interface KnownFile { scannedAt: string; files: Record<string, number>; offsets: Record<string, number>; known: KnownModel[] }
export interface ScanStats { scanned: number; skipped: number; malformed: number; rebuilt: boolean }

export const SESSIONS_DIR = join(homedir(), ".pi", "agent", "sessions");
export const KNOWN_FILE = join(homedir(), ".pi", "agent", "model-known.json");

async function listJsonl(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  const subs: Promise<string[]>[] = [];
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) subs.push(listJsonl(p));
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
  }
  for (const s of await Promise.all(subs)) out.push(...s);
  return out;
}

export async function readKnown(file = KNOWN_FILE): Promise<KnownFile | undefined> {
  try {
    const raw = JSON.parse(await readFile(file, "utf8"));
    if (!raw || !Array.isArray(raw.known) || typeof raw.files !== "object" || !raw.files) return undefined;
    return { scannedAt: String(raw.scannedAt ?? ""), files: raw.files, offsets: raw.offsets && typeof raw.offsets === "object" ? raw.offsets : {}, known: raw.known.filter((k: any) => k && typeof k.provider === "string" && typeof k.id === "string") };
  } catch { return undefined; }
}

function isoOf(v: unknown): string {
  if (typeof v === "string" && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  if (typeof v === "number" && Number.isFinite(v)) return new Date(v).toISOString();
  return "";
}

/** Fold the complete lines of `text` into the map; returns malformed-line count. */
function foldLines(text: string, acc: Map<string, KnownModel>): number {
  let malformed = 0;
  for (const line of text.split("\n")) {
    const isChange = line.includes('"model_change"');
    const isAssistant = line.includes('"role":"assistant"');
    if (!isChange && !isAssistant) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { malformed++; continue; }
    let provider: unknown, id: unknown, ts: unknown, n = 0;
    if (o?.type === "model_change") { provider = o.provider; id = o.modelId; ts = o.timestamp; }
    else if (o?.message?.role === "assistant") { provider = o.message.provider; id = o.message.model; ts = o.timestamp ?? o.message.timestamp; n = 1; }
    else continue;
    if (typeof provider !== "string" || typeof id !== "string" || !provider || !id) continue;
    const k = `${provider}\u0000${id}`, last = isoOf(ts);
    const cur = acc.get(k) ?? { provider, id, lastUsed: "", count: 0 };
    cur.count += n;
    if (last > cur.lastUsed) cur.lastUsed = last;
    acc.set(k, cur);
  }
  return malformed;
}

const CHUNK = 4 * 1024 * 1024;

/** Fold [offset, size) of a file chunk by chunk; only complete lines count (a half-written tail waits for the next scan). */
async function foldFile(path: string, offset: number, size: number, acc: Map<string, KnownModel>, chunk: number): Promise<{ end: number; malformed: number }> {
  const fh = await open(path, "r");
  try {
    let pos = offset, tail: Buffer = Buffer.alloc(0), malformed = 0;
    while (pos < size) {
      const buf = Buffer.alloc(Math.min(chunk, size - pos));
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const data = tail.length ? Buffer.concat([tail, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const cut = data.lastIndexOf(0x0a);
      if (cut < 0) { tail = data; continue; }
      malformed += foldLines(data.subarray(0, cut + 1).toString("utf8"), acc);
      tail = Buffer.from(data.subarray(cut + 1));
    }
    return { end: pos - tail.length, malformed };
  } finally { await fh.close(); }
}

export async function scanKnown(opts: { sessionsDir?: string; outFile?: string; now?: Date; chunkBytes?: number } = {}): Promise<{ file: KnownFile; stats: ScanStats }> {
  const dir = opts.sessionsDir ?? SESSIONS_DIR, out = opts.outFile ?? KNOWN_FILE;
  const files = await listJsonl(dir);
  const stats = await Promise.all(files.map(async (p) => { try { const s = await stat(p); return { p, mtime: s.mtimeMs, size: s.size }; } catch { return undefined; } }));
  const live = stats.filter((s): s is { p: string; mtime: number; size: number } => !!s);

  let prev = await readKnown(out);
  const shrunk = prev ? live.some((s) => s.size < (prev!.offsets[s.p] ?? 0)) : false;
  const rebuilt = shrunk;
  if (!prev || shrunk) prev = { scannedAt: "", files: {}, offsets: {}, known: [] };

  const acc = new Map<string, KnownModel>(prev.known.map((k) => [`${k.provider}\u0000${k.id}`, { provider: k.provider, id: k.id, lastUsed: k.lastUsed ?? "", count: k.count ?? 0 }]));
  const next: KnownFile = { scannedAt: (opts.now ?? new Date()).toISOString(), files: { ...prev.files }, offsets: { ...prev.offsets }, known: [] };
  const st: ScanStats = { scanned: 0, skipped: 0, malformed: 0, rebuilt };

  const todo = live.filter((s) => (prev!.files[s.p] !== s.mtime) || (prev!.offsets[s.p] === undefined));
  st.skipped = live.length - todo.length;
  for (const s of todo) {
    try {
      const { end, malformed } = await foldFile(s.p, prev.offsets[s.p] ?? 0, s.size, acc, opts.chunkBytes ?? CHUNK);
      st.malformed += malformed;
      next.files[s.p] = s.mtime;
      next.offsets[s.p] = end;
      st.scanned++;
    } catch { /* unreadable file: leave it for the next scan */ }
  }
  next.known = [...acc.values()].sort((a, b) => b.lastUsed.localeCompare(a.lastUsed) || a.id.localeCompare(b.id));

  if (st.scanned || !(await readKnown(out))) {
    await mkdir(dirname(out), { recursive: true });
    const tmp = `${out}.tmp.${process.pid}`;
    await writeFile(tmp, JSON.stringify(next), { mode: 0o600 });
    await rename(tmp, out);
  }
  return { file: next, stats: st };
}
