# Download evidence for desktop updates

The 6.8.12 adapter observes Electron's HTTP requests because GitHubProvider wraps the latest-release error in an error message. The only current-version result without version metadata requires a complete, nonempty Atom feed and a direct 404 from GitHub's latest-release endpoint. GitHub's endpoint supplies the pre-release decision because a release marked pre-release can have a numeric tag.

electron-updater's Windows verifier accepts an installer when PowerShell cannot run `ConvertTo-Json`; this is byte-identical in 6.8.9 and 6.8.12. The app's own sha512 check still applies.

MacUpdater verifies SHA-512 and emits the receipt for a full ZIP. SPI Code leaves Squirrel.Mac untouched until the host stops, then opens a fresh loopback feed for native signature verification.

Squirrel writes its install request before it emits native readiness and Electron exposes no cancellation after the ZIP arrives. If staging runs past the three-minute deadline, SPI Code quits without requesting a relaunch. The next launch reports the saved staging error only if it still runs an older version. [Pinned Squirrel staging source](https://github.com/Squirrel/Squirrel.Mac/blob/fffea30e4a339a7f7d69a3391314b72548d209bd/Squirrel/SQRLUpdater.m)

Electron Updater normally creates `.updaterId` and sends it with feed requests. SPI Code supplies a shared rollout value that accepts full releases and keeps partial rollouts withheld. The macOS smoke verifies menu roles without accessing the system clipboard.

The window keeps update state in `apps/window/src/settings/updates.ts`. Later stores the dismissed version under `spi-code.update-later`; storage that refuses keeps it in memory for the session. Undo holds the band's slot through `subscribePinNotice`, and the band lives only in the sidebar, so with the sidebar hidden it waits like it does behind Undo. Main's restart answer is bound to the downloaded version and cleared when another version replaces it; the window waits 10 s for an answer and treats silence as a refusal. An install failure reaches the window as `error` with `updateVersion`, which is how About tells it from a failed check.
