# Cut a SPI Code release

This runbook is for the maintainer, who cuts and publishes SPI Code releases on GitHub. To download and install the app, see [Install SPI Code](install.md).

Cut a release when an operator has a feature or fix worth installing, or when a milestone needs an install or update proof. The release workflow builds a draft from a CI-passed commit on `main`. The maintainer owns the draft from review through publication.

## Before dispatch

- The GitHub environment `release` must exist, with deployment branches limited to `main` and no required reviewers. The macOS build uses it for the Developer ID and App Store Connect credentials described in [macOS signing](decisions/m0-host-and-signing.md), and the Windows build for the Trusted Signing values in [Windows signing](#windows-signing).
- Resolve any open `main-broken` bead (a tracked task that says `main` is broken).
- Check that the head of `main` has a completed Packaged smoke run with all six required checks successful. If it inherited smoke, preflight follows the recorded source SHA to a successful full run and verifies that every intervening commit changed only [eligible docs](../scripts/smoke-docs.mjs). A re-run of failed jobs can carry forward successful jobs on that same commit.
- Check the repository's Releases page with maintainer access. There must be no unpublished draft.
- Choose the version from the existing releases and tags. Before 1.0, bump the minor version for changes an operator would notice and the patch version for fixes only. Reserve `1.0.0` for M7, the milestone where a second engineer installs from a release and reaches Watch without help. The workflow takes `X.Y.Z`, without a leading `v`, above every published release and version tag. The maintainer agrees to the version before dispatch.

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
- **Windows signature:** the Windows build stops before a draft exists unless its installer has a valid, timestamped Authenticode signature from `SPI_CODE_WIN_PUBLISHER`.

## Review and publish

1. Open the draft from the run log. Read and trim the notes for an operator. Keep the known limits that apply and the [installation instructions](install.md).
2. Download every draft asset: the macOS DMG, ZIP, both blockmaps and `latest-mac.yml`, the Windows NSIS installer, its blockmap and `latest.yml`, and `SHA256SUMS`.
3. Run `shasum -a 256 -c SHA256SUMS` in the download directory, or compare each hash with `Get-FileHash -Algorithm SHA256` in PowerShell on Windows. Check the file list against both release build artifacts, and compare the two build checksum files with the matching lines in the final `SHA256SUMS`.
4. Download the macOS and Windows smoke evidence from the run. In each `smoke.json`, check the version and seven-character commit stamp against the draft version and the preflight SHA. Review the smoke and runtime results, and the Windows sandbox evidence when the Windows probe ran.
5. Test the DMG and installer using the [install instructions](install.md). When the release changes installing, setup or first launch, also [test a new install](#test-a-new-install).
6. Confirm the draft targets the pinned SHA, and keep the pre-release flag for an unsigned macOS build. The maintainer publishes the draft in GitHub. Publishing creates the `vX.Y.Z` tag at the pinned commit, and the in-app updater sees published normal releases.

## Test a new install

Uninstalling keeps SPI Code's data, and `gh` and `glab` keep their own sign-ins, so installing again on the same account is not a new install. Pick how fresh the start must be:

| Start | How | What it still shares |
| --- | --- | --- |
| Data-fresh | Quit SPI Code and rename its [data folder](install.md#uninstall), such as to `spi-code-kept` | The tools on `PATH` and the `gh` and `glab` sign-ins |
| User-fresh | Sign in to the computer as a new local user and install there | Tools installed for every user |
| Machine-fresh | Install in Windows Sandbox or a new virtual machine | Nothing |

User-fresh is the real new-install test. Data-fresh is quick, but it can't show a first sign-in.

To go back after a data-fresh test, keep this order. The cleanup deletes the folder named `spi-code`, so your own data must still have its backup name when you run it.

1. Quit SPI Code, and leave your own data under its backup name, `spi-code-kept`.
2. Delete the test data while its folder is still named `spi-code`. Run only the data-folder steps under [Uninstall](install.md#uninstall): step 3 on macOS, or steps 3 to 5 on Windows, which check for the `Packages` link before they delete anything.
3. Check that the `spi-code` folder is gone, then rename `spi-code-kept` back to `spi-code`.

If the cleanup stops part way, leave the backup alone. Don't rename it back or delete it until the test data is gone.

Starting SPI Code with an isolated `--user-data-dir` is not a new-install test. It shares your `gh` and `glab` sign-ins.

Run the four cases, and record what each one shows:

| Case | Set up | Expect |
| --- | --- | --- |
| Nothing installed | No `gh` or `glab`, and no sign-in | Settings opens and offers to install each. No sweep starts until Watch is ready. |
| Tools on `PATH` and signed in | Before SPI Code, put git, `gh` and `glab` on `PATH` and sign in to both. The `gh` sign-in needs the `repo` and `workflow` scopes and an account that can read the program. | Settings stays closed. SPI Code goes to Today and the first sweep starts after the checks. |
| A token the organization refuses | Sign in to `gh` with an account or token the organization has not authorized | Settings opens and the gh row names the refusal. No sweep starts. |
| Leftover data from an older build | Install an older release, let a sweep finish, uninstall it, then install the draft | SPI Code keeps the data and starts as an update does, without the first-launch wait. |

For each case, record the SPI Code version, the operating system, which start you used, what opened first, each tool's row in Settings, and whether a sweep started before setup was ready.

## Windows signing

The Windows build is signed with Azure Trusted Signing. Electron-builder calls [the signing hook](../scripts/win-sign-hook.mjs) for `SPI Code.exe`, the installer and the uninstaller. The GitHub and Microsoft binaries the app bundles keep their own signatures, and `wxc-exec.exe` is excluded so Microsoft's signature on the sandbox executor stays. The packaged `app-update.yml` names the publisher, so an installed signed build refuses an update signed by anyone else. A build installed from an unsigned release has no publisher in its `app-update.yml`, so it updates once to the first signed release without that check.

For each file, the hook asks GitHub for a fresh OIDC token and hands it to the TrustedSigning PowerShell module as a workload identity. Every other credential type is turned off, so a failed sign-in stops the build with its error and never waits on a prompt. No client secret exists. The signer is the user-assigned managed identity `spi-code-release-signing`, beside the `edinsights-signing` account in resource group `edinsights-signing`. The account's certificate profile `spi-code` comes from an individual identity validation, so the publisher is `Daniel Scholl`. Its one federated credential trusts only this repository's `release` environment (subject `repo:danielscholl-osdu@199854422/spi-code@1447209730:environment:release`, the form GitHub issues with the owner and repository IDs), and it holds the Artifact Signing Certificate Profile Signer role on the account. Microsoft renamed Trusted Signing to Artifact Signing, and the roles carry the new name.

The `release` environment holds these variables, none of them secret:

| Variable | Value |
| --- | --- |
| `AZURE_TENANT_ID` | Tenant of the managed identity that signs |
| `AZURE_CLIENT_ID` | The managed identity's client ID |
| `SPI_CODE_WIN_PUBLISHER` | The certificate's common name, exactly as Windows shows it |
| `SPI_CODE_WIN_SIGNING_ENDPOINT` | The account's regional endpoint, such as `https://eus.codesigning.azure.net` |
| `SPI_CODE_WIN_SIGNING_ACCOUNT` | The Trusted Signing account name |
| `SPI_CODE_WIN_SIGNING_PROFILE` | The Public Trust certificate profile name |

Packaged smoke never sees any of these values or an ID token.

## Recover

If the run fails, inspect its logs and the Releases page. An interrupted upload or a failed asset check can leave a partial draft. The maintainer deletes that draft by hand before dispatching again, using the same version if it is still available. A retry while the draft exists stops and names it.

After a bad release is published, roll forward with a corrected build and a higher version. Keep the published release and tag, so existing installations and release links still refer to the same build.
