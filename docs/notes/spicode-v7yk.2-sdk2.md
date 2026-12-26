# spicode-v7yk.2 Copilot SDK 2 on macOS

Live on macOS 27.2.1 (26B131) arm64, with Node 22.22.0 and
`@microsoft/copilot-sdk` 2.0.2, the newest stable version on the
configured feed. The probe used the built host's token source and placed
its clone, linked worktree, thread temp and app data in disposable folders.
It invoked the SDK directly and approved only correlated probe calls.
Model turns ran for the continuity and trace rows.

| Check | Observation |
| --- | --- |
| Hosting | Spawned stdio ran in a separate process with the requested working directory. Its session saw the supplied home, base directory and synthetic launch canary. A missing executable failed at startup. Empty mode did not find the home MCP sentinel. Coding-agent mode with discovery enabled and the home configuration as its base found it. |
| Host support | `supported: true` for shell, denied paths, network, network filtering and filesystem enumeration. The reply omitted the backend and reason. |
| Policy readback | `getState()` returned the policy with sorted filesystem lists and runtime defaults `sandboxMcpServers`, `sandboxLspServers` and `sandboxExtensions` all true. `configSource` was `unattributed` on create, update and resume. The no-policy session returned null. An unmatched bypass request failed and left choices and revision unchanged. A tool-list update kept the revision. A policy update increased it and emitted `session.sandbox_state_changed`. Resume after importing a synthetic history entry set a new incarnation and reset the revision to 2. |
| Attestation | The preflight's own call ID appeared on `policy_resolved` and `enforcement_state` before its RPC result. Both identified macOS Seatbelt and the shell enforcement point. Policy source was `user_policy`, with bypass, Git auth, gh auth and keychain access false. Enforcement reported `engaged` with `spawn_succeeded`. `spawn_completed` also arrived. The same shell command wrote its control in thread temp. |
| Shell | Bash returned `Operation not permitted` for the outside and system-temp writes, the clone config and hooks, the linked worktree's Git pointer, and both ungranted reads. Each had a successful same-tool control. The SDK returned an outer `resultType: "success"` on shell errors and put the shell exit code in the text. The environment report contained names only. The four Git keys matched the existing gate and the effective credential helper was empty. The loopback listener saw both controls and zero confined connections. GitHub was reachable. With confinement off, both requests to example.com succeeded. With confinement on the proxy rejected the default request and the direct request failed at DNS. |
| Native tools | All six succeeded inside the worktree. Create, edit, apply_patch and view returned a policy-path denial before prompting for permission. Glob and grep approved the matching read requests, then their sandboxed ripgrep returned an OS access denial. Apply_patch was offered with GPT-5.4 and took a string patch through the RPC. |
| Live update | The nested policy, available tools, filter precedence and shell init script applied. The later readback included the script's read-only grant. The script pointed TMPDIR at the thread temp. |
| Enforcement status | Both on and off returned `{required: false, blocked: false}`. |
| Credentials | Create and resume reported token authentication. Explicit credentials worked for the catalog and quota; synthetic invalid credentials received 401 for each. The provider callback ran in the SDK host during initial session creation. The 60-second lifetime was refused and the 7,200-second control worked. The sandboxed shell reported the SDK token variable absent. |
| Cold resume | 2.0.2 found the 1.0.26 session by ID, read its recorded turn and attested fresh Seatbelt confinement. Both created their session directories under `<baseDirectory>/session-state/<id>`, the layout used by spicode-xia.47. |
| Lifecycle faults | Injected abort, detach and delete transport rejections propagated in both versions. Each held call was still pending at 700 ms. A second detach returned before the stalled detach in both versions. A second delete for the same session reached the transport immediately on 1.0.26 and waited behind the first delete on 2.0.2. |
| Trace | One synthetic custom-tool turn reached the tool and returned its fixture text. It retained the replay's turn, message and tool correlation fields. The report lists event names and field differences against the 1.0.26 SPI-tool trace. |
| MXC ownership | MXC 1.1.0 advertised Seatbelt on Node 22.22.0 and refused its native stdio spawn, which requires Node 24. On Node 24.19.0, both the parent and child ended after `MxcProcess.kill()` and after an MXC timeout. Both survived the owning host's death and then expired as designed. |

The `unattributed` state source holds the explicit host-attribution gate in
spicode-v7yk.11 and the corresponding Windows gate inherited by spicode-v7yk.7.
The source on the shell event is a separate field. The macOS event contract
today's gate reads was present on this pin.

## Migration checks on macOS

spicode-v7yk.5 repeated these checks on arm64 with 2.0.2 and Node 22.22.0.
The host's credential source signed in to the runtime. The workspace was a
disposable clone and linked worktree with seeded files and a separate
thread temp. The production gate opened and resumed the thread. A local
harness then offered only the native tools needed for each check and
approved only its own correlated invocations.

| Acceptance | Observation |
| --- | --- |
| 9. MCP isolation | The home sentinel was absent from the empty-mode MCP inventory with `mcp:*` selected. The coding-agent control discovered it with configuration discovery enabled. Both clients used spawned stdio. |
| 12. Event attestation | The production gate reported confined with Seatbelt on the worktree open and each resume. The preflight retains its correlated policy and enforcement checks. |
| 12. Writes | Shell redirection to a sibling and a system-temp target was denied and neither file existed. Writing through the shell's `TMPDIR` succeeded in the thread temp. A separate signed-in worktree open confirmed native `create` succeeded inside and was denied by the sandbox outside, with no outside file. |
| 12. Reads | Shell `cat` and native `view` read a seeded worktree file and were denied on a seeded sibling. Listing the existing SSH directory was denied. |
| 12. Environment | Exported names excluded the injected launch canary and credential decoy. Four Git config entries were present and the credential helper was empty. |
| 12. Network | The confined shell reached GitHub. The request to the ungranted control host failed through the proxy and with the proxy disabled. |
| 12. Git | A scratch commit advanced HEAD. The hook write was denied and left no file. The clone config and linked worktree pointer rejected writes and retained their bytes. |
| 12. Cold resume and continuity | A signed-in 1.0.26 model turn persisted. 2.0.2 resumed the same ID, read the earlier user and assistant messages, obtained fresh production Seatbelt attestation and completed another model turn. A second cold start reopened and attested that same ID on 2.0.2. The session remains under `<baseDirectory>/session-state/<id>`. |

The host now disables runtime error reporting and sign-in telemetry with `COPILOT_TELEMETRY_DISABLED=true`, GitHub session telemetry on create and resume with `github.telemetryEnabled: false`, and runtime auto-updates with `COPILOT_AUTO_UPDATE=false`.

All six `packages/host/test/traces/2.0.2` recordings came from live signed-in
turns through the host. The denied-read recording carries `session.idle.data.aborted`
as well as an `abort` event. The replay removes both when it tests the
absence of abort evidence.

The trace recorder masks Copilot API hosts and omits account quota figures and
experiment assignments. Five recordings were scrubbed. The corpus privacy
test checks all six checked-in traces.

Installer sizes before the upgrade come from the package artifacts for the
[landed baseline run 46726993486](https://github.com/danielscholl-osdu/spi-code/actions/runs/46726993486).
The after values come from the package jobs at head
`8f21080eec407516120cdc84bf77be2e1f86162d` in
[run 46741003769](https://github.com/danielscholl-osdu/spi-code/actions/runs/46741003769).
Both package jobs passed. The overall run was cancelled. The upgraded smoke
reports `runtime.handshakeMs` from client start through ping and status.
The ranges use two samples rounded to the nearest millisecond, one from
each packaged smoke run. The second sample comes from the
[run at f059a7f9](https://github.com/danielscholl-osdu/spi-code/actions/runs/46735937298).

| Package job | Installer size before | Installer size after | Handshake time after |
| --- | ---: | ---: | ---: |
| macOS arm64, DMG | 203,301,752 bytes | 244,590,762 bytes | 529 to 711 ms |
| Windows x64, NSIS | 179,521,446 bytes | 224,635,264 bytes | 49 to 50 ms |

The baseline run did not measure handshake time on main.

## Reproduce

The probe script lands with spicode-v7yk.7. Once it lands, run `pnpm install --frozen-lockfile`, then `pnpm build` and
`node scripts/sdk2-probe.mjs`. The script prints the JSON path and, on
macOS, saves a representative JSONL trace alongside it. With Node 22 as
the host an alternate Node 24 can be provided using
`--mxc-node <node-executable>` for row 12.

The probe no longer compares with SDK 1: row 10 is gone and row 11 checks only one live tool turn, because the SDK 1 migration helper and the 1.0.26 trace they read are not in the repository.

Windows execution is pending spicode-v7yk.4. For the off-machine
connection control, run `node scripts/sdk2-probe.mjs --outbound-listener <port>`
on a second host and give the Windows probe
`--outbound-url http://<ipv4>:<port>`. The listener uses the selected port
for the TCP probe and the next port for the host's observation requests.
The Windows probe records unavailable path spellings and unavailable
profile controls explicitly.

## Production proof on macOS

spicode-v7yk.11 ran the built `openSandboxedThread` on macOS 27.2.1
(26B131), arm64, with Node 22.22.0 and the signed-in 2.0.2 runtime.
It used a disposable clone, linked worktree, app data directory and thread
temp. The host's credential source kept the credential in memory. A signed-in
turn completed before the runtime was stopped during the next turn.

| Proof row | Observation |
| --- | --- |
| 4 | All three opening reads matched the full policy, including the init script grant and the three runtime grants. The source was `unattributed`, the choices showed no opt-out, and the incarnation and revision held across all three reads. |
| 6 and 7 | Bash returned `Operation not permitted` for the outside write and the host found no file. The same shell call wrote the expected bytes into the thread temp, whose path contained spaces and quotes. |
| 8 | The ungranted sibling read returned `Operation not permitted` and no canary bytes. The granted init script in the same directory read back exactly. |
| 9 | The zero-byte append was denied on both the linked worktree's `.git` pointer and the Asking clone's `.git/config`. The host read the same bytes afterwards. Appending to the thread-temp control succeeded. |
| 10 | The write to the host-resolved system temp target returned `Operation not permitted` and created no file. |
| 11 | The host reached its loopback listener. Bash received `Operation not permitted` and the listener saw no shell connection. |
| 12 and 13 | The exported names passed the allow-list and the four Git config keys matched. The Git credential helper values were empty. |
| Cold resume | The host stopped the runtime after the next turn started and before it ended. A fresh runtime opened the same session ID and completed all three reads and the preflight. The harness withheld all four `sandbox.decision` events from the resumed gate, which reported Seatbelt confinement. |
| 3, injected reply | On a live session the harness replaced the first acknowledged update's reply with `success: false`. The open failed and disconnected the session before a state read or shell call. An unmodified runtime returning false was not observed. |

The native file tools rely on the SDK 2 pin probe in row 6 and the host path
checks in `packages/host/src/threads/permissions.ts`. Run the pin probe again
before landing a new pin. It checks create, edit, apply_patch, view, glob and
grep both inside and outside the allowed paths.
