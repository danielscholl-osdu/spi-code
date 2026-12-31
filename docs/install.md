# Install SPI Code

This page covers installing and updating SPI Code on macOS on Apple silicon and on Windows x64. For what the app does, see the [README](../README.md).

## Install with one command

On macOS, in Terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/danielscholl-osdu/spi-code/main/scripts/install.sh | bash
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/danielscholl-osdu/spi-code/main/scripts/install.ps1 | iex
```

The script reads the newest published release and downloads its file and `SHA256SUMS`. It installs only when the file matches its checksum and carries the publisher's signature:

- **macOS:** Apple's notarization, and the Developer ID of team `UPFKZ3V7LY`. SPI Code goes into Applications, or into the Applications folder in your home folder when you can't write to the main one.
- **Windows:** a valid Authenticode signature from Daniel Scholl. The installer runs silently and puts SPI Code in your own user profile.

A file downloaded by a script carries no "downloaded from the internet" mark, so Gatekeeper and SmartScreen don't check it. The script makes that check itself, so you see no SmartScreen prompt. If SPI Code is running, the script stops and asks you to quit it. Set `SPI_CODE_NO_OPEN=1` to install without opening the app. On macOS, set `SPI_CODE_INSTALL_DIR` to install into another folder. Run the same command again later to reinstall the newest release, though SPI Code updates itself once it is installed.

## Install by hand

Download the newest release from [GitHub Releases](https://github.com/danielscholl-osdu/spi-code/releases/latest), or browse [every release](https://github.com/danielscholl-osdu/spi-code/releases). Each release carries a `.dmg` for macOS, an `.exe` installer for Windows, and `SHA256SUMS`, the checksums of its files.

### macOS

1. Download the file ending in `.dmg` from the release.
2. Open it and drag SPI Code to Applications.
3. Open SPI Code from Applications.

The macOS build is signed and notarized by Apple, so it opens like any other app.

### Windows

1. Download the file ending in `.exe` from the release.
2. Run it. Until the signature builds a download reputation, SmartScreen may show "Windows protected your PC" with the publisher's name. Choose More info, then Run anyway.
3. The installer puts SPI Code in your own user profile and opens it. It needs no administrator rights.

The Windows build is signed with Azure Trusted Signing, and SPI Code installs an update only when it carries the same publisher's signature.

In v0.1.0, a thread on Windows asks and reads only. Copilot has no file tools there and runs no commands. Code threads on Windows come in a later release.

## First launch

You need a GitHub account with a Copilot seat and access to the SPI forks you run. Upstream views also need a GitLab account on `community.opengroup.org`.

On first launch, Settings opens on General. Its Tools card lists anything still missing, such as the GitHub CLI (`gh`), the GitLab CLI (`glab`) or a sign-in, with one action to fix each. Settings installs `gh` and `glab` itself, so you don't need to install them first.

## Updates

SPI Code checks GitHub Releases while it runs and downloads a newer release in the background.

- **See the state:** Settings → About shows the version and the update's state.
- **Install an update:** when a download is ready, a line above the sidebar footer reads "SPI Code X is ready" with Restart and Later. Choose Restart, or quit SPI Code and the update installs on quit.
- **Nothing is lost:** SPI Code never restarts by itself, and it keeps its data apart from the app, so your settings and threads stay.
