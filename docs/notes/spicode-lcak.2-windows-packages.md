# Windows Packages junction cleanup

The Surface inventory on 2026-12-04 found the junction under
`%APPDATA%\spi-code\thread-runtime\copilot\home\AppData\Local` with no SPI Code process
running. The inventory records the junction and its target, but has no quit or crash log to identify
the preceding exit. The packaged smoke uses a temporary profile and a stub model. The separate
`package:win` confinement probe uses a temporary root too. Neither packaging path writes that
junction into the installed app's profile.

Normal Quit can leave the junction on the affected build. The desktop calls
`UtilityProcess.kill()`. Electron 44.10.0 terminates the Windows process without delivering the
POSIX `SIGTERM` the host used to run its asynchronous cleanup. The desktop test reproduces this
path with an actual junction and a utility-process stand-in that exits without running host
cleanup. Closing the window by itself hides it to the tray and leaves the app running, so the
Surface inventory rules out a window close alone. A quit, host crash or kill after a window close
could still have left it. [Electron 44.10.0 utility-process source](https://github.com/electron/electron/blob/v44.10.0/shell/browser/api/electron_api_utility_process.cc#L453-L467)

On Windows with confinement enabled, closing the main window interrupts its Copilot sessions.
The tray and Watch keep running, and opening the window allows the next turn to resume a saved
session. The runtime unlinks when the last session is released or when an open fails and no other
session needs the link. Quit asks the host to close its sessions. The desktop also unlinks when
the utility host exits and after confirming it has stopped on Quit. A host start still clears the
link before opening the store.

A Task Manager kill of the whole app or loss of power can leave a junction from a proof in flight
or an open session, including a cached session. In those cases it can remain until the next host
start or until someone removes the link by hand. The Windows CI tests use junctions to fixture
directories and verify that cleanup leaves their contents intact. The maintainer's Windows 11
Surface check needs a live confined thread, then one normal Quit and one Task Manager kill followed
by relaunch. Record the Windows build and commit with those results.

## Removing SPI Code data on Windows

Quit SPI Code from its tray menu and wait for it to exit. If you ended SPI Code with Task Manager
or Windows shut down unexpectedly, launch SPI Code again and quit normally before removing its
data. Before deleting `%APPDATA%\spi-code`, check this path in PowerShell.

```powershell
Get-Item -LiteralPath "$env:APPDATA\spi-code\thread-runtime\copilot\home\AppData\Local\Packages" -Force |
    Select-Object LinkType, Target
```

If the entry exists, verify that the folders from `spi-code` through `Local` are ordinary
directories, that the entry's `LinkType` is `Junction`, and that its `Target` is your real
`%LOCALAPPDATA%\Packages`. If any of these checks disagree, stop before deleting your data.
For that junction, run this in Command Prompt to remove the link itself.

```cmd
rmdir "%APPDATA%\spi-code\thread-runtime\copilot\home\AppData\Local\Packages"
```

Use the command without `/s`. Verify with `Get-Item -Force` that the junction is gone before
deleting the SPI Code data folder. Windows PowerShell 5.1's `Remove-Item -Recurse` and some
other recursive deletes can follow a junction and erase your Windows apps' data.
