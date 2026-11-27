// SPDX-License-Identifier: LicenseRef-AMPL-1.0
/**
 * /focus — global condensed views (like Claude Code's /focus), shared by ALL pi sessions.
 *
 *   light  thinking hidden (label centered); every tool call (built-in and MCP) is one block of up to two
 *          rows (long text keeps its start and its ending). Click a block, or press ctrl+o for all, to
 *          expand it: edits as pi's own diff (line numbers, context, word-level highlights), written files,
 *          read files, command output. A file-changing call shows "+added -removed" line counts beside the file name.
 *          View only, no file is touched. File and folder names are dark green and numbered (¹, ²): the same
 *          file carries the same number in tool headers and in the assistant's text. The first mention of a
 *          file (in document order, text or header) is italic. Left-click on any mention opens the file in its
 *          default app; right-click jumps to the first mention and highlights it. Clicking anywhere else
 *          on a header expands it.
 *   ultra  as light, but each run's tool calls fold into ONE line under its first line (the initial
 *          confirmation), above the final report. Click that line: 1st press shows the light view of the
 *          run (tool blocks and narration), 2nd press expands every block, 3rd folds it again. Question
 *          calls stay visible as purple lines. Your prompts, the first line and the final report always show.
 *
 * Commands: /focus [light|ultra|off] (no argument toggles off and back), /ultrafocus. The view lives in
 * focus-state.json and applies through /reload. Thinking stays hidden through pi's own hideThinkingBlock setting.
 */

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { type ExtensionAPI, type ExtensionContext, renderDiff, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, getOsc8LinkAtColumn, Text, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { opensAsText } from "./focus_open.ts";
import { isDomainName, linkDomains, proseFileNames, shieldAt } from "./prose_links.ts";

const SUMMARY_KEYS = ["command", "path", "file_path", "pattern", "url", "query", "task", "name"];
const COLLAPSED_ROWS = 2;
const EXPANDED_HEADER_ROWS = 12;
const MAX_DETAIL_LINES = 200;
const GUTTER = 2;
const THINKING_LABEL = "Thinking...";
const OUTPUT_PAD = 1;

type Level = "light" | "ultra";
type Mode = "off" | Level;
const STATE = join(homedir(), ".pi", "agent", "focus-state.json");
interface FocusState {
  mode: Mode;
  /** The level /focus returns to after "off". */
  last: Level;
}
const isLevel = (value: unknown): value is Level => value === "light" || value === "ultra";

/** The shared view, kept in one file so every pi session follows it (a /reload applies a change). Default: light. */
function readState(): FocusState {
  try {
    const raw = JSON.parse(readFileSync(STATE, "utf8")) as { mode?: unknown; last?: unknown };
    const last = isLevel(raw.last) ? raw.last : "light";
    return { mode: raw.mode === "off" || isLevel(raw.mode) ? raw.mode : "light", last };
  } catch {
    return { mode: "light", last: "light" };
  }
}
const LEVEL: Mode = readState().mode;

/** One-line text of a tool call: tool name plus its first string argument, newlines shown as ↵. */
function summarize(toolName: string, args: unknown): string {
  const record = (args ?? {}) as Record<string, unknown>;
  const key = SUMMARY_KEYS.find((k) => typeof record[k] === "string") ?? Object.keys(record).find((k) => typeof record[k] === "string");
  const raw = key ? String(record[key]).trim().replace(/\s*\n\s*/g, " ↵ ") : "";
  return raw ? `${toolName} ${raw}` : toolName;
}

// Dark green for file names (24-bit); pi's theme has no dark-green token, and violet is taken by inline code.
const FILE_ON = "\x1b[1m\x1b[38;2;46;160;67m";
const FILE_OFF = "\x1b[39m\x1b[22m";
const paintFile = (text: string): string => FILE_ON + text + FILE_OFF;
// Light green for folders.
const FOLDER_ON = "\x1b[1m\x1b[38;2;134;239;172m";
const paintFolder = (text: string): string => FOLDER_ON + text + FILE_OFF;

const SCHEME = "pi-focus:";
type LinkAction = "open";
const link = (url: string, text: string): string => `\x1b]8;;${url}\x07${text}\x1b]8;;\x07`;

const SUPERSCRIPT = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const toSuperscript = (n: number): string => String(n).replace(/\d/g, (digit) => SUPERSCRIPT[Number(digit)]);
const fromSuperscript = (marks: string): number => Number([...marks].map((mark) => SUPERSCRIPT.indexOf(mark)).join(""));
const MARKER = new RegExp(`([${SUPERSCRIPT}]+)$`);
const unescapeShell = (text: string): string => text.replace(/\\(.)/g, "$1");

// A token is a quoted path containing a space and a slash ("/tmp/My Shot 1.png"), or a run of characters where "\ " (escaped space) belongs to the token.
const TOKEN = new RegExp(
  `(["'])((?=[^"'\\n]* )(?=[^"'\\n]*/)[^"'\\n]*?(?:\\.[A-Za-z][A-Za-z0-9]{0,9}|/)[${SUPERSCRIPT}]*)\\1|((?:\\\\[\\s\\S]|[^\\s"'\`;|&<>(){}=,…↵\\\\])+)`,
  "g",
);
const BARE_FILE = /^[\p{L}\p{N}_][^/\\"\x27`\n]*[\p{L}\p{N}_]\.[A-Za-z][A-Za-z0-9]{0,9}$/u;

/** Where the last path component (the part to highlight) starts within `core`, if `core` names a file or folder. */
function fileNameStart(core: string): number | undefined {
  if (core.startsWith("-") || core.includes("$") || core.includes("*") || core.includes("://")) return undefined;
  const slash = core.lastIndexOf("/");
  const name = unescapeShell(core.slice(slash + 1));
  if (!/[A-Za-z]/.test(name) || name === "." || name === "..") return undefined;
  if (slash < 0 && !BARE_FILE.test(name)) return undefined;
  return slash + 1;
}

/** A file or folder named in a tool-call line: where its name sits, its path, and its superscript marker if already inserted. */
interface FileToken {
  /** Path with shell escapes removed. */
  path: string;
  /** Written with a trailing slash, so certainly a folder. */
  slashed: boolean;
  nameStart: number;
  nameEnd: number;
  /** End of the name plus its superscript marker, when present. */
  markerEnd: number;
  marker?: number;
}

function fileTokens(text: string, from: number): FileToken[] {
  const tokens: FileToken[] = [];
  for (const match of text.matchAll(TOKEN)) {
    if (match.index === undefined || match.index < from) continue;
    const quoted = match[2] !== undefined;
    const raw = quoted ? match[2] : match[3];
    const base = match.index + (quoted ? 1 : 0);
    const bare = raw.replace(/\/+$/, "");
    const marked = MARKER.exec(bare);
    const core = marked ? bare.slice(0, marked.index) : bare;
    const start = fileNameStart(core);
    if (start === undefined) continue;
    tokens.push({
      path: unescapeShell(core),
      slashed: raw.endsWith("/"),
      nameStart: base + start,
      nameEnd: base + core.length,
      markerEnd: base + bare.length,
      marker: marked ? fromSuperscript(marked[1]) : undefined,
    });
  }
  return tokens;
}

interface FileEntry {
  n: number;
  key: string;
  paths: string[];
  folder: boolean;
  /** Where the file is first mentioned: a tool call's id or an assistant text (trimmed), in document order. */
  first?: { call?: string; text?: string };
}

/** Session-wide numbering of files: the same name gets the same superscript number in tool headers and in the text. */
class FileRegistry {
  private readonly byKey = new Map<string, FileEntry>();
  private readonly byNumber = new Map<number, FileEntry>();
  /** Bumped whenever a new file is registered, so callers can tell when to redraw. */
  version = 0;
  /** The file whose first mention is flashed after a jump. */
  highlighted?: number;

  reset(): void {
    this.byKey.clear();
    this.byNumber.clear();
    this.version = 0;
    this.highlighted = undefined;
  }

  entry(key: string): FileEntry | undefined {
    return this.byKey.get(key);
  }

  clearFirsts(): void {
    for (const entry of this.byKey.values()) entry.first = undefined;
  }

  id(key: string, path: string, folder = false): number {
    let entry = this.byKey.get(key);
    if (!entry) {
      entry = { n: this.byKey.size + 1, key, paths: [], folder };
      this.byKey.set(key, entry);
      this.byNumber.set(entry.n, entry);
      this.version++;
    }
    if (!entry.paths.includes(path)) entry.paths.push(path);
    return entry.n;
  }

  known(key: string): number | undefined {
    return this.byKey.get(key)?.n;
  }

  get(n: number): FileEntry | undefined {
    return this.byNumber.get(n);
  }

  /** Every folder path the session touched, newest registration first. */
  folderPaths(): string[] {
    return [...this.byKey.values()].filter((entry) => entry.folder).flatMap((entry) => [...entry.paths].reverse()).reverse();
  }

  /** Names that look like files (have an extension); folder names are too common as words to match in prose. */
  fileKeys(): string[] {
    return [...this.byKey.keys()].filter((key) => BARE_FILE.test(key) && !isDomainName(key));
  }
}

const files = new FileRegistry();

function resolvePath(path: string, cwd: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return isAbsolute(path) ? path : resolve(cwd, path);
}

/** A folder if it exists as one; otherwise judged by a trailing slash or a missing extension (e.g. after a `cd` we cannot follow). */
function isFolder(token: FileToken, resolved: string): boolean {
  try {
    return statSync(resolved).isDirectory();
  } catch {
    return token.slashed || !/\.[A-Za-z0-9]+$/.test(basename(token.path));
  }
}

/** Registers every file named in `raw` and returns it with a superscript marker (¹ ² ³) after each name (trailing slashes stay behind the marker). */
function markFiles(raw: string, from: number, cwd: string): string {
  let out = "";
  let at = 0;
  for (const token of fileTokens(raw, from)) {
    if (token.marker !== undefined) continue;
    const resolved = resolvePath(token.path, cwd);
    const n = files.id(basename(token.path), resolved, isFolder(token, resolved));
    out += `${raw.slice(at, token.nameEnd)}${toSuperscript(n)}`;
    at = token.nameEnd;
  }
  return out + raw.slice(at);
}

/** Click targets only exist once the TUI's link handler is installed (fullscreen mode); until then names are coloured but inert. */
let linksActive = (): boolean => false;

/** File number of a `pi-focus:open/<n>` link, or undefined for any other URL. */
function linkTarget(url: string): number | undefined {
  const match = /^pi-focus:open\/(\d+)$/.exec(url);
  return match ? Number(match[1]) : undefined;
}

const actionUrl = (action: LinkAction, n: number): string => `${SCHEME}${action}/${n}`;

interface NameStyle {
  action: LinkAction;
  n: number | undefined;
  /** The first mention of a file: italic. */
  italic?: boolean;
  /** Reverse video, flashed on the first mention after a jump. */
  highlight?: boolean;
}

function paintName(text: string, { action, n, italic, highlight }: NameStyle): string {
  let painted = n !== undefined && files.get(n)?.folder ? paintFolder(text) : paintFile(text);
  if (italic) painted = `\x1b[3m${painted}\x1b[23m`;
  if (highlight) painted = `\x1b[7m${painted}\x1b[27m`;
  return n !== undefined && linksActive() ? link(actionUrl(action, n), painted) : painted;
}

/**
 * Spans for every file/folder name in a header (`text` as shown, `fullText` before any middle cut), from column `from` on.
 * The first mention of a file is the anchor (italic) when it lies in this call and is still visible; every mention opens the file, right-click jumps to the anchor.
 */
function headerSpans(text: string, fullText: string, cut: [number, number] | undefined, from: number, callId: string): Span[] {
  const firstStart = new Map<string, number>();
  for (const token of fileTokens(fullText, from)) {
    const key = basename(token.path);
    if (!firstStart.has(key)) firstStart.set(key, token.nameStart);
  }
  const seen = new Set<string>();
  return fileTokens(text, from).map((token) => {
    const key = basename(token.path);
    const n = token.marker;
    const firstShown = !seen.has(key);
    seen.add(key);
    const start = firstStart.get(key) ?? -1;
    const visible = !cut || start < cut[0] || start >= cut[1];
    const anchor = firstShown && visible && n !== undefined && files.get(n)?.first?.call === callId;
    return {
      start: token.nameStart,
      end: token.markerEnd,
      paint: (piece: string) => paintName(piece, { action: "open", n, italic: anchor, highlight: anchor && files.highlighted === n }),
    };
  });
}

/** Regex source matching an optional directory prefix and one of the registered file names, not part of a longer name. */
function mentionSource(keys: string[]): string {
  const names = [...keys].sort((a, b) => b.length - a.length).map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return `(?<![\\w.@+-])((?:~?/|\\./)?(?:[\\w.@+-]+/)*)(${names.join("|")})(?![\\w-]|\\.\\w)`;
}

/** Text segments that must stay as written: fenced code, inline code (checked separately), and whole markdown links (a link cannot nest another). */
const PROTECTED =
  /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$))|(`[^`\n]+`)|(\[[^\]\n]*\]\([^)\n]*\))|<(https?:\/\/[^>\s]+)>|(https?:\/\/[^\s<>"'`]+)/g;
const MARKDOWN_LINK = /^\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)[^)]*\)$/;
const URL_ONLY = /^https?:\/\/\S+$/;

/** Backslash-escapes ASCII punctuation so pi's markdown autolinker cannot swallow the link; marked drops the backslashes again. */
const escapeMarkdown = (text: string): string => text.replace(/[!-/:-@[-`{-~]/g, "\\$&");

const URL_ON = "\x1b[4m\x1b[38;2;105;173;208m";
const URL_OFF = "\x1b[39m\x1b[24m";

/** Pi colours URLs but does not make them clickable; an OSC 8 link lets pi's TUI open them in the default browser. */
function linkUrl(url: string): string {
  const trimmed = url.replace(/[.,;:!?]+$/, "");
  const safe = escapeMarkdown(trimmed);
  return `\x1b]8;;${safe}\x07${URL_ON}${safe}${URL_OFF}\x1b]8;;\x07${url.slice(trimmed.length)}`;
}

/** A bare domain in prose (`evobiosys.org`) is a web host, not a file: blue like a URL, clickable as https. */
function linkDomain(domain: string): string {
  // The target must be escaped: unescaped, marked autolinks "https://domain" inside the OSC payload and splits the sequence (the "38;2;105;173;208m" leak). The visible domain has no scheme, so it stays plain.
  return `\x1b]8;;${escapeMarkdown(`https://${domain}`)}\x07${URL_ON}${domain}${URL_OFF}\x1b]8;;\x07`;
}

/** Makes URLs in `markdown` clickable and passes every mention of one of `keys` (file names) through `style`, in document order. */
function transformMarkdown(markdown: string, keys: string[], style: (name: string) => string): string {
  const source = keys.length ? mentionSource(keys) : undefined;
  const styled = (text: string): string => (source ? text.replace(new RegExp(source, "g"), (_m, dir: string, name: string) => dir + style(name)) : text);
  const plain = (text: string): string => linkDomains(styled(text), linkDomain);
  const wholeCode = source ? new RegExp(`^${source}$`) : undefined;

  const protectedSegment = (match: RegExpMatchArray): string => {
    const [whole, , inline, mdLink, angle, bare] = match;
    if (angle || bare) return linkUrl(angle ?? bare);
    if (mdLink) {
      const parts = MARKDOWN_LINK.exec(mdLink);
      if (!parts) return mdLink;
      const safe = escapeMarkdown(parts[2]);
      return `\x1b]8;;${safe}\x07${URL_ON}${parts[1]}${URL_OFF}\x1b]8;;\x07 \x1b[38;2;157;165;169m(${safe})\x1b[39m`;
    }
    const code = inline?.slice(1, -1).trim();
    if (code && URL_ONLY.test(code)) return linkUrl(code);
    const file = code && wholeCode ? wholeCode.exec(code) : null;
    return file ? file[1] + style(file[2]) : whole;
  };

  let out = "";
  let at = 0;
  for (const match of markdown.matchAll(PROTECTED)) {
    const index = match.index ?? 0;
    out += plain(markdown.slice(at, index)) + protectedSegment(match);
    at = index + match[0].length;
  }
  return out + plain(markdown.slice(at));
}

/**
 * Assistant markdown with clickable URLs and, unless the mode is off, numbered green file names.
 * In light mode the first mention of a file is the anchor (italic) when it is this text. Every mention opens the file on left-click;
 * right-click jumps to the anchor. In ultra mode no anchor exists on screen.
 */
function linkMarkdown(markdown: string, mode: Mode): string {
  const keys = mode === "off" ? [] : files.fileKeys();
  const text = markdown.trim();
  const seen = new Set<string>();
  const style = (name: string): string => {
    const n = files.known(name);
    if (n === undefined) return name;
    if (mode !== "light") return paintName(shieldAt(name), { action: "open", n });
    const firstHere = !seen.has(name);
    seen.add(name);
    const anchor = firstHere && files.get(n)?.first?.text === text;
    return paintName(`${shieldAt(name)}${toSuperscript(n)}`, { action: "open", n, italic: anchor, highlight: anchor && files.highlighted === n });
  };
  return transformMarkdown(markdown, keys, style);
}

/** File names mentioned in `text`, in order of appearance. */
function mentionedNames(text: string, keys: string[]): string[] {
  const names: string[] = [];
  transformMarkdown(text, keys, (name) => {
    names.push(name);
    return name;
  });
  return names;
}

type Unit = { kind: "text"; text: string } | { kind: "call"; id: string; name: string; args: unknown };

/** Everything the assistant wrote, in document order, so each file's first mention can be found. */
class MentionIndex {
  private units: Unit[] = [];
  private done = 0;
  private doneVersion = -1;

  reset(): void {
    this.units = [];
    this.done = 0;
    this.doneVersion = -1;
  }

  add(unit: Unit): void {
    this.units.push(unit);
  }

  /** Assigns each file its first mention; redoes everything when new files appeared. Returns true when something may have changed. */
  update(): boolean {
    const full = files.version !== this.doneVersion;
    if (full) {
      files.clearFirsts();
      this.done = 0;
    }
    const keys = files.fileKeys();
    let changed = full;
    for (const unit of this.units.slice(this.done)) {
      if (unit.kind === "call") {
        for (const token of fileTokens(summarize(unit.name, unit.args), unit.name.length)) {
          const entry = files.entry(basename(token.path));
          if (entry && !entry.first) {
            entry.first = { call: unit.id };
            changed = true;
          }
        }
      } else {
        for (const name of mentionedNames(unit.text, keys)) {
          const entry = files.entry(name);
          if (entry && !entry.first) {
            entry.first = { text: unit.text };
            changed = true;
          }
        }
      }
    }
    this.done = this.units.length;
    this.doneVersion = files.version;
    return changed;
  }
}

const mentions = new MentionIndex();

/** Keeps `text` within `rows` rows of `width` columns by cutting the middle, so the ending stays visible; `cut` is the removed range. */
function fitMiddle(text: string, width: number, rows: number): { text: string; cut?: [number, number] } {
  const capacity = width * rows;
  if (text.length <= capacity) return { text };
  const tail = Math.floor(width * Math.max(1, rows - 1) * 0.6);
  const head = capacity - tail - 1;
  return { text: `${text.slice(0, head)}…${text.slice(text.length - tail)}`, cut: [head, text.length - tail] };
}

function chunk(text: string, width: number): string[] {
  const rows: string[] = [];
  for (let at = 0; at < text.length; at += width) rows.push(text.slice(at, at + width));
  return rows.length ? rows : [""];
}

interface LineStats {
  added: number;
  removed: number;
}

const lineCount = (text: string): number => (text === "" ? 0 : text.replace(/\n$/, "").split("\n").length);

/** Exact counts from the edit tool's own unified diff (`details.diff`: "+12 text", "-12 text", " 12 text"). */
function diffStats(diff: string): LineStats {
  const stats: LineStats = { added: 0, removed: 0 };
  for (const line of diff.split("\n")) {
    if (line.startsWith("+")) stats.added++;
    else if (line.startsWith("-")) stats.removed++;
  }
  return stats;
}

/** Counts known before the result arrives (and for tools without a diff): edit texts and written content. */
function estimateStats(args: unknown): LineStats | undefined {
  const record = (args ?? {}) as Record<string, unknown>;
  const edits = asEdits(record);
  if (edits.length) {
    const stats: LineStats = { added: 0, removed: 0 };
    for (const edit of edits) {
      if (typeof edit.oldText === "string") stats.removed += lineCount(edit.oldText);
      if (typeof edit.newText === "string") stats.added += lineCount(edit.newText);
    }
    return stats;
  }
  return typeof record.content === "string" ? { added: lineCount(record.content), removed: 0 } : undefined;
}

/** Per-row renderer state shared by renderCall and renderResult: exact stats once the result is in (null if the call failed), and the live header. */
interface RowState {
  stats?: LineStats | null;
  header?: CallHeader;
}

interface Span {
  start: number;
  end: number;
  paint: (text: string) => string;
}

/** Paints the part of `row` (which starts at column `offset` of the whole text) covered by each span; the rest uses `base`. */
function paintRow(row: string, offset: number, spans: Span[], base: (text: string) => string): string {
  let out = "";
  let at = 0;
  for (const span of spans) {
    const from = Math.max(span.start - offset, at);
    const to = Math.min(span.end - offset, row.length);
    if (to <= from) continue;
    if (from > at) out += base(row.slice(at, from));
    out += span.paint(row.slice(from, to));
    at = to;
  }
  return at < row.length ? out + base(row.slice(at)) : out;
}

/** The collapsed/expanded call header: a marker, then the call text wrapped over up to N rows; file and folder names are dark green links. */
class CallHeader implements Component {
  constructor(
    private readonly toolName: string,
    private readonly args: unknown,
    private expanded: boolean,
    private readonly theme: Theme,
    private readonly cwd: string,
    private readonly callId: string,
    private stats?: LineStats,
  ) {}

  setExpanded(expanded: boolean): void {
    this.expanded = expanded;
  }

  /** Updates the counts in place; renderResult runs inside the row's own update, so no invalidate is needed (nor safe). */
  setStats(stats: LineStats | undefined): void {
    this.stats = stats;
  }

  render(width: number): string[] {
    const { theme, toolName, stats } = this;
    const inner = Math.max(8, width - 2 - GUTTER);
    const summary = markFiles(summarize(toolName, this.args), toolName.length, this.cwd);
    const plus = stats?.added ? `+${stats.added}` : "";
    const minus = stats?.removed ? `-${stats.removed}` : "";
    const suffix = [plus, minus].filter(Boolean).join(" ");
    const fullText = suffix ? `${summary}  ${suffix}` : summary;
    const { text, cut } = fitMiddle(fullText, inner, this.expanded ? EXPANDED_HEADER_ROWS : COLLAPSED_ROWS);
    const marker = this.expanded ? "▾ " : "▸ ";

    const spans: Span[] = [{ start: 0, end: toolName.length, paint: (t) => theme.fg("muted", theme.bold(t)) }];
    spans.push(...headerSpans(text, fullText, cut, toolName.length, this.callId));
    if (suffix && text.endsWith(suffix)) {
      const at = text.length - suffix.length;
      if (plus) spans.push({ start: at, end: at + plus.length, paint: (t) => theme.fg("toolDiffAdded", t) });
      if (minus) spans.push({ start: text.length - minus.length, end: text.length, paint: (t) => theme.fg("toolDiffRemoved", t) });
    }

    const isQ = toolName === "question";
    const purple = (t: string) => `\x1b[1;38;5;135m${t}\x1b[0m`;   // question rows: purple, spottable
    const rows = chunk(text, inner).map((row, i) => {
      const body = isQ ? purple(row) : paintRow(row, i * inner, spans, (t) => theme.fg("muted", t));
      return ` ${i === 0 ? (isQ ? purple(marker) : theme.fg("accent", marker)) : "  "}${body}`;
    });
    if (isQ && rows.length) {   // rule from the end of the last row to the right edge
      const last = rows.length - 1;
      const vis = rows[last].replace(/\x1b\[[0-9;]*m/g, "").length;
      if (width - vis > 2) rows[last] += " " + purple("─".repeat(width - vis - 1));
    }
    return rows;
  }

  invalidate(): void {}
}

interface DetailLine {
  text: string;
  kind: "add" | "del" | "meta" | "out" | "err";
}

interface EditLike {
  oldText?: unknown;
  newText?: unknown;
}

function asEdits(args: Record<string, unknown>): EditLike[] {
  if (Array.isArray(args.edits)) return args.edits as EditLike[];
  return typeof args.oldText === "string" || typeof args.newText === "string" ? [args as EditLike] : [];
}

function resultText(result: { content?: Array<{ type?: string; text?: string }> }): string {
  return (result.content ?? [])
    .filter((c) => c.type === "text" && c.text)
    .map((c) => c.text as string)
    .join("\n")
    .trimEnd();
}

/** What an expanded call shows: edit diffs (from the call arguments), written content, then the tool's output. */
function detailLines(args: unknown, output: string): DetailLine[] {
  const record = (args ?? {}) as Record<string, unknown>;
  const lines: DetailLine[] = [];
  const edits = asEdits(record);
  edits.forEach((edit, i) => {
    if (edits.length > 1) lines.push({ text: `@@ edit ${i + 1}/${edits.length}`, kind: "meta" });
    if (typeof edit.oldText === "string") for (const l of edit.oldText.split("\n")) lines.push({ text: `- ${l}`, kind: "del" });
    if (typeof edit.newText === "string") for (const l of edit.newText.split("\n")) lines.push({ text: `+ ${l}`, kind: "add" });
  });
  if (!edits.length && typeof record.content === "string") {
    for (const l of record.content.replace(/\n$/, "").split("\n")) lines.push({ text: `+ ${l}`, kind: "add" });
  }
  if (output) {
    if (lines.length) lines.push({ text: "", kind: "meta" });
    for (const l of output.split("\n")) lines.push({ text: l, kind: "out" });
  }
  return lines;
}

class CallDetails implements Component {
  constructor(
    private readonly lines: DetailLine[],
    private readonly theme: Theme,
  ) {}

  render(width: number): string[] {
    const inner = Math.max(8, width - 2 - GUTTER);
    const shown = this.lines.slice(0, MAX_DETAIL_LINES);
    const out = [""];
    for (const { text, kind } of shown) {
      const color =
        kind === "add" ? "toolDiffAdded" : kind === "del" ? "toolDiffRemoved" : kind === "meta" ? "muted" : kind === "err" ? "error" : "toolOutput";
      for (const row of wrapTextWithAnsi(text, inner)) out.push(` ${" ".repeat(GUTTER)}${this.theme.fg(color, row)}`);
    }
    if (this.lines.length > shown.length) out.push(` ${" ".repeat(GUTTER)}${this.theme.fg("muted", `… ${this.lines.length - shown.length} more lines`)}`);
    return out;
  }

  invalidate(): void {}
}

/** The edit tool's own diff, drawn by pi's renderDiff (line numbers, context, word-level highlights), wrapped to the view. */
class DiffDetails implements Component {
  constructor(
    private readonly diff: string,
    private readonly limit: number,
    private readonly theme: Theme,
  ) {}

  render(width: number): string[] {
    const inner = Math.max(8, width - 2 - GUTTER);
    const rows = renderDiff(this.diff)
      .split("\n")
      .map((line) => this.signColumn(line))
      .flatMap((line) => wrapTextWithAnsi(line, inner));
    const shown = rows.slice(0, this.limit);
    const pad = " ".repeat(1 + GUTTER);
    const out = ["", ...shown.map((row) => pad + row)];
    if (rows.length > shown.length) out.push(pad + this.theme.fg("muted", `… ${rows.length - shown.length} more lines`));
    return out;
  }

  /** Pulls the +/- off the line number ("-1 const" reads as minus one) into its own bold column: "+ 1 const". */
  private signColumn(line: string): string {
    return line.replace(/^((?:\x1b\[[0-9;]*m)*)([+\- ])/, (_m, sgr: string, sign: string) => {
      const mark = sign === "+" ? this.theme.fg("toolDiffAdded", this.theme.bold("+")) : sign === "-" ? this.theme.fg("toolDiffRemoved", this.theme.bold("-")) : " ";
      return `${mark}${sgr} `;
    });
  }

  invalidate(): void {}
}

// ---- ultra: one fold line per run -------------------------------------------------------------------------------

/** Run = everything after one user prompt. Fold level per run: 0 one line, 1 light view, 2 every block expanded. */
let currentRun = 0;
const callRun = new Map<string, number>();
const runCalls = new Map<number, string[]>();
const foldLevels = new Map<number, number>();
const foldLevel = (run: number): number => foldLevels.get(run) ?? 0;
const runOf = (callId: string): number => callRun.get(callId) ?? currentRun;

function resetRuns(): void {
  currentRun = 0;
  callRun.clear();
  runCalls.clear();
  foldLevels.clear();
}

/** Registers a tool call under its run, in document order; questions are not folded, so they do not count. */
function noteCall(callId: string, toolName: string): void {
  if (!callId || callRun.has(callId)) return;
  callRun.set(callId, currentRun);
  if (toolName === "question") return;
  const ids = runCalls.get(currentRun) ?? [];
  ids.push(callId);
  runCalls.set(currentRun, ids);
}

const FOLD_URL = /^pi-focus:fold\/(\d+)$/;

function cycleFold(run: number): void {
  foldLevels.set(run, (foldLevel(run) + 1) % 3);
}

function foldLine(run: number, count: number, level: number, theme: Theme): string {
  const calls = `${count} tool call${count === 1 ? "" : "s"}`;
  const text =
    level === 0 ? `▸ ${calls}` : level === 1 ? `▾ ${calls}, click to expand all` : `▾ ${calls} expanded, click to fold`;
  const styled = theme.fg("muted", `\x1b[4m${text}\x1b[24m`);
  return ` ${linksActive() ? link(`${SCHEME}fold/${run}`, styled) : styled}`;
}

/** Ultra's tool call: question lines always, the fold line on a run's first call, light blocks once the run is unfolded. */
class UltraCall implements Component {
  constructor(
    private readonly header: CallHeader,
    private readonly toolName: string,
    private readonly callId: string,
    private readonly rowExpanded: boolean,
    private readonly theme: Theme,
  ) {}

  render(width: number): string[] {
    noteCall(this.callId, this.toolName);
    const run = runOf(this.callId);
    const level = foldLevel(run);
    const ids = runCalls.get(run) ?? [];
    const out: string[] = [];
    if (this.toolName !== "question" && ids[0] === this.callId) out.push(foldLine(run, ids.length, level, this.theme));
    if (this.toolName === "question" || level >= 1) {
      this.header.setExpanded(level === 2 || this.rowExpanded);
      out.push(...this.header.render(width));
    }
    return out;
  }

  invalidate(): void {}
}

/** Ultra's result: the details of a block, shown only when its run is unfolded and the block (or the whole run) is expanded. */
class UltraResult implements Component {
  constructor(
    private readonly inner: Component,
    private readonly toolName: string,
    private readonly callId: string,
    private readonly rowExpanded: boolean,
  ) {}

  render(width: number): string[] {
    const level = foldLevel(runOf(this.callId));
    if (this.toolName !== "question" && level === 0) return [];
    return level === 2 || this.rowExpanded ? this.inner.render(width) as string[] : [];  // pi-tui types render() readonly; callers never mutate
  }

  invalidate(): void {}
}

/** Hidden-thinking label: centered in light mode so it differs from the left-aligned "Working", empty in ultra. */
function thinkingLabel(mode: Mode): string {
  if (mode === "ultra") return "";
  const columns = process.stdout.columns ?? 80;
  const lead = Math.max(0, Math.floor((columns - 2 * OUTPUT_PAD - THINKING_LABEL.length) / 2));
  return " ".repeat(lead) + THINKING_LABEL;
}

interface ScrollLike {
  scrollTo(scrollTop: number, options?: { disableFollow?: boolean }): void;
  getContentWidth?(width: number): number;
}

/** The parts of pi's fullscreen TUI used here; `openUrl` and `getPrimaryScrollView` are not public API (pi 1.2.0). */
interface TuiLike {
  terminal?: { columns: number; rows?: number };
  getPrimaryScrollView?: () => ScrollLike;
  openUrl?: (url: string) => void;
  handleMouseEvent?: (raw: RawMouse) => void;
  previousScreen?: string[];
  invalidate(): void;
  requestRender(): void;
}

const ORIGINAL_OPEN = Symbol.for("focus.originalOpenUrl");
const ORIGINAL_MOUSE = Symbol.for("focus.originalHandleMouseEvent");
interface RawMouse {
  button: number;
  x: number;
  y: number;
  release: boolean;
}
interface ComponentLike {
  child?: ComponentLike;
  render(width: number): string[];
}

const FLASH_MS = 2000;

/**
 * Where a file really is: the path as written (newest first); else the file's name inside any folder the session
 * used (a text mention like "`x.html` in the docs folder" resolves against the wrong cwd); else Spotlight.
 */
function locate(entry: FileEntry): string | undefined {
  const written = [...entry.paths].reverse().find((candidate) => existsSync(candidate));
  if (written) return written;
  const found = [...entry.paths].reverse().map((candidate) => join(candidate, entry.key)).find((candidate) => existsSync(candidate));
  if (found) return found;
  for (const folder of files.folderPaths()) {
    const candidate = join(folder, entry.key);
    if (existsSync(candidate)) return candidate;
  }
  try {
    const hits = execFileSync("mdfind", ["-name", entry.key], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .filter((hit) => hit && basename(hit) === entry.key && existsSync(hit));
    return hits.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  } catch {
    return undefined;
  }
}

class FocusLinks {
  private tui: TuiLike | undefined;
  private flashTimer: ReturnType<typeof setTimeout> | undefined;
  private notify: (message: string) => void = () => undefined;

  /** Captures pi's TUI through a zero-height widget and routes `pi-focus:` link clicks to us; other URLs keep pi's own handler. */
  install(ctx: ExtensionContext): void {
    this.notify = (message) => ctx.ui.notify(message, "warning");
    ctx.ui.setWidget(
      "focus-links",
      (tui) => {
        this.tui = tui as unknown as TuiLike;
        return { render: () => [], invalidate: () => undefined };
      },
      { placement: "belowEditor" },
    );
    const tui = this.tui as (TuiLike & Record<symbol, unknown>) | undefined;
    if (!tui || typeof tui.openUrl !== "function" || typeof tui.getPrimaryScrollView !== "function") return;
    const original = (tui[ORIGINAL_OPEN] as (url: string) => void) ?? tui.openUrl;
    tui[ORIGINAL_OPEN] = original;
    tui.openUrl = (url: string) => (url.startsWith(SCHEME) ? this.handle(url) : original(url));
    linksActive = () => (this.tui as unknown as Record<symbol, unknown> | undefined)?.[ORIGINAL_OPEN] !== undefined;
    // Pi ignores the right button; a right-click on one of our links jumps to the file's first mention.
    if (typeof tui.handleMouseEvent === "function") {
      const originalMouse = (tui[ORIGINAL_MOUSE] as (raw: RawMouse) => void) ?? tui.handleMouseEvent;
      tui[ORIGINAL_MOUSE] = originalMouse;
      tui.handleMouseEvent = (raw: RawMouse) => {
        if (!this.rightClick(raw)) originalMouse.call(tui, raw);
      };
    }
    this.redraw();
  }

  uninstall(): void {
    const tui = this.tui as (TuiLike & Record<symbol, unknown>) | undefined;
    if (tui?.[ORIGINAL_OPEN]) {
      tui.openUrl = tui[ORIGINAL_OPEN] as (url: string) => void;
      tui[ORIGINAL_OPEN] = undefined;
    }
    if (tui?.[ORIGINAL_MOUSE]) {
      tui.handleMouseEvent = tui[ORIGINAL_MOUSE] as (raw: RawMouse) => void;
      tui[ORIGINAL_MOUSE] = undefined;
    }
    linksActive = () => false;
    clearTimeout(this.flashTimer);
    files.highlighted = undefined;
  }

  redraw(): void {
    this.tui?.invalidate();
    this.tui?.requestRender();
  }

  private handle(url: string): void {
    const fold = FOLD_URL.exec(url);
    if (fold) {
      cycleFold(Number(fold[1]));
      this.redraw();
      return;
    }
    const n = linkTarget(url);
    if (n !== undefined) this.open(n);
  }

  /** Right press (not a release, drag or wheel) on one of our links: jump to that file's first mention. True when the event was ours. */
  private rightClick(raw: RawMouse): boolean {
    if (raw.release || (raw.button & 96) !== 0 || (raw.button & 3) !== 2) return false;
    const tui = this.tui;
    const screen = tui?.previousScreen;
    if (!tui || !screen) return false;
    const rows = tui.terminal?.rows ?? screen.length;
    const columns = tui.terminal?.columns ?? 80;
    const url = getOsc8LinkAtColumn(screen[Math.max(0, Math.min(rows - 1, raw.y))] ?? "", Math.max(0, Math.min(columns - 1, raw.x)));
    const n = url ? linkTarget(url) : undefined;
    if (n === undefined) return false;
    this.jump(n);
    return true;
  }

  /** Scrolls to the first mention of file `n` (the one whose link opens it) and flashes it; false when it is not on screen. */
  private jump(n: number): boolean {
    const view = this.tui?.getPrimaryScrollView?.();
    if (!view || !this.tui) return false;
    const root = ((view as unknown as ComponentLike).child ?? view) as ComponentLike;
    const width = view.getContentWidth?.(this.tui.terminal?.columns ?? 80) ?? this.tui.terminal?.columns ?? 80;
    const needle = `\x1b]8;;${actionUrl("open", n)}\x07`;
    const at = root.render(width).findIndex((line) => line.includes(needle));
    if (at < 0) return false;
    view.scrollTo(Math.max(0, at - 1), { disableFollow: true });
    this.flash(n);
    return true;
  }

  private flash(n: number): void {
    clearTimeout(this.flashTimer);
    files.highlighted = n;
    this.redraw();
    this.flashTimer = setTimeout(() => {
      files.highlighted = undefined;
      this.redraw();
    }, FLASH_MS);
  }

  private open(n: number): void {
    const entry = files.get(n);
    const path = entry ? locate(entry) : undefined;
    if (!path) {
      this.notify(`${entry?.key ?? `file ${toSuperscript(n)}`} not found on disk`);
      return;
    }
    const asText = !statSync(path).isDirectory() && opensAsText(path);
    spawn("open", asText ? ["-t", path] : [path], { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
  }
}

interface MessageLike {
  role?: string;
  content?: unknown;
}

/** Text of an assistant message that also calls tools, i.e. narration rather than a final report. */
function narrationText(message: MessageLike | undefined): string | undefined {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return undefined;
  const parts = message.content as Array<{ type?: string; text?: string }>;
  if (!parts.some((c) => c.type === "toolCall")) return undefined;
  return parts
    .filter((c) => c.type === "text" && c.text)
    .map((c) => c.text as string)
    .join("")
    .trim();
}

const diskLookups = new Map<string, string | undefined>();

/** Newest file called `name` that Spotlight knows; null results are cached so each name costs one lookup. */
function findOnDisk(name: string): string | undefined {
  if (diskLookups.has(name)) return diskLookups.get(name);
  let found: string | undefined;
  try {
    const hits = execFileSync("mdfind", ["-name", name], { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .filter((hit) => hit && basename(hit) === name && !hit.includes("/.git/") && existsSync(hit));
    found = hits.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  } catch {
    found = undefined;
  }
  diskLookups.set(name, found);
  return found;
}

/** Files only named in prose (e.g. by a subagent's report) become clickable when they exist on disk. */
function registerProseFiles(text: string): void {
  for (const name of proseFileNames(text)) {
    if (files.known(name) !== undefined) continue;
    const path = findOnDisk(name);
    if (path) files.id(name, path);
  }
}

/** Registers the files named by an assistant message's tool calls (numbering follows first use) and records its parts in document order. */
function registerMessage(message: MessageLike | undefined, cwd: string): void {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
  for (const part of message.content as Array<{ type?: string; text?: string; id?: string; name?: string; arguments?: unknown }>) {
    if (part.type === "toolCall" && part.name) {
      markFiles(summarize(part.name, part.arguments), part.name.length, cwd);
      mentions.add({ kind: "call", id: part.id ?? "", name: part.name, args: part.arguments });
    } else if (part.type === "text" && part.text?.trim()) {
      registerProseFiles(part.text);
      mentions.add({ kind: "text", text: part.text.trim() });
    }
  }
}

export default function (pi: ExtensionAPI) {
  /** Narration text (assistant text before a tool call, not the first line of its run) -> its run. */
  const narrations = new Map<string, number>();
  const links = new FocusLinks();
  let onResize: (() => void) | undefined;

  // Ultra keeps the first assistant message after each prompt (the initial confirmation) and hides later narration.
  let firstPending = true;
  const remember = (message: MessageLike | undefined): void => {
    if (message?.role === "user") {
      firstPending = true;
      currentRun++;
    }
    if (message?.role !== "assistant") return;
    if (Array.isArray(message.content)) {
      for (const part of message.content as Array<{ type?: string; id?: string; name?: string }>) {
        if (part.type === "toolCall" && part.id && part.name) noteCall(part.id, part.name);
      }
    }
    const text = narrationText(message);
    const initial = firstPending;
    firstPending = false;
    if (text && !initial) narrations.set(text, currentRun);
  };

  pi.registerToolRenderer((toolName, next) => {
    const mode = LEVEL;
    if (mode === "off") return next();
    return {
      renderShell: "self",
      renderCall: (args, theme, context) => {
        const row = context.state as RowState;
        const stats = row.stats !== undefined ? (row.stats ?? undefined) : context.isError ? undefined : estimateStats(args);
        row.header = new CallHeader(toolName, args, context.expanded, theme, context.cwd, context.toolCallId, stats);
        return mode === "ultra" ? new UltraCall(row.header, toolName, context.toolCallId, context.expanded, theme) : row.header;
      },
      renderResult: (result, options, theme, context) => {
        const row = context.state as RowState;
        const details = (result as { details?: { diff?: unknown } }).details;
        const diff = !context.isError && typeof details?.diff === "string" ? details.diff : undefined;
        const exact = context.isError ? null : diff !== undefined ? diffStats(diff) : row.stats;
        if (exact !== undefined) {
          row.stats = exact;
          row.header?.setStats(exact ?? undefined);
        }
        // Every tool, edits and writes included, stays one block until clicked (or ctrl+o); the diff lives under the toggle.
        if (mode === "light" && !options.expanded) return new Text("", 0, 0);
        const output = resultText(result);
        const inner: Component =
          diff !== undefined
            ? new DiffDetails(diff, MAX_DETAIL_LINES, theme)
            : context.isError
              ? new CallDetails(output ? output.split("\n").map((text) => ({ text, kind: "err" as const })) : [], theme)
              : new CallDetails(detailLines(context.args, output), theme);
        return mode === "ultra" ? new UltraResult(inner, toolName, context.toolCallId, options.expanded) : inner;
      },
    };
  });

  pi.registerMarkdownTransformer((markdown, context) => {
    const mode = LEVEL;
    if (context.messageType !== "assistant") return markdown;
    const run = mode === "ultra" ? narrations.get(markdown.trim()) : undefined;
    if (run !== undefined) return foldLevel(run) === 0 ? "" : linkMarkdown(markdown, "light");
    return linkMarkdown(markdown, mode);
  });

  const applyMode = async (want: Mode, ctx: { ui: { notify(m: string, t?: "info" | "warning" | "error"): void }; reload(): Promise<void> }): Promise<void> => {
    const state = readState();
    if (want === state.mode) {
      ctx.ui.notify(`Focus view already ${want}`, "info");
      return;
    }
    writeFileSync(STATE, JSON.stringify({ mode: want, last: want === "off" ? state.last : want } satisfies FocusState));
    await ctx.reload();
  };

  pi.registerCommand("focus", {
    description: "Focus view: light = one-block tools, ultra = prompts, first line and final report only (usage: /focus [light|ultra|off])",
    getArgumentCompletions: (prefix) => {
      const items = ["light", "ultra", "off", "on"].filter((v) => v.startsWith(prefix.trim().toLowerCase()));
      return items.length ? items.map((v) => ({ value: v, label: v })) : null;
    },
    handler: async (args, ctx) => {
      await ctx.waitForIdle();
      const state = readState();
      const arg = args.trim().toLowerCase();
      if (arg === "") return applyMode(state.mode === "off" ? state.last : "off", ctx);
      if (arg === "on") return applyMode(state.last, ctx);
      if (arg === "off" || isLevel(arg)) return applyMode(arg, ctx);
      ctx.ui.notify(`Unknown focus mode "${arg}"; use light, ultra or off`, "warning");
    },
  });

  pi.registerCommand("ultrafocus", {
    description: "Same as /focus ultra: prompts, each run's first line, ONE fold line for its tool calls (click: light view, click: all expanded) and the final report",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      await applyMode("ultra", ctx);
    },
  });

  pi.on("message_end", async (event, ctx) => {
    remember(event.message as MessageLike);
    registerMessage(event.message as MessageLike, ctx.cwd);
    const changed = mentions.update();
    if (changed || (LEVEL === "ultra" && (event.message as MessageLike).role === "assistant")) links.redraw();
  });

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    files.reset();
    mentions.reset();
    resetRuns();
    narrations.clear();
    firstPending = true;
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "message") continue;
      remember(entry.message as MessageLike);
      registerMessage(entry.message as MessageLike, ctx.cwd);
    }
    mentions.update();
    if (!ctx.hasUI) return;
    links.install(ctx);
    if (LEVEL === "off") return;
    ctx.ui.setToolsExpanded(false);
    ctx.ui.setHiddenThinkingLabel(thinkingLabel(LEVEL));
    onResize = () => ctx.ui.setHiddenThinkingLabel(thinkingLabel(LEVEL));
    process.stdout.on("resize", onResize);
  });

  pi.on("session_shutdown", async () => {
    links.uninstall();
    if (onResize) process.stdout.off("resize", onResize);
    onResize = undefined;
  });
}
