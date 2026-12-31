# Install SPI Code

This page covers installing, updating and removing SPI Code on macOS on Apple silicon and on Windows x64. For what the app does, see the [README](../README.md).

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

On first launch, SPI Code looks at git, the GitHub CLI (`gh`), the GitLab CLI (`glab`) and your Copilot seat, and checks whether `gh` can read the program before the first sweep. What you see next depends on Watch, the part of SPI Code that reads the forks. It needs git and `gh`.

- **Something Watch needs is missing or refused:** Settings opens on General. Its Tools card lists each tool, with one action to fix each one that needs it. Once git and `gh` are ready, choose Go to Today.
- **Watch has what it needs:** SPI Code goes to Today and starts the first sweep. Settings doesn't open. If `glab` or Copilot still needs you, the Settings button in the sidebar shows a dot.

Settings installs `gh` and `glab` itself, so you don't need to install them first. If you already have them and are signed in, SPI Code uses them as they are.

## Updates

SPI Code checks GitHub Releases while it runs and downloads a newer release in the background.

- **See the state:** Settings → About shows the version and the update's state.
- **Install an update:** when a download is ready, a line above the sidebar footer reads "SPI Code X is ready" with Restart and Later. Choose Restart, or quit SPI Code and the update installs on quit.
- **Nothing is lost:** SPI Code never restarts by itself, and it keeps its data apart from the app, so your settings and threads stay.

## Uninstall

Uninstalling removes the app and keeps its data, so a later install picks up where you left off. The data folder is:

- **macOS:** `~/Library/Application Support/spi-code`
- **Windows:** `%APPDATA%\spi-code`

It holds the database, your threads, the clones and worktrees that code threads work in, and any copies of `gh` and `glab` that SPI Code installed. On Windows it can also hold SPI Code's own copy of git.

SPI Code never removes your `gh` and `glab` sign-ins. They belong to those tools, including a sign-in you made from Settings, and they stay when you remove the app and its data. To end one, sign out in that tool.

**Before you delete the data folder,** push any work in a thread's worktree that you want to keep. Deleting the folder deletes that work and your threads, and nothing brings them back.

### macOS

1. Quit SPI Code with Cmd-Q. Closing the window leaves it running.
2. Move SPI Code from Applications to the Trash. The install script may have put it in the Applications folder in your home folder.
3. To remove the data too, run this in Terminal:

   ```sh
   rm -rf ~/Library/"Application Support"/spi-code
   ```

4. To remove what macOS and the updater keep outside the data folder, run this. Some of these exist only after an update.

   ```sh
   rm -rf ~/Library/Caches/com.danielscholl.spicode
   rm -rf ~/Library/Caches/com.danielscholl.spicode.ShipIt
   rm -rf ~/Library/Caches/spi-code-updater
   rm -rf ~/Library/HTTPStorages/com.danielscholl.spicode
   rm -f ~/Library/Preferences/com.danielscholl.spicode.plist
   find ~/Library/Preferences/ByHost -name 'com.danielscholl.spicode.ShipIt.*.plist' -delete
   ```

### Windows

1. Quit SPI Code from its tray menu and wait for it to exit. Closing the window leaves it running in the tray. If you ended it with Task Manager, or Windows shut down unexpectedly, open SPI Code again and quit it from the tray first.
2. In Windows Settings, open Apps > Installed apps and uninstall SPI Code. To keep its data, stop here.
3. Check for a link to your other apps' data. The data folder can hold a junction named `Packages` that points at your real `%LOCALAPPDATA%\Packages`. **A recursive delete can follow it and erase the data of your other Windows apps.** `Remove-Item -Recurse` in Windows PowerShell 5.1 is one that can. Run this in PowerShell:

   ```powershell
   $folder = "$env:APPDATA\spi-code"
   foreach ($name in '', 'thread-runtime', 'copilot', 'home', 'AppData', 'Local', 'Packages') {
       if ($name) { $folder = "$folder\$name" }
       Get-Item -LiteralPath $folder -Force | Format-List FullName, LinkType, Target
   }
   ```

   - **An error says `Packages` does not exist, and no folder listed has a `LinkType`:** there is no link. Go to step 5.
   - **Only `Packages` has a `LinkType`, it is `Junction`, and its `Target` is your real `%LOCALAPPDATA%\Packages`:** go to step 4.
   - **Anything else:** stop, and don't delete the data folder.

4. Remove the link itself. Run this in Command Prompt, without `/s`:

   ```cmd
   rmdir "%APPDATA%\spi-code\thread-runtime\copilot\home\AppData\Local\Packages"
   ```

   Then run step 3 again, and go on only when it says `Packages` does not exist.

5. Delete the data folder and the updater's downloads. Run this in Command Prompt:

   ```cmd
   rmdir /s "%APPDATA%\spi-code"
   rmdir /s "%LOCALAPPDATA%\spi-code-updater"
   ```
