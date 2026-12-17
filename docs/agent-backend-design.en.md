# ACP backend architecture

[Documentation index](README.md) · [中文 ACP 章节](agent-backend-design.md#acp)

This English page covers ACP, headless session inventory, and host permission options. The shared architecture and the DSH,
Claude, and Codex implementation notes remain in [the Chinese design document](agent-backend-design.md).

## Headless session inventory

The narrow `src/agent-backends.ts` entry exports `inventory(session)`,
`instructionFile(session, path)` and `instructionFileSave(session, path, text)`.
Inventory contains `mcpServers`, `skills`, `subagents` and `instructionFiles`;
a missing capability reports `unsupported`. Every file read or write obtains
the session's current inventory and accepts only an exactly listed path.
Saving may create a listed missing file.
Claude preserves the current query's init skill/subagent roster and order,
adding descriptions from exactly matching names in that query's `supportedCommands()` /
`supportedAgents()` catalogs. A name without a match keeps an empty description.
A replacement query inherits neither old names nor descriptions. Subagent descriptions
follow the SDK's initialization snapshot; plugin reloads need not update them immediately.
Skill scopes remain null. MCP status and tool counts are read live; unknown counts are omitted.
Ordinary slash commands are not classified as skills. Instruction files are
the project's `CLAUDE.md`, `.claude/CLAUDE.md` when present, and `CLAUDE.md` in
the current Claude config directory (by default `~/.claude/CLAUDE.md`). Existence
comes from the filesystem. Saving does not guarantee an already running agent
reloads the file immediately.

## Offline session preview

`SessionCatalog`, exported through `src/agent-backends.ts`, keeps the optional
`preview(sessionId, { cwd?, limit? })` method. It returns
`Promise<SessionPreview | undefined>`, where `SessionPreview` contains
`events: readonly AgentEvent[]` and `hasEarlier: boolean`. Events use the same
vocabulary and identities as `session.history()`. Claude reads its native JSONL;
Codex reads local rollout files. Neither preview loads an SDK or starts a CLI
or app-server. ACP does not expose preview or manufacture history from titles.

`limit` is a positive integer event budget, defaulting to 200. A window expands
back to an existing turn start and includes the calls for retained tool results,
so its length can exceed the budget. Event ids, anchors, callIds and existing
sequence numbers stay unchanged. `hasEarlier` means earlier mainline content
was omitted; discarded metadata alone does not count. Readers reconstruct a
reliable source segment before windowing, so reading is not guaranteed to cost
`O(limit)`.

An ambiguous or missing source, incomplete chain, or unsupported format returns
`undefined`. Only confirmed empty history returns `{ events: [], hasEarlier: false }`.
Claude files larger than 64 MiB also return `undefined`. Codex limits decoded
JSONL or zstd bodies to 64 MiB and each first metadata record to 1 MiB.
It inspects candidates' metadata to identify the canonical session id rather
than trusting filenames, so locating a file also costs work proportional to
the candidate metadata read. The current channel's explicit `CODEX_HOME`
selects its store; relative or unresolved roots are unavailable. Other read failures
after selecting a file reject instead of reporting successful empty history.
Codex declines an unconfirmed implicit EOF tail. After late results and rollbacks
are applied, a running turn before the last turn, or a closed turn with unfinished
tools, also returns `undefined`.
A running tail stays open; a turn-completion record does not substitute for a tool result.
The existing TUI text preview projects up to six trailing user/assistant exchanges from this window,
including an image placeholder. That older text surface still displays an
unavailable snapshot as empty; it never opens a session as a fallback.

A preview contains the main thread only: sub-agent events are not included;
only the formally restored history carries them.
A host may display a preview when it has no local cache, labelled as the last
recorded conversation. Preview events must not enter billing, live turn state,
or live deduplication. Once the real resume arrives (after opening the session
to send a message), the consumer replaces the preview wholesale with the formal
history, keyed by its ids and anchors. Do not merge them event by event or
append both snapshots. The file may change or roll back meanwhile; formal restoration
is authoritative. Codex's cold catalog still uses its native app-server.

## Codex without a system sandbox

Only an explicit `host.sandboxAvailable === false` changes the permission
presets. Missing preferences and native config fields still default to
`full-access` (`never` + `danger-full-access`). The permission picker offers
`auto`, labelled **Approval (no sandbox)**, and `full-access`; Plan remains an
independent collaboration toggle.

On this host, selecting or remembering `auto` sends `untrusted` +
`danger-full-access` when opening, switching, reconnecting, clearing context,
or rewinding. Commands and file edits request approval, while allowed rules,
session grants and native approval hooks retain their semantics. This does not
promise a dialog for every step or provide operating-system isolation. Hosts
with an available or unknown sandbox keep `on-request` + `workspace-write`.

Existing read-only preferences are not silently upgraded. Explicit native
settings and named `default_permissions` profiles retain precedence; unreadable
config is not treated as an empty config. A retained read-only session can
toggle Plan without selecting a new permission preset. Ordinary forks still
inherit native permissions, and side queries keep their own read-only limits.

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

Detection only resolves the executable and reads its configured version; it does
not start the ACP server. An installed agent exposes `catalog` immediately. The
catalog object keeps its identity while detection or a successful open updates
its context, so references retained before startup can use the opened connection.
Each listing captures its host, launch, and discovery cache once; later selections
cannot redirect its remaining pages. An older operation finishing late cannot
overwrite a newer context selection. An unresolved or unavailable context rejects
instead of reporting a complete empty catalog. The
catalog borrows the most recently established live connection advertising list
support for the same `BackendHost` object, executable path and version, whose
captured environment, merging `process.env` and launch `env`, matches this query's
expanded values, retaining its authentication.
Each query resolves environment getters once and also uses that snapshot for a
temporary process. Connections are never borrowed across hosts or environments.
Replaced, disposed, or exited connections are no longer borrowed. With no matching
live connection for this host, listing initializes a short-lived process and caches
capabilities and auth methods within that backend instance. Real session
initialization also fills this cache. Missing `sessionCapabilities.list` yields
an empty list without more probes for that version; handshake failures still reject.
Listing only reads `session/list`, follows opaque pagination cursors, and enforces
an overall timeout. Timeout removes only that query's waiters; late replies cannot
publish more rows. A borrowed connection stays open and no session cancellation
is sent. Only a temporary process created by the query is closed. Missing
transcript, lineage, and token counts remain unknown. Titles do not become
invented history, and probing does not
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

ACP sessions and independent authentication handles deliver a batch to all
subscribers before delivering events produced by synchronous observer actions.
An immediate answer therefore cannot reach another subscriber before its
question. Each batch keeps its subscriber snapshot, so synchronous disposal
cannot remove the recipients of settlements already emitted. Dispatch still
finishes synchronously, preserves wake/replay metadata,
and neither queues nor resends inputs.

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
non-prefix changes appear in the final result. Once a live prompt has started,
a tool with terminal status and non-empty content (including an image or terminal
reference) settles immediately, including output after the prompt reply. Replay, or terminal status with only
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

- No auth methods and no logout support means no auth capability. Agent/default methods invoke
  `authenticate`; multiple methods use a question that selects the actual id.
  Terminal, legacy terminal-auth, and unknown types only direct the user to
  external login. An empty response is not proof of authentication. `-32000`
  ends the turn with a login-required error and no automatic prompt retry.
  Explicit agy login uses the dedicated flow below; another ACP agent's method
  IDs do not opt it into agy behavior.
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
  `capabilities.inventory()` lists only the MCP servers supplied when this
  session opened. Status `pending` means unconfirmed, scope is `null`, and
  unknown `toolCount` is omitted. Launch commands, arguments and environment
  values are not exposed. Skills, subagents and instructionFiles remain empty
  without a real source; available commands are not treated as skills. Later
  host configuration changes do not affect this snapshot.
- Approval requests are shown only for the session this connection opened. The
  preview lists the supplied locations, text and both sides of each diff.
- `fs.readTextFile`, `fs.writeTextFile`, and `terminal` remain false. There is no
  editor buffer/save service here; a disk wrapper would not provide that
  semantic. These false values do not sandbox the agent's own file access.

### Antigravity login and the host entry

`src/agent-backends.ts` exports `openAgyAuthentication(spec, host, signal?)` for
`spec.key === 'agy'`. It returns an authentication handle after `initialize`,
without creating a conversation. Subscribe before calling `login(methodId)`;
answer or cancel questions through `capabilities.questions.respond/cancel`, and
call `dispose()` when the login page closes. The optional signal cancels setup;
the returned handle uses question cancellation or dispose. A first-time login
therefore does not await a conversation that itself requires authentication,
and no synthetic session ID is needed.

`methods` contains `{ id, name, label, description, requiresKey, providesLink }`
from the actual advertisement. `label` preserves the advertised name for host
login pages; `name` remains compatible with existing callers. Only
`gemini-api-key` requires a key. `providesLink`
is currently false for all methods: it describes this client's URL delivery,
not whether the agent opens a browser on the host. `login()` returns true when
this request completes, false when cancelled, and rejects on failure. It does
not establish account identity, model entitlement, or a successful model call.
`capabilities.auth.login()` also provides the existing method-selection flow.

The host manages Gemini keys. `login('gemini-api-key')` reads `GEMINI_API_KEY`
from the launch environment: `spec.env` takes precedence over the parent
process environment, including an explicit empty value. This entry no longer
asks for a key, accesses `host.tokenStore`, or saves a second copy. A missing
key asks the user to select one in the host and sends no authentication request.
The key is captured before publishing the waiting question, then passed to a
new process for `authenticate({ methodId: 'gemini-api-key' })`. Keys do not enter
argv, events, or ordinary preferences; no private `_meta` field is guessed.

`agy-auth.json` still stores only the selected method ID under `host.dataDir`;
without that directory the choice lasts only for the same host object. A
nonempty key supplied by the host takes precedence over an earlier Google or
logout preference when opening a conversation, and authentication precedes
creation or restoration. Without a key, the remembered choice applies. Google
sign-in is not automatically restarted. An explicit non-key login masks the
key only in that candidate process, leaving the host environment and credential
store unchanged. The host can select a key for the next conversation directly.

An already-open agy session uses the same flow for `/login`. A candidate process
initializes, authenticates, and restores the same real session ID before taking
over at the restore response. Replay is not appended again; later live updates
use the existing translator. Adoption first cancels old pending approvals and
seals buffered user content and unfinished turns before publishing settlements.
An immediately following approval from the replacement belongs to that new
connection. Failure keeps the old connection and its valid approvals.
Cancellation closes the candidate. Neither path creates a replacement conversation, retries
the prompt, or switches protocol. A key in the environment does not establish
successful authentication or restoration.

Google's `oauth-personal` sends only the advertised method ID and leaves the
browser flow to the agent. The current official material does not specify how
agy 1.5.30 delivers an OAuth URL over ACP. The client offers cancellable waiting
without inventing a link, scraping stderr, or falling back to a CLI login.
Passing a Google sign-in link to a remote phone remains unimplemented.
`agent-platform` is listed and invoked generically, without an ADC/project UI.

The waiting question can carry a `link`: a supplied URL replaces it under a new
question ID while preserving the same login's cancellation and completion.
A stale answer cannot cancel the replacement, and a late URL cannot reopen a
finished question. No agent output is wired to supply the URL until actual
agent frames establish the contract, so this does not provide a Google URL yet
and `providesLink` stays false.

Only `agentCapabilities.auth.logout: {}` enables backend `auth.logout()`, which
sends `logout` with `{}`. The host explicitly prefers a supplied backend logout;
other backends keep the existing host OAuth route. Success remembers the logout
preference without reading or erasing host credentials or changing the parent
environment. A key that the host still supplies for a new conversation will be
used for authentication; the host must deselect it or remove its environment
injection to stop using it. Existing-session validity remains owned by the
agent. Detection, cancellation and disposal never log out implicitly.

A host's independent login page can use this entry directly. The TUI's initial
startup placeholder is not wired to it: if first `session/new` fails for lack
of authentication, the chat `/login` is not yet available. The command is wired
in already-open sessions. Real Windows agy sign-in/logout, browser callbacks,
and credential-cache behavior across processes still require actual-agent
validation; fake-process results do not establish service authentication.

Contracts: [Google ACP Authentication](https://antigravity.google/docs/ide/extensions/acp/#authentication),
[ACP v1 Authentication / Logging out](https://agentclientprotocol.com/protocol/v1/authentication).

References: [ACP schema](https://github.com/agentclientprotocol/agent-client-protocol/blob/6cfd016aa671d049c7ae35a0354f09b68168050c/schema/v1/schema.json),
[tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls),
[session config options](https://agentclientprotocol.com/protocol/v1/session-config-options).
`scripts/verify-acp-backend.ts` uses fake processes for RPC, replay, capabilities,
translation, turn boundaries, cancellation and exit. `verify:boundary` and
`verify:backend-registry` cover isolation and registration. Windows `.cmd`, real
authentication/model calls, and image or tool cards in inline/fullscreen
terminals need their corresponding environment; fake-process checks do not
substitute for those gates.
