# Install SPI Code

SPI Code runs on macOS on Apple silicon and on Windows x64. Each release on GitHub carries a dmg for macOS and an installer for Windows.

- The first release, v0.1.0: https://github.com/danielscholl-osdu/spi-code/releases/tag/v0.1.0
- Every release, pre-releases included: https://github.com/danielscholl-osdu/spi-code/releases

The first releases are pre-releases. GitHub's latest release link skips pre-releases, so start from one of the links above. Once a normal release exists, https://github.com/danielscholl-osdu/spi-code/releases/latest leads to the newest one.

On first launch Settings opens on Readiness. It names what SPI Code still needs, such as gh signed in and a Copilot seat, with one action for each.

## macOS

1. Download the file ending in `.dmg` from the release.
2. Open it and drag SPI Code to Applications.
3. Open SPI Code from Applications.

A pre-release is not signed, so macOS 27 stops its first launch. Open System Settings → Privacy & Security, choose Open Anyway beside the line about SPI Code, and confirm. Later launches open as usual.

## Windows

1. Download the file ending in `.exe` from the release.
2. Run it. SmartScreen shows "Windows protected your PC" because the installer is not signed yet. Choose More info, then Run anyway.
3. The installer puts SPI Code in your own user profile and opens it. It needs no administrator rights.

The SmartScreen prompt stays until the Windows build is signed at M7.

Copilot's sandbox needs Windows 11. Without it, a thread asks and reads only, with no file tools.

## What Copilot can see on Windows

On Windows, Copilot can see the names, sizes and timestamps of files and folders anywhere on `C:\`, but cannot read their contents.

A Windows thread with file tools says the same after each turn.

## Updates

Updates start with the first normal release. Until the macOS build is signed, each release is a pre-release, and SPI Code does not update to a pre-release. Install each one by hand from the releases list.

From the first normal release, SPI Code checks for a newer release while it runs and downloads it in the background. Settings → About shows the version and the update's state. When a download is ready, choose Restart to update, or quit SPI Code and the update installs on quit. SPI Code never restarts by itself.

A copy installed from a pre-release does not update itself to the first normal release. Install that release once by hand, over the copy you have. SPI Code keeps its data apart from the app, so your settings and threads stay.
