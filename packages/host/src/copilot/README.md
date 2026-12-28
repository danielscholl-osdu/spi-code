# Copilot runtime boundary

The host pins `@microsoft/copilot-sdk` to 2.0.2 and starts its platform package's
`prebuilds/<platform>/copilot-runtime` by absolute path with
`RuntimeConnection.forSpawnedStdio`. The client runs in empty mode with
`baseDirectory` set to `<appDataDir>/copilot`. The runtime gets the managed PATH, locale and Windows
startup variables, an app-owned home, and a Git configuration with credential
helpers disabled. Credential lookup uses a separate environment with the
operator's home and gh configuration.

## Thread sessions

`CopilotRuntime.openThreadSession(workspace, options)` requires the host-managed
workspace on create and resume. The caller supplies existing clone, worktree,
thread temp and toolchain paths as applicable. To change the policy, release the
session and open it with the current workspace and its previous SDK session ID.
Create and resume pass the policy as `permissions.sandbox`. The live update
adds the shell init script and its read-only path to that policy.

The returned handle owns the SDK session. Its `sandbox` property contains the
current typed state and `send` checks that state before sending a turn. The
thread can use the state's `reason` to explain unavailable shell and file tools.
Use `release` to disconnect and discard the proof. If a detach stalls past 700 ms,
the host retires the shared runtime and ends its other open sessions.

On macOS the host checks runtime support, applies the policy and reads back the
full policy and session choices. One host-only shell call checks denied reads,
writes and loopback access against successful controls. It also checks exported
names and Git credential helpers. The host reads back the policy after the
preflight, publishes the file tool list, and reads it back again before any
native file approval can pass. Asking gets reads, and worktree threads also get
writes. Windows keeps custom tools only.

The proof belongs to one session incarnation and sandbox revision. Each turn,
native approval and sandbox event requires a fresh state check. An agreeing event
leaves pending approvals open. An approval passes only after a successful read
started after the decision and the latest event. A contradiction or failed read
withdraws the native tools and refuses pending and new native approvals. If a
sandbox read fails or times out, the next send waits for a fresh proof. If that
proof's preflight run or validation fails or times out, the following send tries
again. A contradiction, including preflight evidence that the sandbox let
something through, requires leaving and reopening the thread. The thread gives
the cause and the next step. A successful tool-list update can account for a new
revision when the policy and session choices still match.

## CP-03 credentials

Thread sessions get the existing gh credential through the session's
`github.token` on create and resume. The SDK's `github.tokenProvider` rejects
credentials with less than 3,600 seconds remaining.
The runtime launches without a client-level token. The host reads gh again on
create, resume, model listing, a model change and before each turn. A changed account
retires the warm runtime and its sessions. Reopen the thread to continue as the
current account. Model listing and quota also receive the current token explicitly.

gh can replace the token of the same account. A session whose token was replaced gets
the new one through `gitHubAuth.setCredentials` before its next turn. That call takes any
token, so the host compares the login the session then reports with the runtime's. When
GitHub does not answer, the host sends nothing and closes only that session. A turn that is
running keeps the token it started with, so it can end with a 401. The host then reads gh
again to tell a replaced token from a refused one. It sends nothing again by itself, because
a tool may have run. `token-refresh.test.ts` checks this on the shipped runtime.

The runtime ends a session only after its `setCredentials` call, and that call has no limit
of its own. So when a thread is stopped, settled or released before GitHub answered, the
client keeps running while another thread has a turn under way, and the session disconnects
when the answer comes. Opening that session again waits up to 15 seconds. With no turn under
way, the host stops the client as it does for any detach that hangs, and open threads resume
on their next send. The thread adapter knows which turns are under way, a rollout's report
turns included, and tells the runtime through `running`.

The legacy conversation and seat probe use the client-level `github.token` with
custom tools only. That fallback puts `COPILOT_SDK_AUTH_TOKEN` into the runtime
process environment. Keep its app-owned base directory free of MCP configuration.

## Live evidence

The thread sandbox checks are recorded in
[spicode-xia.4-sandbox.md](../../../../docs/notes/spicode-xia.4-sandbox.md).
The SDK 2 migration and signed-in checks are recorded in
[spicode-v7yk.2-sdk2.md](../../../../docs/notes/spicode-v7yk.2-sdk2.md).

```sh
pnpm --filter @spi-code/host probe:copilot
SPICODE_LIVE_COPILOT_ISOLATION=1 pnpm vitest run packages/host/src/copilot/isolation.test.ts
```
