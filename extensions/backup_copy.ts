// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";

/** Copy `file` into `dir` as <name>.<stamp><ext> before it is rewritten. Skips an empty file or one identical to the newest copy; keeps the newest `keep` copies (older ones go to the Finder Trash, restorable). */
export function backupBeforeWrite(file: string, dir: string, stamp: string, keep = 200): void {
  try {
    if (!existsSync(file) || statSync(file).size === 0) return;
    mkdirSync(dir, { recursive: true });
    const ext = extname(file), base = basename(file, ext);
    const mine = readdirSync(dir).filter(n => n.startsWith(base + ".") && n.endsWith(ext) && !n.includes(".manual") && !n.includes(".corrupt")).sort();
    const newest = mine.at(-1);
    if (newest && readFileSync(join(dir, newest), "utf8") === readFileSync(file, "utf8")) return;
    copyFileSync(file, join(dir, `${base}.${stamp}${ext}`));
    if (mine.length + 1 > keep) copyOverflow(dir, mine, keep);
  } catch { /* a backup problem never blocks the write */ }
}

import { execFileSync } from "node:child_process";
function copyOverflow(dir: string, mine: string[], keep: number): void {
  for (const old of mine.slice(0, mine.length + 1 - keep)) { try { execFileSync("trash", [join(dir, old)]); } catch { /* keep it */ } }   // to the Finder Trash, restorable
}
