<p align="center">
  <strong>English</strong> · <a href="README_ZH.md">简体中文</a> · <a href="docs/README.md">Docs</a> · <a href="https://github.com/ccch1mneyyy/dsh-TUI/releases">Releases</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/hero-en-dark.webp">
    <img src="docs/assets/readme/hero-en-light.webp" alt="dsh-TUI: A craft terminal UI for DeepSeek Harness" width="100%">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@deepseek-harness-tui/dsh-tui"><img alt="npm" src="https://img.shields.io/npm/v/@deepseek-harness-tui/dsh-tui?style=flat-square&color=4b6fff&labelColor=263146"></a>
  <a href="https://github.com/ccch1mneyyy/dsh-TUI/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/ccch1mneyyy/dsh-TUI/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-4b6fff?style=flat-square&labelColor=263146"></a>
  <a href="https://github.com/ccch1mneyyy/dsh-TUI/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/ccch1mneyyy/dsh-TUI?style=flat-square&color=4b6fff&labelColor=263146"></a>
  <a href="https://www.npmjs.com/package/@deepseek-harness-tui/dsh-tui"><img alt="npm downloads" src="https://img.shields.io/npm/dm/@deepseek-harness-tui/dsh-tui?style=flat-square&color=4b6fff&labelColor=263146"></a>
</p>

## Quick Start

- **Windows one-click installer (x64)**: download `dsh-tui-setup-win-x64.exe` from [Releases](https://github.com/ccch1mneyyy/dsh-TUI/releases) — per-user, no admin, fully offline, with Node and DSH bundled.
- **CLI install** (Node `^24.22.3 || >=26.13.1` for current DSH, pnpm ≥10):

```sh
npm install -g @deepseek-ai/dsh @deepseek-harness-tui/dsh-tui
dsh-tui   # or short alias: dst
```

**Without a working DSH installation:** the full npm package can still open the interactive terminal UI. Use `/kernel` to choose an available backend, or launch one directly with `dsh-tui --backend codex` or `dsh-tui --backend claude`. Each needs its own CLI or SDK and credentials. Local recovery skips profile plugins and never sends the original prompt or resumes a DSH session on another backend. DSH resume requests and non-interactive DSH commands still fail if DSH is unavailable.

**If DSH hangs or a plugin interferes**, run `dsh-tui --no-dsh --backend codex`. Put `--no-dsh` first to skip host discovery, profile installation, plugins and profile backend pins for this interactive launch. Omit `--backend` to choose with `/kernel`. Do not combine it with `--backend dsh` or DSH host flags. The same isolation applies after `/restart` and `/kernel`. Starting normally from the shell loads your configured plugins again.

> **Before upgrading to DSH `0.4.0-rc.1`**, back up `<DSH_HOME>/storages/workspace.json` and `schedule.json` and upgrade all processes sharing that directory together. The first launch migrates both files to v3. DSH 0.3 cannot read them after migration. Starting with TUI 0.22, `/update` asks before upgrading the engine across this boundary. Older updaters cannot show this prompt.

On DSH 0.4, use `/preset chat` for conversation with web search and page fetching, or `/preset minimal` for a persistent shell and `read_image`. Both support `/compact`. Resuming or branching a Chat session requires a working Chat preset on the receiving host.

Sign in via `/auth` or `/provider` (or set `DEEPSEEK_API_KEY`), and run `/update` anytime for a one-shot aligned upgrade. Full setup and troubleshooting: [Getting started](docs/getting-started.en.md).

> **Windows security note**: the default Windows profile runs with `danger-full-access` and `never` approval. Tighten it before launching near sensitive credentials or untrusted repos — see [Permissions and security boundary](docs/architecture.en.md#permissions-and-security-boundary).

<br>

<h3 align="center">Split Workspace, Side-by-Side Diffs &amp; Agent Teams</h3>

<p align="center">Streaming thinking, split diff cards, a resizable <code>Ctrl+B</code> side panel (9 built-in panels, plus a task timeline with the DSH timeline plugin), clickable timeline rail, segmented context bar, and live TPS gauge — rendered natively in your terminal.</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/f-workspace-en-dark.webp">
    <img src="docs/assets/readme/f-workspace-en-light.webp" alt="Real dsh-TUI split workspace render: pixel whale header, streaming thinking, split diff card, Agent Team side panel, and status bar" width="100%">
  </picture>
</p>

<br>

<h3 align="center">One Terminal UI, Multiple Coding Kernels</h3>

<p align="center">Switch seamlessly between <strong>DSH</strong>, <strong>Claude</strong>, and <strong>Codex</strong> via <code>/kernel</code> with native brand themes &amp; companions; import existing histories read-only with <code>dsh-tui migrate</code>.</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/f-kernels-en-dark.webp">
    <img src="docs/assets/readme/f-kernels-en-light.webp" alt="Real dsh-TUI renders across three kernels: DeepSeek Mist Blue, Claude Terracotta, Codex Lavender, and Launchpad" width="100%">
  </picture>
</p>

ACP agents also use the shared UI: `acp-agy`, `acp-opencode`, `acp-gemini`, `acp-qwen`, and `acp-pi`. Install the corresponding CLI first, then choose it with `/kernel` or `dsh-tui --backend <id>`. Available features depend on the agent's advertised capabilities; Pi uses the community `pi-acp` bridge. See [ACP architecture and limits](docs/agent-backend-design.en.md).

For agy, an open session's `/login` offers advertised methods and saves Gemini keys through the host credential store. Headless hosts can authenticate before opening a conversation with `openAgyAuthentication`. First-start TUI login and delivery of Google sign-in links to remote devices still have the limits described in [Antigravity login](docs/agent-backend-design.en.md#antigravity-login-and-the-host-entry).

<br>

<h3 align="center">Two Theme Families: Mist Blue &amp; Sakura Pink</h3>

<p align="center"><code>/theme</code> opens a picker with a live preview. Each family ships a light, a dark, and a 16-color ANSI theme; <code>auto</code> follows your terminal background, and JSON files under <code>~/.dsh-tui/themes/</code> add your own.</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/f-themes-en-dark.webp">
    <img src="docs/assets/readme/f-themes-en-light.webp" alt="The dsh-TUI Sakura Pink family, illustrated: pink-day behind, pink-night in front" width="100%">
  </picture>
</p>

<p align="center">
  <sub>Guides: <a href="docs/claude-backend.en.md">Claude backend</a> · <a href="docs/codex-backend.en.md">Codex backend</a> · <a href="docs/migrate.en.md">Session migration</a> · <a href="docs/agent-teams-design.md">Agent Teams</a> · <a href="docs/themes.en.md">Themes</a></sub>
</p>

<br>

## Quick Reference

| Entry | Purpose |
| --- | --- |
| `dsh-tui` / `dst` · `dst -p "task"` | Launch TUI · headless automation CLI ([Automation CLI](docs/cli.en.md)) |
| `dsh-tui path1 path2 ...` | Open a workspace with additional folders (DSH 0.4+; syncs the workspace folder list) |
| `dsh-tui update` · `doctor` · `safe` | One-shot aligned upgrade · pre-flight checks · diagnostics & rescue |
| `dsh-tui migrate [agent]` | Read-only import from Claude Code, Codex, OMP, zcode, or Grok Build |
| `/model` `/kernel` `/resume` `/team` `/settings` | Model & effort · switch kernel · session manager (workspace full-text search on DSH 0.4+) · Agent Teams · settings |
| `Ctrl+B` · `Ctrl+O` · `Ctrl+R` · `Esc×2` · `?` | Side panel · toggle details · project history search · rewind · all shortcuts |

On DSH 0.4+ hosts, the session manager's filter also searches the selected workspace's stored conversation content (title, prompts, replies, thinking, tool calls/results) and highlights matches inline, with bounded backoff refresh while the first index builds; search stays inside that workspace, and legacy hosts or other backends keep the local metadata filter.

On DSH 0.4+, `/settings` also provides a dedicated **Auxiliary models** page for the host's shared auxiliary model, active task slots (session titles, timeline reports, translation, auto review, and plugin slots) and the TUI's own **session recap** model and reasoning effort. Model changes atomically clear an incompatible effort, and an independent recap route never inherits the main session's sampling controls. DSH ≤0.3.0 still lets you pick a recap model (with `auxiliary` and host slots hidden); Claude / Codex and other non-DSH backends do not mount the page and ignore its DSH routes. See [Configuration](docs/configuration.en.md#auxiliary-models-and-session-recap-dsh-04).

On DSH 0.4+, workspaces carry an ordered folder list whose first entry is the main folder. `dsh-tui path1 path2 ...` makes `path1` the main folder and syncs the workspace to exactly that list (a single folder or no folder keeps stored additional folders); extra folders are available to sessions from their first turn. Folder arguments must be existing directories: tokens that are absolute, start with `~/`, `./`, or `../`, or contain `/` or `\` without whitespace are treated as explicit paths and missing/non-directory ones are rejected before launch; any other token that is not an existing directory — including a prompt phrase containing whitespace such as `"fix src/index.ts"` — starts the prompt, and everything after `--` is literal prompt text. Manage folders from the session manager's **Manage folders** editor or with `/workspace dirs` / `add-dir` / `remove-dir`; `/resume` merges registrations sharing a main folder and still lists each session once under its own `cwd` (a session whose own `cwd` is an additional folder appears only in its `History only` row, never duplicated under the main workspace). Legacy hosts and non-DSH backends keep `path1` as the working folder and report ignored extras without blocking launch.

On DSH 0.4+, `/team on` / `/team off` also saves `agent-team.defaultEnabled` when the host exposes that settings namespace, so new root sessions inherit the choice; the report notes that new sessions will inherit this state, and a failed default save only warns while the current session's switch stays in effect. Older hosts keep the original per-session report. Background-job cards, the `/jobs` panel, the status-line hover summary and `jobs-toast-*` notifications prefer a job's human-readable `description` when present, moving the raw command to the expanded detail or secondary line (blank or missing descriptions fall back to the label); foreground `attached` jobs stay out of the roster and transcript cards until promoted. Permanent session deletion uses `workspaceRegistry.deleteSession` on 0.4+ (cascading subagent/side sessions, releasing stopped live handles via `workspace/session-stop`, and clearing local cache/MRU/resume markers for every deleted id), falling back to the local log delete on 0.3 and older. On 0.4+, plain turn cancellation keeps queued input flowing to the next turn via the shape-probed `Agent.wake()` (called only when a running turn with queued work was interrupted), while `Esc` still parks it in the stop dock and external `keepInbox` cancels stay parked until explicitly resumed.

Full commands, Mermaid / LaTeX / Kitty & Sixel images (with colored half-block transcript thumbnails when graphics are unavailable), notifications, and mouse controls: [Interaction and commands](docs/interaction.en.md) · [User guide](docs/user-guide.en.md).

## Plugin Ecosystem

Install and manage extensions directly inside the TUI (community directory at [dsh-tui-ecosystem](https://github.com/dsh-tui-ecosystem); guides at [Plugin overview](docs/plugins.en.md) and [Admission & development](tui-profile/docs/plugin-admission-and-development.md)):

```sh
/plugin install /path/to/repo
/plugin install https://github.com/exam/ple.git
/plugin install @scope/package@1.2.3
```

## Documentation

| Topic | Guides |
| --- | --- |
| Get started | [Getting started](docs/getting-started.en.md) · [VS Code](docs/vscode.en.md) · [Session migration](docs/migrate.en.md) |
| Use & customize | [User guide](docs/user-guide.en.md) · [Keys and commands](docs/interaction.en.md) · [Configuration](docs/configuration.en.md) · [Themes](docs/themes.en.md) |
| Backends & CLI | [Claude backend](docs/claude-backend.en.md) · [Codex backend](docs/codex-backend.en.md) · [Automation CLI](docs/cli.en.md) |
| Internals & contribute | [Architecture](docs/architecture.en.md) · [Contributing](docs/contributing.en.md) · [Roadmap](docs/roadmap.en.md) · [All docs (bilingual)](docs/README.md) |

## Featured & Listed

First community plugin recommended by the **official lead of DeepSeek Harness**, featured on the **official WeChat account**, listed on [dshfind](https://dshfind.com/en/plugins/ccch1mneyyy/dsh-TUI), and ranked **#7 on [GitHub Trending](https://trendshift.io/repositories/146168) daily** (TypeScript).

<div align="center">
  <table>
    <tr>
      <td align="center" valign="middle" width="50%">
        <img src="screenshots/wechat-official.png" alt="dsh-TUI featured by the DeepSeek Harness official WeChat account" width="440">
      </td>
      <td align="center" valign="middle" width="50%">
        <a href="https://dshfind.com/en/plugins/ccch1mneyyy/dsh-TUI"><img src="https://dshfind.com/api/card/ccch1mneyyy/dsh-TUI?lang=en" alt="dsh-TUI on dshfind" width="380"></a>
        <br><br>
        <a href="https://trendshift.io/repositories/146168" title="GitHub Trending Daily #7 · TypeScript"><img alt="Trendshift" src="https://trendshift.io/api/badge/trendshift/repositories/146168/daily?language=TypeScript"></a>
      </td>
    </tr>
  </table>
</div>

## Community & Acknowledgments

- Join [dsh-tui-ecosystem](https://github.com/dsh-tui-ecosystem) and our Chinese-language chat groups (please read the [Code of Conduct](CODE_OF_CONDUCT.en.md)); companion projects live on [Friends' Links](docs/links.md).
- The pixel whale's 22 hand-drawn frames and idle behaviors are ported from **[dsh-ui-whale](https://github.com/lhh010/dsh-ui-whale)** by [@lhh010](https://github.com/lhh010) (BSD-3-Clause). Thank you for the art and inspiration 🐋💜

| WeChat group 4 (refreshes every ~7 days) | QQ group (572549239) |
| :---: | :---: |
| <img src="screenshots/wechat-group.jpg" alt="dsh-TUI community WeChat group 4 QR code" width="170"> | <img src="screenshots/qq-group.png" alt="dsh-TUI community QQ group QR code" width="170"> |

## Maintainers & Contributors

<table>
  <tbody>
    <tr>
      <td align="center" width="150"><a href="https://github.com/ccch1mneyyy"><img src="https://github.com/ccch1mneyyy.png?size=160" width="84" height="84" alt="ccch1mneyyy"></a><br><a href="https://github.com/ccch1mneyyy"><b>ccch1mneyyy</b></a><br><sub>Core development &amp; maintenance</sub></td>
      <td align="center" width="150"><a href="https://github.com/CikeSeven"><img src="https://github.com/CikeSeven.png?size=160" width="84" height="84" alt="CikeSeven"></a><br><a href="https://github.com/CikeSeven"><b>CikeSeven</b></a><br><sub>Performance &amp; stability</sub></td>
      <td align="center" width="150"><a href="https://github.com/T-Auto"><img src="https://github.com/T-Auto.png?size=160" width="84" height="84" alt="T-Auto"></a><br><a href="https://github.com/T-Auto"><b>T-Auto</b></a><br><sub>Architecture &amp; ecosystem adaptation</sub></td>
      <td align="center" width="150"><a href="https://github.com/AdamPlatin123"><img src="https://github.com/AdamPlatin123.png?size=160" width="84" height="84" alt="AdamPlatin123"></a><br><a href="https://github.com/AdamPlatin123"><b>AdamPlatin123</b></a><br><sub>Security &amp; interaction</sub></td>
      <td align="center" width="150"><a href="https://github.com/Nagi-ovo"><img src="https://github.com/Nagi-ovo.png?size=160" width="84" height="84" alt="Nagi-ovo"></a><br><a href="https://github.com/Nagi-ovo"><b>Nagi-ovo</b></a><br><sub>Test infrastructure &amp; terminal rendering</sub></td>
    </tr>
  </tbody>
</table>

<sub>※ In no particular order</sub>

[![Contributors](https://contrib.rocks/image?repo=ccch1mneyyy/dsh-TUI)](https://github.com/ccch1mneyyy/dsh-TUI)

<!-- star-history:start -->
[![Star History](https://raw.githubusercontent.com/ccch1mneyyy/dsh-TUI/bot-star-history/assets/star-history/star-history.png)](https://star-history.com/#ccch1mneyyy/dsh-TUI&Date)
<!-- star-history:end -->

## License

[MIT](LICENSE)
