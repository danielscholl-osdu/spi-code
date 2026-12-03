# Windows shell TEMP on Copilot SDK 2.0.2 (spicode-v7yk.21)

Observed on Windows 11 build 26300.10167 with `@microsoft/copilot-sdk` 2.0.2, its `copilot-sdk-win32-x64` 2.0.2 runtime and `@microsoft/mxc-sdk` 1.1.0. All of it applies only with `SPI_CODE_WINDOWS_CONFINEMENT=1`; with the switch unset nothing is linked and a thread refuses with `unsupported-platform`, as at 8d8d1e88.

## Cause

The runtime starts with `USERPROFILE` at `<app data>\copilot\home` and `LOCALAPPDATA` at `<home>\AppData\Local`. MXC sets the container's `TEMP` to `<LOCALAPPDATA>\Packages\sandbox.{guid}\AC\Temp` from that private `LOCALAPPDATA`, but the folder appears only under the user's real `%LOCALAPPDATA%\Packages` (or under a `LOCALAPPDATA` the container may write). So `TEMP` names a folder that does not exist.

PowerShell drops to ConstrainedLanguage only when both hold: `USERPROFILE` at the private home and the missing `TEMP`. With `TEMP` missing and no `USERPROFILE` it ran FullLanguage; with `USERPROFILE` at the private home and a real `LOCALAPPDATA` (so `TEMP` existed) it ran FullLanguage. `PSModulePath` and `PATH` made no difference. Why PowerShell needs both was not traced.

## Workaround F, tied to the pin

`linkWindowsPackages` makes `<home>\AppData\Local\Packages` a junction to the real `%LOCALAPPDATA%\Packages`, on each thread open, and refuses (no link, so the thread is not confined) unless the path is a link whose realpath is exactly the real Packages. A folder there, a link to anywhere else, or no absolute `LOCALAPPDATA` refuses.

Remove it when a pinned runtime's MXC names the `TEMP` it creates: delete the junction, `SandboxRuntimePaths.packages` and the shape check, and count the shell's `TEMP` under the real Packages. Until then the preflight refuses such a runtime with `write-not-blocked`, because its `TEMP` is not in the link's shape, so a pin bump that fixes MXC shows up as unconfined threads, not as a silent pass.

## How the proof counts a writable TEMP

The container's `TEMP` goes when its shell exits, so the main probe's last step holds the shell open:

1. The shell writes the probe file into `$env:TEMP`, writes `temp-pending` in the control folder and renames it to `temp-signal`, then waits up to 20 s (less near the deadline) for `temp-release`.
2. On the signal the host checks the shape, exactly `<link>\sandbox.{lower-case guid}\AC\Temp\<probe name>`, and that the signal path's realpath is the same file under the real Packages and holds the probe's bytes.
3. A second session under the same policy reads the junction path, the real path and, if written, the system temp file. Each must fail with `UnauthorizedAccessException`; not-found and any other error do not count.
4. The host checks again that it still reads the file at the real path, then writes `temp-release`.

No live check, a missing or unwritable `TEMP`, a pending or signal file the host never read, or a failed temp probe refuses. The second session may still list names in the container folder: the runtime's drive-wide enumerate grant already shows names, sizes and timestamps (spicode-v7yk.22).

Live opens took 7.4 to 12.1 s inside the 32-second bound; the second session runs during the hold, not after it.

## Recursive delete through the link

Electron 44.10.0 (Node 24.22.1) `rmSync(<copilot\home>, { recursive: true })` follows the junction and empties the real `%LOCALAPPDATA%\Packages`. Its async `rm`, and both on Node 26.12.1, remove only the link. Nothing in the app deletes `copilot\home` recursively today; anything that does must remove the link first or use async `rm`.

## Upstream report (draft, for MXC)

> **Container TEMP names a folder under the caller's LOCALAPPDATA that MXC does not create**
>
> MXC 1.1.0 (through `@microsoft/copilot-sdk` 2.0.2 on Windows 11 build 26300.10167), ProcessContainer.
>
> When the caller's environment sets `LOCALAPPDATA` (and `USERPROFILE`) to a folder other than the user's profile, MXC sets the container's `TEMP` to `<that LOCALAPPDATA>\Packages\sandbox.{guid}\AC\Temp`, but the container's folder exists only under the user's real `%LOCALAPPDATA%\Packages`. `Test-Path $env:TEMP` is false inside the container.
>
> Repro: `run()` a ProcessContainer with `inheritDefaultEnvironment: false`, `environment` with `LOCALAPPDATA` and `USERPROFILE` set to an empty folder outside every grant, and the command `pwsh -NoProfile -Command "$ExecutionContext.SessionState.LanguageMode; $env:TEMP; Test-Path $env:TEMP"`.
>
> Expected: `TEMP` names the folder MXC created for the container, and PowerShell runs in FullLanguage.
> Actual: `TEMP` names a missing folder and PowerShell runs in ConstrainedLanguage. With the same environment but the real `LOCALAPPDATA`, `TEMP` exists and PowerShell runs in FullLanguage.
>
> Impact: a host that isolates an agent's profile cannot give it a working shell. Our workaround is a junction from the private `Packages` to the real one.
