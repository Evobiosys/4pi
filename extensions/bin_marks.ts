// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// `[\]` = "bin this row": a hand-typed mark that moves the row (and its indented notes) to the trash on the next prompt.
const BIN = /^- \[\s*\\\s*\]\s?(.*)$/;
const STAMPED = /@\d{4}-\d\d-\d\d(?: \d\d:\d\d(?::\d\d)?)?\s*$/;

export function takeBinRows(lines: string[], now: string): { kept: string[]; trash: string[] } {
  const kept: string[] = [], trash: string[] = [];
  let binning = false;
  for (const l of lines) {
    const m = BIN.exec(l.trim());
    if (m) { const t = m[1].trim(); trash.push(`- [x] ${STAMPED.test(t) ? t : `${t} @${now}`}`); binning = true; }
    else if (binning && /^\s+\S/.test(l)) trash.push(l.replace(/\s+$/, ""));
    else { binning = false; kept.push(l); }
  }
  return { kept, trash };
}
