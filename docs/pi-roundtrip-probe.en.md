# Pi ACP roundtrip measurement

[中文](pi-roundtrip-probe.md)

`scripts/verify-pi-roundtrip.mjs` is a standalone Linux measurement for Node 24+,
using only built-in modules. It never installs packages. Native modes require
explicit absolute paths to software that is already installed.

## Three scopes

| Mode | Processes actually launched | Evidence provided |
| --- | --- | --- |
| `--self-check` | Generated ACP bridge and generated fake Pi | Harness, pipes, synthetic session files, cancellation, and HTTP SSE fixture self-check |
| `--mode fake-pi` | Installed pi-acp and generated fake Pi | Compatibility of that pi-acp version with the described Pi RPC lifecycle |
| `--mode loopback` | Installed pi-acp, installed Pi, local HTTP provider | Text, persistence, and cancellation roundtrips for those versions on the current Linux environment |

The script has its own ACP client. It does not run DSH's `AcpConnection`,
`AcpTranslator`, or App. A PASS cannot establish DSH `AgentEvent` pairing, tool
presentation, or complete UI acceptance. Self-check success cannot stand in for
either native mode or a proot/arm64 measurement. External models, real login,
tools, permissions, and MCP are outside this script's scope.

## Commands

Run from the repository root. Replace these placeholder paths with actual
installed files. Do not supply a shell command string, `npx`, or an installer.

```sh
node scripts/verify-pi-roundtrip.mjs --self-check

node scripts/verify-pi-roundtrip.mjs --mode fake-pi \
  --adapter-entry /absolute/pi-acp/dist/index.js \
  --report /absolute/new-fake-pi-report.json

node scripts/verify-pi-roundtrip.mjs --mode loopback \
  --adapter-entry /absolute/pi-acp/dist/index.js \
  --pi-command /absolute/bin/pi \
  --report /absolute/new-loopback-report.json
```

The adapter entry must be a JS file executable by Node; the Pi command must be
an executable file. The report records each realpath, file SHA256, and nearest
`package.json` name/version. This metadata does not establish integrity of the
entire installation. `--report` accepts an absolute path to a new file, created
exclusively with mode `0600`; JSON also goes to stdout. Failure exits with code
1. `--timeout-ms 30000` sets each protocol wait, from 1000 to 60000 milliseconds.

## Sequence

1. Initialize, require advertised load/list capabilities, and create a session.
2. Submit two text turns containing Chinese and emoji, checking complete replies
   and `end_turn` separately.
3. List sessions with bounded pagination and find the new session and cwd. Call
   `session/close` if advertised.
4. Close the first process group. Start a fresh adapter, load the session, check
   that both user and assistant texts replay once, then submit another turn.
5. Submit a request that remains open and observe output. Loopback mode also
   requires an actually observed, still-open provider HTTP request before
   sending cancellation. Check `cancelled` and HTTP closure, then submit a
   normal turn.
6. Close the process group and check exactly five prompts; extra requests or
   implicit retries fail the run.

Fake Pi emits `agent_start`, message events, `agent_end`, and `agent_settled`
for every turn. A prompt's `started` acknowledgment and `agent_end` are not
completion. The self-check bridge finishes ACP prompts only on `agent_settled`,
and the trace checks five complete lifecycles. Replay assertions use the pinned
adapter's one-chunk-per-text-message behavior; they are not a generic ACP
chunking equivalence test.

## Isolation and cleanup

The script creates a fresh temporary HOME, Pi profile, cwd, and TMPDIR. It passes
an explicit environment instead of copying real credentials, profiles, proxies,
or `NODE_OPTIONS`. Loopback mode writes a synthetic model and local test key;
the HTTP server listens only on a random `127.0.0.1` port. `PI_OFFLINE=1` and
`PI_SKIP_VERSION_CHECK=1` suppress the corresponding upstream auxiliary network
checks, but do not create an OS network sandbox. Supplied programs still run
with the current user's permissions; use trusted installations.

Each launch has its own process group. After stdin EOF, cleanup waits up to
5 seconds, then signals that group with SIGTERM and waits up to 2 seconds,
followed by SIGKILL and another 2 seconds when necessary. Forced cleanup is not
a successful normal close. Reports include a bounded stderr tail and synthetic
protocol traffic to distinguish startup, protocol, replay, and cancellation
failures; they do not dump the environment. The temporary directory is removed
at the end of the normal path.

## Source basis and limits

The fixture follows these pinned sources; it does not automatically track the
installed software version:

- [pi-acp `0f7cafcf` Pi RPC process wrapper](https://github.com/svkozak/pi-acp/blob/0f7cafcf761949d6b9a5d2d8e9a4d90a279066f1/src/pi-rpc/process.ts)
- [pi-acp session lifecycle](https://github.com/svkozak/pi-acp/blob/0f7cafcf761949d6b9a5d2d8e9a4d90a279066f1/src/acp/session.ts)
- [Pi `3a1c523d` RPC documentation](https://github.com/earendil-works/pi/blob/3a1c523d46ffe8c2b1fa9287c6f845ca067c2eaf/packages/coding-agent/docs/rpc.md)

Save each mode's report separately. Record unexecuted modes as `NOT_RUN`; do not
infer their success from another mode. Unadvertised session close is recorded as
`NOT_RUN`; missing required capabilities fail the run. The script never retries
a failed request, logs in, switches protocols, or repairs the installation.
