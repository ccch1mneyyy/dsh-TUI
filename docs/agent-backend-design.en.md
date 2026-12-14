# ACP backend architecture

[Documentation index](README.md) · [中文 ACP 章节](agent-backend-design.md#acp)

This English page covers ACP and headless session inventory. The shared architecture and the DSH,
Claude, and Codex implementation notes remain in [the Chinese design document](agent-backend-design.md).

## Headless session inventory

The narrow `src/agent-backends.ts` entry exports `inventory(session)`,
`instructionFile(session, path)` and `instructionFileSave(session, path, text)`.
Inventory contains `mcpServers`, `skills`, `subagents` and `instructionFiles`;
a missing capability reports `unsupported`. Every file read or write obtains
the session's current inventory and accepts only an exactly listed path.
Saving may create a listed missing file.
Claude uses the current query's init skill/subagent names and live MCP status
and tool counts. A replacement query does not inherit the old names. Unknown
descriptions are empty strings, scopes are null, and tool counts are omitted.
Ordinary slash commands are not classified as skills. Instruction files are
the project's `CLAUDE.md`, `.claude/CLAUDE.md` when present, and `CLAUDE.md` in
the current Claude config directory (by default `~/.claude/CLAUDE.md`). Existence
comes from the filesystem. Saving does not guarantee an already running agent
reloads the file immediately.

## ACP

`src/backends/acp/` implements an ACP v1 client over stdio JSON-RPC, using a
handwritten protocol subset without an ACP SDK dependency. Claude and Codex keep
their native adapters. ACP serves Antigravity and other agents with an ACP entry
point. An error or an uncertain outcome never triggers a protocol switch or an
automatic prompt retry.

### Entry points, identity, and static registration

| TUI backend id | Command | Installation and authentication |
| --- | --- | --- |
| `acp-agy` | `agy acp` | Installed Antigravity CLI; that CLI owns login |
| `acp-opencode` | `opencode acp` | Installed OpenCode |
| `acp-gemini` | `gemini --experimental-acp` | Installed Gemini CLI |
| `acp-qwen` | `qwen --experimental-acp` | Installed Qwen Code |
| `acp-pi` | `pi-acp` | Pi plus the community `pi-acp` adapter; sign in through `pi` first |

For example, run `dsh-tui --backend acp-agy`. `/kernel` detects installed commands
and shows an installation hint for missing commands. These entries have no host
installation recipe, so they do not offer an installation button. Finding a
command on PATH does not establish authentication or support for every optional
method; capabilities come from `initialize` and session responses.

One static manifest declares the instances. The generated index loads each
implementation lazily by its export name. TUI ids use `acp-<key>`, which also works
as a Windows data directory name. The headless `createAcpBackend(spec)` factory
keeps its `acp:<key>` default unless the caller supplies a host id. ACP session
ids pass through unchanged. The manifest covers the capabilities the
implementation can serve; an open session exposes only the supported subset.

Pi uses a community bridge, not a built-in ACP mode. The inspected
[Pi CLI source](https://github.com/earendil-works/pi/blob/3a1c523d46ffe8c2b1fa9287c6f845ca067c2eaf/packages/coding-agent/src/cli/args.ts)
has text/json/rpc modes. The inspected
[pi-acp source](https://github.com/svkozak/pi-acp/tree/0f7cafcf761949d6b9a5d2d8e9a4d90a279066f1)
bridges Pi RPC to ACP. The preset launches `pi-acp`; it never starts a replacement
Pi RPC turn after a failure.

### Catalog and restoration

`catalog` exists only when the agent advertises `sessionCapabilities.list`.
Detection and listing use short-lived processes. After initialization, listing
only reads `session/list`, follows opaque pagination cursors, enforces an overall
timeout, and closes the process. Missing transcript, lineage, and token counts
remain unknown. Titles do not become invented history, and probing does not
create a session.

| Advertised support | Restoration path | `history()` source |
| --- | --- | --- |
| resume and load | Load in a separate short-lived process; confirm its closure before resuming in the live process | Load notifications, translated into the seed |
| resume only | Resume in the live process | Known session state only; resume does not supply history |
| load only | Load in the live process | Load notifications become the seed, then the same connection continues |
| neither | Refuse restoration explicitly | No silent new session or fabricated empty transcript |

`session/list` supplies metadata, not a transcript. Failed restoration never
tries another method. Failure to confirm the loader's closure also prevents
resume. Permissions requested during restoration are cancelled instead of
waiting for an interactive view that is not mounted yet. A caller needing replay
reads `history()` and immediately subscribes; replay and live output share one
translator and numbering sequence. `subscribe()` also works without a prior
`history()` call, as for a new session. The first history read or subscription
ends seed buffering. Subscription delivers future live events without replaying
the existing seed.

The agent owns its persistent sessions. TUI stores only the last session and
bounded recent-use metadata under `host.dataDir`; it neither stores a second
transcript nor guesses the agent's disk layout.

### Event translation and tool settlement

ACP does not expose model-call step boundaries. A prompt opens a turn; the first
assistant output after tool activity infers the next step. `turn`, `step`, `seq`,
`attemptId`, and message anchors are local translator identities. `callId` uses
ACP's session-scoped `toolCallId`. A live user message represents input accepted
by this client, not proof that the agent persisted it. Replayed user messages
come from `user_message_chunk`.

`tool_call_update.content` replaces the previous snapshot. It is not an append
delta. Only prefix growth relative to already emitted text becomes `tool.output`;
non-prefix changes appear in the final result. A live tool with terminal status
and non-empty content (including an image or terminal reference) settles immediately. Replay, or terminal status with only
rawOutput, waits for formatted content and settles when the agent moves to other
output or reaches the prompt/load boundary. Settled ids remain as session-level
tombstones; tool payloads are released at settlement. Late duplicates cannot
emit a second `tool.result`. Tombstone memory grows with the number of calls.

Pairing identified calls does not recover boundaries that ACP never expressed.
Consecutive replayed user chunks form one message; two text chunks alone cannot
prove two distinct inputs. Late revisions after live settlement do not emit a
second result. For example, search rawOutput arriving after terminal text can
leave live output with a generic card while replay incorporates a search card.
Equivalent results therefore require complete content and presentation metadata
before the settlement signal.

| ACP kind | Native name / presentation | Insufficient content |
| --- | --- | --- |
| execute | Bash / terminal | A terminal id alone stays a generic reference; output and exit code are not inferred |
| edit, delete, move | Edit / diff | Without a diff, keep a generic result |
| read | Read / read result | Require one known path and text; otherwise generic |
| search | Grep / search result | Require explicit structured files/counts; do not parse free text into guessed matches |
| fetch | WebFetch / generic URL information | Use only the reported URL |
| think, other, unknown kind | Preserve kind / generic result | Do not invent a native category |

The agy preset uses the existing todo surface for calls whose initial name is
`update_steps`. Successful settlement maps the full `rawInput.steps` list of
`{ title, status }` into a todo snapshot, accepting `pending`, `in_progress`, and
`completed`. An empty list clears it; missing or malformed lists leave it alone.
Calls and results still pair by callId. Success does not duplicate the list as a
tool row, while failures remain visible. Only agent key `agy` enables this rule;
titles and other agents' same-named calls do not select it.
Todo calls settle at the next tool call, assistant output, or turn boundary in
both live and replay streams. The shared boundary and call order keep
interleaved completions from reversing snapshot replacements.

rawInput is preserved, with `command`, `file_path` / `path`, `pattern`, and `url`
aliases added from known fields. Diffs become `{ path, oldText, newText }`; an
unknown old file is `null`, distinct from an empty file. Failed diffs remain in
events, but the existing error card displays error text rather than a rich diff.
The client does not advertise terminal RPC, so a terminal reference is not an
interactive terminal or a command executed locally by the client.

Inline images in user replay, assistant output, and tool content become
`ImageRef`s with lazy, cancellable decoding in `read()`. Recognized file headers
provide media type and dimensions; unknown dimensions stay 0. Preview layout
uses a finite fallback without rewriting metadata. Image URIs are not fetched,
and resource links are not read as local files.

### Capabilities, accounting, and limits

- No auth methods means no auth capability. Agent/default methods invoke
  `authenticate`; multiple methods use a question that selects the actual id.
  Terminal, legacy terminal-auth, and unknown types only direct the user to
  external login. An empty response is not proof of authentication. `-32000`
  ends the turn with a login-required error. There is no automatic retry,
  reconnect, or hosted OAuth flow.
- Select options map by explicit category to model, mode, and thought_level
  (effort). Config arrays are complete snapshots, including empty arrays.
  Once the config interface is present, legacy models/modes cannot reappear.
  Responses are applied synchronously at RPC receipt so an await continuation
  cannot overwrite a later notification. Unmappable types are not advertised.
  Effort Auto is refused without an ACP default-reset operation. Capability
  removal has no general UI refresh event, so existing display state can remain
  until a later refresh.
- `usage_update.used/size` reports context occupancy, not input/output tokens.
  Cost is a cumulative report replaced by the latest valid value. Currency is
  preserved; reports are not added together or assumed to be dollars. Missing
  values are not zero. Prompt-reply usage is a compatible optional extension,
  not a requirement of ACP v1; only explicitly valid fields are mapped.
- Submitting while busy is refused instead of queued for later replay. Sending
  cancellation does not confirm the agent stopped. This adapter keeps no queue;
  CancelReceipt confirms that empty queue, not that running execution stopped
  or was undone. A prompt cancelled while it is still being prepared (images
  being read) is withdrawn locally and never sent.
- A prompt reply closes its turn before the next line from the agent is read;
  output the agent sends afterwards opens a turn of its own. When the process
  exits, the session is disposed before its final events go out.
- `initialize` must answer with protocol version 1; any other version fails
  setup before a session is created. The host's MCP servers are passed to
  `session/new`, `session/load` and `session/resume` as stdio servers.
- Approval requests are shown only for the session this connection opened. The
  preview lists the supplied locations, text and both sides of each diff.
- `fs.readTextFile`, `fs.writeTextFile`, and `terminal` remain false. There is no
  editor buffer/save service here; a disk wrapper would not provide that
  semantic. These false values do not sandbox the agent's own file access.

References: [ACP schema](https://github.com/agentclientprotocol/agent-client-protocol/blob/6cfd016aa671d049c7ae35a0354f09b68168050c/schema/v1/schema.json),
[tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls),
[session config options](https://agentclientprotocol.com/protocol/v1/session-config-options).
`scripts/verify-acp-backend.ts` uses fake processes for RPC, replay, capabilities,
translation, turn boundaries, cancellation and exit. `verify:boundary` and
`verify:backend-registry` cover isolation and registration. Windows `.cmd`, real
authentication/model calls, and image or tool cards in inline/fullscreen
terminals need their corresponding environment; fake-process checks do not
substitute for those gates.
