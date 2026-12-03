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

The runtime writes each distinct policy it compiles to `<app data>\copilot\session-state\<session id>\policies\<hash>.json`. SDK 2.0.2 has no RPC that returns it. After the main probe the host reads that folder and takes the one file that contains the probe's own `granted.txt` path; none, more than one, or one that does not parse refuses with `sandbox-not-attested`. Other files are ignored.

That file must equal, exactly, what SPI asked for plus the session's own paths: `events.jsonl` read-only, `files` read-write, `clearPolicyOnExit: true`, `captureDenials` in `block` mode to `sandbox-denials\denials.json`, version `1.0.0`, and network deny for egress, ingress and host loopback. Path lists compare as sets. Any other key or value refuses, except the named deviations in `windows-policy.ts`, each of which must match its value exactly:

- `drive-enumeration`: `processContainer: { filesystem: { enumeratePaths: ["C:\\"] } }`.
- `windows-ui`: `ui: { allowWindows: true }`. With the maintainer for a ruling; dropping it from `allowedWindowsDeviations` refuses every session today.

The confined state and `runtime.json` name the deviations found. The container cannot write the policies folder: confined writes there failed with `UnauthorizedAccessException` while a host control write succeeded.

The check covers the probe's compile only. Once a turn runs, a session holds three compiles (the probe's, the turn start's and one for `glob`/`rg`); checking those is spicode-v7yk.24.

## `ui.allowWindows` in MXC 1.1.0

It maps to `ui.disable: false`, a Win32k and UI grant that lets processes such as PowerShell start; clipboard and input injection stay denied. The evidence is strings in the binaries, not documentation: `mxc_ffi.dll` at 0x5c476e (`launch_diagnostics.rs`), `wxc-exec.exe` at 0x8809e6 and the runtime's `runtime.node` at 0xd47d0b6, with the `UiConfig` and `UiPolicy` types at `@microsoft/mxc-sdk/dist/v1/types.d.ts` lines 92-99 and 386-393. All 73 compiled policies across 68 sessions on the Surface carry it, including those from before spicode-v7yk.21.

## The listing probe

The main probe lists a host-made folder outside every grant that holds one file with a random name (`Get-ChildItem -Force -Name`). The result is reported, never enforced: `visible` when the listing is exactly that name, `hidden` when it is empty, denied or not found, and `not-read` otherwise. It was `visible` on the Surface. The packaged smoke never confines, so its `runtime.json` reads `not-read`.

Break and restore, each caught by the tests named in `sandbox-windows.test.ts` unless noted:

1. Skip the compare outside the file grants: "unknown key", "another version", "denials only audited", "egress allowed", "host loopback allowed".
2. Skip the allowed-deviation check: "allows windows-ui only while it is named: [drive-enumeration]".
3. Skip a deviation's value compare: "a second enumerated drive", "a wider UI grant".
4. Skip the file grant compare: the captured compile test and six grant cases.
5. Take the first matching file: "two compiles that name the probe's grant".
6. Take files that do not name the grant: "ignores a compile that does not name the probe's grant".
7. Report a failed compare as confined: every "refuses a probe compile" case.
8. Read any listing as `visible`: "lists nothing", "lists another name".
9. Read a denied listing as `not-read`: "is denied", "cannot find the folder".
10. Send the notice without the drive grant (`adapter.test.ts`): the macOS and no-drive-grant cases.
11. Accept any journal `report` (`engine.test.ts`): "unknown sandbox report".
12. Drop `report` from the journal's keys (`engine.test.ts`): "journals a confined sandbox report beside a refusal".
13. Drop `report` from the contract (`adapter.test.ts`): the drive-grant notice case.
14. Drop `report` in the window's entries (`entries.test.ts`): "keeps a confined report distinct from a refusal".
