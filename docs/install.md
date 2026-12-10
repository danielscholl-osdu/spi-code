# Install SPI Code

SPI Code runs on macOS on Apple silicon and on Windows x64. Each release on GitHub carries a dmg for macOS and an installer for Windows.

- The newest release: https://github.com/danielscholl-osdu/spi-code/releases/latest
- Every release: https://github.com/danielscholl-osdu/spi-code/releases

On first launch Settings opens on Readiness. It names what SPI Code still needs, such as gh signed in and a Copilot seat, with one action for each.

## macOS

1. Download the file ending in `.dmg` from the release.
2. Open it and drag SPI Code to Applications.
3. Open SPI Code from Applications.

The macOS build is signed and notarized by Apple, so it opens like any other app.

## Windows

1. Download the file ending in `.exe` from the release.
2. Run it. SmartScreen shows "Windows protected your PC" because the installer is not signed yet. Choose More info, then Run anyway.
3. The installer puts SPI Code in your own user profile and opens it. It needs no administrator rights.

The SmartScreen prompt stays until the Windows build is signed at M7.

## Threads on Windows

In v0.1.0, a thread on Windows asks and reads only. Copilot has no file tools there and runs no commands. Code threads on Windows come in a later release.

## Updates

SPI Code checks for a newer release while it runs and downloads it in the background. Settings → About shows the version and the update's state. When a download is ready, a line above the sidebar footer reads "SPI Code X is ready" with Restart and Later. Choose Restart to update, or quit SPI Code and the update installs on quit. SPI Code never restarts by itself.

SPI Code keeps its data apart from the app, so your settings and threads stay through an update.
