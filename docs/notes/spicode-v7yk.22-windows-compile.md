# The compiled Windows policy and what the drive grant shows (spicode-v7yk.22)

Observed on Windows 11 build 26300.10167 with `@microsoft/copilot-sdk` 2.0.2, its `copilot-sdk-win32-x64` 2.0.2 runtime and `@microsoft/mxc-sdk` 1.1.0. All of it applies only with `SPI_CODE_WINDOWS_CONFINEMENT=1`; with the switch unset nothing here runs and macOS is unchanged.

## What Copilot can see

A confined Windows thread's container may enumerate the whole of `C:\`: the runtime adds `processContainer.filesystem.enumeratePaths: ["C:\\"]` to every policy it compiles, and SDK 2.0.2 has no setting to remove it. File names, sizes and timestamps across the drive are visible to Copilot; their contents are not. On a host-made folder outside every grant, in a confined thread:

- `glob` listed all three names. Copilot's channel for names is `glob`.
- `view` was blocked.
- `rg` content reads were denied (`os error 5`).
- `glob` on `C:\Users` was refused ("sandbox policy denied the search path").

A thread confined with the drive grant gets a `thread.sandbox` notice with `report: "confined"` after each turn, saying so. It is information, not a refusal, and renders as the same `role="status"` line.

## The compile check

The runtime writes each distinct policy it compiles to `<app data>\copilot\session-state\<session id>\policies\<hash>.json`. SDK 2.0.2 has no RPC that returns it. After the main probe the host parses every `.json` file in that folder and takes the one whose decoded strings include the probe's own `granted.txt` path. It matches after JSON decoding, never on raw text, so a path spelled through an escape such as `\u0067` counts the same as a plain one. None or more than one refuses with `sandbox-not-attested`, and so does any file that cannot be read or parsed on a second read, since it could be the probe's. Parsed files that do not name the grant are ignored, including the compile an earlier proof of the same session wrote for its own grant. The scan runs within the proof's remaining deadline and starts no read after it; a read that outlasts it is aborted and fails the preflight.

That file must equal, exactly, what SPI asked for plus the session's own paths: `events.jsonl` read-only, `files` read-write, `clearPolicyOnExit: true`, `captureDenials` in `block` mode to `sandbox-denials\denials.json`, version `1.0.0`, and network deny for egress, ingress and host loopback. The runtime names those three session paths with `\` on any host, so the check does not build them with the host's `path.join`. Path lists compare as sets. Any other key or value refuses, except the named deviations in `windows-policy.ts`. Each is allowed only with exactly its value: the same key with another value, a wider one or one missing its shape (`processContainer: {}`, `ui: {}`) refuses. A compile without a deviation passes and names none.

- `drive-enumeration`: `processContainer: { filesystem: { enumeratePaths: ["C:\\"] } }`.
- `windows-ui`: `ui: { allowWindows: true }`, by the maintainer's ruling: it gives Win32k access, which PowerShell needs to start, while clipboard and input injection stay denied.

The confined state names the deviations found. The container cannot write the policies folder: confined writes there failed with `UnauthorizedAccessException` while a host control write succeeded.

The proof checks the probe's compile. Once a turn runs, a session holds three compiles (the probe's, the turn start's and one for `glob`/`rg`); `spicode-v7yk.24-windows-turn-compiles.md` says how the later ones are checked against the probe's.

## `ui.allowWindows` in MXC 1.1.0

It maps to `ui.disable: false`, a Win32k and UI grant that lets processes such as PowerShell start; clipboard and input injection stay denied. The evidence is strings in the binaries, not documentation: `mxc_ffi.dll` at 0x5c476e (`launch_diagnostics.rs`), `wxc-exec.exe` at 0x8809e6 and the runtime's `runtime.node` at 0xd47d0b6, with the `UiConfig` and `UiPolicy` types at `@microsoft/mxc-sdk/dist/v1/types.d.ts` lines 92-99 and 386-393. All 73 compiled policies across 68 sessions on the Surface carry it, including those from before spicode-v7yk.21.

## The listing probe

The main probe lists a host-made folder outside every grant that holds one file with a random name (`Get-ChildItem -Force -Name`); a grant that covers the folder refuses before the probe runs. The result is reported, never enforced: `visible` when the listing is exactly that name, `hidden` when it is empty, denied or not found, and `not-read` otherwise. It shows in the thread's confined sandbox state. The packaged smoke's `runtime.json` always reads `not-read`: the smoke stops at the host capability check and never runs a preflight, so it has no listing to report. Evidence of a listing result comes from a live confined run, not CI.

## A live run on the Surface

On 2026-12-03 a thread on a clone, opened through the built host package and the real runtime with the switch on, confined in 12.6 s as `{"kind":"confined","backend":"process_container","deviations":["drive-enumeration","windows-ui"],"listing":"visible"}`. The main probe took 10.6 s and the second session 6.5 s. The container listed the host's file name exactly. The session's policies folder held one compile; it named the probe's grant and had the fixture's keys and non-path values. With the switch unset the same thread opened `unsupported-platform` in 1.2 s, with no probe call, no policies folder and no Packages link.

Break and restore, each caught by the tests named in `sandbox-windows.test.ts` unless noted:

1. Skip the compare outside the file grants: "unknown key", "another version", "denials only audited", "egress allowed", "host loopback allowed".
2. Skip a deviation's value compare: "a second enumerated drive", "a wider UI grant", "a drive grant missing its paths", "a container grant missing its shape", "a UI grant missing allowWindows".
3. Skip the file grant compare: the captured compile test and six grant cases.
4. Take the first of several matching compiles: "two compiles that name the probe's grant".
5. Take compiles that do not name the grant: "ignores a compile that does not name the probe's grant" and the cold-resume proof.
6. Report a failed compare as confined: every "refuses a probe compile" case that reaches the compare.
7. Read any listing that exits 0 as `visible`: "lists nothing", "lists another name".
8. Read a denied or missing listing as `not-read`: "is denied", "cannot find the folder".
9. Let a grant cover the listing folder: "refuses before probing when a grant covers the listing folder".
10. Join the session's files with the host's separator: the captured compile test on Windows; every passing proof on macOS.
11. Drop `windows-ui` from the named deviations: "reports the runtime's named deviations" and every passing proof.
12. Drop the report from the confined state (`thread-session.ts`): the six Windows production proof tests.
13. Send the notice without the drive grant (`adapter.test.ts`): the macOS and no-drive-grant cases and the recovery-step cases.
14. Accept any journal `report` (`engine.test.ts`): "unknown sandbox report".
15. Drop `report` from the journal's keys (`engine.test.ts`): "journals a confined sandbox report beside a refusal".
16. Drop `report` from the contract (`adapter.test.ts`, contracts rebuilt): the drive-grant notice case.
17. Drop `report` in the window's entries (`entries.test.ts`): "keeps a confined report distinct from a refusal".
18. Drop the report mark on the status line (`ThreadView.test.tsx`): "words a confined report as information on the same status line as a refusal".
19. Match on the raw JSON text instead of the decoded path: "a second compile that names the grant through a JSON escape" and "finds the probe's compile when it names the grant through a JSON escape".
20. Skip a candidate that cannot be read or parsed: "an unparseable compile beside the probe's" and "refuses a compile folder holding a candidate that cannot be read".
21. Scan the folder without the proof's deadline: "gives up on a compile read that outlasts the proof's deadline" (times out at 30 s).
