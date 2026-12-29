# SPI Code product requirements

The requirements SPI Code keeps, each with a stable ID that code, tests and notes cite. A requirement says what must stay true. What a place shows is on that place's page, and this page links to it rather than restating it. Start with the [product brief](spi-code-product-brief.md).

## How to read the requirements

An ID is an area prefix and a number, such as `AU-04`. IDs are never reused: a number missing from a table belongs to a requirement the app no longer has.

| Prefix | Area |
|---|---|
| `PS` | Program shape and views |
| `TH` | Threads |
| `CP` | Copilot runtime |
| `AU` | Authority, tiers and approvals |
| `EV` | Evidence and redaction |
| `RN` | Intents and durability |
| `CT` | Code threads, the sandbox and SPI Code's own git |
| `ST` | Setup and the sweep schedule |
| `PM` | Process model and packaging |
| `CO` | Core |
| `NF` | Non-functional requirements |

## Program shape and views

The window's frame, panes, popovers, Evidence page and words are in [the window](spi-code-window.md). Today and its tabs are in [Today](spi-code-today.md), one fork in [the service page](spi-code-service-views.md), and Upstream in [Upstream](spi-code-upstream.md).

| ID | Requirement |
|---|---|
| PS-02 | Every field of the `Briefing` and the Releases input is drawn on some surface or has a named exemption, and one field has one home. No two surfaces show different values for the same field. The reachability suite checks this on recorded sweeps. |
| PS-03 | Today is the list of what is the operator's to move. An item is on Today when its next move is the operator's, whatever its attention tier. Items on one object are one member, and a blocked item's move is its blocker's. Core groups members into lines with their words, order and ages; the window draws them and computes nothing. A pile or count core did not read shows as not read, never 0. |
| PS-04 | Outside a thread a row's detail opens where it was clicked, never in a side panel, and one detail is open at a time. A detail says only what its row does not. An SPI Code operation takes no space until the window can send it; until then its step is a sentence. Ask about this is the one Copilot control on a row or popover. |
| PS-05 | The places are Today with its tabs, Upstream, and one service page per fork. A place before the first snapshot stays reachable and says when it can be read. A part with nothing to show takes no space. |
| PS-08 | The sidebar holds Find or ask with New thread, Today and Upstream, the services that are pinned or hold a thread, Other threads, the Settled list, and a footer with the Settings gear and the sweep ([window](spi-code-window.md#the-sidebars-frame), [Today](spi-code-today.md#the-sidebar)). The gear opens Settings, and its dot shows only when Readiness is known to need the operator. Today's mark is the Today count (PS-03); Upstream and each service carry their own mark. While the sidebar is hidden, its toggle's dot reads Interrupts, sidebar marks and the sweep's tone, never Today's members. |
| PS-09 | Template, Stack, Releases and Security are Today's tabs, each on its own page: [Template](spi-code-template.md), [Environment](spi-code-environment.md), [Releases](spi-code-releases.md), [Security](spi-code-security.md). Template counts forks verified on the target template revision: on the target with a green main run on the recorded merge commit. A path-filtered merge settles a fork but is not counted as verified, and pull requests merged are never the measure. |
| PS-11 | The centre holds one thing: Today, a place, Evidence or a thread. Only a thread has a side panel. Panes fold by the width left for the centre, never by one window breakpoint, and every control keeps its name and keyboard path at every width ([panes and width](spi-code-window.md#panes-and-width)). |
| PS-12 | ⌘K (Ctrl+K) opens Find or ask: places, services, Today's rows, threads and rollouts. A service result pins in place with the one pin control or ⌘⇧P, and ⌘↩ opens and pins. A sentence with Ask Copilot opens a draft thread (TH-03). |
| PS-14 | A context chip packs one selection for a thread from the saved sweep: its id, kind and title, the compact inspect result, its evidence references, its areas and their states, the sweep time and completeness. It never carries a raw page, log, diff or issue body. A chip is at most 6,000 UTF-8 bytes and a message carries at most 8. An over-budget chip keeps its identity, sweep time, completeness, what was not read, class, cause, next step and the evidence references that fit, counts what it left out and names the SPI tool for the rest. Sending snapshots each chip onto its message, and a sent chip never changes. |
| PS-15 | A request a thread opened is stored by the URL the publication returned and joined to sweep rows by forge host, repository and number. Until a sweep row holds it, it draws as a pending row that opens its thread and counts toward nothing. A sweep that only counts the request does not clear it. A settled thread draws none. |
| PS-17 | Only a service can be pinned. There are no pins by default. A service is pinned from the one pin control on its page or its Find result, or from its sidebar row's menu. Pins keep the operator's order, survive a service the snapshot stops naming, and live in `spi-code.sidebar.pins.v4`, migrated once from older keys with their place pins dropped. Every unpin offers Undo for 8 s. |
| PS-18 | Program state is classified once, in core, from the snapshot: fine, not fine with its worst count, or not read. Not read never classifies as fine, and no surface reads "n of m". Every surface that shows a figure shows the same one, such as forks verified on the target template revision (PS-09). |
| PS-19 | Core puts every state in one attention tier and the window draws the tier it is given. Interrupt: a card waiting on the operator, an unowned P0, an owned item whose thread failed or stalled or that worsened, a failed recovery, an unowned item due within 2 hours. Surface: a new P1, a new theme, a thread that answered, an item with a due time. Ambient: work moving normally. Background: work that asks nothing today. On Today the tier never chooses the section; whose move it is does (PS-03). |

Notifications follow PS-19. After the first sweep, a committed snapshot with new Interrupts sends at most one coalesced notification per sweep, skipped while the window is focused: "Needs you · {scope}" with "P{rung} {title}" for one, "{n} things need you" for several. A click opens Today with the item's row. Dedupe is by item and rung, in memory for the app run; an item notifies again only when it worsens. One "SPI Code can't read the program" notification per outage covers a source that read earlier and now fails on sign-in, or no committed sweep for 15 awake minutes; a committed sweep ends it. The first sweep's hand-over sends "Today is ready" only while the window is hidden, its body counting Today's members ("18 need you."). The Rollout page sends its own, by the rules in [Rollout](spi-code-rollout.md#being-told). Nothing else notifies: not routine sweeps, cut or put-off sources, a single failed sweep, budget changes or Surface items. There is no in-app notifications switch.

Before the first snapshot, Today shows the first sweep's sources live from `sweep.progress`, each with its state and time or reason. When the first sweep stops, the list stays under "The first sweep stopped." with the source it stopped on, its reason and the retry time from `nextAttemptAt`, never the budget reset, and offers Try again. Open Settings shows only when the reason code is one Readiness fixes, which today is `signin`. The window never infers a time, count or Settings action from prose.

## Threads

What a thread is, its scopes, Lands in, how it starts, what Copilot is told and what it may do are in [threads](spi-code-threads.md). The words a thread's state uses are in [Today](spi-code-today.md#thread-states). A template rollout's thread is in [rollout phases](spi-code-rollout-phases.md).

| ID | Requirement |
|---|---|
| TH-01 | A thread has one scope, set before its first message and fixed after it: All services, one service, Template or Environment. The place it started from is a context attachment, not its identity. |
| TH-03 | A thread starts as an unsent draft in the centre. No place carries a standing composer. |
| TH-04 | Lands in is the only destination a thread's change can have. An Asking thread writes nothing. A thread with a worktree is a code thread. |
| TH-05 | When a thread owns a piece of work, every surface that shows the work shows the thread and its state and opens it, instead of offering a new thread. |
| TH-07 | The window opens on Today when an Interrupt arrived since the operator last acknowledged one; otherwise it restores the last thread or place, and Today when there is neither. Settled is stored in the thread's journal: a sent message reopens a thread, and an open thread idle for 7 days settles unless the operator reopened it by hand. |
| TH-08 | A thread with a branch starts in auto-accept edits; Supervised, in the composer's + menu, asks for each edit from the next one. Every GitHub or GitLab write asks in every mode. T3 Code's Auto and Full access are not offered. |

## Copilot runtime

The host drives Copilot through `@microsoft/copilot-sdk` 2.0.9. `packages/host/src/copilot/README.md` records how the credential rules behave on the shipped runtime.

| ID | Requirement |
|---|---|
| CP-01 | The host resolves the SDK's platform runtime from the unpacked app and starts it as a separate process over a spawned stdio connection by absolute path. In-process mode is never used. |
| CP-02 | The client runs in empty mode with an app-owned base directory. The operator's `~/.copilot` MCP servers, agents, skills and instructions are not visible to a session. |
| CP-03 | The host reads the gh credential on thread create, resume, model listing and before every turn, and binds it through the session's `github.token`. A changed account retires the warm runtime. A token gh replaced for the same account reaches each session before its next turn, once GitHub confirms whose it is. Model listing and quota take the credential explicitly. Clients set `github.useLoggedInUser: false` and launch with an environment that excludes inherited credentials. Runtime error reporting, sign-in telemetry, auto-update and session telemetry are off. No Copilot credential is written under app data. |
| CP-04 | `availableTools` lists the SPI tools offered in that turn as `custom:<name>`, and Copilot's built-in file tools only once the thread's sandbox is proven (CT-07). The built-in shell runs only the host's sandbox preflight and is never offered. No URL fetch, memory or subagent tool is offered. Every SPI tool is registered with `defer: "never"` and `skipPermission`, and enforces its own policy. |
| CP-05 | The permission handler decides each request from its kind and its content, never its kind alone. A read inside the sandbox's read paths passes; an edit inside the worktree passes, or asks with Supervised on; a shell request is refused. A request carrying a sandbox bypass or a path grant is refused whatever its kind, and so is a kind the host does not know. |
| CP-06 | The scope instructions are ported from the rib's Watch Officer prompt, with the fleet and the offered tools as arguments, so the tool and authority lines say what that thread can do. |
| CP-07 | After every resume the host calls `session.setModel` with both the model and the reasoning effort. |
| CP-08 | A resumed session waits for the previous one to release. Warm clients are reference counted. A connection error restarts the runtime, resumes the session and marks the in-flight tool call cancelled. |
| CP-09 | The model picker lists the models `client.rpc.models.list` returns for the operator's account, with policy, multiplier and reasoning levels as Copilot reports them ([the model picker](spi-code-threads.md#the-model-picker), [Settings › Models](spi-code-settings.md#models)). A model with no policy is enabled. |

## Authority, tiers and approvals

Every action is a typed tool that builds its own command from validated arguments and declares one tier. A button and a Copilot call reach the same handler. Appendix A lists every tool name the registry reserves, with its binding and outcome lookup.

| Tier | How it runs |
|---|---|
| Read | At once |
| Local | Inside a worktree only: at once, or after its approval row with Supervised on |
| Command | Not offered to Copilot |
| Change | One card, one call |
| Consequential | A card confirmed by typing its target |
| Not offered | No tool exists |

A thread offers only what fits its scope and turn:

| Tools | Tier | Offered in |
|---|---|---|
| `spi_brief`, `spi_line`, `spi_template`, `spi_stack`, `spi_release_notes`, `spi_security`, `spi_inspect`, `spi_evidence`, `spi_guide` | Read | Every thread |
| `read_run_log` | Read | Service and All services threads |
| `start_branch` | Local | A service, Template or Environment thread while it is Asking |
| `view`, `glob`, `grep`; `create`, `edit`, `apply_patch` | Local, Copilot's built-ins | Once the sandbox is proven: the first three with a clone, the rest with a worktree |
| `sync_template`, `merge_pr` | Change | None: the [Rollout page](spi-code-rollout.md) is the only sender, and the host turns both off |
| `rollout_status`, `read_run_log`, `start_delivery`, `start_merge`, `pause_rollout` | Read and Change | None: rollout phases no longer run |

| ID | Requirement |
|---|---|
| AU-01 | Each tool validates its arguments with zod, then runs its tier check in its handler before any outside call. An error or unreadable answer in the check refuses the call. A non-Read tier refuses by default. |
| AU-02 | A Read runs at once. A Local runs inside a code thread's worktree only. A command or a GitHub or GitLab write is never Local. |
| AU-03 | A Change runs only after the operator approves its card, and one card is one call. A rollout phase card is the one exception: it covers one template commit and exactly the forks or pull requests it names ([rollout phases](spi-code-rollout-phases.md#the-cards)). |
| AU-04 | A Consequential tool runs only after the operator types the target's name into an empty field, and its card is never batched. A rollout's Start merging card is confirmed by typing `merge <n>`, the count it names. |
| AU-05 | Neither Copilot nor any automation can approve a card. A button raises a card and never writes. The changes bar's commit, push and request are the exception: pressing them is the decision. |
| AU-06 | On approval the host re-reads every binding field and runs only if all still hold. Otherwise the card moves to binding failed and names the field. A card waiting for lane room re-reads when room frees. |
| AU-07 | Every merge is sent with `--match-head-commit`. The Rollout page's presses and Auto send without a card, by [their own rules](spi-code-rollout.md); `SPI_CODE_ROLLOUT=0` or `SPI_CODE_SYNC_TEMPLATE=0` makes that page read only. `merge_pr` merges template pull requests only. |
| AU-09 | Each card has one id and one state: pending, approved, waiting, executing, applied, not applied, unknown, binding failed, declined or invalidated. A card that waits 2 hours for lane room, or whose thread is deleted, is invalidated. A pending card is an Interrupt and counts once, with its waiting thread and the P0 it owns not counted again; the count falls when an item is resolved, not when it is acknowledged. The macOS dock badge, the Windows tray tooltip and "Today is ready" read the Today count instead, from the one `todayMembers` in `@spi-code/contracts`. The badge reads "9+" past nine and clears at zero; the tray icon never shows a number. With no Today lines the badge clears and the tooltip reads "Today not read", never "All fresh". |
| AU-10 | A card is decided only in the composer strip of the thread that raised it, or on that thread's rollout board. A rollout's phase cards are decided only in the rollout thread's strip. Every other surface that shows a card shows its state and links to its thread, with no Approve or Decline of its own. |
| AU-11 | No tool exists for anything in Appendix A's Not offered row. The registry test checks the list. |
| AU-12 | No child process inherits `SPI_SKIP_GUARD` or any other guard-bypass variable. |

After an interruption a card in unknown resolves to applied or not applied only by its tool's lookup, or the operator's check. Time passing is never evidence that a write did not happen, and a lookup that fails leaves the card unknown with retry off.

## Evidence and redaction

How Evidence reads on screen is in [the window](spi-code-window.md#evidence). Redaction's full rules are in [threads](spi-code-threads.md#redaction).

| ID | Requirement |
|---|---|
| EV-01 | Every read result carries an envelope: source, observed time, completeness, and one state of fresh, stale, incomplete, put off, failed or unread. A cut read cannot also claim to be fresh or stale. |
| EV-02 | A source is stale when its last good read is older than twice its interval; incomplete when a page or size limit cut it; put off when the budget or a throttle stopped its latest read and an earlier good one stands; failed when its latest read errored; unread when nothing has read since start. A source whose other reads succeeded is partial, not failed. Failed wins over put off and stands until a good read. |
| EV-03 | The sweep is said once, by the footer sweep ([window](spi-code-window.md#the-footer-sweep)). A section shows one evidence line, the worst feeding source in words and a count of the rest, only when a feeding source is not fresh, and "inferred" when every feeding source is inferred; values under it carry no freshness mark of their own. Areas and provenance travel together, and a binding names only the areas that fed its value, so an inferred value is never hidden behind a fresh one. A value from an area never read reads "not read yet", never zero. |
| EV-05 | The journal redacts tokens, keys, connection strings, kubeconfig credentials and every known credential value before writing to SQLite. SPI tool results, errors and context chips go through the same rules before Copilot sees them. A successful built-in result is masked for GitHub and GitLab token prefixes, PEM blocks and known values; a failed one reaches Copilot as the runtime produced it, and the sandbox is the control there (CT-09). |
| EV-07 | The sweeper keeps a GraphQL point budget with a floor of 100 points. Below it, GitHub reads wait for the reset so the operator's own gh use keeps room, and Sweep now keeps the floor too. Settings › Sweep shows the points left and the reset; an unknown budget reads "—", never stale points or an expired reset. |
| EV-09 | A kept read shows; it does not prove. The app does not assert readiness, zero, an exact total or a green state, or offer a write, when missing, failed, stale or cut evidence could change it, and a refused write names that evidence. A failure alone never creates, clears or re-ranks an item. A read not yet due, deferred or restored at start keeps its own age and completeness. A failed first read is failed, never an empty read. |

## Intents and durability

| ID | Requirement |
|---|---|
| RN-01 | Before any outside write the host records an intent: the tool, its exact arguments, the bindings it checked and the facts that will identify the result. The intent closes with the result. |
| RN-02 | If the app stops between intent and result, the card reopens as unknown. A retry is offered only after the tool's lookup proves the write not applied, and only as a new card. |
| RN-04 | A write to several targets keeps a ledger with one outcome per target and never re-sends a target that is applied or unknown. A target whose last write is unknown is held out of new sends and named, across ended rollouts and deleted threads. |
| RN-06 | A Copilot tool call in flight at a restart is marked cancelled, and Copilot is told so on the next turn. |
| RN-08 | A dispatch lookup matches only runs started by the operator's own account after the intent. |
| RN-09 | Every template write (`sync_template`, `merge_pr` and a rollout phase's sends) passes one lane admission in the host. Under one lock the bounded binding reads finish, then the capacity check and the intent's commit happen together, and the lock is released before the send. A sync dispatch always borrows the lane; a merge borrows unless it is proved not to, and unread counts as borrowing. A charge stays until a committed sweep accounts for that run, and is released early only when the write is proved not applied. |

## Code threads

A code thread is a thread whose Lands in is not Asking. It works in an app-owned worktree of the scope's one clone, and the operator sends its change from the changes bar.

A cascade fails in one of two places, and each fix lands differently. A failed Validate integration on `fork_integration` is fixed there, and the cascade is re-run on its own, since a push does not re-run it. A failed Deploy and Test on the release PR is a code fix on that PR's head branch, and the PR's own checks re-run on push; the cascade is held while a `release/upstream-*` PR is open. An environment or access failure is not a code fix.

| ID | Requirement |
|---|---|
| CT-04 | A push sends the exact commit the changes bar shows, fast-forward or with the remote's expected head as its lease, and is refused when the remote moved. A push whose range changes `.github/` needs the request's number typed, or the target branch's name for a new request. |
| CT-07 | Copilot's built-in tools run inside the SDK's sandbox, set through `permissions.sandbox` on every create and every resume, because a session resumed without it runs unconfined. The host's own `git add` and `git commit` run under `@microsoft/mxc-sdk` with the same policy format. SPI Code writes no Seatbelt profile or restricted token of its own. The host proves the live policy with a shell preflight before offering file tools, and checks it again before each turn and each approval; an unproven sandbox offers no file tools and says why. On Windows the sandbox and confined git are off unless `SPI_CODE_WINDOWS_CONFINEMENT=1` is set on Windows 11 24H2 build 26100.9278 or later. |
| CT-08 | A sandboxed tool can write the thread's worktree and its temp folder, and the clone's git folder only when the thread has a worktree. The git folder's hooks and config, and the worktree's `.git` file, stay read only. |
| CT-09 | The sandbox has its own home and an allow-listed environment with no `GH_TOKEN`, `GITHUB_TOKEN`, `AZURE_*`, `ARM_*` or `SSH_AUTH_SOCK`, and no credential helper. It cannot read the keychain, `~/.ssh`, `~/.kube`, `~/.azure` or the gh config. |
| CT-10 | Copilot runs no commands. gh and glab have no sign-in inside the sandbox, so Copilot reads GitHub and GitLab through SPI tools only. The sandbox reaches only github.com, api.github.com, community.opengroup.org and Maven Central, and on Windows nothing. |
| CT-11 | SPI Code's own `git add` and `git commit` run confined under MXC, so a program a nested repository's config names, such as `core.fsmonitor` or a filter driver, runs confined. Status, diff and push run outside the sandbox under the operator's sign-in. All of them run with hooks off, name the clone's git folder directly, never follow the worktree's `.git` file and check the repository config; status and diff pass `--ignore-submodules=all`. When MXC cannot start or its state is unproven, add and commit are refused and the bar says why. |
| CT-13 | Commit, push and opening a request are buttons the operator presses, run by the host's own git, gh and glab. Copilot has no commit, push, request or command tool. Every request opens as a draft. |

## Setup and the sweep schedule

Readiness, Sweep and the rest of the dialog are in [Settings](spi-code-settings.md).

| ID | Requirement |
|---|---|
| ST-01 | gh, glab and Windows git install from a pinned manifest with version, URL and SHA-256 per platform into the app's `tools/` folder, with no Homebrew, WinGet or administrator rights. On macOS git comes from the Xcode command line tools prompt. |
| ST-04 | Tool processes get the app's tools first on PATH, then the PATH captured from the operator's login shell, because an app opened from the Finder has a minimal PATH. `GH_TOKEN`, `GITHUB_TOKEN` and `COPILOT_GITHUB_TOKEN` are removed, since `gh auth token` would return a stray one in place of the sign-in. `KUBECONFIG` and `AZURE_CONFIG_DIR` point at app-owned folders. |
| ST-05 | Sign-ins use each tool's own flow and store: gh through the browser with repo and workflow scopes, glab with a token holding api or read_api against community.opengroup.org. |
| ST-06 | Readiness confirms a Copilot seat with a real session probe, and says so when a classic `ghp_` token stands in for gh's browser sign-in. |
| ST-07 | Sweeps run every 5 minutes while SPI Code is open. Sign-in, fleet membership, GitHub issues and PRs, workflow runs, run approvals, stack lifecycle runs, Template and run details read every sweep; upstream GitLab, the upstream radar and security alerts every 30 minutes; release lines every hour. A source whose last read failed, or was cut by failed reads, is due at the next sweep. Sweep now reads every source through the readiness gate and budget floor, never starts a second sweep, and restarts the timer from its end; a second forced request within 60 seconds runs at cadence. Read again sends the non-forced request. Desktop main asks for a sweep 15 seconds after a wake or unlock when the last one is older than the interval. There are no editable intervals, pause, quiet hours or per-source switches: quitting is the pause, and the OS owns quiet hours. |

The host tells the window its state in the messages of `packages/contracts/src/watch/messages.ts`: `view.snapshot`, `sweep.status` (budget, `nextSweepAt`, `schedule`, a session-only `lastSweep`), `sweep.progress` and `setup.state`, each replayed on `view.subscribe`. Desktop main sends the update status. A change to a message's shape follows the `PROTOCOL_VERSION` rules in that file. The tray reads the same status: its tooltip says "All fresh", "Sweeping 4 of 12", the Today count or "Can't read: gh signed out", and its menu holds the sweep line, Sweep now, View sweep, Open and Quit.

## Process model and packaging

| ID | Requirement |
|---|---|
| PM-01 | The host runs apart from Electron's main process and talks to the window over a MessagePort with zod-validated messages. No local network port is opened. |
| PM-02 | The host is an Electron `utilityProcess`. |
| PM-03 | One instance at a time, a tray presence, and a host restart after a crash that resumes from the last event cursor. |
| PM-04 | macOS builds are dmg and zip for arm64, Developer ID signed and notarized; Windows builds are the per-user NSIS installer and zip for x64. |
| PM-05 | SPI Code installs from a GitHub release and updates itself from published normal releases on one channel; the updater ignores drafts and pre-releases. The version is set when a release is packaged, `apps/desktop/package.json` stays 0.0.0 on main, and every build carries its short commit. A 0.0.0 build never updates itself. An update installs on Restart to update or on quit, never by itself. The app carries no token. Releasing is in `docs/release.md`. |
| PM-07 | Windows builds are signed with Azure Trusted Signing, and the updater checks a Windows update's publisher before installing it. |

## Core

| ID | Requirement |
|---|---|
| CO-01 | `@spi-code/core` holds the facts, the model, attribution, the briefing and the words each place uses, with no Keelson, Bun or Electron dependency, and builds in plain Node. |
| CO-02 | Fleet membership, rollout policy, configuration and the clock are arguments, not module globals, so two fleets can run in one process. |
| CO-05 | Collectors and action planning live in core behind an exec port, so a recorded exec log replays a sweep without GitHub. |

## Non-functional requirements

| ID | Requirement |
|---|---|
| NF-01 | Security. Copilot's built-in tools run only inside the SDK's sandbox (CT-07 to CT-10), each edit with Supervised on behind its approval, with no sign-in inside it. Copilot never gets a URL fetch, memory, subagent, command, commit, push or request tool. Where no sandbox is proven, a thread asks and reads only. |
| NF-02 | Secrets. SPI Code stores no credential. Tokens stay in gh, glab and the OS keychain. |
| NF-03 | Durability. No outside write is sent twice because of a crash. |
| NF-04 | Store. `node:sqlite` in WAL with full sync holds threads and their journal, cards and intents, rollout phases and their targets and receipts, worktrees, the sweeper lease, seen baselines, the Rollout page's Auto switch and its sends not yet seen, and Facts snapshots. It keeps the latest snapshot per fleet and only the history acknowledging needs. A store read error never proves an empty record. |
| NF-05 | Platforms. macOS on Apple silicon and Windows x64, both built and smoke-tested in CI. |
| NF-06 | API budget. One sweeper per fleet, held by a lease in the store. |
| NF-07 | Appearance. Two palettes, Neutral by default and Warm, each light and dark, with every text role at WCAG AA in all four ([colour roles](spi-code-window.md#colour-roles)). A palette validator runs in CI. |
| NF-08 | Licensing. SPI Code is MIT. Every source file written for SPI Code, or taken from Keelson or keelson-rib-spi, carries the MIT header naming Daniel Scholl. Files copied or ported from T3 Code keep T3 Tools Inc.'s notice, and a ported file adds the Daniel Scholl line above it. The packaged app ships a third-party notices file covering T3 Code, the Copilot SDK, MXC and every bundled package. `AGENTS.md` gives the headers. |
| NF-09 | SDK upgrades. The SDK pin moves only after the fake-session suite and the packaged smoke pass on both platforms. |

## Alternatives not chosen

| Alternative | Why not |
|---|---|
| Fork T3 Code and strip it | About 810k TypeScript lines built for many providers and remote use, with Effect throughout and heavy upstream churn, and its packages are private. Copying Effect-free files and porting the rest gets the same pieces. |
| Tauri, or Swift and WinUI | The domain, the SDK and core's tests are TypeScript on Node. Tauri would still need a Node sidecar, and two native UIs double the window work. |
| Copilot through ACP, as T3 Code does | ACP takes client tools only as an MCP HTTP server. The SDK registers tools in the host with no server to secure. |
| The host as a localhost WebSocket server | Only needed for remote clients. A MessagePort gives the same separation with no port and no token. |
| Keelson's YAML workflow engine | Bound to Bun, and its approval pause lives in process memory and does not survive a restart. |
| A command tool classified by binary and verb, or an allow-list by name | A wrapper, interpreter or script defeats classification, and a started command's children run anything. Commands wait for a host-run tool inside the sandbox. |
| Code changes only through the Copilot coding agent | The agent opens pull requests against main, so it cannot fix `fork_integration`, release branches or template-owned files. |
| Merging cascade pull requests in the app | Gate 2 is a human review on GitHub. |
| Homebrew and WinGet installs | A clean Mac has no Homebrew, and WinGet can need elevation. |
| An Approvals tab in a thread's side panel | Two places and two counts for the same cards. AU-10 keeps one decision place per card. |
| A composer on every place | It takes room on every place for a start the draft already gives (TH-03). |
| Standing orders, such as rerunning an environment-overlap failure once per run | Every write keeps its own card (AU-03). |
| A digest thread an agent writes each sweep | No model needs to narrate a sweep. Today is deterministic, and the model is asked when there is something to diagnose. |
| Hand Copilot the item's id only | Every thread would start by re-reading GitHub. Chips carry the reading and its evidence (PS-14). |
| Tag thread requests in the sweep's contract | The sweep would have to know about threads. A window-side join on the request's key keeps the contract about the program (PS-15). |
| T3 Code's Auto and Full access | Auto runs commands the operator has not seen, and Full access leaves the sandbox. |

## Reference detail

### Appendix A: operator tools, tiers, bindings and outcome lookups

The registry reserves every name below at its tier and offers each to a session once. A name the host has not built is a stub that answers "not offered in this session" and is never offered in a thread; the tools a thread offers today are in [Authority, tiers and approvals](#authority-tiers-and-approvals). A stub's binding is the rule its tool must keep when it is built. `packages/host/src/tools/registry.test.ts` reads this table.

| Tier | Tools | Binding re-read before running | Outcome lookup after an interruption |
|---|---|---|---|
| **Read** | `spi_brief`, `spi_watchstand`, `spi_incidents`, `spi_line`, `spi_stack`, `spi_template`, `spi_prs`, `spi_issues`, `spi_security`, `spi_radar`, `spi_release_notes`, `read_artifact`, `run_log`, `pr_diff`, `mr_diff`, `stack_status`, `stack_info`, `flux_state`, `pod_logs`, `k8s_get`, `az_show` | None. Built: `spi_brief`, `spi_line`, `spi_stack`, `spi_template`, `spi_security` and `spi_release_notes`, over the saved sweep | None; a read is repeated |
| **Read (service and All services threads)** | `read_run_log`, which takes a run's number ([threads](spi-code-threads.md#a-failed-runs-log)) | The saved sweep holds the run as failed in the thread's scope | None; a read is repeated |
| **Read / Change (rollout thread only)** | `rollout_status`, `read_run_log`, `start_delivery`, `start_merge`, `pause_rollout`; none takes arguments | The failed job is bound to the current stop. The start tools only ask for the card the host computes; the operator starts it. Pause only holds sends | The phase store records cards and pauses; a read is repeated |
| **Local** | `read_file`, `search_files`, `edit_file`, `worktree_diff`, `commit` | Paths inside the sandbox's read or write paths; an edit waits for its row only with Supervised on. Copilot's built-ins stand in for the first three; diff and commit are the changes bar's | Applied if the branch head is the new commit |
| **Command** | `run_command` | Not offered to Copilot. When built: the exact command and folder on its approval row in every mode, with the sandbox proven before the turn | None; a stopped command needs a new approval |
| **Change** | `push_branch` | The changes bar's push, never offered to Copilot: remote at the expected commit, fast-forward, the `.github/` rule (CT-04), one thread on the branch | At the pushed commit is applied; at the expected commit is not applied; else unknown |
| **Change** | `approve_runs`, `rerun` | Stubs. `approve_runs`: the run still waits and its PR's head matches. `rerun`: run id, attempt and conclusion, core's rerun eligibility, and no newer run of that workflow on main | `approve_runs` applied if the run left waiting after the intent; `rerun` applied if the attempt number rose |
| **Change** | `merge_pr` | A template PR only, the same contract at offer and approval: authored by the template automation on the template-sync branch, head and base as bound, not a draft, approved at the bound head, every required check green at that head, merge state CLEAN, auto-merge off, no merge queue, core's held gates empty, and lane admission (RN-09). Sent with `--match-head-commit` | Merged by a merge commit whose parent is the bound head is applied, naming who merged it. Open at the bound head with no queue entry and auto-merge off is not applied. Anything else, or unread, is unknown. Never sent again |
| **Change** | `sync_template` | One fork: osdu-spi main is the target commit, the workflow ref, no Sync Template run queued or running, not a mirror, and lane admission (RN-09) | The run URL from the dispatch is read back. Without one, a matching run by the operator's account after the intent is a candidate, and the card stays unknown until it is confirmed |
| **Change** | `sync_upstream`, `dispatch_cascade`, `rerun_cascade`, `fleet_release`, `dispatch_env_refresh`, `dispatch_env_upgrade` | Stubs. No run of the same workflow queued or running, and the tracking issue open. The environment dispatches also need no lifecycle run, the declared version, and deployability fresh, complete and in agreement | The dispatch lookup above |
| **Change** | `open_issue`, `open_pr`, `open_upstream_mr`, `comment`, `assign_coding_agent` | Stubs. The target repository or issue exists and is open | Applied if an item carrying the intent's marker exists, or the agent is an assignee |
| **Consequential** | `sync_all_forks`, `roll_out`, `start_upstream`, `dispatch_env_reset` | Stubs. Per target: head and checks, `--match-head-commit` where it merges, core's pacing and ordering, and lane admission. A rollout runs as rollout phases instead of `roll_out` waves | Per target, in the run's ledger (RN-04) |
| **Consequential** | `stack_reconcile`, `maintenance_set`, `maintenance_clear`, `service_pin`, `service_reset` | Stubs. The cluster on the card, no lifecycle run in flight. Clearing maintenance needs the deployed ref at the declared stack version and `spi status` ready with maintenance as the only blocker, not deployable. A pin or reset needs the digest, the current pin owner and deployability fresh, complete and in agreement | Applied when `spi status`, the reconcile annotation or the live digest and pin owner show the new state |
| **Not offered** | Copilot's built-in tools outside the sandbox, or a request to leave it; a sign-in for gh, glab, az or kubectl inside the sandbox; built-in URL fetch, memory and subagent tools; a command, commit, push or request tool for Copilot; merging a cascade PR; submitting a review approval; squash-merging release or upstream branches; force push; repository secrets; reading Kubernetes Secrets; `spi info --show-secrets`; `stack_reconcile --suspend`; any guard bypass | | |

A rollout phase's sends are Sync Template dispatches bound as `sync_template` above, and its merges are bound as `merge_pr`, under the same lane admission. Neither is a wave of `sync_all_forks` or `roll_out`.

### Appendix B: tools Setup installs

| Tool | Install | Sign-in |
|---|---|---|
| Copilot runtime | Inside the app, from the SDK's platform package | gh's browser sign-in, per session; needs a Copilot seat |
| git | macOS: the Xcode command line tools prompt. Windows: PortableGit into `tools/` | None in the sandbox; SPI Code's own push reads gh's or glab's sign-in |
| gh | Release archive into `tools/`, checksum verified | `gh auth login --web`, repo and workflow scopes |
| glab | Release archive into `tools/`, checksum verified | A token with api or read_api, against `community.opengroup.org` |
