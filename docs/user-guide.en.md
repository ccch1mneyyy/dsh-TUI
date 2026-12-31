# dsh-TUI User Guide

[Documentation index](README.md) · [中文](user-guide.md)

> A user manual for day-to-day use: launch, keys, commands, session workflow, UI indicators, and tips.

## Table of contents

- [1. Quick start](#1-quick-start)
- [2. Keymap quick reference](#2-keymap-quick-reference)
- [3. Command reference](#3-command-reference)
- [4. Session workflow](#4-session-workflow)
- [5. UI and status bar](#5-ui-and-status-bar)
- [6. Model / preset / theme / language](#6-model--preset--theme--language)
- [7. Tips](#7-tips)

## 1. Quick start

### 1.1 Install and launch

```sh
# Install the CLI + this plugin (the plugin ships its own dsh-tui command)
npm install -g @deepseek-ai/dsh @deepseek-harness-tui/dsh-tui

# Start (first run auto-initializes the dsh-tui profile, needs pnpm)
dsh-tui
```

- `dsh-tui --resume`: resume the last session. On Windows you can also use `dsh-tui.cmd` from the repo (equivalent).
- `dsh-tui safe`: safe mode — read-only environment view, lists profile plugins, suggests fixes, and can create a clean rescue profile (see §5.5).
- `dsh --profile dsh-tui`: manual launch, equivalent to `dsh-tui` (`/update` only works this way).
- The `deepseek-official` route needs `DEEPSEEK_API_KEY`; on DSH 0.2.0-rc.1+ the standard profile can use the separate `deepseek-account` browser-authorization route. Other supported subscriptions use built-in OAuth sign-in. Run `/doctor` to check the environment.
- Primary verified dsh engine version: `0.4.0-rc.2` (npm `next` tag; npm `latest` is the previous validated line `0.4.0-rc.1`; needs Node.js `^24.22.3 || >=26.13.1`; `0.2.2-rc.5` stays supported). See `ADAPTER.md` for compatibility lines; versions outside that list show a drift note and the command to align on the logo page.
- If the logo page shows a ⚠ version-drift warning, align the dsh engine:
  `npm i -g @deepseek-ai/dsh@<版本>`

### 1.2 What you see on first launch

1. **First-run guide** (whenever the guide has not been completed yet — a fresh install, or a
   guide that bumped its own version): a four-step wizard — **accounts & models → language &
   theme → model & workspace → shortcuts & moves**. The first step is no longer a check page: it
   offers **actions** — `Sign in to a subscription (OAuth)` (ChatGPT / Claude / Grok, or DeepSeek
   account browser sign-in, each annotated with its masked sign-in state), `Add a model provider
   (API key)` (the same wizard as `/provider`: a built-in catalog or a custom endpoint), `Check
   again`, `Skip this step`. After a subscription sign-in, the **newly available models are caught**:
   none → just a report; exactly one → it becomes the default; several → an inline default picker:
   all of them are usable once you are signed in, so it only picks the default (`↑`/`↓` move, `Enter`
   sets the default; the last row "Keep the current model", or `Esc`, leaves it alone). With a
   signed-in subscription or a keyed route, step 1 no longer reports a missing `DEEPSEEK_API_KEY` as a
   failure — only the DeepSeek official API's balance check is skipped. Adding a provider leaves which models to enable and which of
   them to switch to (or keeping the current model) to the `/provider` wizard itself; back in the guide
   it only reports the result, without
   asking again or changing the default the wizard settled. When no in-app seam exists (an older host, a bare `cordis.yml`) the fallback names the
   **real** manual paths — the `refs:` block of `$DSH_HOME/.credentials.yaml` and PowerShell's
   user-level variable / cmd's `setx` — instead of a config file nothing reads.
   `←/→` change step, `Tab` switches between the two panes, `↑/↓` move the selection, `Enter` runs
   the step, `Esc` skips. **Skipping is not recorded** (you are asked again next launch); the last
   step only counts as finished — and writes the marker — when `Enter` lands on a **shortcut card**
   (on a command card `Enter` tries the command). Re-run it any time with `/setup`.
2. **Launchpad** (the first screen of an **ordinary launch** — no `--resume`, no workspace target,
   no prompt; turn it off in `/settings` (`launchpad`, on by default, restart to apply), or
   `DSH_TUI_NO_LAUNCHPAD=1` skips it entirely): the pixel-whale header (`✦ dsh-TUI`
   version, `DEEPSEEK / HARNESS` big text, current model and effort, working directory, and a
   **startup hint**; the header here is **frozen from the first frame** — the intro animation is
   left to the transcript header once you are in the chat), a **real input box** underneath
   (type your first sentence here; Enter carries it into the chat screen), a **parameter row** under
   the box (model · effort · mode · permission — all four are clickable and open the chat page's
   pickers in place; all four stay on the row, and when the line does not fit only the over-long
   segments are truncated at the tail with a trailing `…` — the permission segment is never
   truncated — and a hover reveals a truncated segment's **full name** (mouse tracking is always on
   for the launchpad screen, inline mode included); only when the **full permission name does not
   fit the budget** (widening the terminal past 76 columns changes nothing — a narrower terminal
   or a longer permission name triggers it earlier) are whole segments dropped from the tail in
   display order), and a row of **quick actions** (v7 four slots: `Continue "…"` — shortcut `Alt+R`,
   the slot is simply absent when there is nothing to continue · `Sessions & workspaces` — history
   and workspaces are the same `/home` screen, merged into one entry · `Settings` · a **conditional
   slot** — `Background jobs` while jobs are running, `Update available` when a newer release is
   detected, `Feed us a star` once usage milestones are reached and you never starred, falling back
   to `Help`). Move with `↑/↓` or `Tab`, activate with `Enter`, or just click; short terminals drop
   whole blocks (quick actions → hint line → input only) and narrow ones climb down the ladder in
   5.1. Full screens opened from this screen (sessions & workspaces / settings / background jobs /
   the first-run guide) render **above the launchpad** — `Esc` closes them back onto the launchpad
   (draft, params and focus intact); there are two ways off the launchpad into the chat: submit a
   non-command line with Enter, or press `Shift+Enter` (`Option+Enter`) in the input to carry the
   unsent draft over and start a new line at the caret. When the dsh engine is out of the verified
   range, a **⚠ version-drift warning** appears with the align command.
3. **Bottom status bar**: working-status row, context bar, TPS gauge, and other live
   indicators (see [5. UI and status bar](#5-ui-and-status-bar)).
4. **Startup hint line**: one fixed line under the logo:
   `提示：<随机小技巧> · /tips 更多技巧` — changes each launch.
   `/tips` opens the full tips panel (`↑/↓` scroll, `Esc` close).
5. **First normal launch** (no `--resume`, no workspace, no prompt) reaches the
   **session manager** after the launchpad to pick a workspace. `~/.dsh-tui/home.json`
   records "seen" so later launches go straight to chat. Open it any time with `/resume`,
   `/home`, `/agentview`, `/bg`, or `⌸` at the start of the input line.
6. Type `/` for the command menu, `?` for the shortcut help.

### 1.3 Core mental model

- Every command supports **Tab completion** (for commands with arguments,
  type `/命令 ` first, then Tab).
- Non-command input is a normal message. **Unknown commands are sent to the model as plain messages**.

## 2. Keymap quick reference

> In the tables, `Ctrl` on macOS can usually be swapped for `⌘` (`⌘V` `⌘O` `⌘R` `⌘T` `⌘L` `⌘Enter`);
> `Ctrl+C`/`Ctrl+D` stay `Ctrl`.
> `⌘` needs the extended keyboard protocol (see §5.4). Terminal.app: use Ctrl.

### 2.1 Send and deliver (three behaviors while the model is working)

| Key | Action |
|---|---|
| `Enter` | idle = send; **a known `/` command (with or without arguments) = run that command** (its own gate decides while a turn is running); model working = steer (inject a next-step boundary, no interrupt); menu open = confirm selection |
| `Tab` | complete `/` command or `@` file; **model working = follow-up** (queue after the current turn) |
| `Ctrl+Enter` (⌘Enter) | interrupt the current turn and send the input now |
| `Shift+Enter` / `Ctrl+J` | newline (`Option+Enter` is the mac Terminal.app fallback) |
| `Alt+Up` | bring the last unhandled message back to the input for editing (no interrupt) |
| `Esc` (working + pending) | interrupt the turn and hold the queued messages in the stop dock (no automatic re-send; empty-draft ⏎ sends, ↑ selects one to edit, see §2.4) |
| `/btw …` while working | Enter runs it directly (side question never interrupts the main turn) |

While a turn is running, the `/` overlay groups commands by their impact on the current conversation: the harmless ones stay on top in their normal style, while commands that are gated, interrupt or replace the conversation, or steer into it sink to the bottom in the theme's grey (`subtle`), with no extra header row. The grey region never blocks use — the gate still gates and the steer still steers. Only two kinds of input steer into the running turn: text that is not a command, and a **direct skill gesture** (`/skill-name …`), which the overlay groups as steering as well.

### 2.2 Interrupt / exit / system

| Key | Action |
|---|---|
| `Ctrl+C` | working = interrupt; if the interrupt won't settle, press again = force quit; idle with input = clear input; idle empty input = double-press exit (3 s window) |
| `Ctrl+D` | working = interrupt (press again if it won't settle = force quit); idle = double-press exit |
| `Ctrl+L` (⌘L) | clear screen and force redraw |
| `Ctrl+O` (⌘O) | expand/collapse details (full thinking, tool args and output) |
| `Ctrl+E` | in input = cursor to line end; in transcript = expand/collapse hidden old messages |
| `Ctrl+P` | toggle the loaded-context panel at startup (works when the panel is on screen) |
| `?` | empty input = open shortcut/command help menu |

### 2.3 Search

| Key | Action |
|---|---|
| `Ctrl+R` (⌘R) | history search (current project only); press again or `↓` for next match; `Enter` fills the input |
| `/` (transcript) | full-transcript search; `n` / `N` jump (only in Ctrl+O expanded state) |
| Session manager typing | full-text search of the current workspace's history (DSH 0.4+; title/prompt/reply/thinking/tool calls & results, highlighted snippets; current workspace only) |

### 2.4 Input editing

| Key | Action |
|---|---|
| `←` / `→` | move the cursor by character (with a selection, collapse to that edge) |
| `Ctrl+←` / `Ctrl+→` (⌘←/→) / `Alt/Option+←/→` | jump by whitespace-delimited words; also supported on the launchpad |
| `Home` / `End`, `Ctrl+E` | logical line start / end (`Ctrl+A` now opens the subagent panel, see §2.7) |
| `Ctrl+U` / `Ctrl+K` | delete before the cursor (to line start) / after the cursor (to line end) |
| `Ctrl+W` / `Alt/Option+Backspace` | delete the previous word; staged image attachments are removed whole |
| `Ctrl+Z` | undo the draft's last word-level edit (caret and images included); draft-only — a submit or a history recall (`Ctrl+R`/`↑`) ends it, and it is unrelated to the `Esc Esc` conversation/message rewind; remappable via `/settings` |
| `Backspace` / `Delete` | delete previous / next character; **with a selection, delete the whole selection** |
| `↑` / `↓` | move between lines when multi-line; browse input history when single-line (scoped per project, last 200 entries each, kept across restarts; history from before the upgrade shows in every project) |
| `Ctrl+V` (⌘V) / `Alt+V` | paste: text / file path (images auto `@`-referenced) / clipboard bitmap (`[Image #N]` attachment); use `Alt+V` when the terminal swallows `Ctrl+V` |
| `Ctrl+G` | edit the input in the `$VISUAL`/`$EDITOR` external editor (`:cq` keeps the draft; prompts you to configure when unset) |
| `Ctrl+Shift+E` (⌘⇧E) | open the **full-screen draft editor** (or click `⛶` at the end of the input line): line numbers, current line highlighted, `Enter` newline, `Ctrl+Enter` send, `Esc` collapse (draft kept); off at `/settings → 全屏草稿编辑` |
| long draft auto-fold | pasting a block **≥6 lines or ≥600 chars** folds into a `▸ N 行・M 字` chip: click the chip or `▾` to toggle; `Enter` always submits the full text |
| `/vim` | **vim editing mode toggle** (per-session, not persisted): shows an `INSERT` badge, `Esc` to `NORMAL`, `i/I/a/A/o/O` back to INSERT. NORMAL keys below |
| typing | **replaces the whole selection when one exists** (like a standard editor), cursor lands after the inserted text |
| right-click / `Ctrl+Shift+V` | terminal-native paste (newlines inserted as-is) |
| `Esc` (input) | closes layer by layer: help → **image preview** → command menu → file menu (only the current `@` token) → leave the held-queue selector → **clear selection if any (text stays)** → collapse the draft editor → unfold a pasted block → remove context chips → interrupt and hold queued messages (ordinary draft kept; no automatic re-send) → clear non-empty idle input → double-press on empty idle input = time-travel |
| double-press `Esc` (empty idle input) | **time-travel rewind** (press twice within 3 s) |

**vim NORMAL keys**: move `h/l` `j/k` `0/^/$` `w/b`;
delete `x/X` `dd`/`d$`/`d0`/`d^`/`dw`; `u` undo, `Enter` send.
Unrecognized keys are ignored, `Esc` does nothing, clear with `Ctrl+C`/`dd`.

### 2.5 Navigation / modes

| Key | Action |
|---|---|
| `Shift+Tab` | cycle session mode (default → plan → full access); mounted third-party permission presets follow in registry order at the end of the cycle |
| `Shift+↑` | message selection mode (`↑/↓` move, `Enter` expand one, `Esc` exit) |
| `Ctrl+T` (⌘T) | open the trace scene (same as `/trace`) |
| `Alt+R` | on the launchpad, **continue the most recent session** (same as the `Continue "…"` entry; bound only while the launchpad is up, no-op when there is nothing to continue). Remappable in `/settings` |
| `Alt+S` | one-key star (same as `/star`; the splash's star line is clickable too). Remappable in `/settings`; a short "the whale girl catches the star" celebration plays on success. Replay it any time with `DSH_TUI_STAR_MODAL=1 dsh-tui`; preview the splash star line with `DSH_TUI_STAR_LINE=1 dsh-tui` (preview env vars, ledger untouched) |

### 2.6 Mouse (fullscreen mode; drag/double-click/triple-click select-and-copy)

| Action | Effect |
|---|---|
| left-drag | select text, **copy on release** (OSC 52 + system clipboard tools as fallback), keep the selection after copying; a new selection replaces it |
| double-click / triple-click | select word / line, copy immediately |
| wheel | scroll the message list (±3 rows/notch); **with a text selection, pan the selection with the content** |
| in the input box | drag / Shift+click / double-click build a selection; `Backspace`/`Delete` delete it, typing replaces, `←/→` collapse, `Esc` clears only the selection, `Ctrl+C` copies it |
| `Esc` | clear the selection (no copy) |
| single-click | message row = expand/collapse · web links open in the browser when the TUI handles the click · for file paths see [Remote file links](interaction.en.md#remote-file-links) · 「加载更早消息」/StickyHeader/「↓ N new」= load/jump |
| hover truncated content | hover ~600 ms to show full content in a popover; no popover while dragging a selection |
| keyboard selection extend | with a selection, `Shift+←/→/↑/↓/Home/End` extends/shrinks (wraps across lines) |

### 2.7 Per-scene keys

**Questionnaire (model ask_user_question)**

- `↑/↓` select, `Space` multi-select, `Tab` jump to custom answer, `Enter` submit; `←/→` switch question (no submit, draft kept); `Ctrl+V` paste, `Ctrl+K` fold.
- Page through question text and details with `Alt+Up` / `Alt+Down` (remappable in `/settings`), or use the wheel over the body in fullscreen. Options and answer focus stay in place, and OAuth links remain readable in full.
- `Esc` back from question 2 onward, cancel the whole batch on question 1; `Ctrl+C` cancel on any question. On the input row, `←/→` move the caret first and switch questions only at the text edge.

**Plan review**

- `↑/↓` move, `1`/`2` quick pick; typing = fill feedback (`Ctrl+V` paste, `Enter` submit); `Esc` interrupt; **approve must have no feedback**.

**Tool approval**

- `↑/↓` move, `1` allow (this time only), `2` deny, `Enter` submit; `Esc`/`Ctrl+C` deny.
- Very short terminals use a compact layout that preserves decision rows and the footer; `Alt+Up` / `Alt+Down` pages through the full title, command and reason.

**Session manager** (`/resume`, `/home`, `/agentview`, `/bg`, `⌸` at the input line start — the same screen)

- Layout: left workspace column, right session column; ≥84 columns side-by-side, narrower hides the workspace column.
- Switch column `←/→`; move `↑/↓`/`PgUp`/`PgDn`; **typing = live filter** (by title/dir/branch/model).
- Full-text search (DSH 0.4+): with a registered workspace selected, a non-empty query waits ~150 ms and searches that workspace's history (title, prompt, reply, thinking, tool calls and results, as indexed by the host; current workspace only, never global). Matching rows show a field tag and highlighted snippet, and body-only matches supplement the list under the same visibility and occupancy rules. A light `Searching…` / `Indexing…` indicator appears beside the filter while the first index builds and repeats the query with backoff to merge newly indexed hits (at most 5 retries from the UI) until it completes or settles; once the budget is spent it shows `Indexing incomplete — refine to refresh` while keeping merged hits, and editing the query, switching workspaces, or pressing `Esc` starts a fresh query and clears it. Failures show a controlled error, and a hint asks to narrow the query when matches exceed the cap. Changing the query, switching workspaces, or pressing `Esc` cancels in-flight work and retries. Legacy hosts, non-DSH backends and unregistered groups keep local filtering.
- Multi-folder workspaces (DSH 0.4+): the rail merges registrations that share a main folder into the first registry entry; sessions stay grouped by their own `cwd` and each session appears once (a historical session whose own `cwd` is a workspace's additional folder appears only in its `History only` row, never merged or duplicated under the main workspace). A row with additional folders shows `+N`, and `⚠` when a stored folder is unavailable. Pick **Manage folders** from the workspace menu to edit the ordered list: `[Main folder]` marks the first row and `[Unavailable]` a missing folder; `a` adds a folder (`~` and relative paths resolve against the **current staged main folder**), `d`/`Delete` removes a non-main folder, `m` makes the focused additional folder the main one (**new sessions only — existing sessions stay put**), `Enter` saves and `Esc` backs out. A failed save (missing or duplicate folder) keeps the editor and your edits open with the error shown inline.
- Enter `Enter` (row 0 = new session in that workspace); new `Ctrl+Enter`/`Ctrl+N`; stop background session `Ctrl+X`.
- `Ctrl+L` reload · `Enter` on the rail opens the action menu · `Esc` close hint → clear filter → leave.
- Source tabs: when Claude Code / Codex / Grok Build / zcode have conversations on this machine, tabs appear on the right of the title row; switch with `Tab`/`Shift+Tab` or a click.
  On a source tab `Enter`/click imports just that conversation and opens it (one imported before opens directly); a missing working directory is reported and nothing is imported; `Ctrl+L` rescans the source.
- Mouse: click a session row = enter, click `★`/`☆` = toggle pin only, right-click a workspace row = action menu.
- Empty input + `←` (or `/bg`) = send to background and open this screen, session keeps running.

Switching sessions just parks the current one — the running turn keeps going.
A session taken by another terminal shows red with `占用 pid <pid>`
and can't be entered; it recovers after that terminal exits.
Fixed items live in `~/.dsh-tui/session-pins.json`.
The workspace menu has four items — edit / new here / rename / remove from list (**removes the entry only**, directory and session log stay) — plus **Manage folders** when the host exposes DSH 0.4+ workspace environments.
After removal, a directory with past sessions remains in the rail as "History only"; the heading counts registrations and history directories separately, and a success notice confirms the removal.
A "History only" row offers edit and new here; rename and remove apply only to registered workspaces.

**Image preview** (open by clicking `[Image #N]` in the input or a thumbnail in the transcript)

- `←/→` previous / next; bottom-button zoom: `适应`/`100%`/`200%`/`400%`/`800%`;
  drag or wheel to pan.
- `Esc`/`Ctrl+C`/`Enter` or click outside to close.
- Press `o` or click the bottom "Open original" row to open the original file in the system viewer. When terminal graphics are unavailable, the preview stays compact with the local path and `o` shortcut.

**IDE selection** (VS Code companion extension `dsh-tui-vscode`, needs ≥ 0.7.0)

- Select code in the editor → a `⧉ N lines selected` badge appears **live** under the input, and the selected lines are **auto-attached** to context on submit.
- The transcript shows a 「⧉ Selected N lines from <相对路径>」
  indicator line (text from the editor, unsaved changes included).
- No IDE installed/connected → skipped automatically, nothing else affected (see [vscode.md](vscode.md)).

**History search (Ctrl+R)**
Lists only inputs from the current project (the session's working directory), plus unscoped history from before the upgrade.
`↑/↓` select · press `Ctrl+R` again or `↓` for next · `Enter` fill · `Esc`/`Ctrl+C`/`Ctrl+D` cancel

**Trace scene (Ctrl+T / /trace)**
- `↑/↓`/`PgUp`/`PgDn` move · `←/→` (or `h`) switch timeline/hotspot · `g`/`G` top/bottom · `q`/`Esc` exit
- `[`/`]` jump failure · `{`/`}` jump turn · `m` cycle projection · `Enter` expand details (`j`/`k` page) · hotspot `t` sort
- `/` query line (prefixes `tool:` `kind:` `turn:` `err:` `run:` `>10s` `tok>1k`)

**/settings panel**
`↑/↓` move · `Enter` expand/toggle/edit · `←/→` cycle a field that has options (booleans still only respond to `Enter`) ·
`Tab` / `Shift+Tab`, or a click on the tab strip in fullscreen, switch **pages** (General plus the pages a plugin declares; hidden when only one page exists) ·
changes save automatically, `Esc` exits

**/btw panel**
`↑/↓` scroll · `Space`/`Enter`/`Esc` close · `c` copy answer · `Esc` cancels while waiting

**/effort slider**
`←/→` adjust live (Esc does not revert) · `Enter`/`Esc` done

**@ file completion**
`@` triggers anywhere in the message · `↑/↓` move · `Tab`/`Enter` accept · directories drill down ·
`Esc` closes only the current token menu
- **Two query modes**: path-like input (`@src/` `@./` `@~/` `@D:\`) lists only that directory;
  plain fragments use **fuzzy subsequence match** (`@ink` hits `src/ink/Box.js`).
- Image paths auto-become `[Image #N]` attachments.

**Subagent panel (Ctrl+A)**
`↑/↓` browse · `Enter` view details · `Esc` close; details page `←/→` page, `X` interrupts while running; subagents render as live card rows. The panel mirrors every child this session dispatched — `subagent`/`send_message` runs, continuable re-dispatches (each new run resets the row), and workflow/ralph members — and re-folds durable discovery facts from the session log on resume, so restarting no longer blanks it. Historical rows without live timing show a `⚪` state instead of a fake duration.

The token reading on the card, in the Ctrl+A panel and in the Agent View workbench rail is the child's **whole-session total** (uncached input + output + cache read + cache write), rendered compact and lowercased (`10.8m tok`; the `tok` unit is never translated); only the detail page splits it into two rows — the cumulative total with its four buckets, and the last request (uncached input + output). A backend that reports only a single run total (Claude/Codex) has no per-request sample: that total shows in the cumulative field and the detail page has no separate last-request row. After a restart the total is backfilled from the local persisted stats and the last request from a bounded read of the tail of the child's log, both on demand; a reading that cannot be read shows `—` instead of a fabricated 0.

**Double-press Esc time-travel (rewind)**
List `↑/↓` + `Enter` to confirm · confirm page `Enter` rewind / `Esc` back · only `Esc` responds while a plugin decision is pending

### 2.8 Side panel

`Ctrl+B` (remappable under `/settings` → `Shortcuts`) expands a panel column to the right of the
chat: a capsule tab bar on top, the active panel in the middle, a key-hint row at the bottom, and a
one-column seam between the two surfaces.

- **Three states**: **split** (chat ≈ 68% plus the panel; `+`/`-` resize by 4 columns), **collapsed**
  (the layout is byte-identical to before), **zoom** (the panel takes over and the chat column keeps
  its minimum width).
- **When it splits**: `fullscreen` plus a content width of ≥93 columns (≈97 terminal columns at the
  default page margin); narrow terminals, inline mode and the expanded draft editor fall back —
  `/jobs` and friends keep their full-screen panels there, while `Ctrl+B` and `/panel` do not split at all.
- **Focus model**: one keyboard focus at a time; while the panel holds it, its frame and the seam
  brighten together. `Ctrl+B` is three-state: closed → open and focus the panel; open but
  chat-focused → focus the panel; panel-focused → close and return to the chat.
- **Panel keys**: `Esc` steps back to the input (the panel stays open) · `←`/`→` or `[`/`]` switch
  panels (holding a key switches only one panel and stops; a fresh press after release switches again; in the btw composer, holding `←`/`→` still moves the caret and stops at the edge until a fresh press) · `1`-`9` jump to the Nth · `z` or `Alt+Z` zoom · `+`/`-` resize (`+` widens the panel by 4 columns) · `↑`/`↓`/`PgUp`/`PgDn`
  go to the active panel (jobs selects and scrolls with them; the todo panel scrolls a long goal with `↑`/`↓`). Keys the panel does not take never
  reach the chat, while `Ctrl+C`/`Ctrl+D`/`Ctrl+L` and the other Ctrl combos still do.
- **Mouse**: click the chat column to focus the chat, click the panel column to focus the panel;
  clicking a tab on the bar switches to that panel (hover highlights it), and the `⤢` on its right
  edge blows the active panel up to the full screen. Hovering over the seam highlights it; hold
  the left mouse button and drag it left to widen the panel or right to narrow it. Chat keeps
  at least 64 columns and the panel at least 28. Dragging exits zoom, preserves keyboard focus,
  and keeps the width for the current session. Text drags starting in chat select only chat;
  drags starting inside the panel can select panel text.
- **Panels**: by default (`sidePanel.panels: '*'`) every panel is enabled — the nine built-ins plus plugin panels registered later; change it in `sidePanel.panels` or the `/settings` checkboxes. `todo` (Goals/Todos — with a split it moves here from above the input; a long goal wraps to the panel width with its phase on a separate row, and `↑`/`↓` or the wheel scrolls the whole goal and every todo when the panel is focused), `jobs`
  (background jobs; clicking a job card in the transcript focuses that job here), `agents`
  (subagent dashboard and detail: Enter opens the detail, Esc steps back), `plugins`
  (plugin bundles grouped by installed/experimental/base: click or `Enter` expands inline details, `m` or the right-click menu enables/disables/removes via the existing confirmation/rollback flow, `i` prefills `/plugin install`; when the host has no plugin service the panel shows a centered explanation and `d` prints the full diagnostics), `companion`
  (the pet — its mood follows
  the session, click for a heart, Enter to poke; the `dsh-tui.companion.skin` setting offers
  deepy (default, the fan-made deepy whale kit) or whale), `info` (model, effort, mode,
  permissions, context usage, cache hit, tokens, TPS, spend, working dir, session title and id),
  `trajectory` (the session's wake band + ledger + inspector: ↑/↓ select, Enter expands, Tab
  switches to the hotspot view — ←/→ always stay the host's panel-cycling keys), `workspace`
  (working-directory overview; Enter opens the full workspace home), `btw` (follow-up threads, also opened by `/btw`).
- **Task timeline** (`task-timeline`, DSH only): appears while the session has a plan from the experimental
  `@deepseek-ai/dsh-timeline` plugin (enable it in the `plugins` panel or `/plugin`) and goes away with it; a
  successful `/timeline` opens it. Header: plan selector (◆ the plan the agent is using, `t`/`T` switch plans),
  weighted progress bar (done / active / blocked / pending) with leaves done, `Tasks · Reports n` tabs (`Tab`).
  Tasks: `○` pending, `●` active, `‖` paused, `⊘` blocked, `✓` done, with own priority and percent; `Enter` shows
  steps, weight, time left, inherited priority, the latest note, details, the last pause/resume request and
  discussions. Actions (sent to the plugin's own service, results as notifications): `p` then `0`–`3`/`x`
  priority, `Space` asks the agent to pause or continue the task (on "Whole plan": the plan), `a` leaves a note
  (also on a report; up to 4000 characters, `Ctrl+V` pastes; the editor stays open until the note is saved),
  `d` twice removes the plan (only while the agent is idle, like importing one with `/timeline @file`).
  `PgUp`/`PgDn` page through a long focused task or report before moving on. Reports group by level with
  progress, open questions and things you can do. Without the panel on screen (narrow terminal, inline mode,
  another panel active) a one-row progress strip sits above the input. With an explicit `sidePanel.panels`
  list, tick `task-timeline` to show it.
- **Pet (companion) details**: the pet sits at the BOTTOM of the panel with a status area above
  it (mood · subagent/session counts · current animation). Interactions: clicking its left/right
  half pokes it (poke-left/right), three rapid clicks tickle it, **holding and dragging walks it
  around the whole panel with the pointer (release springs it back home)**, hovering makes it look
  toward the pointer; Enter also pokes. Job-done / interrupted notices are spoken by a speech
  bubble above its head — while the pet panel is the ACTIVE panel the toast above the input box
  does NOT repeat it (toasts return on any other panel; error-colored notices always toast). Moods
  are debounced: fast tool calls no longer flicker the animation (leaving the working state takes
  ~1.5s to settle; approvals and errors still preempt instantly). Subagent/session counts switch
  the music / conducting / building ensemble animations. When the column is too narrow even for
  the compact form the pet hides, leaving one line: "So cramped! {{name}} is hiding for now~".
  The `dsh-tui.companion.skin` setting picks one of three: `deepy` (default, the fan-made whale
  kit), `whaleGirl` (the whale-girl sticker pack — 22 animations that react to pokes, tickles and
  drags, plus its own hearts and thumbs-up) or `whale` (the splash's pixel whale). **On terminals
  with an image protocol (kitty/sixel) whaleGirl renders at native 240px with all 267 frames**
  (transparent float, decoded on demand); without one it falls back to the character-art form.
  The splash uses these skins only under the DeepSeek brand: `deepy` and `whaleGirl` replace the maid portrait; choose `whale` and enable Maid portrait to use it. Claude uses its own artwork; Codex uses its own raster portrait or the maid character-art fallback. Both brands ignore these settings for splash artwork. See the [precedence table](configuration.en.md).

| Subcommand | Effect |
|---|---|
| `/panel` | Open the panel picker (↑↓ to choose, Enter opens and focuses) |
| `/panel toggle` | Really open / really close (closing returns focus to the chat) |
| `/panel focus` | Open and focus the panel |
| `/panel zoom` | Open and zoom the active panel |
| `/panel <id>` | Open a panel by id: `todo` / `info` / `trajectory` / `jobs` / `agents` / `workspace` / `btw` / `plugins` / `companion`, plus `task-timeline` while a timeline exists (completion lists the enabled ids) |

- Views that used to be full-screen-only now also live in the sidebar: with the split up and the
  matching panel enabled, `Ctrl+T` / `/trace` open the trajectory panel and `/home` opens the
  workspace panel; the `⤢` on the panel bar puts them back on the whole screen (`⤢` is the mouse
  path — the keyboard equivalents are each view's own full-screen shortcut: `Ctrl+T` trajectory,
  `Ctrl+A` agents, `/jobs` jobs, `/home` the workspace home).
- Temporary plugin panels show their readable title and a unique number for this run. Their checkboxes change only the running UI, without saving a preference. Remove old `actN:panel` placeholders and select the current panel again.
- Settings: the **Side panel** group in `/settings`, or
  `dsh-tui.sidePanel.{splitEnabled,open,ratio,panels}` (see the
  [configuration reference](configuration.en.md#tui-configuration)).
- **tmux users**: `Ctrl+B` is tmux's default prefix, so tmux swallows it before the TUI sees it —
  remap `sidePanel` to another combo (for example `alt+b`) under `/settings` → `Shortcuts`.

## 3. Command reference

The command menu = built-in commands (aliases included) + DSH registry commands (`/plan` `/goal` etc.) + the skill catalog
(completion only, hidden from the `/help` menu). `/lang` switches the UI and command descriptions between English and Chinese.

### 3.1 Session

| Command | Args | Effect |
|---|---|---|
| `/new` | none | start a new session (no confirmation; the old session stays under `/resume`) |
| `/resume` | none | open the **session manager** (workspace + session columns, live filter, pins, cross-workspace): switching just **parks** the outgoing session — it keeps running in the background and the active turn is not interrupted (like `/tree`: neither browsing nor switching cuts a running turn short; on the Claude backend a mid-turn switch is refused instead) |
| `/home` / `/agentview` / `/bg` | none | the same session manager (`/home`=workspace view · `/agentview`=hosted session state · `/bg`=send to background and open, alias `/background`) |
| `/tree` | none | session fork tree: hover to preview, click to rewind / fork / switch branch |
| `/fork` | none | copy the current session into a resumable clone (original unaffected); a DSH copy with history records its source and belongs to the same session family |
| `/restart` | none | restart the process and resume this session. Allowed mid-turn too: the running turn is interrupted and queued input comes back as held messages with their images (nothing is sent until you press ⏎ on the dock); if a tool ignores the interrupt and the process cannot shut down cleanly, it exits after ~5 s and prints the command that resumes this session |
| `/kernel` | none | kernel picker: switch between DSH, Codex and the experimental Claude backend; remembers the pick and restarts into a new session (rejected mid-turn); see [Claude backend](claude-backend.en.md) |
| `/dsh` / `/codex` / `/claude` | none | directly choose the named kernel through the same checks and restart flow as `/kernel`; the current kernel does not restart, a running turn blocks switching, and missing Claude opens the install wizard |
| `/rename` | `<新名称>` | rename the current session (no arg shows the current title and usage) |
| `/recap` | none | recent-activity summary (one line) + suggested title; press `a` or click to apply the title. With `dsh-tui.recapOnOpen` (default on), opening/resuming a session auto-shows a divider + `回顾：` summary line at the bottom; hover to view actions, click to expand, gone after the next message. Model and reasoning effort can be set independently under `/settings → Auxiliary models` (DSH) |
| `/workspace` | `resume` / `dirs` / `add-dir <path>` / `remove-dir <path>` / `rename <name>` / `open <path-or-URI>` | manage workspaces and their folders; `add-dir` / `remove-dir` take effect on the next turn (`remove-dir` refuses the main folder — make another folder main in **Manage folders** first); `open` accepts an absolute path, file URI, or plugin scheme |
| `/clear` | none | clear the current session view (reset expand/selection state) |
| `/compact` | none | compact session history (prompts when nothing to compact) |
| `/export` | none | export the session as Markdown to the project the session opened in (an Agent `working_directory` cd does not move it) |
| `/copy` | `[N]` | copy the latest assistant reply (raw Markdown) to the clipboard; `N` = Nth-latest reply (1 = latest, default 1); refused while the reply is still streaming, and asks for `/export` when a folded reply cannot be restored |
| `/btw` | `<问题>` | side question: single turn, no tools, doesn't interrupt the main turn, not written to history |
| `/trace` | none | open the trace scene (same as `Ctrl+T`) |
| `/rewind` | none | rewind selector (same as double-press Esc on empty input); **a running turn is cancelled first** |
| `/exit` (alias `/quit` `/q`) | none | exit dsh-tui |

### 3.2 Status and diagnostics

| Command | Args | Effect |
|---|---|---|
| `/context` | none | loaded-context detail (instructions/runtime context/skills/tools etc.) |
| `/status` | none | model+effort, working/idle, session id, dir+git branch, token, cache hit rate, context percentage, session title |
| `/cost` | none | token usage + cache hit rate + a session estimate (subagent usage included) split into main/subagent; unofficial or unlisted models show tokens only and are marked unpriced (**an estimate — the platform bill is authoritative**) |
| `/balance` | none | DeepSeek official account balance (free read-only API): summary line + hover detail (same session-estimate split: main/subagent/unpriced), click refresh, `×` close |
| `/config` | none | config sources: `cordis.patch.yml` path, launch method, model routing |
| `/doctor` | none | environment check |
| `/migrate` | `[agent] [--dry-run]` | import conversation history from other coding agents (claude-code/codex/omp/zcode/grok-build); runs in a child process — see [Session migration](migrate.en.md) |
| `/init` | none | create `AGENTS.md` in the working directory (created / exists / failed) |
| `/agents` | none | subagent list for this session |
| `/team` | `status` (default) \| `on` \| `off [force]` | Agent Teams: `/team` (or `/team status`) reports the session's saved selection, the service and this session's subagents; `/team on` / `/team off` save the Team selection for this root session and its whole subagent tree (it survives restarts). Switching off neither stops subagents nor deletes tasks; while subagents are still running, `off` asks first — confirm with `/team off force`. On DSH 0.4+ hosts exposing the `agent-team` settings namespace, `/team on` / `/team off` also saves `agent-team.defaultEnabled` and the report notes that new sessions will inherit this state; a failed save only warns and leaves the current session's switch in effect. On an older host (`0.2.2-rc.1` and earlier) the switch stays `/plugin enable\|disable @deepseek-ai/dsh-experimental-agent-team-profile`, and `/team` only reports plus points there |
| `/jobs` | none | background-task panel: status/runtime/exit-code tracking, `↑/↓` select, `k` stop; while open, `Esc` **closes only the panel** and won't interrupt the turn (close the panel first, then `Ctrl+C`); job cards, panel titles, the status-line hover summary and completion notifications prefer the job's human-readable `description` with the raw command in the expanded detail or secondary line (blank or missing falls back to the label), and foreground `attached` jobs stay out of the roster and transcript cards until promoted |
| `/settings` | none | open the plugin settings editor (namespace read/edit) |
| `/setup` | none | re-run the first-run guide (accounts & models / language+theme / model+workspace / shortcuts) — same screen as the very first launch |
| `/help` | none | shortcut + command help menu (`?` entry) |

### 3.3 Model / display

| Command | Args | Effect |
|---|---|---|
| `/channel` | none | relay channel profiles (Claude backend only); **import / add / manage and any switch that needs a process restart are refused while a turn runs** (the picker itself still opens), see [Interaction](interaction.en.md#channel-profiles-channel-claude-only) |
| `/model` | none | model selector; **switch within the same session** (ID, history, and title kept; the next request uses the new route), choice persisted to `~/.dsh-tui/model.json` |
| `/effort` | `status` / `<id>` | reasoning effort: no-arg slider (`←/→` adjust); `status` current level; `<id>` set directly. Persisted to `~/.dsh-tui/effort.json` and reused by the next launch (it outranks the cordis.yml `effort` default); new-session start level follows /settings `effortDefault` (§5.3), with a launch-scoped `DSH_TUI_EFFORT` (or `dsh-tui --effort`) outranking saved preferences for that launch without writing them |
| `/thinking` | none | extended-thinking display toggle (thinking expands item by item while streaming) |
| `/tokens` | none | three separate figures, never two different quantities side by side: **this request**'s upload (input + cache read + cache write — the harness's four buckets are disjoint), the **session totals** (uncached input / output / cache read / cache write), and **context occupancy** |
| `/activity` | `frames <名>` / `status` | working-status animation: no-arg selector, `frames <名>` sets directly (includes `random`), default `moon8`. Persisted to `~/.dsh-tui/working-activity.json` |
| `/preset` | `<id>` / `status` | agent preset: `standard` / `chat` (DSH 0.4) / `ptc` (old 0.1.1 name `code`) / `minimal` / `cordis`; **cannot switch an already-started session**. Persisted to `~/.dsh-tui/agent-preset.json` |
| `/theme` | `<名字>` / `status` | theme: no-arg selector; `<名字>` switch directly; `status` current theme (auto appends the OSC 11 result). Persisted to `~/.dsh-tui/theme.json` |
| `/color` | no-arg / `<名>` / `status` / `reset` | session accent color: no-arg opens the palette (`↑/↓` pick, `Enter` apply); `<名>` set directly; `reset` back to default. Colors `red/orange/yellow/green/blue/purple/pink/cyan`, saved per session |
| `/lang` | `en` / `zh` / `status` | hot-switch UI language. Priority: `DSH_TUI_LANG` > profile config (legacy: settings.yaml user layer > cordis.yml) > persisted |
| `/vim` | none | **vim editing mode toggle** (see §2.4): input switches to vim keys, per-session, not persisted |
| `/panel` | `toggle` / `focus` / `zoom` / `<panel id>` | side panel: toggle / focus / zoom / switch panels; states and subcommands in §2.8 |

### 3.4 Account / policy / extensions

| Command | Args | Effect |
|---|---|---|
| `/provider` | none | interactive model-provider wizard (add / edit / delete; standard-profile account sign-in includes DeepSeek on DSH 0.2.0-rc.1+, plus ChatGPT/Codex / Claude / Grok and, when supported by host pi-ai, OpenAI direct / Meta Muse) |
| `/auth` | `status` / `login [provider]` / `logout <provider>` | inspect account status, sign in, or sign out (`deepseek-account` for DeepSeek; `openai-codex` / `anthropic` / `xai` for pi-ai subscriptions; newer pi-ai also `openai` / `meta`) |
| `/login` | none | credential status (source, store writability, base URL; account states are listed when the OAuth module is mounted) |
| `/logout` | none | logout notes (env source: delete the variable and restart) |
| `/permission` | none / `<preset>` / `status` | view/switch permission preset and policy (no arg opens the selector) |
| `/add-dir` | none | file-policy scope notes (rooted at the working directory) |
| `/hooks` | none | placeholder: notes when DSH hooks aren't mounted in the composition |
| `/mcp` | none | MCP connection state (tools grouped as `mcp__服务器__工具`); shows a `cordis.patch.yml` snippet when unconfigured |
| `/skills` | none | skill-catalog selector (name+source+blurb); Enter fills a direct-call skill as `/name ` |
| `/plugin` | `list` · `diagnostics` · `install <spec>` · `remove <bundle>` · `enable <name\|id>` · `disable <name\|id>` · `check <dsh-plugin.json path>` · `info <id or spec>` · `registries` | `list` shows the plugins you added, without the other installation-supplied bundles, and lists the experimental features this app knows how to drive (off by default) with their switch and usage; `diagnostics` always prints the full diagnostics (trust banner + host descriptor + authorization matrix + ledger + the profile's bundles and rows); bare `/plugin` opens and focuses the `plugins` side panel when split is available, enabled, and the host provides the plugin service, otherwise it falls back to that report — a host without the service shows the centered explanation in the panel and `d` prints the report; `install <spec>` installs a plugin into this profile — a pre-install notice and a trust confirmation, first-party packages on the packaged feed skip the confirmation, `esc` closes the pane (during an install it attempts cancellation and waits for writes to settle; if too late, it waits for completion; exemptions already written remain), blocked build scripts are approved in the pane, and an incompatible version can be exempted for that exact version; `remove` / `enable` / `disable` are the lifecycle actions — a bundle name is matched exactly and before any row identity, which is then `entryId` / `patchId` / module name; a module name matching multiple rows requires a specific row ID; gate 2 refuses the bundle providing this app, the host layer `dsh-base` and this package's own rows, with a reason and no service call at all, while every enable and removal asks first because installed sources cannot be verified. **These three have no cancellation**: `esc` only closes the pane, the write finishes and reports itself into the transcript, and a removal never deletes your own data under `~/.dsh-tui` (any residue is reported once). `check` validates a manifest and reports compatibility, `info` describes an installed bundle or an install spec, `registries` lists where installations ask |
| `/update` | none | align the TUI, global dsh engine and global launcher as one set (launcher alignment is normally best effort; a failure after the engine advances blocks the restart and prints a repair command), verify it, then auto-restart and resume the session (only via `dsh --profile`; rejected mid-turn; refuses when the new TUI's peer range does not support the current engine: a below-range engine with a proven install is aligned first (the command is printed; an unavailable install gets repair guidance), while an above-range engine waits for a TUI release that declares it (never downgraded) — see [Update to the latest version](getting-started.en.md#update-to-the-latest-version)) |
| `/terminal-setup` | none | terminal setup advice (Windows Terminal ≥110 columns, paste keys) |

### 3.5 Skills

dsh-TUI ships no generic skills; `/skills` browses skills DSH discovers, and a direct-call skill joins the command menu as `/name` (see §4.8).

### 3.6 Placeholder commands

`/connect`: placeholder — DSH has no remote-connection mechanism yet.

### 3.7 Registry commands (from the DSH ecosystem, merged into the `/` menu)

| Command | Effect |
|---|---|
| `/plan` | `[off\|message]` plan mode; `/plan off` exits |
| `/goal` | set/view the session goal |
| `/feedback` | submit usage feedback |
| `/permission` | view/switch presets from the DSH `permissionPresets` registry (third-party presets in registry order) |

> These commands come from the DSH command registry; this repo only merges them into the menu, completes, and dispatches.

## 4. Session workflow

### 4.1 Session lifecycle

| Action | Command/Key | Notes |
|---|---|---|
| New | `/new` | no confirmation — the old session is persisted, always reachable via `/resume`; also clears the resume marker |
| Resume | `/resume` (same as `/home` `/agentview` `/bg` and `⌸` at the input line start) | the three-in-one **session manager**: `←/→` switch column, type to filter, `Enter` enter, `Ctrl+N` new, `Ctrl+X` stop background session, `★`/`☆` pin. Switching just parks the session, the turn keeps running; a session taken by another terminal shows red and can't be entered (see §2.7) |
| Rename | `/rename <标题>` | rename immediately and persist (writes a session/title event, readable back in the session manager) |
| Compact | `/compact` | trigger DSH compaction manually; **rejected mid-turn** if the preset supports compaction; the compaction point renders as a Divider summary row |
| Export | `/export` | export Markdown from the full session log (thinking and tool-call sections), file `dsh-tui-export-<时间戳>.md` in the session's opening project cwd (an Agent `cd` does not move it) |
| Clear | `/clear` | clears the view only, never the session log |
| Stop | session manager `Ctrl+X` | stop the **background** session under the cursor; the session the current terminal is using can't be stopped (exit the whole TUI with `/exit` or double-press `Ctrl+C`) |
| Exit | `/exit` (or `/quit` `/q`) | double-press `Ctrl+C` or `Ctrl+D` also exits when idle; mid-work, press `Ctrl+C`/`Ctrl+D` again to force quit when the interrupt won't settle |

Command-line resume: `dsh-tui --resume` (last session) / `dsh-tui --resume <id>` (specific session).
`-c` / `--continue` are equivalent. Startup recovery only ever targets **the backend this
launch selected**: a backend with no last session, or a derived target belonging to a
different backend, refuses with a clear error and exit code 1 — no silent cold start, no new
session (safe mode's "retry normal startup" degrades to a warning plus a cold start, see the
[README](../README.md)).

Permanent deletion on DSH 0.4+ goes through the host's `workspaceRegistry.deleteSession`: it
cascades subagent/side sessions, asks `workspace/session-stop` to stop and release live handles
this process holds for the targets, and after success (and whenever the host announces
`workspace/session-deleted`) clears local listing cache, MRU, agent-view ledger and resume
target for every deleted session; occupancy/origin/release-timeout/unsupported/storage failures
surface an explicit notice without deleting local state. Older hosts (≤0.3.0) keep the local
`deleteSessionLog` fallback.

### 4.2 Time-travel rewind (double-press Esc)

**Double-press `Esc` on empty input** (or `/rewind`) opens the rewind selector:

1. The selector lists **your own messages** (newest first), `↑/↓` + `Enter` to pick.
2. If the model is working: cancel the turn and wait for it to settle (up to 30 s).
3. The boundary is **before the turn** that message belongs to; **can't rewind past the first message**.
4. The system forks a new session and replays history to the rewind point, **puts the original message back in the input** for editing and resend.
5. The rewind branch stays in the `/resume` list, keeps the current model routing + the session's own preset.

### 4.3 Message delivery semantics (while the model is working)

Keys are in §2.1:
- `Enter` = a known `/` command (with or without arguments) runs as a command (its own gate decides while a turn is running); anything else **steers** (inject a next-step boundary, no interrupt)
- `Tab` = **follow-up** (queue after the turn)
- `Ctrl+Enter` = **interrupt** (interrupt and send)
- `Alt+Up` bring the last unhandled message back
- `↑` recalling a message that is still queued also withdraws that queued entry (same as `Alt+Up`, so the same text is not sent twice); once the running turn claimed it, only a notice appears
- `Esc` (with pending) interrupt and hold the queue in the stop dock (no automatic re-send; empty-draft ⏎ sends, ↑ selects one to edit)
- `/btw …` side question never interrupts the main turn

### 4.4 Side question /btw

`/btw <问题>`: one no-tool, single-turn answer reusing the current context,
**not written to history, no token counted**.
Panel `↑/↓` scroll · `c` copy · `Esc` close; in the sidebar panel's follow-up input, `Ctrl+V`/`Alt+V` pastes at the caret, and holding `←`/`→` only moves the caret (it stops at the edge until a fresh press switches panels).

### 4.5 Trace scene (Ctrl+T / /trace)

Full-screen view of the whole session timeline (doesn't pollute scrollback); keys are in §2.7.

### 4.6 Model switching and presets

Switching within a session requires DSH `0.1.2-alpha.3` or later; older versions prompt an upgrade so subagents cannot keep using the previous model. Parked sessions retain their selection.

- `/model`: selector. **Switch within the same session** (ID and history kept; the next request uses the new route);
  persisted to `~/.dsh-tui/model.json` and reused by the next launch (a `provider`/`model`
  pair in cordis.yml/profile is only the first-run deployment default).
- DSH provider tabs start with **Recently used**, and `Tab` / `Shift+Tab` switch providers; Codex and Claude show their catalogs directly without these tabs. All backends use `↑/↓` to select a model, `←/→` to adjust its effort, `Enter` to apply both, and `Esc` to cancel the draft. Click the available tabs, models, effort levels, or select/cancel hints; clicking an effort level immediately applies the focused model and that effort and closes the picker. The wheel moves model focus.
- Switching is rejected mid-turn.
- The presets are `standard` (default), `ptc`, `chat` (DSH 0.4, conversation with web tools), `minimal` (persistent shell, plus `read_image` and compaction on DSH 0.4),
  `cordis`. Removed built-in preset ids from older releases fall back to
  `standard` through the migration table and announce it once.
  **A session that already has messages can't switch** (blank-only): the choice only becomes the default for the next `/new`.
  This is a **kernel agent preset** deciding which tools the model can use; `/settings → Minimal UI` (极简界面) on the display side is unrelated.
- Cycle session mode with `Shift+Tab`: default (workspace-write + approval) → plan (read-only) →
  full (danger-full-access).
- Third-party permission presets follow in registry order at the end.
- **After approving a plan or `/plan off`, sandbox and approval policy return to the pre-plan state**.

### 4.7 Questionnaires and approvals

Keys are in §2.7. Key points:
- Questionnaire **last line is a free-input line** (typing submits together with the option label).
- Plan review **approve must have no feedback text**.
- When an approval and a questionnaire hang at once, **approval wins**.
- A background-session approval is tagged `来自后台会话 <会话 id 前 8 位>`.
- A waiting tool approval follows the Notifications switch to a system notification (title “dsh-TUI · Approval needed”; see `taskNotifications` in §5.3). With `jumpBack` on, clicking that notification jumps per host: Windows Terminal returns to that pane, ready to type; the VS Code integrated terminal only brings its window to the front; other hosts get a plain toast whose click does nothing. A native toast still queued is cancelled if the switch turns off, the session changes, or the approval is answered first.
- A pending question follows the Notifications switch the same way (title “dsh-TUI · Waiting for your answer”; the body carries the first question's header and question while the options stay in the panel; see `taskNotifications` in §5.3). Local wizard and sign-in questionnaires announce the same way; a subagent's question stays in the panel in this release; the 0.2.2 approval-intent asks are announced the same way. With `jumpBack` on, clicking that notification jumps per host the same way: Windows Terminal returns to that pane, ready to type; the VS Code integrated terminal only brings its window to the front; other hosts get a plain toast whose click does nothing. A native toast still queued is cancelled if the switch turns off, the session changes, or the question is answered first.
- A plan review follows the Notifications switch too (title “dsh-TUI · Plan review”; the body carries the question header and question, never the plan or its options; see `taskNotifications` in §5.3). It is the one notice that does not yield: the external notifier maps approvals and ordinary questions to its own notification but not a plan review, so yielding would leave only its generic idle notice, which never says a plan review is waiting. With `jumpBack` on, clicking that notification jumps per host the same way: Windows Terminal returns to that pane, ready to type; the VS Code integrated terminal only brings its window to the front; other hosts get a plain toast whose click does nothing. A native toast still queued is cancelled if the switch turns off, the session changes, or the plan review is resolved first.

### 4.8 Skills / registry / Goals-Todos

- `/skills` browses the skill catalog; a direct-call skill joins the command menu as `/name` (dsh-TUI ships no generic skills). In the single-line composer, any whitespace-bounded `/name` gesture in a message also opens matching skill completion: `Tab` or clicking replaces just that token in place, and `Enter` still sends the whole message; a line-leading `/name` keeps its existing completion and submit behavior.
- `/plan` `/goal` `/feedback` `/permission` come from the DSH registry, merged into the `/` menu.
- **Goals/Todos panel appears automatically**: when the model writes a goal/todo, it renders above the input
  (🎯 goal + phase badge + tree todo), no action needed; with a split it moves to the `todo` panel on the right (see §2.8).
  The goal bar keeps a one-line summary: hovering truncated goal text reads the whole objective (the right-column `todo` panel wraps the whole goal instead and scrolls), and a bare `/goal` prints the
  full status (objective, phase, rounds or budget, available commands) as a `/plugins`-shaped transcript block — inline mode has
  no pointer, so a long objective is read from that block.

### 4.9 MCP / Workspace / other

- `/mcp`: lists `mcp__服务器__工具` grouped by server;
  shows a `cordis.patch.yml` snippet when unconfigured.
- `/workspace`: `resume` / `dirs` / `add-dir <path>` / `remove-dir <path>` / `rename <name>` / `open <path|file:// URI>`
  (open and start a new session; folder changes apply from the next turn and need DSH 0.4+ workspace environments).
- `dsh-tui <path>` also accepts a workspace target; `dsh-tui path1 path2 ... [prompt]` makes `path1` the main folder and syncs the workspace to exactly `[path1, path2, ...]` (a single path or no path keeps stored additional folders). Folder arguments must be existing directories: tokens that are absolute, start with `~/`, `./`, or `../`, or contain `/` or `\` without whitespace are treated as explicit paths and explicit missing/non-directory paths are rejected before launch; any other token that is not an existing directory — including a phrase with whitespace such as `"fix src/index.ts"` — starts the prompt, and everything after `--` is literal prompt text.
- `/doctor` check: Node/platform, API key, model routing, cwd, context window, session storage, plugin host.
- `/provider` interactive wizard to manage model providers: add / edit / delete. Focus a model and press `Tab` to edit its context window, max output tokens, reasoning efforts, and image input; `Enter` saves to the provider draft, and cancelling the outer wizard leaves it unwritten.
  - The standard profile's built-in OAuth module offers **subscription sign-in** (ChatGPT/Codex / Claude / Grok; OpenAI direct / Meta Muse on newer pi-ai, no API key); `/auth login <provider>` also signs in, and `/auth logout <provider>` removes the stored OAuth credential.
  - DSH 0.2.0-rc.1+ delegates DeepSeek account browser authorization to the Host: run `/auth login deepseek-account`, then select the separate `deepseek-account` route with `/model`; `/auth logout deepseek-account` delegates sign-out to the Host. It does not change the `deepseek-official` API key.
- Non-env-variable API keys are written to `~/.dsh/.credentials.yaml` (0600), and the UI shows only `••••••`; pi-ai subscription OAuth credentials instead live in `$DSH_HOME/dsh-auth/credentials.json` (`~/.dsh/dsh-auth/credentials.json` when DSH_HOME is unset). The Host credential service owns DeepSeek account grants; they are not written to that OAuth file.
  - Custom endpoints need route name, API key, baseURL, and protocol (`openai-completions` / `openai-responses` /
  `anthropic-messages`).
- After add/edit, run `/model` to switch to the new route.
- `/init` creates AGENTS.md; `/agents` subagent list; `/login` `/logout` credential management.
- `/permission` `/add-dir` permission notes; `/hooks` `/vim` `/connect` are placeholders.

## 5. UI and status bar

An empty session shows the whale logo area at the top (scrolls away with the conversation):

- The chat title can **shimmer during its intro** even with header artwork off. When the pixel whale is visible, it plays a randomly chosen classic, heart or sleep animation. Use `/deepseek` to replay the intro in a chat where the intro is enabled.
- **Welcome idle animation** (`whaleIdle`, default on): fin, blink, tail wag, sleeps with Z after 10 s idle; **click to show a heart and wake it**.
- **Maid portrait** (`whaleGirl`, default off): under the DeepSeek brand, enable it with Companion skin set to `whale` to show the author-drawn maid — a **real raster** through Kitty/Sixel when available, with character-art fallback. **When the raster portrait is displayed, click her** to show the happy portrait for a few seconds; the first agent task freezes her reactions. Character-art fallback stays static. The `deepy` and `whaleGirl` skins take the slot instead; Claude uses its own artwork; Codex uses its own raster portrait or the maid character-art fallback. Both brands ignore these settings for splash artwork. See the [precedence table](configuration.en.md).
- After the first agent task, it freezes to a static frame (`/new` re-enters the welcome period).
- Text column right of the whale: `✦ dsh-TUI v版本号` →
  `DEEPSEEK / HARNESS` big text (bold glyphs, both rows the same width, one blank row between) →
  current model + effort → working directory → startup hint line.
- The big-text face rotates by **local date** (eight faces: bold / square / bevel / wide / dot /
  stencil / classic / slab): the same day always shows the same one, independent of launch time.
  To keep one face, pick it in `/settings → Splash font` (`splashFont`) — choosing a specific face
  pins it, choosing `Daily rotation` (the default) restores the rotation; it applies immediately.
- Out of the verified range, a **⚠ version-drift warning** appears (with the align command).
- Centered tagline under the whale: `探索未至之境！`.
- Narrow terminals climb down a ladder on the **content-area** width: **≥ 97 columns** whale + big
  text; **55–96** the big text alone (the whale goes first); **40–54** the whale alone; **< 40** a
  single plain `DeepSeek Harness` line. The thresholds follow the face width (97 columns is the
  6-column faces; the widest, `wide`, needs 113, and the 5-column `classic`/`slab` fit at 96).
- Pixel whale art and idle behavior ported from [dsh-ui-whale](https://github.com/lhh010/dsh-ui-whale) (author
  [@lhh010](https://github.com/lhh010)), with thanks.

**Long single-line fold** (default on)

- Text with **a single line over 1000 chars** folds into
  `… 已折叠 N 字符（点击或 ctrl+o 展开）` marker.
- Expand: **click the line** (tool card: click the card) to unfold, click again to fold; keyboard `Ctrl+O`.
- Thinking lines don't fold.

### 5.2 Bottom status bar (three rows under the input)

**Row 1 — context segment bar** (`/settings → statusBar.contextBar`, default on)

- Colored by content type (system / prompt / assistant / thinking / tools).
- Colored by content type (system / prompt / assistant / thinking / tools). **The used span's length is
  exactly the reading** (the 13k of `13k/64k`): the five segments only split that span by composition, so
  an over- or under-estimate can no longer draw the bar short or long.
- The composition comes from two layers: the harness's `contextBreakdown` projection (system prompt / the
  request envelope's tool schemas / every other visible node, injected context included) plus this app's
  local estimate, which alone splits the meter's message side into prompt / assistant / thinking / tool
  results (ASCII ≈4 chars/token, CJK ≈1.4, other scripts ≈2). A meter that predates the projection leaves
  the local estimate as the only source.
- The hover legend reports those same shares, attributed to the occupancy, so **the five segments plus
  free add up to the window** (`1.2k`-style abbreviations cost at most half a unit each) instead of
  reporting a second, smaller total. The estimates themselves **never** feed the occupancy total — that
  comes from the ctx reading below.
- When no content category can be attributed, the bar keeps one used block and both the bar and ctx
  hover details report its measured `used` count instead of five zero categories.
- The only text on the bar is the right-edge reading `13k/64k 19.5%` (narrow screens show only `19.5%`).
- The reading colors by usage: <80% gray-blue, **≥80% amber, ≥95% red**.
- Hover the whole bar for the legend: color block + name + token count (narrow screens shorten the names).

**Row 2 — status field row** (each field toggled separately, see `/settings`)
- left group: model → TPS → thinking → mode → ctx (**context occupancy** `19.5% (13k/64k)`: the SAME
  value the segmented bar, the working line's pressure prefix, `/tokens`, `/status` and the context-low
  warning read, sourced from the harness's own `contextPressure` projection — `projectedTokens ??
  pressureTokens`, i.e. what the NEXT request would occupy, so a compaction or a rejected request shows
  up immediately instead of waiting for one successful request; a bare `cordis.yml` composition without
  the meter falls back to the last request's billed usage) → cache hit rate (request/session by default) → tokens (`1.2k→340` input→output) →
  cost (`≈¥0.05 谷`, **a session estimate** that includes subagent usage, priced per
  each agent's model × peak/idle × cache components; hover splits main ¥ / subagent ¥ / unpriced N tok;
  unofficial or unlisted models show tokens only and are marked unpriced;
  **the platform bill is authoritative**)
- right group: git branch (**follows the workspace HEAD** — a checkout elsewhere reaches it within about a second, and a detached HEAD clears it) → working directory (compact mode shows the project name until the session moves, then `project›relative` for an in-project move and `project→path` for a move outside) → session title → short session ID (`#` + first 8 chars, for `--resume`)
- `statusBar.compact` merges the two sides into one row.
- **Cache scope**: `/settings → Status bar → Cache scope` (`statusBar.cacheScope`) selects `request`, `session`, or `both` (default). The pair `99.9%/85.6%` puts the latest usage sample first and session totals second. Some backends update the latest sample with post-compaction context usage. Each rate is cache-read tokens divided by input + cache-read + cache-write tokens; the session rate uses the accumulated buckets, not an average of request percentages. Below 80 available footer columns, `both` shows only the session rate. Page margins and the side panel reduce that width; with the default margin and no side panel, a terminal needs 84 columns for the pair. The info panel keeps the configured scope at any width. Hover details keep both scopes on the existing detail row when both are available. A zero total has no rate; a real cache miss still displays `0.0%`.
- **Plugin footer fields**: plugins may contribute fields via `ctx.tuiStatus.setField` (three slots: left group's tail / right group's head / right group's tail, with optional hover detail and fullscreen click); `statusBar.pluginFields` (default on) hides every plugin field at once without uninstalling anything.
- **Per-field control and order**: `/settings → Status bar → Plugin field list` (`statusBar.pluginFieldsOrder`) lists the fields in their three slot groups for individual ticking, with an `Advanced` row at the bottom for ordering. The value looks like `build,ci;git;pet` — exactly three `;`-separated groups, group index = slot, order inside a group = display order; a listed key follows its group (overriding the plugin-declared slot). Empty = show none; `*` (default) = all of them (future registrations included, in their declared slots and registration order). Entering the advanced row from `*` pre-fills the three-group skeleton, and saving it untouched keeps the mode; once a list is fixed, newly registered fields stay hidden until ticked.
- Default on: compact, model, thinking, cwd, contextUsage, cache, cost, goal, contextBar, pluginFields.
- Default off: tokens, tps, gitBranch, sessionTitle, sessionId, mode, activity, trajectory.

**Row 3 — hints / working activity + mini trace bar**
- Idle shows `? for shortcuts`, running `esc to interrupt`, selecting `esc to return to input`.
- Idle also shows the working-activity animation (`statusBar.activity` on), context ≥80% amber, ≥95% red (the same occupancy reading as the ctx field).
- Right-side **mini trace bar MiniWake** (`statusBar.trajectory`, default off): session projected as density glyphs, color per channel, failures red;
  degrades/hides on narrow screens.

**TPS gauge** (`statusBar.tps`, default off): streaming shows a live gauge + `N tps`, after the turn a sparkline;
speed **≥50 green / ≥20 yellow / <20 red**.

### 5.3 The /settings editor

`/settings` opens the plugin settings editor; **changes save automatically**, `Esc` exits directly.
On 0.1.7 the dsh-tui block writes to the active profile's `cordis.patch.yml`; older hosts use the settings.yaml user layer. Most settings apply live; fullscreen and image-preview need `/restart`.
Common items below, full list on the /settings screen. Most topics (**Appearance**, **Splash**, **Conversation**, **Rendering**) lay their fields right on the root page under small headers — no subpage round-trip to tweak them; only the genuinely block-like domains — **Formula**, **Status bar**, **Side panel**, **Shortcuts** — keep a subpage behind one root-page row; DSH sessions also get a dedicated **Auxiliary models** page (reachable with Tab; see below):

| Field | Notes |
|---|---|
| lang | UI language zh/en (locked when DSH_TUI_LANG is pinned) |
| fullscreen | fullscreen mode (default on); takes effect after `/restart` |
| launchpad | launchpad landing page (default on): an ordinary launch starts on the launchpad where the first sentence gets typed; off boots straight into the chat page (launches with a `--resume` target are unaffected — they open their conversation directly either way). Takes effect after `/restart` |
| minimal | Minimal UI (default off): hide the header splash, emoji glyphs and decorative colors, and trim the footer to model + cwd; code highlight and tool colors stay. **An interface switch** with no effect on model capability — do not confuse it with the kernel Minimal agent preset in `/preset` |
| terminalImages | terminal image preview (default on, needs terminal support); takes effect after `/restart`. Off shows text only and skips preview decode, sending images to the model is unaffected |
| imageBacking | image backing (default `transparent`, same **Rendering** topic as the row above): what sits behind chat photos and illustrations. Transparent paints only the pixels of the image itself — the terminal background or wallpaper shows at anti-aliased edges and transparent corners; Terminal colour composites onto the terminal background for smooth soft edges. Applies immediately |
| imageTextFallback | character-cell image thumbnails (default on, same **Rendering** topic): render transcript thumbnails as colored half-block characters when terminal graphics are unavailable (default tmux, inline layout, or terminals without Kitty/Sixel). Off shows only `[Image · name]` without decoding pixels; colorless terminals stay label-only and `DSH_TUI_IMAGE_TEXT_FALLBACK=0` forces it off. Applies immediately |
| codeFrameStyle | code-frame shape (default `light`): `light` uses an open left rail; `full` adds a continuous right wall and bottom edge. Very narrow terminals show a plain code fence. Applies immediately |
| whale | Header artwork (default on). With the artwork off, the chat title can still animate. To hide the whole header, enable `minimal` above. |
| whaleIdle | whale welcome idle animation (default on): fin/tail/blink, sleeps with Z after 10 s idle; click for a heart. Freezes after the first task |
| splashFont | big-text face on the header splash: Daily rotation (default, changes with the local date) / bold / square / bevel / wide / dot matrix / stencil / thin (classic) / slab. Picking a face pins it; picking Daily rotation restores the rotation. Applies immediately |
| whaleGirl | maid portrait (default off): under the DeepSeek brand, enable with `companion.skin=whale`; the `deepy` and `whaleGirl` skins override it. Claude uses its own artwork; Codex uses its own raster portrait or the maid character-art fallback. Both brands ignore these settings for splash artwork. Real raster (Kitty/Sixel), with character-art fallback. See the [precedence table](configuration.en.md) |
| diffLayout | Edit/Write diff layout: auto (two columns ≥110 cols) / split / unified; in two columns (auto at ≥110 cols, or an explicit split) a collapsed card still keeps one line per change, clipping a too-wide line and ending with a `… folded N chars (ctrl+o to expand)` hint; once expanded (`Ctrl+O` or a click), a too-wide line wraps to its own column width and the two columns stay aligned row by row (the same change line starts at the same row on both sides) |
| thinkingFold | thinking block: preview (2-3 line preview + folded when settled) / full (expanded to end of turn) |
| btw.contextBudget | Total character budget of recent Q/A pairs carried into a `/btw` follow-up (default 24000, range 1000-200000); oldest whole pairs are dropped first. Applies immediately |
| btw.contextTurns | Number of most recent completed Q/A pairs explicitly carried into a `/btw` follow-up (default 4, range 1-8); older pairs stay in the thread and panel but are omitted from the request. Applies immediately |
| jobGroupFold | consecutive background-job cards: auto (default — runs of 2+ group, a settled run of 3+ folds into its summary line) / always (any run of 2+ folds right away, live jobs included) / never (never folds on its own, every card stays). The group header summarizes status and total time; click it or press Ctrl+O to expand |
| effortDefault | default reasoning effort: Auto plus the current backend/model’s declared tiers (including custom IDs). Saved unsupported values remain readable; only Auto is selectable while loading or unavailable |
| smoothStreaming | smooth streaming output (default on): replies/thinking/tool-card text reveal at ~30fps; replay/history always direct |
| toolBackground | tool-card background emphasis: none / subtle / strong; also applies when expanded. A `present` delivery card always keeps its own face — warm when None, violet when Subtle/Strong — except in the Minimal UI |
| taskNotifications | Notifications (default “When unfocused”): one switch for the task-completion, tool-approval, waiting-question and plan-review system notifications. Completions are titled “dsh-TUI · Task complete” with the latest reply as a one-line plain-text preview; approvals are titled “dsh-TUI · Approval needed” and carry the session name, the tool name and the host-provided reason (normalized and length-capped; the model's own justification can appear verbatim, and the tool call's arguments are never read); questions are titled “dsh-TUI · Waiting for your answer” and carry only the first question's header and question, never the options or detail (every questionnaire — including local wizard and sign-in prompts — uses the same notice; the 0.2.2 approval-intent asks do too; a subagent's question stays in the panel in this release); plan reviews are titled “dsh-TUI · Plan review” and carry the question header and question, never the plan, and are the one notice that never yields. A native toast still queued is dropped when the switch turns off, the session changes, or the approval, question or plan review is resolved. Every approval notifies, and only the current session’s does (background sessions and subagents stay quiet). Delivery follows `notificationMethod`; a native toast that cannot be delivered falls back to the bell, and an enabled, active external DSH notification plugin makes dsh-TUI yield for completions, approvals and questions, while a plan review never yields. Applies immediately |
| turnUsageRow | Turn-usage row (default off): show a per-turn summary of tokens, cache, duration and retries; `/tokens`, `/status` and the footer token hover are unaffected |
| mermaidDiagrams | Mermaid diagrams (default on): ```` ```mermaid ```` blocks render as character diagrams, forming while streaming; too-wide or unsupported types keep source with the required columns. Applies immediately |
| nerdFontIcons | Nerd Font file icons (default off): the `present` delivery card uses file-type icons instead of four-cell badges; requires a Nerd Font Mono, otherwise the glyphs render as boxes. Applies immediately |
| mathRendering | LaTeX math (default `auto`; lives on the **Formula** subpage of `/settings`): how `$…$` / `\(…\)` inline and `$$…$$` / `\[…\]` / bare display-environment (`\begin{align}` …) block formulas in replies show. `auto` uses the best available renderer (today Unicode text, with fractions and limits stacked in blocks), `image` typesets formulas with MathJax as terminal images when the terminal has graphics — the Kitty graphics protocol (Kitty, Ghostty, WezTerm, iTerm2…) or Sixel (Windows Terminal 1.22+, xterm, foot, WezTerm) — in the theme's text color (block formulas up to 16 rows; inline formulas as one-row images when a single row can hold them legibly; still-streaming formulas, dimmed thinking, terminals without graphics, formulas too small on one row, and any render failure fall back to Unicode), `unicode` pins Unicode text, `source` keeps the TeX. Unsupported, still-streaming, or too-wide formulas keep their source (a too-wide block first falls back to one line). Prices (`$5`), shell variables (`$HOME`), and `$` in code are left alone. The older `latexMath: false` still means `source`. **Click a formula image** to open the preview card: it re-typesets at twice the cell size, zooms 100–800%, pans, closes on `Esc` or a click outside, and titles itself with the formula's TeX. On Sixel the formulas carry **no backing** (only their strokes), so the terminal background or wallpaper shows through. Illustrations that ship with their own transparent margins — the `whaleGirl` raster — float the same way; photographs, screenshots, and images inside cards still composite onto a colour, because Sixel cannot express soft alpha. Applies immediately |
| mathImageScale | formula image size (default `auto`; same **Formula** subpage), used with LaTeX math → Image: `auto` matches the body text, `large` / `xlarge` set **display** formulas bigger. Terminal images are drawn one device pixel per pixel, so "bigger" literally means more pixels per stroke — the only sharpness lever there is. Inline formulas are unaffected (they must fit one row). Applies immediately |
| scrollGutter | transcript gutter: timeline (turn timeline, default) / scrollbar (proportional) / hidden. Applies immediately |
| pageMargin | page margin: inset from all four terminal edges. Presets none / slim / normal (default) / roomy, or custom `NxM` (details below). Applies immediately |
| foldTerminalCommand | fold terminal commands (default off): multi-line commands on terminal cards (Bash/PowerShell) fold to first line + count; `Ctrl+O` or click to expand |
| expandEditor | full-screen draft editor (default on): `⛶` at the input line end or `Ctrl+Shift+E` expands to a full-screen editor; `Ctrl+Enter` send, `Esc` collapse (draft kept); off hides both entries |
| statusBar.cacheScope | cache hit rate: `request` / `session` / `both` (default, request/session); `both` uses session only below 80 available footer columns. Independent of the `statusBar.cache` visibility toggle |
| statusBar.* | all status-bar preferences above (compact/model/thinking/cwd/contextUsage/cache/cacheScope/tokens/cost/tps/gitBranch/sessionTitle/sessionId/mode/contextBar/activity/trajectory/pluginFields/pluginFieldsOrder; statusBar.sessionId is the bottom-bar display toggle, unrelated to cordis startup sessionId; pluginFieldsOrder is the plugin field list: `''`=none, `*`=all, `a,b;c;d`=three groups and three slots) |
| jumpBack | jump back from notifications (Windows, default off; completion, waiting approval, waiting question and plan review): the pane title gains a `[dsh-tui:<16 hex>]` suffix; clicking this session's completion, waiting-approval, waiting-question or plan-review toast jumps per host: Windows Terminal returns to exactly that pane, ready to type; the VS Code integrated terminal only brings its window to the front (restored first if minimized), without selecting a terminal — the terminal inside the window is left as it was; other hosts (conhost, JetBrains, Orca and so on) get a plain toast that does nothing. Targets it cannot verify fall back to a plain toast. The first toast that can promise a jump registers a per-user HKCU protocol key. Applies immediately |

**effortDefault**: when the model lacks that level, choose the nearest lower offered tier or the model default and show a notice. On DSH, priority is the launch-scoped `DSH_TUI_EFFORT` (or `dsh-tui --effort`; never written to preference files) > settings user layer > the last `/effort`
(effort.json, the level the last session ran) > cordis `effort` (deployment default) > model default. A resumed session keeps its own recorded effort; Claude/Codex apply edits through their own controls and backend preferences, and Auto at startup and resumed sessions preserve the selection, while explicitly choosing Auto resets the model default.

**scrollGutter**: the scrollbar track can be dragged directly; `Shift`/`Alt`/`Ctrl`+drag is still text selection.

**pageMargin**: custom `NxM` = `N` columns left/right, `M` rows top/bottom (cap 8x4); only `N` means 1 row top/bottom.

**Notification delivery**: on terminals that support OSC 777/9, the title and body together stay within a 2048-byte sequence budget that includes protocol overhead, truncating on whole graphemes; with no reply only the title is shown, and BEL only rings. On local Windows, `auto` resolves to a native toast (`windows`): the first toast registers that user's AppUserModelID (AUMID) under HKCU, and the toast appears about 3 seconds after the task ends (the PowerShell cold start that buys the no-extra-install route); if that AppUserModelID cannot be written, delivery falls back to the bell instead of going silent. On local Windows, an enabled, active external DSH notification plugin takes over completions, approvals and questions; a plan review never yields. An explicit `osc9` puts the title before the body, as iTerm2/Warp do; SSH sessions keep the attached terminal's notification protocol in `auto`, and an explicit `windows` still selects the host's native transport. Replay, cancellation and failures do not notify; inline and fullscreen both work.

**Jump back (`jumpBack`)**: off by default on Windows; it needs the native toast path (`notificationMethod` = `windows`, which `auto` picks on local Windows). With it on, the pane title ends with `[dsh-tui:<16 hex>]`, one marker for the life of the process; switching it off removes the suffix at once. While it is on, this process refreshes `~/.dsh-tui/notify/jumpback/<session>.json` (`schemaVersion: 1`, `marker`, `pid`, `startedAt`) when the setting is turned on and before each notification it sends, and the first toast that can promise a jump registers the per-user protocol handler (`URL Protocol` plus `shell\open\command`) under `HKCU\Software\Classes\dsh-tui`; a normal exit removes the file, and removes the key once no other live instance still needs it. Only a pre-send probe that finds exactly one target — one pane, one tab title, or one VS Code window — puts an activation URI on the toast; clicking it re-runs the checks for that host: five in Windows Terminal (same pane, keyboard focus, marker still in the title, foreground window, not minimized) and three for a VS Code window (foreground window, not minimized, still owned by the host process resolved at click time) — and refuses rather than jumping anywhere else when any of them fails. A click whose target has gone away changes nothing. Layouts and hosts that cannot be verified — a pane in an unselected tab that is not that tab's focused pane, profiles using `suppressApplicationTitle`, a VS Code session without exactly one candidate host window, or any host other than Windows Terminal and VS Code (pane-level jumps were tested on Windows Terminal 1.24) — get a plain toast. Multiple VS Code windows and windows on another virtual desktop are not covered. The probe adds about half a second before each toast; the first one after enabling can also wait for the helper to compile (a few seconds, once), and a machine whose in-box compiler keeps failing retries it at most every five minutes. External notification senders can read the same marker file and point their own toast at `dsh-tui:activate?m=<marker>`; the URI and file format are a read-only contract, and this release ships no plugin-side implementation.

#### Auxiliary models page (DSH)

A DSH session's `/settings` gains an **Auxiliary models** page (switch with `Tab`/`Shift+Tab` or click the tab):

- **Shared auxiliary model** (DSH 0.4+): choose Automatic or a fixed route. Automatic walks the host's configured candidate order through the same catalog as the settings page and picks the first available model; the label shows the matched route (`Automatic (provider/model)`). When the host reports the primary fallback or a candidate provider listing fails (blocked), recap falls back to the current primary model and shows `Automatic (primary)` / `Automatic (unavailable; primary fallback)` with a catalog failure hint. Press `Enter` to type a custom `provider/model`. Reasoning choices follow the current effective model's tier catalog; changing the model atomically unsets the effort in the same save.
- **Host task slots** (DSH 0.4+): session titles, timeline reports, translation, auto review, and active plugin-declared slots. The default follows the slot's declared `auxiliary`/`primary` source; a slot can also pin `auxiliary`, `primary`, or `provider/model`. Only slots whose settings namespace is served appear, and `history` / `fullAccess` / `sessionLog` slots show their data or permission notice. Changing a slot model atomically unsets its effort.
- **Session recap** (Recap): applies to both manual `/recap` and auto recap on open (`recapOnOpen`); preferences live in `dsh-tui.recap.*` (`~/.dsh-tui/settings.json`) and take effect on the next recap. On DSH 0.4+, the default follows the shared auxiliary model with the target's lowest effort tier (the option shows the shared-resolution preview); on DSH ≤0.3.0 it defaults to the primary model, an unset effort follows the main session (labelled “Default (follows main session)”), and a fixed route switches to the target's lowest tier; only this card is shown, hiding `auxiliary` and host slots. `primary` or a custom `provider/model` may also be chosen; an explicit unsupported tier is rejected (the field turns invalid and blocks saving). With a cross-provider model, a recent-conversation excerpt is sent to that model.

**Effect and boundaries**: model/effort edits save immediately without restarting. Shared auxiliary model and task slot edits go through the host settings service into the active profile configuration (the `cordis.patch.yml` user layer on DSH 0.4), while recap preferences live in `~/.dsh-tui/settings.json`; no new host patch rows are added. The `recapOnOpen` switch stays under General → Conversation. When recap resolves to `auxiliary` or an explicit `provider/model`, sampling is isolated from the main session (it never inherits the main session's reasoning effort, temperature, maxTokens or stop); on DSH ≤0.3.0 without an explicit recap effort, the original primary request path stays unchanged. Claude / Codex and other non-DSH backends do not mount this page and ignore DSH routes in `dsh-tui.recap`. See [Configuration](configuration.en.md#auxiliary-models-and-session-recap-dsh-04) for the full rules.

Namespaces not declared as TUI blocks are listed read-only; edit the profile config by hand (`~/.dsh/settings.yaml` on older hosts).
These settings are **not in /settings**, edit `$DSH_HOME/profiles/dsh-tui/cordis.patch.yml`:
provider / model / cwd / preset / workspace / sessionId / modes,
plus the startup-level `effort` key.

### 5.4 Terminal requirements

- Interactive TTY required; Windows Terminal recommended (≥110 columns, monospace, TrueColor).
- macOS `⌘` modifier needs the extended keyboard protocol (iTerm2 / kitty / WezTerm / ghostty / rio / Orca / Herdr / tmux); a terminal outside that list can opt in with `DSH_TUI_FORCE_EXTENDED_KEYS=1`.
- rio 0.5.x enables the protocol by default, so no extra configuration is needed; only older rio versions that turned it off need `use-kitty-keyboard-protocol` in the `[keyboard]` section of `~/.config/rio/config.toml`. dsh-tui only sends the enable sequence; it does not write terminal config.
- Terminal.app: use Ctrl.
- VS Code: install the companion extension `dsh-tui-vscode` (gets the **IDE selection channel**, needs ≥ 0.7.0).
- Or run `dsh-tui` directly in the integrated terminal.
- **Images**: thumbnails and full preview use Kitty graphics or Sixel (auto-detected, Kitty preferred).
  - `DSH_TUI_IMAGE_PROTOCOL=auto|kitty|sixel|none` overrides the protocol.
  - In color terminals where graphics cannot paint (default tmux, GNU screen, the inline layout, terminals without Kitty/Sixel, or `DSH_TUI_IMAGE_PROTOCOL=none`), transcript thumbnails render as colored half-block cells (`▀`, two pixels per cell) with the image name below; colorless terminals (`FORCE_COLOR=0`, `TERM=dumb`) keep the plain `[Image · name]` label without decoding pixels. The modal preview card stays compact with the path and an `o` shortcut to open in the system viewer. Turn off via `/settings` (`imageTextFallback`) or force off with `DSH_TUI_IMAGE_TEXT_FALLBACK=0`.
  - If both tmux and the outer terminal support Sixel, set `DSH_TUI_IMAGE_PROTOCOL=sixel` to enable Sixel previews.
  - `DSH_TUI_DISABLE_TERMINAL_IMAGES=1` forces previews off, half-block cells included.
  - Non-TTY sessions and accessibility mode show text only; sending images to the model is unaffected.
- **Pasting clipboard images (Ctrl+V / Alt+V)**: on Linux one of `wl-paste` (wl-clipboard), `xclip` or `xsel` is required.
  - WSL: WSLg exposes a Windows bitmap as `image/bmp`; dsh-tui converts it to PNG before attaching.
  - When those tools find nothing, it falls back to `powershell.exe` (needs Windows interop) to read the
    Windows clipboard: screenshots, files copied in Explorer, and text.
- **Notifications**: tmux needs `set -g allow-passthrough on` for OSC notifications and `set -g focus-events on` for focus reporting; terminals without focus reporting should set `taskNotifications` to `always`.
- Environment check: `/doctor`.

### 5.5 Safe mode and rescue profile (`dsh-tui safe`)

When dsh exits unexpectedly, safe mode gives a **read-only** environment diagnosis, profile plugin list, and fix guidance.

- **Two entry points**: run `dsh-tui safe` manually; or follow the on-screen prompt after a non-zero dsh exit (non-interactive envs just print a line).
- **Read-only scope**: diagnosis/list/guidance change no state.
- Exception: retry normal startup, or create/reuse a blank rescue profile (writes only `$DSH_HOME/profiles/dsh-tui-safe/`).
- **The rescue profile must prove clean first** (no third-party plugins, no `cordis.patch.yml` entries), else it refuses and prints how to handle it.
- **Non-interactive**: `dsh-tui safe --rescue` only reports the verdict (ready exits 0, refused exits 1).
- **Run the fix commands yourself** (safe mode only lists them):
  - `dsh plugin --profile dsh-tui remove <第三方插件>` remove suspicious plugins.
  - `dsh plugin --profile dsh-tui add @deepseek-harness-tui/dsh-tui@<版本>`
    reinstall to align.
  - `dsh-tui doctor` environment diagnosis.

## 6. Model / preset / theme / language

| Item | Command | Notes |
|---|---|---|
| Model | `/model` | selector; **switch within the same session** (ID and history kept; subsequent requests use the new route); persisted to `~/.dsh-tui/model.json` and reused on restart and `/new` (a resumed session keeps its last recorded request route) — it OUTRANKS a `provider`/`model` pair written in cordis.yml/profile (that pair is only the first-run deployment default). Never chosen → the configured pair, else the harness default (currently `deepseek-flash`) |
| Reasoning effort | `/effort` | slider (`←/→` live) or `/effort <id>`; `/effort status` for current; new-session default in /settings → default reasoning effort |
| Agent preset | `/preset` | `standard` / `chat` (DSH 0.4) / `ptc` (old 0.1.1 name `code`) / `minimal` / `cordis`; **can't switch an already-started session** |
| Theme | `/theme` | `auto` (OSC 11 follows terminal background) / `light` / `dark` / `dark-ansi` / `pink-day` / `pink-night` / `pink-ansi`; `/theme <名>` direct; `/theme status` for the result |
| Custom theme | manual | `~/.dsh-tui/themes/<名>.json`, `{base, colors}` format, hot-swap on select; naming it `auto` gets shadowed by the built-in |
| Language | `/lang` | `en` / `zh` hot switch; priority `DSH_TUI_LANG` > profile config (legacy: settings.yaml user layer > cordis.yml) > persisted |
| Status animation | `/activity` | selector or `/activity frames <名>`; default `moon8`, `random` randomizes |

**Theme priority**: `DSH_TUI_THEME` > `~/.dsh-tui/theme.json` > OSC 11 terminal-background detection > dark fallback.

**~/.dsh-tui/ preference files** (all best-effort, fall back on bad files):

- `theme.json`, `model.json`, `agent-preset.json`, `effort.json`, `working-activity.json`, `lang.json`,
  `trajectory.json`, `resume.txt` / `last-used.json`, `themes/<名>.json`

**Common environment variables**:

- `DSH_TUI_LANG`, `DSH_TUI_THEME`, `DSH_TUI_PRESET`, `DSH_TUI_PERSONA`, `DSH_TUI_EFFORT`
- `DSH_TUI_DISABLE_MOUSE`, `DSH_TUI_DISABLE_TERMINAL_IMAGES`, `DSH_TUI_IMAGE_PROTOCOL`, `DSH_TUI_IMAGE_TEXT_FALLBACK`,
  `DSH_TUI_ACCESSIBILITY` (accessibility: no animation/graphics preview)
- `DSH_TUI_RESUME_SESSION`, `DSH_TUI_WORKSPACE_TARGET`, `DSH_TUI_EXTRA_WORKSPACES`, `DSH_TUI_SESSION_ROOT`, `DSH_TUI_DEBUG`,
  `DSH_TUI_RENDER_LOG` (frame capture)
- `DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL`, `VISUAL`/`EDITOR` (`Ctrl+G` external editor),
  `DSH_PERMISSION_MODE`

## 7. Tips

**Getting started**

1. `?` for shortcuts, `/` for commands — both have Tab completion.
2. Not sure the environment is right? Run `/doctor`; for the whole session, `/status`.
3. Switch UI language `/lang en|zh`, applies immediately and persists.

**Efficiency**

4. Three deliveries while the model works: `Enter` inject a next step (a known `/` command runs as a command instead), `Tab` queue, `Ctrl+Enter` interrupt and send.
5. `Alt+Up` brings the last unhandled message back to edit and resend, no retyping.
6. A quick question without interrupting the main turn or writing history:
   `/btw <问题>`.
7. Made a mistake? **Double-press `Esc` on empty input to rewind** (or `/rewind`), edit and resend.
8. `@` completes files anywhere in the message, `@src/a.ts#L12-14` cites a precise line range.
9. `Ctrl+A` subagent panel: `Enter` for details, `X` to interrupt a running subagent.
10. `Ctrl+O` expand/collapse details; `Ctrl+T` for the trace (`[`/`]` jump failure, `/` field query).

**Troubleshooting**

11. Context pressure ≥80% turns amber, ≥95% red — time to `/compact` (requires a preset with compaction).
12. Session manager (`/resume`, `/home`, `/agentview`, `/bg`, or `⌸` at the input line start):
    type to filter, `★` pin, `Ctrl+X` stop a background session; switching just parks it.
13. Mid-turn, `/compact` and `/model` are rejected — `Ctrl+C` first or wait for the turn to end. `/restart` is not gated: it interrupts the running turn (queued input comes back held with its images, not sent automatically) and restarts; if Esc or `Ctrl+C` cannot stop a turn (a tool ignoring the interrupt) the process exits after ~5 s and prints the command that resumes this session — run it to get back in.
14. `/model` switches subsequent requests in the same session (ID and history kept); the choice is saved as the default for new sessions, while a resumed session keeps its last recorded request route.

**Ask the manual**

15. Not sure how a feature works? **Ask the AI in the session** — the manual ships with the package
    and the answer cites its source; to force a manual lookup, type `/dsh-tui-guide <question>`.
    Manual text is only read into context when asked, so it costs nothing while idle. (Launching
    `dsh --profile dsh-tui` directly, bypassing the `dst`/`dsh-tui` launcher, skips the manual.)
