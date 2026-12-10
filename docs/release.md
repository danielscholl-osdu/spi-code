# Cut a SPI Code release

This runbook is for the maintainer, who cuts and publishes SPI Code releases on GitHub. To download and install the app, see [Install SPI Code](install.md).

Cut a release when an operator has a feature or fix worth installing, or when a milestone needs an install or update proof. The release workflow builds a draft from a CI-passed commit on `main`. The maintainer owns the draft from review through publication.

## Before dispatch

- The GitHub environment `release` must exist, with deployment branches limited to `main` and no required reviewers. The macOS build uses it for the Developer ID and App Store Connect credentials described in [macOS signing](decisions/m0-host-and-signing.md).
- Resolve any open `main-broken` bead (a tracked task that says `main` is broken).
- Check that the head of `main` has a completed Packaged smoke run with all six jobs successful. If it inherited smoke, preflight follows the recorded source SHA to a successful full run and verifies that every intervening commit changed only [eligible docs](../scripts/smoke-docs.mjs). A re-run of failed jobs can carry forward successful jobs on that same commit.
- Check the repository's Releases page with maintainer access. There must be no unpublished draft.
- Choose the version from the existing releases and tags. Before 1.0, bump the minor version for changes an operator would notice and the patch version for fixes only. Reserve `1.0.0` for M7, the milestone that signs the Windows build for a second engineer. The workflow takes `X.Y.Z`, without a leading `v`, above every published release and version tag. The maintainer agrees to the version before dispatch.

## Build a draft

The maintainer can select **Actions → Release → Run workflow**, choose `main`, and enter the version. An agent starts it only when the maintainer asks.

```sh
gh workflow run release.yml --ref main -f version=X.Y.Z
gh run list --workflow release.yml --branch main
gh run watch <run-id> --exit-status
```

Find the dispatched run in the list, then watch its run ID. The workflow guards the build in four ways:

- **Preflight** compares the dispatch SHA with the current head of `main`. If `main` moved before that check, dispatch again for the new head.
- **Pinned commit:** after preflight, the build and draft jobs keep that SHA even if `main` advances.
- **Draft guard:** before writing, the draft job checks that the commit still belongs to `main` and that the version is still available.
- **Pre-release flag:** a draft whose macOS package lacks verified Developer ID signing and notarization is marked as a pre-release.

## Review and publish

1. Open the draft from the run log. Read and trim the notes for an operator. Keep the known limits that apply and the [installation instructions](install.md).
2. Download every draft asset: the macOS DMG, ZIP, both blockmaps and `latest-mac.yml`, the Windows NSIS installer, its blockmap and `latest.yml`, and `SHA256SUMS`.
3. Run `shasum -a 256 -c SHA256SUMS` in the download directory, or compare each hash with `Get-FileHash -Algorithm SHA256` in PowerShell on Windows. Check the file list against both release build artifacts, and compare the two build checksum files with the matching lines in the final `SHA256SUMS`.
4. Download the macOS and Windows smoke evidence from the run. In each `smoke.json`, check the version and seven-character commit stamp against the draft version and the preflight SHA. Review the smoke and runtime results, and the Windows sandbox evidence when the Windows probe ran.
5. Test the DMG and installer using the [install instructions](install.md).
6. Confirm the draft targets the pinned SHA, and keep the pre-release flag for an unsigned macOS build. The maintainer publishes the draft in GitHub. Publishing creates the `vX.Y.Z` tag at the pinned commit, and the in-app updater sees published normal releases.

## Recover

If the run fails, inspect its logs and the Releases page. An interrupted upload or a failed asset check can leave a partial draft. The maintainer deletes that draft by hand before dispatching again, using the same version if it is still available. A retry while the draft exists stops and names it.

After a bad release is published, roll forward with a corrected build and a higher version. Keep the published release and tag, so existing installations and release links still refer to the same build.
