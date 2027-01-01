# SPI Code product brief

SPI Code is a macOS and Windows desktop app for running the OSDU SPI program, with GitHub Copilot as its only agent. It reads GitHub, GitLab and the shared environment on a schedule, shows what needs the operator today, and lets the operator work each item with Copilot in a thread that cites what it read.

This page says what SPI Code is for, who it serves and the rules behind every feature. The [product requirements](spi-code-prd.md) state those rules as requirements, and the other pages in `design/` hold each place's rules. To install the app, see [Install SPI Code](../docs/install.md).

## Who it serves

The operator keeps the SPI service forks in step with upstream OSDU, keeps the shared `spi-stack` environment deployable, and moves template and dependency changes across the fleet. A second engineer can install a signed release and reach the same view without help.

Both already hold the sign-ins the work needs: a GitHub account with a Copilot seat and access to the forks, and a GitLab account on `community.opengroup.org`. SPI Code uses those sign-ins and adds none of its own.

## What it does

- **Today** is one list of what is the operator's to move, with tabs for Overview, Forks, Template, Stack, Releases and Security. Each row leads to its evidence and out to the real pull request, issue or run. See [Today](spi-code-today.md).
- **A service page** holds one fork: its flow, its open work, its runs and its threads. See [the service page](spi-code-service-views.md).
- **Upstream** shows what is open upstream, what is queued and what has synced, by fork and by change. See [Upstream](spi-code-upstream.md).
- **Threads** put Copilot on one part of the program. Copilot reads through SPI Code's own tools and cites each result. A code thread works in its own worktree inside a sandbox, and the operator sends the change. See [threads](spi-code-threads.md).
- **A template rollout** runs from its own page: the operator approves, and sends and merges by hand or with Auto. See [the Rollout page](spi-code-rollout.md).
- **Settings** names what SPI Code still needs, such as `gh` signed in and a Copilot seat, with one action to fix each. See [Settings](spi-code-settings.md).
- **Updates** download in the background and install when the operator chooses Restart or quits.

## What it does not do

- It supports one agent provider, and has no MCP server, CLI or plugin system.
- It does not run on Linux or Intel Macs.
- It does not replace the `spi` CLI or the fork workflows in osdu-spi. It reads and dispatches them.
- It never merges a cascade pull request; that stays a human review on GitHub. The one review it submits is an approval a person presses on the [Rollout page](spi-code-rollout.md), as themselves, for the exact heads shown. Copilot has no way to submit one.
- It does not provision environments, change entitlements or load data.

## How it is built

The window renders state that lives in a host process. The host makes every outside call, so neither the window nor Copilot reaches GitHub, GitLab or Azure directly.

```mermaid
flowchart LR
  OP["Operator"] --> WIN["Window<br/>Today, places, threads"]
  WIN -- MessagePort --> HOST
  subgraph HOST["Host process"]
    CORE["@spi-code/core<br/>facts, model, attribution"]
    COP["Copilot runtime<br/>proposes tool calls"]
    POL["Tools and cards<br/>tiers, bindings, intents, redaction"]
    DB["SQLite store<br/>threads, cards, intents"]
  end
  HOST --> EXT["GitHub, GitLab,<br/>the Copilot service"]
```

`@spi-code/core` holds the SPI domain: the facts a sweep reads, the model built from them, failure attribution and the words each place uses. The host runs the sweeps, drives Copilot through `@microsoft/copilot-sdk`, runs every action as a typed tool with a tier, and records cards and write intents in SQLite so a restart never loses a decision or repeats a write.

## Product rules

These hold across every feature.

- **GitHub is the source of truth.** The app shows the state it read, whoever acted. It never assumes it ran a flow end to end.
- **Evidence carries its age.** A value read as stale, incomplete, failed or not read says so wherever it is drawn. Inferred values say so. A view never shows a quiet state for something it could not read.
- **Copilot proposes; it never approves.** A Copilot tool call and a button press go through the same check. Copilot cannot approve a card.
- **A button that writes raises a card, and the card holds the decision.** A thread's push and request are the exception: pressing them is the decision.
- **Every action is a typed tool with one tier:** Read, Local, Command, Change or Consequential. An action not in the tool table has no tool.
- **Bindings are checked twice.** A write runs only if the facts it was approved against still hold when it is sent.
- **A write is never re-sent blind.** After an interruption, the host looks up the outcome first.
- **Copilot works as the operator, in sight.** Its `shell` tool runs commands with the operator's sign-ins, each one a row with its log and a Stop, and Supervised and Auto-accept edits ask before each. Its file tools run in the Copilot SDK's sandbox, with no tokens, keychain, SSH agent or kube config.

## Built from

SPI Code is assembled from code that already ran elsewhere.

| Source | License | What SPI Code took |
|---|---|---|
| keelson-rib-spi | Apache-2.0, relicensed MIT in SPI Code (same author) | The SPI domain, moved with its tests into `@spi-code/core`. The rib is retired. |
| Keelson | Apache-2.0, relicensed MIT in SPI Code (same author) | The Shore palette and its validator, and the Copilot session handling, ported |
| T3 Code | MIT | Window components copied, and its desktop shell, installers and update flow ported without Effect |
| `@microsoft/copilot-sdk` | MIT | The agent runtime, pinned |
| osdu-spi, osdu-spi-stack | Apache-2.0 | Read and dispatched, never copied |

## License

SPI Code is MIT. Code taken from Keelson and keelson-rib-spi enters under MIT with Daniel Scholl's header, since he holds their copyright; the source repositories stay Apache-2.0. Files copied from T3 Code keep T3 Tools Inc.'s copyright and permission notice. The packaged app ships a third-party notices file. `AGENTS.md` gives the headers.
