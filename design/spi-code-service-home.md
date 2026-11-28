# The service home and Today

The clickable [draft 9 mock](spi-code-service-home.html) shows the home of one fork and Today across all 13. Where the mock and this file differ, this file wins.

The council (Opus 5.5, Codex Sol, Muse Wonder) held seven rounds on the service page. In round 7 they scored draft 7 at 8.5, 8.5 and 8.5, with no structural finding since round 4. On 2026-11-17 the maintainer approved draft 8 without a council score, with three changes after the last round. Healthy Main gained a green tint, the Code tab was cut, and the round-7 fixes were applied. The maintainer aligned on draft 9's Today the same day. The council did not score draft 9.

On 2026-11-25 the same council (Opus 5.5, GPT-6.2 Sol, Muse Wonder) held five rounds on how a red fork leads to its move. Round 3 scored the behaviour 8.5, 8.5 and 8.5, and round 5 scored the [Overview mock](spi-code-service-overview.html) 9, 8.5 and 8, with each last blocking fix applied after. The maintainer approved it the same day. Rows 2, 4 and 7 and [The next move on a failed run](#the-next-move-on-a-failed-run) carry it, and the Overview mock wins over the draft 9 mock for Overview's rows.

## The service home

| # | Part | What it shows |
|---|---|---|
| 1 | Top bar | Service name, repo pill, current version to next version with the bump in words (patch, minor, major), typed release PR pill, template icon, pin, then Ask, last in the row. Ask opens a thread draft scoped to the service ([threads](spi-code-threads.md)). The template icon opens Template and shows a check or grey “behind”, named “Template behind” for assistive technology. Unknown draws nothing. |
| 2 | Flow | Upstream, Sync PR and Integration lead into Main. Each station shows its mark and short state or PR. Its second line names what it holds or when it moves. A halted Upstream says “Sync halted” above its known behind count. A recorded sync failure says “Sync failed”. Healthy Main is tinted green and its second line names the last PR merged into main. A red Main's second line names the failing workflow and when it failed (“Validation failed 08:46”), or “re-running · attempt 2” while a rerun is in flight, and Main opens the row that explains it. “Straight into main” has doors for Release, Other PRs, Dependabot and Template when it holds a sync PR. Each open PR belongs to one station or door. One ⌀ marks an incomplete door group, and each door shows what it holds. A station or door that holds an Overview row opens and focuses it. |
| 3 | Tabs | Overview, Upstream, Pull requests, Issues, Runs and Security. Grey counts show changes to port, open PRs, actionable open issues, failing entries and alerts in shipped code. A failed Pull requests or Issues read keeps its held list and says when it was read, when known, with an Evidence link. The chip shows a known retained count and ⌀, including “0 ⌀”. An unknown count is ⌀. |
| 4 | Overview | Blocked, Waiting on you, Shared work and Can wait. Within Blocked the row that explains a red Main comes first; otherwise rows are oldest first within each section. Blocked and Waiting use Today's headline and age, and a failure's age counts from when it failed, not from when its run started. A closed Blocked or Waiting row carries up to three more lines, all from core and none labelled: the cause in muted type (workflow › job › step, a short reason, and core's verdict word as a neutral tag), an evidence line when a row folded into it on proof (“Lane deploy failed 08:44 in attempt 1”), and → the next move as one sentence. Only the row that explains a red Main is washed red; other rows carry a 3 px edge in their section's colour. The typed pill links out; on the red Main row it is the failed run attempt and the ⌘↵ target. The headline opens the row in place. The opened row holds the failed jobs, the other sources, the ▸ operation first at M4 and Ask about this last. Shared work is neutral, carries no count and says “Counted on Upstream”; it and Can wait each fold to one line that opens its rows. A Can wait PR gives its gate in the Pull requests tab's words when known. A quiet fork says “Nothing waiting on you” or shows the not-read line with its Evidence link. |
| 5 | Upstream | To port is neutral. Next sync shows what is queued. Open upstream gives the total, the MRs shown and one line accounting for the rest. |
| 6 | Pull requests and Issues | One row per PR or issue. Its typed pill links out and its title opens a summary in place. Open PR labels and issue labels are tags. PR rows show checks and the gate in Overview's words. Amber marks Waiting gates and failures are red. Empty checks say “No checks reported”. All skipped or neutral checks say “n skipped”. PR filters are Open, Merged and All. Issue filters are Open, Closed and All. Closed has no count and shows recent closures newest first by close time. A proven tracking issue rides on its open or merged sync PR, stays out of the issue count and appears under All as “tracks PR #n”. |
| 7 | Runs | “Failing now” leads with current failures and keeps the run that turned Main red reachable even outside the recent history. A cancelled or running retry leaves the failure listed. If the recent page has no decisive run for a carried failure, read that workflow's latest runs. A later pass or a missing workflow clears it. A newer failure takes its place. A failed read keeps the carry and marks history incomplete. “Every workflow” shows failing workflows first, then the others by name, with the remaining automation folded. Its strips run oldest to newest and each square opens its run. The heading says “last 14 days” for complete history or gives the oldest time held when incomplete. A Failing now row gives workflow › job › step and Overview's verdict word, on main too. A strip's label gives that workflow's latest decisive result on main, or names its scope; a later success on another branch never reads as Main recovering. A run's attempts are ordered squares: attempt 1 stays the decisive failure, and stays listed under Failing now, until a later attempt reaches a result, and the later attempt shows as the newer square as soon as it is queued or running. Runs is history and proof; the move lives on Overview. |
| 8 | Security | One list groups Shipped SPI code, Shipped upstream code and In tests. Font weight conveys severity. Each row has a typed Dependabot or CodeQL pill. A grouped count opens in place to individual pills with severity. A fix PR closed unmerged sits by its alert as a grey “closed” pill. |
| 9 | Service mark | The pinned sidebar row and search result share one mark. It counts Blocked plus Waiting rows, filled red if any is Blocked and ringed amber otherwise. With no rows it shows a check, or ⌀ if an area was not read. A known count stays visible. |
| 10 | Find | A service result opens Overview and uses the same mark as its pinned row. Under a service, Find lists its open PRs and actionable issues by number or title and its tabs with their counts. Choosing a PR or issue opens its row on its tab. |
| 11 | One clock | Show time alone today, weekday and time within six calendar days, and a date beyond. Ages use one unit. Under a day they read in seconds, minutes or hours. From 24 hours they round to the nearest day (24h to 35h reads 1d, 36h to 59h reads 2d, and 60h to 83h reads 3d). |
| 12 | Pending requests | A pull request or merge request a thread opened, until a PR or MR row of a sweep has its URL, is a dashed row marked “pending · not yet in a sweep” that opens its thread: a GitHub PR on Pull requests, a GitLab MR on Upstream's Open upstream. A sweep that counts the request without drawing it does not clear it: Open upstream lists only non-draft MRs that moved within 30 days, so the draft MR a thread opens stays dashed there while no row draws it. Once a sweep row holds it, that row is drawn from the sweep with the thread's marker. A Template or Environment thread's request has no service page and shows on Today only. |

Out of scope are automatic reruns, log excerpts on Overview, the Code tab (clone, editor, terminal), Release and Lane stations, a headline above the flow, release history, run strips on Overview, in-app diffs, timelines and comments. The [threads design](spi-code-threads.md) adds a Threads tab after Security, listing the service's threads, Ask about this on a row, and the service's threads nested under its pinned sidebar row; a worktree or a request's branch belongs to a thread's Lands in.

## The next move on a failed run

Core gives one rerun-eligibility rule to the Next line, the M4 button and the card's re-read, for Main and lanes alike. A run is eligible when `judgeRun` calls it environment (every failed job read, at least one carrying a failure-level Environment annotation, attempt 1) and no failed job without that annotation has a class other than ENV or INFRA. A redundant summary job is treated as core already treats it. The first state that matches wins.

| State | Next |
|---|---|
| A later attempt is queued or running | Re-run in flight (attempt N). If it fails again, diagnose the failed jobs. |
| Not read: a failed job is unread, or the attempt's job list is incomplete | Cause not read yet. Open the run attempt, or ask Copilot to diagnose. |
| Real: a failed job without an Environment annotation is not ENV or INFRA | Core's step for that class, then the fix where the row's fix lands (main for Main; lanes and Template keep theirs). |
| Already retried: attempt 2 or later | Already retried once. Diagnose the failed jobs. |
| ENV or INFRA with no Environment annotation | Failed with no Environment verdict. Open the run attempt to decide. |
| Eligible, environment deployable | Re-run the failed jobs once. If it fails again, diagnose. |
| Eligible, environment held | Re-run the failed jobs once the environment reads deployable. |

Before M4 the move is the failed attempt's pill, where GitHub's own re-run sits. At M4 ▸ Re-run failed jobs is offered only in the two Eligible states, first among the opened row's actions; in the held state it reads ▸ Re-run when deployable and its card waits for deployable (RN-05). The card opens at the row's foot (AU-10) in the kit's card form, takes focus and returns it on Decline. It binds the run id, attempt and failed conclusion, and is refused under the target lock before dispatch, at approval and when its wait fires, if a newer run of that workflow on main is queued or running. While a rerun is in flight the row stays Blocked, its pill opens the newer attempt and the button is gone. Main stays red until a decisive result clears it.

A row folds into another only in core, with proof of the same repository, run id and attempt, and only when acting on the surviving row also addresses it. Overview, Today's member count, the sidebar mark and Find then drop it together, and the surviving row names the job it was proven against. Without that proof both rows and both counts stay, and nothing implies a link.

Refused: automatic reruns or standing orders, Copilot-written row text, log excerpts or run strips on Overview, bulk actions, and “probably flaky” without evidence.

## Today

[Today](spi-code-today.md) owns Today and wins over the table below wherever they differ: read and action states, the fleet flow, not-read marks, the two tabs, counts, row order, sidebar marks and width. The table still holds for what that page does not restate. The service page's own section names stay unchanged here.

| Part | Ruling |
|---|---|
| Fleet flow | Today's page owns the shape, state words, icon tiles, links and filters. A red or amber cell filters Yours. Release and Dependabot open Backlog rows; Other PRs opens the cause on the most forks. |
| Filter | The filter keeps matching rows and group members in Yours, and hides pending requests and Backlog. “Show all” clears it. Pressing a filter from Activity opens Yours. The flow does not dim other cells. A partial filter keeps its known count and the amber not-read target. |
| Yours | Blocked and To do group by situation in icon, Where, What, Status, Open and When. Counts are the sum of Status over those sections; the template rollout's Status is its number of forks. The same count feeds the sidebar, dock badge and tray. |
| Backlog | Release, Dependabot and Other use the service doors by PR, leaving out what Yours already holds. Release and Dependabot name their Blocked and To do remainders separately. Release gives each fork's PR age. Dependabot gives counts and shared ecosystem/package pairs regardless of version. Other PRs and actionable issues group by normalized title within each category. The High alerts row covers high and critical alerts in shipped SPI and upstream code, with SPI and upstream counts available on hover. Human-required issues remain here. Release and Security open their places. Fork pills open the service or its tab with the row open. |
| Forks | The tab shows “n stopped” when any fork is stopped. Upstream and Main show state; the other columns show open counts or coloured words. Forks that hold something come first, then one fold names the rest. The disclosure expands a fork's detail; the name opens its service page. A not-read cell uses the amber alert mark and is a link to its Evidence item. |
| Pending requests | A request a thread opened that no PR or MR row of a sweep holds yet is a dashed row marked “pending · not yet in a sweep”, naming its scope, that opens its thread. The join is by the request's URL, as the [threads design](spi-code-threads.md) has it, so a sweep that only counts the request leaves the row dashed. On Yours the rows sit after Blocked and To do and before Automation, are not members and do not change the count; a station filter hides them. Their scope can be a fork, Template or Environment, and a Template or Environment request shows here only. On Forks they sit in the fork's expanded rows, after its Yours rows and before its Backlog facts. Once a sweep row holds the request, that row carries the thread's marker instead. |
| Activity | Activity lists only what ran, with the read window in its heading. Automation separately lists every running job and then scheduled work. |
| Width | Yours and Forks share the flow's reading width. At 945 px of flow width it folds; at 520 px the table and tab row restack as [Today](spi-code-today.md) specifies. Forks uses the full centre width. |
| Find | Blocked, To do and Backlog appear in Today's order as “subject · headline”. Choosing one opens that row in Yours. A rollout result opens its group even when only one fork is listed. |
| Sweep | A failed or partial area contributes to Today's amber not-read pill; Read again requests a sweep and stays disabled while a request is pending or a sweep is running. |

## Rulings

| # | Ruling |
|---|---|
| D1 | A service is a place with tabs. |
| D2 | A service lists the operator's work on Overview. |
| D3 | Stations and doors on a service page lead to rows in place. On Today they open a filter, a cause or Environment. |
| D4 | Count the fork-wide port row once, on Upstream. List it as Shared work on each service that owes ports. Upstream's sidebar count stays, red when forks are stopped; otherwise its mark is the near-sync clock, then none. |
| D5 | The fleet sheet lives on Today's Forks tab. Existing Line links open Forks. Today counts its Blocked and To do Status sum once and core keeps each member's home. The Line has no sidebar row or Find rows, no dockable sheet, and no cell dots or popovers. A place's head has no stepper and place counts need not add up to Today. There is no On Today chip and no place link on an opened row. |
| D6 | The fleet flow and sidebar share a reading when they show the same fact. |
| S1 | Integration combines cascade state with the integration PR. After a sync merges, Integration says “Cascade waits” and names the merge and next monitor time. The edge shows work in transit. A monitor that passes without starting the cascade raises “Cascade didn't start” in Waiting on you. A failed lane can leave an integration PR red. Lanes belong to Environment. |
| Q1 | Keep the Release door and the release PR pill in the top bar. |
| Q2 | The station and column are Integration. The workflow's GitHub name is Cascade Integration. When the branch is behind, Today says “Integration PR needs its branch updated, then approval”. |
| Q3 | A completed Sync Upstream failure while a sync PR is open raises a Blocked row. A cancelled or running retry leaves it blocked. The next pass clears it. The open halt issue is the primary link when present. Otherwise the run is the primary link. |
| Open upstream | Show open non-draft MRs that moved within 30 days, newest first. Count the rest once as drafts or idle over 30 days. |
| Template | A template sync PR sits at the Template door on both the service page and Today. The sidebar counts template sync PRs waiting for review, the same figure as Today's Template door. |
| Not read | Only a known empty read yields 0 or “None open”. A read failure keeps the facts the surface still holds and shows where the read is incomplete. |

Back and Forward move within the current window launch using ⌘[ and ⌘] on macOS or Alt+Left and Alt+Right on Windows. A held key or a second press while a step is landing advances no further.

## Reading homes and reachability

| Area | Home |
|---|---|
| Service page | PS-02 exempts the route from the Briefing and Releases field walk. The route draws its own Service Home projection. |
| Upstream sync detail | The flow stations hold the fork's sync reading. Upstream holds what is queued. The old Upstream sync Detail fields are exempt. |
| Repository fields | Pull requests, Issues and Security hold the open PRs, issues and alerts. The old service Repository fields are exempt. |
| Reading and Attention | Overview lists the fork's rows and Today keeps the member. Fields exclusive to the old service reading and Attention are exempt. |
| Partial PR listing | Each held PR stays at its station or door. Failed or capped listings leave door counts unread. A known forge total can still serve Pull requests. |
| Runs and halt feed | Runs uses a bounded recent page across workflows. Its failure selection and Sync Upstream use the same failure rule with their own reads. Closed issues have a separate read from open issues and the halt feed. |
| Security | Match a closed Dependabot fix PR to its alert by package and manifest directory. |

## Mock data

The To port rows, the mock's Open upstream selection rule, partition's unread Issues state, storage's template-behind state and the Forks rows marked “example” are examples. Live reads use the Open upstream ruling above.
