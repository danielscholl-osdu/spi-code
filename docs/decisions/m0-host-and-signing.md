# M0 macOS signing

The macOS release keeps GitHub's signature on the unpacked Copilot executable.
On arm64, `codesign --verify --strict` passed for the locked
`@microsoft/copilot-sdk-darwin-arm64@2.0.2` executable. Its signature names
GitHub's Developer ID Application, enables hardened runtime and carries an
empty entitlement set. `otool -L` lists only Apple system libraries. The
packaged host starts the file as a separate process over stdio, so the runtime
keeps its own signature and entitlements. The release signer excludes only the
exact unpacked executable. Electron and its helpers use hardened runtime with
`com.apple.security.cs.allow-jit` for V8. Library validation stays enabled.

The main-only `release` environment supplies the Developer ID certificate
and password in `CSC_LINK` and `CSC_KEY_PASSWORD`. Notarization uses
`APPLE_API_KEY_ID`, `APPLE_API_ISSUER` and the `.p8` contents in
`APPLE_API_KEY`. Packaging gives the pinned notary client a private temporary
file and removes it on completion or failure. Electron-builder notarizes and
staples the app before archiving it for the updater ZIP. The DMG is signed,
notarized and stapled separately, then its blockmap and checksum metadata are
regenerated for the final bytes. Signing status comes from `codesign` and
`spctl` on the app extracted from the ZIP.

Record the first signed draft's `spctl` assessment and `stapler validate` on
the DMG, packaged smoke evidence, and live acceptance on a clean Mac account
with no `~/.copilot` in the release checkpoints (spicode-ztze.7 and
spicode-ztze.9). Keep the draft unpublished until that proof passes.
