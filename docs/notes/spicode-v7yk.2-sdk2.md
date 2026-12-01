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
| Policy readback | `getState()` returned the host policy with sorted filesystem lists and runtime defaults `sandboxMcpServers`, `sandboxLspServers` and `sandboxExtensions` all true. Without a host policy, the reply was `{enabled: false}` with `never_configured`. With a host policy and no source, create and cold resume returned `unattributed`. The SDK omitted `sandboxSource` on create and resume. The runtime echoed `session_flag` and `user_enabled` when sent on the wire or through `options.update`. `session_flag` set `sessionOverride: true` and survived a source-less live update. `user_enabled` set no override and a source-less update returned `unattributed`. Neither claim survived cold resume without re-sending it. The runtime loaded user settings with sandbox on and off. Session creation reported `never_configured` with either file alone and used the host policy when it was also supplied. The repository settings loader excluded `sandbox`. A real refusal left choices and revision unchanged, and the next outside write was denied. Unmatched disable and grant requests changed no state. The host-only reset adopted each supplied preference and emitted `session.sandbox_state_changed`. A tool-list update, 60 seconds idle and an ordinary shell read left the revision unchanged. Policy updates increased it and emitted the state event. Cold resume opened a new incarnation. |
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

## Reproduce

Run `pnpm install --frozen-lockfile`, then `pnpm build` and
`node scripts/sdk2-probe.mjs`. The script prints the JSON path and, on
macOS, saves a representative JSONL trace alongside it. With Node 22 as
the host an alternate Node 24 can be provided using
`--mxc-node <node-executable>` for row 12.

Windows execution is pending spicode-v7yk.4. For the off-machine
connection control, run `node scripts/sdk2-probe.mjs --outbound-listener <port>`
on a second host and give the Windows probe
`--outbound-url http://<ipv4>:<port>`. The listener uses the selected port
for the TCP probe and the next port for the host's observation requests.
The Windows probe records unavailable path spellings and unavailable
profile controls explicitly.
