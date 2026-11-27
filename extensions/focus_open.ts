// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Which extensions the focus file links open in the default TEXT app; html/htm are deliberately absent (they open in the default browser).
const TEXT_EXTENSIONS = new Set(
  "ts tsx js jsx mjs cjs json jsonl md txt py rs go sh zsh css yml yaml toml lua log ini conf sql c h cpp java rb csv xml".split(" "),
);

export function opensAsText(path: string): boolean {
  return TEXT_EXTENSIONS.has(path.split(".").pop()?.toLowerCase() ?? "");
}
