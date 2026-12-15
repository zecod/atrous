# CLIProxyAPI evaluation for Atrous

[Issue #9](https://github.com/zecod/atrous/issues/9) · test only · [CLIProxyAPI v8.1.25](https://github.com/router-for-me/CLIProxyAPI/tree/4481f79016da72643d06e06989b570cef92de95e) · [MIT notice](CLIProxyAPI-LICENSE)

**Keep the Atrous gateway. Do not ship CLIProxyAPI for account switching alone.**
The SDK can hold a session on one account and move it after a quota rejection.
To match Atrous, we still had to decide which accounts were eligible, when a retry
was safe, which workers should move and who owns the login. For two accounts those
decisions already determine the destination. Reconsider the SDK if Atrous needs
protocol translation or a large shared provider pool.

## What failed and what worked

The unmodified Go selector uses `FillFirstSelector` with session affinity and
`RebindOn: quota`. We supplied two synthetic account IDs. We reported a rejection
through `OnResult` and supplied the rejected account's temporary unavailability on the
retry. We then made both IDs available again to distinguish affinity from availability.

| Request | SDK selector alone | With Atrous policy in the experiment |
| --- | --- | --- |
| Claude parent and existing worker start | A | A |
| Parent gets a confirmed quota rejection | B on retry | B on retry |
| Parent asks again on the same model | B | B |
| Existing worker asks again | A | B |
| Parent changes model | A | B |
| Manual pick | Invalidating the parent leaves child bindings intact | A new internal routing key moves the family without changing the CLI session |

The raw case deliberately drops the temporary block. This measures the selector in
isolation. CLIProxyAPI's full credential manager can track additional cooldowns.
The adapter keeps a rejected ID out of the eligible list for this run unless manually
selected. It models account-wide exhaustion, two accounts and a separate state view
per conversation. It does not implement a production cooldown store or login refresh.

The [upstream rebind rule](https://github.com/router-for-me/CLIProxyAPI/blob/4481f79016da72643d06e06989b570cef92de95e/sdk/cliproxy/auth/selector.go#L1512-L1525)
includes generic HTTP 429, 401, 402, 403 and 404. The experiment only reports confirmed
plan rejections. An ordinary throttle, outage or authentication error returns directly.
The SDK's quota mode can preserve a binding through a transient failure while the
full proxy still attempts another credential for that request. Atrous must control
replay separately.

## How to integrate the useful parts

Compared against Atrous `b01e657` and the shared gateway on PR #7 (`6ff5725`).

1. **Fix activation first.** On this master, [launch.mjs](../../fedra/home/accounts/launch.mjs)
   treats the desktop's tmux helper as an enabled agent team. Ordinary terminals can
   bypass the proxy. PR #8 fixes that. Preserve master's `4d09dc1` when combining
   branches. Setting `CLAUDE_CONFIG_DIR` unnecessarily can change the default macOS
   Keychain lookup. Keep explicit provider overrides and agent-team fallback.
2. **Keep one routing decision per conversation.** Separate the global default for
   new agents from a live override keyed by terminal and conversation. Today's
   `picked[tool]` is shared across terminals. Give a deliberate switch a new routing
   generation for the parent and workers. Ignore late responses from older generations.
   Publish the effective account to the terminal label. Keep the sidebar's five-minute
   checks and manual warning precedence from #8.
3. **Keep eligibility and retry rules in Atrous.** Use [handoff.mjs](../../fedra/home/accounts/handoff.mjs)
   for model-specific windows, thresholds and exact resume. Require fresh data and
   usable credentials for live destinations. Share confirmed exhaustion across terminals
   by account and affected window. Clear it after a known reset and a newer successful
   check. Never penalize all models for a model-only limit. One retry at most, before
   any stream output. Keep cancellation and tool events in the existing transport.
4. **Keep credentials local to the owning CLI.** The helper accepts only IDs, a model
   and routing flags. No access tokens, prompts, files or original headers cross the
   pipe. [claude-gateway.mjs](../../fedra/home/accounts/claude-gateway.mjs) reads OAuth
   credentials locally. Codex also needs its matching workspace ID. A selector cannot
   renew an expired idle account. Skip it and surface reconnect. The full SDK has
   refresh executors and a writable [token store](https://github.com/router-for-me/CLIProxyAPI/blob/v8.1.25/sdk/auth/filestore.go).
   Running two refresh owners risks conflicting token rotations. A future integration
   needs a single writer and a review of the provider's supported login flow.

| Option | Operational cost and limits | Decision |
| --- | --- | --- |
| Embed the Go service | SDK builder allows a custom auth manager. A Rust bridge, Go runtime, cross-platform builds, signing, shutdown and update coordination become part of the app. A crash can affect the host. | Avoid |
| Run the full proxy separately | Isolates crashes but adds a supervised executable, private listener, startup and restart handling, provider auth, configuration and updates. Management, logging, model and panel downloads require explicit offline review. | Avoid for switching alone |
| Use only the selector | Tested over stdin/stdout with no network server in Go. A future shared helper would need a bounded RPC deadline, version handshake, child cleanup and local fallback before dispatch. The [scheduler plugin](https://github.com/router-for-me/CLIProxyAPI/blob/v8.1.25/sdk/pluginapi/types.go#L625-L680) runs inside a CLIProxyAPI host and can receive metadata and headers. | Useful reference. Retain the native policy |

On this Linux x86-64 machine the unstripped selector executable was 18.5 MiB.
Three fresh processes each made one cold pick and 500 warm picks over JSON pipes.
Cold start through the first pick took 12–23 ms, median warm round trips were 24–31 µs
and RSS after the loop was 23–24 MiB. These are local selector measurements only.
A network syscall trace of the helper during three fixture picks showed no network calls.

## Reproduce

From the Atrous root with Node 24, Git and Go 1.26.10+ on Linux. Fetching the pinned
source and dependencies needs network access. The fixture tests run locally. No Go
module, server or dependency is added to the shipped app.

```sh
set -eu
lab="$PWD/scripts/cliproxy-lab"
work=$(mktemp -d)
git clone --depth 1 --branch v8.1.25 https://github.com/router-for-me/CLIProxyAPI.git "$work/upstream"
test "$(git -C "$work/upstream" rev-parse HEAD)" = 4481f79016da72643d06e06989b570cef92de95e
(
  cd "$work/upstream"
  export GOWORK=off
  go build -mod=readonly -o "$work/selector" "$lab/selector.go"
  go mod verify
)
ATROUS_TEST_SELECTOR="$work/selector" node --test "$lab/probe.mjs"
node --test scripts/accounts.test.mjs scripts/tmux.test.mjs scripts/skills.test.mjs
```

Optional real Claude CLI turn with a temporary home and simulated upstream responses

```sh
node "$lab/live-claude.mjs" "$work/selector" "$(command -v claude)"
```

The HTTP tests use the actual Atrous loopback transport with one dummy identity and
automatic switching disabled there. Its injected upstream callback invokes the
experimental router, which calls the SDK selector and simulates A and B. This ensures
there is only one routing policy. The tests cover identical request-body replay,
streamed tool-use events, cancellation, stale destinations, manual switching, isolated
sessions and bounded retries. The live test checks that Claude consumes B's reply.
No real provider quota is used.

Additional isolated Linux checks used PR #7's transports with the same test router.
We also repeated them after locally combining #7 with master and retaining both
sets of tests in the conflicting `scripts/accounts.test.mjs` file.
Claude Code 2.1.318 and 2.1.346 completed two turns per terminal process. Codex 0.177.3
completed three turns using the same exact thread ID via `exec resume`. Its mock saw
A, then A rejected and B succeeded, then B. These checks used synthetic logins.
Real subscription refresh, live provider continuity, a full desktop build, macOS
Keychain and Windows packaging remain unverified.

The pin matches the issue. Module verification checks integrity only. Before
distribution, review the release and transitive dependencies for vulnerabilities,
licenses, update behavior, data handling and telemetry. Preserve the MIT notice.
Do not start a service or download components during ordinary account checks.
