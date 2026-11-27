// SPDX-License-Identifier: LicenseRef-AMPL-1.0
// Display form for file paths: /<first dir under home>/.../<parent>/<file>, clickable (OSC 8) to the full path.
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";

export function shortPath(p: string, home: string = homedir()): string {
	if (!p.startsWith("/")) return p;
	const rel = home && p.startsWith(`${home}/`) ? p.slice(home.length + 1) : p.slice(1);
	const parts = rel.split("/").filter(Boolean);
	if (parts.length <= 3) return `/${parts.join("/")}`;
	return `/${parts[0]}/.../${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

export function linkedPath(p: string, home: string = homedir()): string {
	if (!p.startsWith("/")) return p;
	return `\x1b]8;;${pathToFileURL(p).href}\x1b\\${shortPath(p, home)}\x1b]8;;\x1b\\`;
}
