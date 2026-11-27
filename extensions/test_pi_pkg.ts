// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Test helper: locate the installed pi package (env PI_PKG_DIR, else `npm root -g`).
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const PI_PKG_DIR = process.env.PI_PKG_DIR
  ?? execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim() + "/@earendil-works/pi-coding-agent";
/** parentURL for module resolve hooks that map @earendil-works/* to pi's node_modules. */
export const PI_PARENT_URL = pathToFileURL(`${PI_PKG_DIR}/dist/index.js`).href;
export const PI_TUI_URL = pathToFileURL(`${PI_PKG_DIR}/node_modules/@earendil-works/pi-tui/dist/index.js`).href;
