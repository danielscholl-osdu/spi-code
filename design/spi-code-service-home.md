# The service home and Today

[The service page](spi-code-service-views.md) owns the home of one fork and wins over this page. This page owns the next move on a failed run, for a service page, Today and Template alike, and what [Today](spi-code-today.md) does not restate about Today.

The [draft 9 mock](spi-code-service-home.html) also draws a service page, and the [Overview mock](spi-code-service-overview.html) draws the rows beside the next move and its card. Neither says what a service page looks like. Where the mocks and this file differ, this file wins.

## One clock

Show time alone today, weekday and time within six calendar days, and a date beyond. Ages use one unit. Under a day they read in seconds, minutes or hours. From 24 hours they round to the nearest day (24h to 35h reads 1d, 36h to 59h reads 2d, and 60h to 83h reads 3d). A service page and Today show relative times with the exact one on hover.

## The next move on a failed run

Core gives one rerun-eligibility rule to the Next line, the M4 button and the card's re-read, for Main and lanes alike. A run is eligible when `judgeRun` calls it environment (every failed job read, at least one carrying a failure-level Environment annotation, attempt 1) and no failed job without that annotation has a class other than ENV or INFRA. A redundant summary job is treated as core already treats it. The first state that matches wins. A service page’s closed row, or its card on Overview, prints the first sentence of Next, and the opened row or the card's lines the rest.

| State | Next |
|---|---|
| A later attempt is queued or running | Re-run in flight (attempt N). If it fails again, diagnose the failed jobs. |
| Not read: a failed job is unread, or the attempt's job list is incomplete | Cause not read yet. Open the run attempt, or ask Copilot to diagnose. |
| Real: a failed job without an Environment annotation is not ENV or INFRA | Core's step for that class, then the fix where the row's fix lands (main for Main; lanes and Template keep theirs). |
| Already retried: attempt 2 or later | Already retried once. Diagnose the failed jobs. |
| ENV or INFRA with no Environment annotation | Failed with no Environment verdict. Open the run attempt to decide. |
| Eligible, environment ready | Re-run the failed jobs once. If it fails again, diagnose. |
| Eligible, environment held | Re-run the failed jobs once the environment reads ready. |

Before M4 the move is the failed attempt's pill, where GitHub's own re-run sits. At M4 ▸ Re-run failed jobs is offered only in the two Eligible states, first among the opened row's actions; in the held state it reads ▸ Re-run when ready and its card waits for the environment to be deployable (RN-05). The card opens at the row's foot (AU-10) in the kit's card form, takes focus and returns it on Decline. It binds the run id, attempt and failed conclusion, and is refused under the target lock before dispatch, at approval and when its wait fires, if a newer run of that workflow on main is queued or running. While a rerun is in flight the row stays Blocked, it shows both attempts, the failed one first, each with its pill, and the button is gone. Main stays red until a decisive result clears it.

A row folds into another only in core, with proof of the same repository, run id and attempt, and only when acting on the surviving row also addresses it. Overview, Today's member count, the sidebar mark and Find then drop it together, and the surviving row, opened, names the job it was proven against. Without that proof both rows and both counts stay, and nothing implies a link.

Refused: automatic reruns or standing orders, Copilot-written row text, log excerpts beyond a failing request's one line of reason on [its card](spi-code-service-views.md#overview), run strips on Overview, bulk actions, and “probably flaky” without evidence.

## Today

[Today](spi-code-today.md) owns Today since 2026-11-27 and wins over the table below wherever they differ: the header, the fleet flow, the filter, the two tabs, what counts, row order and width. The table still holds for what that page does not restate.

| Part | Ruling |
|---|---|
| Fleet flow | Upstream counts forks stopped there. Sync PR and Integration count forks with an open PR and count red PRs below. Integration names the forks waiting for cascade on hover. Main leads with red when any fork is red, shows the actual green and running counts, and has no button. Environment shows its state and version and opens its place. Template, Release, Dependabot and Other PRs count what their doors hold. A partial figure shows its known count when it has one; each gap has its own amber alert target. |
| Filter | Upstream, Sync PR, Integration and the Template door toggle their filter. It keeps matching rows and group members in Yours, hides Backlog and dims other columns in Forks. “Show all” clears it. Pressing a filter from Activity opens Yours. A partial filter shows what it holds and keeps its amber alert target. Integration also names forks waiting for cascade. Release and Dependabot open their Backlog rows. Other PRs opens the cause with the most forks. A door opens only when it has a target. |
| Yours | Blocked and To do group by situation in Fork, What, Link and Age. Sentence-case headlines expand the rows and fork names open their service pages. Counts are the sum of Status in Blocked and To do, shared by the sidebar, dock badge and tray. A deadline stays on its row as a clock. A To do template rollout counts one member for each fork proved behind with an open template sync PR, unless that PR is already held by another row. The member also appears in that fork's Overview and mark. The expanded group names proved-behind forks with no open PR separately. A stopped rollout is one Blocked row. |
| Backlog | Release, Dependabot and Other use the service doors by PR, leaving out what Yours already holds. Release and Dependabot name their Blocked and To do remainders separately. Release gives each fork's PR age. Dependabot gives counts and shared ecosystem/package pairs regardless of version. Other PRs and actionable issues group by normalized title within each category. High or critical alerts in shipped SPI and upstream code form one row with each fork's count and the rules with the most alerts and most forks. Mixed causes count the read forks and list program repositories under “Outside the forks”. Program-only causes name and count their repositories' work. Release and Security open their places. Fork pills open the service or its tab with the row open. |
| Forks | The tab shows “n stopped” when any fork is stopped. The sheet lists four stations, Template PR number, Release PR age, Other PR count and failure mark, Dependabot count and service mark. Forks with Blocked or To do rows come first in fleet order, then unread forks without Yours rows. One fold names the rest and what they hold. The disclosure expands the fork's Yours rows and Backlog facts. The name opens its service page. The disclosure, name and mark stay pinned while the sheet scrolls sideways. An unread fork gets one amber alert target beside or in place of its service mark. A read station keeps its word. An unread station or door shows only what it holds and is otherwise blank. ⌘L opens Forks. |
| Pending requests | A request a thread opened that no PR or MR row of a sweep holds yet is a dashed row marked “pending · not yet in a sweep”, naming its scope, that opens its thread. The join is by the request's URL, as the [threads design](spi-code-threads.md) has it, so a sweep that only counts the request leaves the row dashed. On Yours the rows sit after the Blocked and To do sections and before Automation, and are not members, so the count does not change; a station filter hides them. Their scope can be a fork, Template or Environment, and a Template or Environment request shows here only. On the Forks sheet they sit in their fork's expanded rows, after its Yours rows and before its Backlog facts. Once a sweep row holds the request, that row carries the thread's marker instead. A thread marked done draws [no dashed row](spi-code-service-views.md#pending-requests). |
| Automation and Activity | Automation lists moving or scheduled work; Activity lists the recent Sync Upstream and Sync Template outcomes. The history heading gives the window the read covers. Times use the shared local clock. |
| Width | Yours and Activity share the 960 px reading cap used by the other places. The Forks tab uses the full width. The fleet flow and caveat follow the active tab's width. |
| Find | Blocked, To do and Backlog appear in Today's order as “subject · headline”. Choosing one opens that row in Yours. A rollout result opens its group even when only one fork is listed. |
| Sweep | A failed or partial area contributes to Today's amber not-read pill and has its own Evidence link. The sidebar's footer sweep starts one; Today and a service page have no control of their own for it. |

## Rulings

| # | Ruling |
|---|---|
| D1 | A service is a place with tabs. |
| D2 | A service lists the operator's work on Overview. |
| D3 | Stations and doors on a service page lead to rows in place, or to a tab. On Today they open a filter, a cause or Environment. |
| D4 | Count the fork-wide port row once, on Upstream. A service page neither lists nor counts it. Upstream keeps its count, red when forks are stopped; without that count it uses the next-sync clock, then nothing. |
| D5 | The fleet sheet lives on Today's Forks tab. Existing Line links open Forks. Today counts its Blocked and To do Status sum once and core keeps each member's home. The Line has no sidebar row or Find rows, no dockable sheet, and no cell dots or popovers. A place's head has no stepper and place counts need not add up to Today. There is no On Today chip and no place link on an opened row. |
| D6 | The fleet flow and sidebar share a reading when they show the same fact. |
| S1 | Integration combines cascade state with the integration PR. After a sync merges, a service page’s Integration reads “Waiting” and the next monitor time. A monitor that passes without starting the cascade raises “Cascade didn't start” in To do. A failed lane can leave an integration PR red. Lanes belong to Environment. |
| Q1 | Keep the Release door. |
| Q2 | The station and column are Integration. The workflow's GitHub name is Cascade Integration. When the branch is behind, Today says “Integration PR needs its branch updated, then approval”. |
| Q3 | A completed Sync Upstream failure while a sync PR is open raises a Blocked row. A cancelled or running retry leaves it blocked. The next pass clears it. The open halt issue is the primary link when present. Otherwise the run is the primary link. |
| Template | A template sync PR sits at the Template door on both the service page and Today. The sidebar counts template sync PRs waiting for review, the same figure as Today's Template door. |
| Not read | Only a known empty read yields 0. A read failure keeps the facts the surface still holds and shows where the read is incomplete. |

Back and Forward move within the current window launch using ⌘[ and ⌘] on macOS or Alt+Left and Alt+Right on Windows. A held key or a second press while a step is landing advances no further.

## Mock data

The draft 9 mock's Forks rows marked “example” are examples.
