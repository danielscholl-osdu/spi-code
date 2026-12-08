# M0 macOS signing

The release signer preserves GitHub's signatures throughout the unpacked
`@microsoft/copilot-sdk-darwin-arm64/prebuilds/darwin-arm64/` directory.
The packaged host starts `copilot-runtime` in its own process over stdio.
That executable opens `runtime.node` at run time with `dlopen`.
`runtime.node` uses the adjacent `libOneAuthInterop.dylib` for OneAuth. GitHub signs the three Mach-O files as
Developer ID team `VEKTX9H2N7`. The launcher runs with hardened runtime and
library validation. SPI Code signs Electron and its helpers with hardened
runtime and `com.apple.security.cs.allow-jit` for V8.

## Local arm64 evidence

The probe copied the pinned SDK 2.0.2 prebuilds to the unpacked path in a
scratch `SPI Code.app` layout. All three original signatures passed
`codesign --verify --strict`. Each run used an empty scratch `HOME` and
`COPILOT_HOME`, with stdin closed.

```sh
./copilot-runtime --headless --no-auto-update --stdio --no-auto-login </dev/null
```

| Signatures in the scratch layout | Startup result |
| --- | --- |
| Original GitHub signatures on all three | Exit 0, empty stderr |
| Ad-hoc `runtime.node` with hardened runtime | Exit 1, `failed to load runtime cdylib …/runtime.node: dlopen failed` |
| Ad-hoc `runtime.node` and `libOneAuthInterop.dylib` with hardened runtime | Same exit 1 |
| Ad-hoc `libOneAuthInterop.dylib` only | Exit 0. The probe exercises startup only. |
| All three ad-hoc signed with the packager's CI entitlements on the launcher | Exit 0, empty stderr |

The pinned electron-builder signing options and osx-sign walk were also run
on a scratch copy of the packaged app with an ad-hoc outer signature. Deep,
strict verification passed. All three prebuilds retained the original
TeamIdentifier, and the other Mach-O files had ad-hoc signatures.
The launcher exited 0 from this bundle layout. Ad-hoc signing just
`runtime.node` afterwards reproduced the exit 1.

The release exclusion covers the prebuild directory and its descendants.
These are the Mach-O files under
`Contents/Resources/app.asar.unpacked/node_modules/` in the arm64 package.

| Paths below `node_modules/` | Release signer and reason |
| --- | --- |
| `@microsoft/copilot-sdk-darwin-arm64/prebuilds/darwin-arm64/{copilot-runtime,runtime.node,libOneAuthInterop.dylib}` | GitHub. Keep the runtime and the libraries it loads on the same team. |
| `@microsoft/copilot-sdk-darwin-arm64/plugins/computer-use/computer-use-mcp` | SPI Code. The signing walk covers the bundled plugin executable. |
| `@microsoft/copilot-sdk-darwin-arm64/plugins/computer-use/Copilot Computer Use.app/Contents/MacOS/Copilot Computer Use` | SPI Code. The signing walk signs the executable and seals its nested app. |
| `@microsoft/copilot-sdk-darwin-arm64/ripgrep/bin/darwin-arm64/rg` and `@microsoft/copilot-sdk-darwin-arm64/tgrep/bin/darwin-arm64/tgrep` | SPI Code. The signing walk covers these bundled command-line tools. |
| `@microsoft/mxc-sdk/bin/arm64/{mxc-exec-mac,libmxc_ffi.dylib}` | SPI Code. The signing walk covers the sandbox executor and native library. |
| `@microsoft/mxc-sdk/node_modules/@koromix/koffi-darwin-arm64/darwin_arm64/koffi.node` and `@koromix/koffi-darwin-arm64/darwin_arm64/koffi.node` | SPI Code. Both native FFI modules are signed with the host's team. |
| `node-pty/prebuilds/{darwin-arm64,darwin-x64}/{pty.node,spawn-helper}` | SPI Code. The signing walk covers both architectures of the bundled PTY binaries. |

## Release verification

The main-only `release` environment supplies the Developer ID certificate
and password in `CSC_LINK` and `CSC_KEY_PASSWORD`. Notarization uses
`APPLE_API_KEY_ID`, `APPLE_API_ISSUER` and the `.p8` contents in
`APPLE_API_KEY`. The electron-builder subprocess receives the credentials,
including the path to a private key file. The parent removes that file on
completion, failure, SIGINT or SIGTERM.

Electron-builder notarizes and staples the app before archiving it in the
updater ZIP. The DMG is signed, notarized and stapled separately. Packaging
regenerates the DMG blockmap and checksum metadata from the final bytes.
Release asset staging reads the signing status from `codesign` and `spctl`
on the app extracted from the ZIP.

At the first release checkpoint (spicode-ztze.7), confirm the three
preserved TeamIdentifiers in the packaged app, the stdio smoke from the
notarized ZIP, and the absence of notary warnings about GitHub's nested code.
Record the app's `Notarized Developer ID` assessment and the DMG's
`spctl` and `stapler validate` results. The live acceptance on a clean
Mac account with no `~/.copilot` belongs to spicode-ztze.7 and spicode-ztze.9.
Keep the draft unpublished until that proof passes.
