# 4pi

Extensions for the [pi coding agent](https://github.com/earendil-works/pi), written while using pi as a daily driver: session handovers, a one-line focus display, model tiers with provider facts, question boxes, a delete guard, and about forty smaller pieces.

> **Made by [Jakob Possert](https://japossert.com) at [EvoBioSys](https://evobiosys.org).**
> If these are useful to you, have a look at **[trust-tech.app](https://evobiosys.org/trusted-tech)**: open-source tools that leave you in charge, running on your device where possible, paid only where convenience costs real money.

## What is in here

Everything lives in [`extensions/`](extensions/) as plain TypeScript, loaded by pi without a build step. Each extension is one entry file; helper modules and their tests (`*_test.ts`) sit beside it.

These files are my working setup, published as it runs. Some extensions stand alone, others expect small helper scripts or services that are not part of this repository; the "Needs" column says so for each one. Pick what serves you and leave the rest.

## Install

1. Clone the repository:

   ```sh
   git clone https://github.com/Evobiosys/4pi.git ~/4pi
   ```

2. Try a single extension for one session:

   ```sh
   pi -e ~/4pi/extensions/undo.ts
   ```

3. Keep the ones you like by adding them to `extensions` in `~/.pi/agent/settings.json`:

   ```json
   {
     "extensions": [
       "~/4pi/extensions/undo.ts",
       "~/4pi/extensions/stash-extension.ts",
       "~/4pi/extensions/question-extension.ts"
     ]
   }
   ```

Load entry files only (the ones in the tables below), never helper modules or tests. `session-id-extension.ts` goes first in the list when you use it.

`pi install git:github.com/Evobiosys/4pi` works too: it loads a small starter set that needs nothing else (undo, clear, stash, question box, draft autosave, auto-continue, reload, scroll and focus helpers). Everything else you add by path, one decision at a time.

Several rows mention **claude-bridge**: the third-party package [`pi-claude-bridge`](https://www.npmjs.com/package/pi-claude-bridge), which lets pi use a Claude subscription. Extensions that depend on it do nothing without it.

## Extensions

### Session flow

| Extension | What it does | Commands / tools / keys | Needs |
|---|---|---|---|
| `handover-extension.ts` | Has the model write a HANDOVER file and starts a fresh session from it in a new Terminal window; a blocker box lets you answer open questions first. | `/handover [task]` writes `HANDOVER-*.txt` and starts the next session in a new Terminal window; plain text `handover go` does the same; Alt+Up cancels the wait | a session launcher script + `~/.pi/scripts/bg_terminal.py` (opt); optional claude-bridge + rm-guard for the runner; env `HANDOVER_WRITER`, `HANDOVER_DRY_RUNNER`, `HANDOVER_DRY_LAUNCH`, `PI_HANDOVER_RUNNER` *(opt)*; AFK flag `~/.claude/afk-profile.active` *(opt)*; macOS |
| `merge-extension.ts` | Pulls another session's conversation into this one as a compact summary (verbatim prompts, file operations); `com` mode also imports its roadmap rows and stash drafts. | `/merge <id\|name\|path> [com]`; inline `/merge <id>` inside a prompt | session files in `~/.pi/agent/sessions`; companion/roadmap files for `com` |
| `subsession-extension.ts` | Starts a child pi session under the running one in its own window, with a report-back protocol. | `/sub` (dialog) | `~/.pi/scripts/subsession.py` (not in repo; command fails without it); python3; macOS Terminal |
| `relay-extension.ts` | Receives text another pi session sent to this one and places it in the input box; you press Enter. | Alt+Shift+Up pulls a pending note into an empty input box | sender script `~/.pi/scripts/relay_to_session.sh` (not in repo); file inbox `~/.pi/run/inbox`; env `PI_RELAY_MODE=steer` *(opt)* feeds the text straight into a running agent |
| `read-track-extension.ts` | Tracks which transcript lines you actually read (dwell while the window has focus and you are active, fast scrolling excluded; learns your reading speed). Lines you read turn faint once they leave the view, so scrolling up shows where you stopped; copying marks text read, a screenshot marks the screen skimmed. | tool `read_check` (grades report items read / skimmed / scrolled / unseen) | `read_track.ts`; macOS (`ioreg` idle time, `defaults` screenshot folder); fullscreen TUI |
| `reload-extension.ts` | Waits until the session is quiet, reloads extensions, then sends your text as the next prompt. | `/rel [text]` | none |
| `prompt-journal-extension.ts` | Writes every prompt you submit to disk before any command or queue consumes it, so nothing you type is ever lost; warns when a prompt did not reach the model (failed command, crash, closed window). | `/lost` lists undelivered prompts (this session and ended sessions in the same folder) and puts one back into the input box | none; journal in `~/.pi/state/prompt_journal/` |
| `handler-watchdog-extension.ts` | Stops one slow extension from freezing a new session: every `session_start` handler gets 20 s (`session_shutdown` 10 s), then pi continues and names the slow extension. Without it, a never-ending handler keeps pi from reaching its input loop and every prompt you type waits in memory. | none (automatic); log `~/.pi/state/hung_handlers.jsonl` | none |
| `hide-terminal-lost-extension.ts` | Hides the startup warning "pi exited ... because its terminal went away (write EIO)" that appears after a Terminal window was closed under pi; real crash warnings still show. | none (automatic) | none |
| `post-reset-extension.ts` | Holds a prompt until the Claude 5-hour usage window resets, then sends it. | `/post <text>`, `/pending` | Claude usage JSON: env `PI_USAGE_FILE` (default `~/.pi/usage/anthropic_usage.json`) + refresh script env `PI_USAGE_SCRIPT` (python3); claude-bridge users |
| `quota-resume-extension.ts` | After a Claude quota-limit error, offers to continue by itself one minute after the reset. | clickable widget + confirm popup | claude-bridge error text format |
| `auto-continue-extension.ts` | Sends "continue" (max 3 in a row) when a reply was cut off by the output limit. | none (hook `agent_end`) | none |
| `fyi-extension.ts` | **Beta.** In-between question answered outside the conversation: a cyan TL;DR line above the input box, `[▾]` expands your question + a short detail, `[↩ continue]` opens an inline follow-up box, `[⑂ /sub]` prefills a sub-session, `[✕]` dismisses it into a transcript card. The answer is also posted into the session (hidden, no turn) so the model reads it next; with the prompt sidebar, a grey dot at the top of the rail lists all of them. | `/fyi <question>` | `claude` CLI (Sonnet via `claude -p`); the grey-dot list needs `prompt-sidebar-extension.ts` |
| `also-extension.ts` | Side-note channel: a helper triages your extra note while the agent runs and adds it to the run without interrupting. | `/also <note>` | `claude` CLI; `also_queue.ts`; `~/.pi/run/also` |
| `wait-job-extension.ts` | Tracks long background jobs: window-title marker, widget, wakes the session when the job ends. | `/wait` (collapse/expand widget) | `~/.pi/scripts/wait_job.sh` registrar (not in repo); env `WAIT_JOBS_DIR` *(opt)*, `PI_SESSION_ID`; macOS for the close script |
| `session-close-guard-extension.ts` | On quitting a big session, checks for open roadmap rows and shows a popup; reminds about paused items after 30 min idle. | none (hooks `session_shutdown`, `input`) | `session_close_check.ts`; checker ladder env `PI_LOCAL_LLM_URL`, `PI_LOCAL_LLM_HOSTS`, `PI_LOCAL_LLM_SSH_USER`, `PI_LOCAL_LLM_SSH_KEY`, `PI_LOCAL_LLM_STATUS_CMD`, `PI_LOCAL_LLM_OFF_FLAG`, `PI_LOCAL_LLM_MODEL`, `PI_LOCAL_LLM_BACKLOG_SSH`, `PI_BUSY_PROBE_CMD` *(all opt; no hosts = local rung skipped)*; `claude` CLI for Haiku/Sonnet rungs |
| `session-id-extension.ts` | Gives sessions short day-based ids (`pi<yymmdd>[a-z]`) instead of UUIDs, collision-safe. | none | `~/.pi/agent/session-ids/`; must load first |
| `done.ts` | Runs a prompt or command to completion, renames the session `done_…`, exits pi and closes its own Terminal window (not if the reply has open ❗❕❓ items). | `/done [name] [prompt]`, `/done --do <cmd>` | macOS Terminal + osascript; env `PI_MINIMIZE_CMD` *(opt, window minimiser)* |
| `chips-report-extension.ts` | Tells Desktop Chips whether this pi session works, waits or asks, so its terminal window dot tints orange, green or purple (harness report protocol v1). No model tokens. | none (off: `DESKTOPCHIPS_REPORT=0` or file `~/.pi/state/chips-report.off`) | `chips_report.ts`; `~/.pi/scripts/desktopchips_report.sh` (copy of the reference reporter `desktopchips-report`); macOS (`notifyutil`, Terminal.app) |
| `checkpoint-extension.ts` | Shadow-git checkpoint of every file touched by `write`/`edit` (async, ~0.04 ms blocking); restore files without touching the chat (Cline-style). | `/checkpoint list`, `/checkpoint restore <n>` | `checkpoint.ts`; git; state `~/.pi/state/checkpoints/` |
| `clear.ts` | `/clear` as an alias for `/new`. | `/clear` | none |
| `undo.ts` | Rewinds the conversation by N prompts (Claude-Code style) and restores the text to the input box or resends it. | `/undo [N] [text]` | none |
| `resume-hint.ts` | Prints "To resume this session: pi --session <id>" when pi exits on SIGTERM/SIGHUP. | none (exit hook) | none |
| `draft-autosave.ts` | Saves the unsent input text so a crash or closed window does not lose it, and restores it on resume. | none (hooks `session_start`, `input`) | none |
| `stash-extension.ts` | Stashes the input draft on a stack and brings it back later (picker, pins, soft-delete, save to roadmap). | `/stash [list\|pop\|drop\|clear]`; Ctrl+S stash, Alt+S menu, Alt+A / Ctrl+R unstash & add | roadmap files (`roadmap_blocks.ts`); env `PI_EDITOR_APP` *(opt, else `open -t`)*; disable pi's own Ctrl+R binding in keybindings.json |
| `hashtag-tana-extension.ts` | Mirrors every `#hashtag` line you type into today's Tana day node. | none (hook `input`) | Tana desktop MCP; env `TANA_WORKSPACE_ID` (required), `TANA_MCP_TOKEN` |
| `upgrade-extension.ts` | `#upgrade` marker: the model turns the note into a Tana entry, queued offline if Tana is down. | tool `tana_upgrade` (active only after `#upgrade`) | Tana desktop MCP; env `TANA_WORKSPACE_ID` (required), `TANA_MCP_URL`, `TANA_MCP_TOKEN` |

### Focus & priorities

| Extension | What it does | Commands / tools / keys | Needs |
|---|---|---|---|
| `theonething-extension.ts` | Shows one "priority" line and a per-session SesPrio roadmap with an outliner overlay; the model keeps context/sub/step fields current. | `/theonething`, `/forking`, `/sesprio`, `/1prio-session`; tool `prio_set`; Alt+1, Alt+2, Alt+N, Alt+Shift+I, Ctrl+⌘+N | `~/.claude/{focus.txt,1Prio.md,1prio-session}`; per-session `roadmaps/companion_*.md`; env `PI_PRIO_SESSION` *(default nobody)*, `PI_PRIO_BACKUP_DIR`, `PI_EDITOR_APP`, `PI_SOLAR_LON` *(default 0)*, `PI_GEN_PROVIDER` + `PI_GEN_MODEL` *(unset = no field generation, nothing sent)*, `PI_ROLLBACK_CMD` *(skipped when unset)*, `FOCUS_FILE`, `PRIO_FILE`; an LLM provider for field generation; macOS for editor open |
| `rename.ts` | `/rename` sets the session name and parses `context, sub: step` into the SesPrio fields. | `/rename <name>` | `theonething-extension` event `sesprio:set` (name part works alone) |
| `window-title-extension.ts` | Window title and automatic session name from the SesPrio line, without a model call. | `/title <text>` (manual override) | `roadmap_blocks.ts`, `~/.claude/{1prio-session,focus.txt,focus-shown.txt}`; macOS terminal title |
| `focus-extension.ts` | Compact "working view": rolling log of edits, reads, tools and questions per turn. | `/focus` | none; registers the same command as `focus.ts`, load one of the two |
| `focus.ts` | Condensed transcript views: light (one-block tool calls, numbered clickable files/domains) and ultra (a whole run folded to one line). | `/focus [light\|ultra\|off\|on]`, `/ultrafocus`; Ctrl+O, mouse clicks | `focus_open.ts`, `prose_links.ts`; macOS `open`/Spotlight (`mdfind`); load this or `focus-extension.ts`, not both |

### Models & providers

| Extension | What it does | Commands / tools / keys | Needs |
|---|---|---|---|
| `tier_models.ts` | One-keystroke model tiers (v/h/s/o/f) with privacy rules, escalation, approvals, and sandboxed file/web tools for models that must be jailed. | `/v /h /s /o /f` (+ custom tiers), `/son /op /fab /hai`, `/approve /unapprove /neutral`, `/choices /back /escalate /private /decrease /fallback`; tools `sandbox_read sandbox_write sandbox_list public_search public_fetch` | `~/.pi/agent/tiers.json` *(opt)*; env `PI_SANDBOX_ROOT` (default `~/.pi/sandbox`), `PI_EXT_ROOT` (default `~/.pi/workspace`), `TOKEN_DEALS_DIR`, `PI_PYTHON` *(opt)*; provider list and trust ranks are an example policy, edit to taste |
| `model-tiers-extension.ts` | Pins the hovered model as the default of tier h/s/o/f, or toggles the v pool, inside pi's model selector. | `/tiers`; Alt+H/S/O/F/V only while the selector is open | `~/.pi/agent/model-tiers.json`; `tier_info.ts`, `tier_commands.ts`, `stores.ts` |
| `model-selector-extension.ts` | Grouped, rankable model picker (by provider, credit, EU, deals) with drag and key reordering. | Ctrl+L, `/models` | `~/.pi/agent/model-groups.json`; env `PI_MODEL_DEALS_DIR` *(opt: deal listings/ranks; absent = none)*; `move_keys.ts` |
| `fallback-skill-extension.ts` | Searches the bodies of all installed skills when description routing misses the right one. | `/fallbackback <query>`, `/fallback-back <query>`; tool `skill_search` | skill dirs `~/.pi/agent/skills`, `~/.agents/skills`, `<cwd>/.pi/skills`, `~/.pi/skill-paths.json` |
| `subagent/index.ts` | Delegates work to isolated child pi processes (single, parallel, chain) with a nesting-depth limit and a run store for resumable runs. | tool `subagent` (agent, task, tasks, chain, plannedLevels, title) | spawns `pi`; `agents.ts`, `nest_util.ts`, `run_store.ts`; env `PI_ASK_DEPTH_SCRIPT` *(opt, approval popup for deep nesting; absent = no extra levels)*, `PI_SUBAGENT_STATUS_DIR`, `PI_SUBAGENT_MAX_DEPTH`; derived from pi's subagent example (MIT) |

### UI & input

| Extension | What it does | Commands / tools / keys | Needs |
|---|---|---|---|
| `question-extension.ts` | Rich multi-question box (single/multi select, free-text "Ω anything else" row, optional voice dictation) the model uses to ask you. | tool `question`; ↑↓, Enter, ⌘Enter, ⌘Esc/⌥Esc | optional voice capture: env `PI_PYTHON`, `PI_VOICE_CAPTURE` (macOS audio); derived from pi's question example (MIT) |
| `session-uuid-footer.ts` | Custom footer: session id, model, context %, cache analysis, remaining tokens/balance, agent bar with live worker view for subagents. | `/worker [n]`, `/footer-expand`; click zones | `subagent/*`; `~/.pi/agent/tiers.json`; env `PI_USAGE_SCRIPT`, `PI_USAGE_FILE`, `PI_PROVIDER_BALANCES` *(all opt)*; DuckDuckGo fetch for provider research; macOS `open` |
| `session-name-border.ts` | Shows the session name in the editor's top border and roadmap dots in the bottom border. | none (custom editor component) | `globalThis.__piRoadmapDots` from the focus extension *(opt)* |
| `startup-header-extension.ts` | Minimal "pi vX" header with a clickable "System Setup" that expands to the full resource list. | mouse click | none |
| `prompt-sidebar-extension.ts` | Clickable dot rail of your prompts (the richer of the two prompt views): click to jump, preview, pin (pinned old prompts go into the system prompt), append to input. | mouse; events `prio:*` | pi fullscreen layout API; `reading_prompt.ts` |
| `prompt-marker-extension.ts` | Passive green marks in the scrollbar gutter, one per user prompt (the minimal view). | none (paint hook) | pi-tui ScrollView internals (version-fragile) |
| `scroll-freeze-extension.ts` | Holds the transcript at the just-sent prompt instead of following streamed output. | none (hook `agent_start`) | monkeypatches pi ScrollView (fullscreen mode, version-fragile) |
| `response-count-extension.ts` | Purple count at the bottom of the transcript scrollbar: how many responses are still below the viewport (the one you are in counts ½, e.g. `1` over `½` = half this one plus one more). Hidden at the end of the transcript. | none (scrollbar paint hook) | `response_count.ts`; monkeypatches pi ScrollView scrollbar styles + `tui.doRender` (fullscreen mode); shows while the scrollbar shows, set `fullscreenScrollbar: "always"` for a permanent count |
| `click-scroll-extension.ts` | Click the "↑/↓ N more" borders to scroll long prompts; wheel-scroll the editor; click roadmap dots. | mouse | `wheel_step.ts`; globals from the focus extension *(opt)* |
| `dequeue-fix-extension.ts` | Option+Up edits queued messages instead of aborting the run (fixes the Esc+Up chord). | Alt+Up | macOS terminal key encoding |
| `interrupt-hint.ts` | Plain Esc while the agent works shows "press Opt+Esc to interrupt" instead of doing nothing. | none (terminal input hook) | assumes `app.interrupt` remapped to Ctrl+Alt+[ in keybindings.json |
| `screenshot-drop-extension.ts` | Copies a dragged macOS floating screenshot to a stable temp path before it vanishes. | none (terminal input hook) | macOS (`system_profiler`); `screenshot_drop.ts` |
| `compact-extension.ts` | Replaces the compaction summary with verbatim user prompts + file operations + tool counts (zero model tokens). | none (hook `session_before_compact`) | none |
| `edit_view.ts` | **diff-viewer 0.1.** A ```` ```edit ```` fence (`label:` / `orig:` / `edited:` / `score:`) renders a 3-way toggle: edited (green background), diff (red + green), original (grey); copyable; purple recommend score. A helper, not a standalone extension: your own extension imports it (wiring ≈ 10 lines). | fence in a model reply | none; test `edit_view_test.ts` |

### Safety

| Extension | What it does | Commands / tools / keys | Needs |
|---|---|---|---|
| `rm-guard.ts` | Routes every bash call through a shared guard: rewrites `rm` to `trash`, blocks glob `rm`, `find -delete`, `rsync --delete`, `git clean`. | none (hook `tool_call`) | python3 + bundled `guards/rm_guard_core.py` (env `PI_RM_GUARD_CORE` overrides); a `trash` command on PATH; warns once at session start when either is missing |
| `gondolin-sandbox.ts` | `sandbox_bash`: shell in a local micro-VM with no network, for models that must stay jailed. | tool `sandbox_bash` (inactive by default) | `npm i @earendil-works/gondolin` beside the file, QEMU; activated by `tier_models.ts`; derived from pi's gondolin example (MIT) |
| `licence-check.ts` | REUSE licence lint on the repo; optional SCANOSS snippet scan (sends fingerprints, not source). | `/licence-check [path] [--snippets]` | `reuse`, `scanoss` binaries; `licence_check.ts` |
| `verify-extension.ts` | Runs a test command after turns that edited files and feeds failures back to the model (max 2 retries). | `/verify`, `/no-verify`, `/noverify` | set `VERIFY_COMMAND` constant in the file (empty = inert) |

### Integrations

| Extension | What it does | Commands / tools / keys | Needs |
|---|---|---|---|
| `tana-extension.ts` | Exposes the Tana desktop app's local MCP server as pi tools (search, read, edit, move, check, trash nodes). | tools `tana_list_workspaces tana_search tana_read tana_get_children tana_today tana_import tana_move_node tana_edit_node tana_check_node tana_uncheck_node tana_trash_node tana_open_node` | Tana desktop app MCP (default `127.0.0.1:8262`); env `TANA_MCP_TOKEN` / `~/.pi/tana-token`, `TANA_MCP_URL` |
| `calendar-extension.ts` | Read-only calendar tools backed by a local calendar HTTP API. | tools `calendar_list_calendars`, `calendar_get_events` | local calendar API: env `CALENDAR_API_URL` (default `http://127.0.0.1:5174`) |
| `afk-extension.ts` | Terminal notification (OSC 777 / OSC 99 + bell) when the agent settles; typing again switches an external "AFK profile" off. | none (hooks `input`, `agent_settled`) | notification part: none; AFK-off part: `~/.claude/afk-profile.active` + `~/.pi/scripts/afk_toggle.py` *(opt)*; iTerm2/Ghostty/WezTerm/Kitty |

### Notes
- Model-prompt cost: extensions that only hook events/commands add zero tokens. Exceptions that reach the model: tools (`prio_set`, `question`, `subagent`, `skill_search`, `tana_*`, `calendar_*`, `tana_upgrade` when active, `sandbox_*`/`public_*` while jailed) and `prompt-sidebar-extension` (pinned prompts are added to the system prompt).
- Files in the directory that are not extensions (helpers and tests) are not listed; `test_pi_pkg.ts` is a test helper.

## Configuration

Extensions read their settings from environment variables. Anything that would contact a machine or a model provider of your own (`PI_GEN_*`, `PI_LOCAL_LLM_*`, `PI_RELAY_MODE`) stays off until you set it. The header comment of each file lists the variables it reads.

## Side effects to know before loading

These extensions were built for one person's machine (macOS, Apple Terminal). Read the row and the file header before loading any of the following:

- **Open windows:** `handover-extension`, `subsession-extension`, the close-guard "Restore" button and `theonething-extension` start new Terminal windows.
- **Close windows:** `done.ts` and the wait-job end script close their own Terminal window, found by tty.
- **Paid model calls in the background:** `session-close-guard-extension` (after you quit) and `also-extension` start `claude -p`.
- **ssh:** the close guard connects to the hosts in `PI_LOCAL_LLM_HOSTS`, when you set them.
- **Text from other processes:** `relay-extension` reads `~/.pi/run/inbox`; any process of your user can place text there. The default only fills the input box.
- **Files in your work directory:** `roadmaps/companion_*.md` and `HANDOVER-*.txt`; add them to `.gitignore` where they do not belong in the project.
- **Files under `~/.claude/`:** `focus.txt`, `1Prio.md` and session markers, shared with a Claude Code setup.
- **Tana:** `hashtag-tana-extension` sends every `#hashtag` line you type to your Tana workspace.
- **Jailed-model web access:** `tier_models.ts` blocks private and loopback addresses on every redirect hop; it does not pin DNS, so treat it as a strong filter, never as the only wall.

## Tests

```sh
npm test          # node --test, Node 24 or newer (runs TypeScript directly)
npm run typecheck # needs typescript and the pi packages resolvable
```

## Licence

[Adapted Modular Public License 1.0](LICENSE) (AMPL-1.0): MPL 2.0 with a network-use extension, applied per file. Every file carries its SPDX line.

Five files derive from pi's own examples and keep pi's MIT licence for those portions (`subagent/index.ts`, `subagent/agents.ts`, `gondolin-sandbox.ts`, `afk-extension.ts`, `question-extension.ts`); see [`LICENSES/MIT.txt`](LICENSES/MIT.txt). The layout follows [REUSE](https://reuse.software) (`REUSE.toml`).

## Links

- EvoBioSys: https://evobiosys.org
- Jakob Possert: https://japossert.com
- trust-tech.app: https://evobiosys.org/trusted-tech
