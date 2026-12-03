# Confined host Git on Windows

`SPI_CODE_WINDOWS_CONFINEMENT=1` enables the Windows ProcessContainer path for one process and its children. The default is off. With the switch off, host Git returns `unsupported-platform` for add, commit, and an untracked file’s hash. The Windows thread sandbox will use the same switch. In a confined thread, file names, sizes and timestamps across the drive are visible to Copilot; their contents are not (spicode-v7yk.22).

MXC 1.1.0 runs the request through `mxc_ffi.dll` in-process. The packaged host points the library resolver to `app.asar.unpacked` and the CLI resolver to `resources/mxc-sdk/bin`, because the CLI resolver rejects any path containing `.asar`. ProcessContainer uses the laptop’s working UI configuration with clipboard and input injection disabled. Git for Windows’ `sh.exe` failed to start in the laptop matrix, so the CT-11 probe uses a compiled Windows executable for its markers.

The Windows Server 2025 image used by packaged CI reported `PSEC is not enabled` in the earlier spicode-xia.17 packaged probe. This bead’s smoke asserts both packaged resolver paths and the production refusal with that reason when the switch is set, plus `unsupported-platform` when the switch is unset. The stand-in covers the post-launch decision rows. The Windows native argument test uses the OS process parser and needs no PSEC.

The .8 checkpoint runs `pnpm package:win` with the switch set and saves `build/package-win/windows-sandbox.json`. The report records the untracked diff, add, moved HEAD and message, config and hooks, nested Git markers, and the read, write and network denial controls. These rows need the Windows 11 machine with ProcessContainer support.
