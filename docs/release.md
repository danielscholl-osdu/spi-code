# Cut a SPI Code release

Cut a release when an operator has a feature or fix worth installing, or when a
milestone needs an install or update proof. The workflow builds a draft from a
CI-passed commit on `main`. The maintainer owns the draft from review through
publication.

## Before dispatch

- Before the first run, the maintainer creates the GitHub environment
  `release`, limits deployment branches to `main`, and leaves required reviewers
  unset. The macOS build uses this environment and requires the Developer ID
  and App Store Connect credentials described in [M0 macOS signing](decisions/m0-host-and-signing.md).
- Resolve any open `main-broken` bead. Check that the head of `main` has a
  completed Packaged smoke attempt whose GitHub job listing shows all six jobs
  successful. A re-run of failed jobs can carry forward successful jobs on
  that same commit.
- Check the repository's Releases page with maintainer access. There must be
  no unpublished draft. Check existing release versions and tags before choosing
  a version.
- Use `0.1.0` for the first release. Before 1.0, bump the minor for
  operator-visible changes and the patch for fixes only. Reserve `1.0.0` for
  M7. The workflow takes `X.Y.Z`, without a leading `v`, above every published
  release and version tag. The maintainer agrees to the version before dispatch.

## Build a draft

The maintainer can select **Actions → Release → Run workflow**, choose
`main`, and enter the version. An agent starts it only when the maintainer
asks.

```sh
gh workflow run release.yml --ref main -f version=X.Y.Z
gh run list --workflow release.yml --branch main
gh run watch <run-id> --exit-status
```

Find the dispatched run in the list, then watch its run ID. Preflight compares the
dispatch SHA with the current head of `main`. If `main` moved before that
check, dispatch again for the new head. After preflight, the build and draft
jobs keep the pinned SHA even if `main` advances. The draft job checks that the
commit still belongs to `main` and that the version remains available before
writing. A draft where the macOS package lacks verified Developer ID signing and
notarization is marked as a pre-release.

## Review and publish

1. Open the draft from the run log. Read and trim the notes for an operator.
   Keep the applicable known limits and the [installation instructions](install.md).
2. Download every draft asset. Run `shasum -a 256 -c SHA256SUMS` in the download
   directory, or compare each hash with PowerShell's `Get-FileHash -Algorithm SHA256`
   on Windows. Check the file list against both release build artifacts and
   compare the two build checksum files with the corresponding lines in the final
   `SHA256SUMS`. The draft contains the macOS DMG, ZIP, both blockmaps and
   `latest-mac.yml`, the Windows NSIS installer, its blockmap and `latest.yml`,
   and the combined checksum file.
3. Download the macOS and Windows smoke evidence from that run. In each
   `smoke.json`, check the version and seven-character commit stamp against the
   draft version and the preflight SHA. Review the smoke and runtime results
   and the Windows sandbox evidence when the Windows probe ran.
4. Test the DMG and installer using the [install instructions](install.md).
   Confirm the draft targets the pinned SHA and keep the pre-release flag for
   an unsigned macOS build. The maintainer publishes the draft in GitHub.
   Publication creates the `vX.Y.Z` tag at the pinned commit. The updater
   sees published normal releases.

## Recover

If the run fails, inspect its logs and the Releases page. An interrupted upload
or failed asset check can leave a partial draft. The maintainer deletes that
draft by hand before dispatching again, using the same version if it is still
available. A retry while the draft exists stops and names it.

After a bad release is published, roll forward with a corrected build and a
higher version. Keep the published release and tag so existing installations
and release links continue to refer to the same build.
