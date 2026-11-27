// SPDX-License-Identifier: LicenseRef-AMPL-1.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { isDomainName, linkDomains, proseFileNames, shieldAt } from "./prose_links.ts";

test("isDomainName: TLD names are domains, file extensions are not", () => {
  assert.ok(isDomainName("evobiosys.org"));
  assert.ok(isDomainName("app.example.org"));
  assert.ok(!isDomainName("fork_origins.txt"));
  assert.ok(!isDomainName("run.sh"));
});

test("linkDomains: bare domain becomes a blue clickable https link; urls and files stay", () => {
  const out = linkDomains("see evobiosys.org now", (d) => `<${d}>`);
  assert.equal(out, "see <evobiosys.org> now");
  assert.equal(linkDomains("fork_origins.txt", (d) => `<${d}>`), "fork_origins.txt");
  assert.equal(linkDomains("a@evobiosys.org", (d) => `<${d}>`), "a@evobiosys.org");
  assert.equal(linkDomains("evobiosys.org.", (d) => `<${d}>`), "<evobiosys.org>.");
});

test("proseFileNames: bare file names with a known extension, not domains", () => {
  assert.deepEqual(proseFileNames("per the kit's fork_origins.txt, then evobiosys.org and notes.md."), ["fork_origins.txt", "notes.md"]);
  assert.deepEqual(proseFileNames("`code.ts` and ```x.py```"), []);
});

// needs the `marked` package: env MARKED_DIR (its install dir); skipped when unset
test("shieldAt: a painted name holding '@' keeps marked's email autolink away from the SGR tail ('67m' leak)", { skip: !process.env.MARKED_DIR }, async () => {
  const { marked } = await import(`${process.env.MARKED_DIR}/lib/marked.esm.js`);
  const paint = (t: string) => `\x1b[1m\x1b[38;2;46;160;67m${t}\x1b[39m\x1b[22m`;
  const linkText = (md: string) => marked.lexer(md)[0].tokens.filter((t: any) => t.type === "link").map((t: any) => t.text);
  assert.deepEqual(linkText(`mailing ${paint("connect@example.org")}`), ["67mconnect@example.org"]);   // the bug
  assert.deepEqual(linkText(`mailing ${paint(shieldAt("connect@example.org"))}`), []);
  assert.equal(shieldAt("a@b.c"), "a\\@b.c");
});
