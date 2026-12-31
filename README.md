<p align="center">
  <img src="./assets/icons/spi-code-512.png" width="80" height="80" alt="SPI Code icon" />
</p>

<h1 align="center">SPI Code</h1>

<p align="center">A desktop app for running the OSDU SPI program, with GitHub Copilot as its agent.</p>

<p align="center">
  <a href="https://github.com/danielscholl-osdu/spi-code/releases/latest"><strong>Download</strong></a> ·
  <a href="./docs/install.md">Install</a> ·
  <a href="https://github.com/danielscholl-osdu/spi-code/releases">Releases</a> ·
  <a href="./design/spi-code-product-brief.md">Product brief</a>
</p>

SPI Code is for the person who keeps the SPI service forks in step with upstream OSDU, keeps the shared `spi-stack` environment deployable, and moves template and dependency changes across the fleet. It reads GitHub, GitLab and the environment on a schedule, shows what needs you today, and lets you work each item with Copilot in a thread that cites what it read.

It runs on macOS on Apple silicon and on Windows x64. It uses the sign-ins you already have and adds none of its own.

## What you get

- **Today.** One list of what is yours to move, with tabs for Overview, Forks, Template, Stack, Releases and Security. Each row opens in place and leads to its evidence and out to the real PR, issue or run.
- **A page for each service.** Its flow, its open work and its threads, pinned in the sidebar when you want it close.
- **Upstream.** What is open upstream, what is queued and what has synced, by fork and by change.
- **Threads with Copilot.** Ask about a failure, a PR or a release. Copilot reads through SPI Code's own tools and cites each result. On macOS, a code thread works in its own worktree inside a sandbox.
- **Setup in one place.** Settings > General names what SPI Code still needs, such as gh signed in and a Copilot seat, with one action to fix each.
- **Updates itself.** SPI Code downloads a new release in the background and installs it when you choose Restart or quit.

## Install

One command installs the latest release. It checks the download against `SHA256SUMS` and the publisher's signature before it installs anything, needs no administrator rights, and opens SPI Code when it is done.

On macOS, in Terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/danielscholl-osdu/spi-code/main/scripts/install.sh | bash
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/danielscholl-osdu/spi-code/main/scripts/install.ps1 | iex
```

Quit SPI Code before you run it again to reinstall. You can read [install.sh](./scripts/install.sh) and [install.ps1](./scripts/install.ps1) first, or install by hand.

### Install by hand

[Download the latest release](https://github.com/danielscholl-osdu/spi-code/releases/latest) and pick the file for your computer:

| Platform | File | Notes |
| --- | --- | --- |
| macOS on Apple silicon | `SPI-Code-<version>-arm64.dmg` | Signed and notarized by Apple |
| Windows x64 | `SPI-Code-<version>-x64.exe` | Signed with Azure Trusted Signing; installs per user, no administrator rights |

Every release also carries `SHA256SUMS`, the checksums of its files.

#### macOS

1. Download the `.dmg` file.
2. Open it and drag SPI Code to Applications.
3. Open SPI Code from Applications.

#### Windows

1. Download the `.exe` file.
2. Run it. Until the signature builds a download reputation, SmartScreen may show "Windows protected your PC" with the publisher's name. Choose More info, then Run anyway.
3. The installer puts SPI Code in your own user profile and opens it.

In v0.1.0, a thread on Windows asks and reads only. Copilot has no file tools there and runs no commands. Code threads on Windows come in a later release.

### What you need

- A GitHub account with a Copilot seat and access to the forks you run.
- For upstream views, a GitLab account on `community.opengroup.org`.

SPI Code signs in through the [GitHub CLI](https://cli.github.com) and the GitLab CLI. You don't need to install either first. On first launch, SPI Code looks for its tools and checks whether `gh` can read the program before the first sweep. If something Watch needs is missing or refused, Settings opens, with one action to fix each. Settings can install `gh` and `glab` and sign each in. Otherwise SPI Code goes to Today.

### Updates

SPI Code checks GitHub Releases while it runs and downloads a newer release in the background. When it is ready, a line above the sidebar footer reads "SPI Code X is ready" with Restart and Later. Choose Restart to update, or quit SPI Code and the update installs on quit. Settings → About shows the version and the update's state. SPI Code never restarts by itself, and your settings and threads stay.

## Documentation

- [Install SPI Code](./docs/install.md): the install command, downloading by hand, first launch, Windows limits, updates and uninstalling
- [Product brief](./design/spi-code-product-brief.md): what SPI Code is, who it serves and the rules behind its design
- [Product requirements](./design/spi-code-prd.md): the full requirements reference for builders; read the brief first
- [Release process](./docs/release.md): the maintainer's runbook for cutting and publishing a release

## Build from source

You need Node 24 or later and pnpm 12.27.0. A pnpm 12 install switches to the
`package.json` pin on its own. On macOS, a machine whose own pnpm is 10 must run
`pnpm self-update 12.27.0` from outside the repository before installing this
tree; that route is unproven on Windows.

```sh
pnpm install
pnpm build
pnpm --filter @spi-code/desktop start   # run the app against the real host
pnpm run check                          # lint, typecheck, tests and license headers
pnpm run package:mac                    # unsigned arm64 DMG and ZIP
pnpm run package:win                    # unsigned x64 NSIS installer and ZIP
```

[apps/desktop](./apps/desktop/README.md) and [apps/window](./apps/window/README.md) describe the two halves of the app.

## Contributing

Work on SPI Code is tracked in beads, built in separate worktrees by agents, reviewed by a second provider and landed by `scripts/land`. It does not take GitHub issues or pull requests. [docs/sdlc.md](./docs/sdlc.md) describes the flow.

## License

SPI Code is licensed under the [MIT License](./LICENSE).
