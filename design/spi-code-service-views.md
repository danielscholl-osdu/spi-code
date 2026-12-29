# The service page

The service page is the home of one fork. It answers whether the fork is all right, what is the operator's to do there and what the next move is; then what is coming from upstream, what is open, what ran, what is vulnerable and which threads are about it.

Core computes every number and word on it, and the window prints them. A count is a number with an at-least mark. Colours, icon tiles, Status pairs, relative When with the exact time on hover, deadline chips, the not-read triangle, "?" and "12+" and the calm lines are Today's ([Today](spi-code-today.md)). The page has no ≥, legend or banner, and nothing on it counts or lists ports. "⌀" shows only when the sweep gave the fork no page at all. On a first read the page says "Reading <fork>." and draws no flow.

## Header

The fork's name, its released version, "⚠ 2 not read" when the read is partial, and the pin. The not-read pill opens Evidence on the fork's first gap. The name opens the repository menu: its GitHub pages, its upstream project on GitLab, and Copy clone URL. New thread in the fork is the Copilot mark at the end of the tab row, not in the header. The header has no release PR, next version or template mark; the Release and Template cells hold them.

## Flow

Today's flow for one fork, the same nine cells. Upstream, Sync PR, Integration, Main and Environment carry a second line that says which or when, left out when that fact was not read. Nothing filters, so no cell is pressed.

| Cell | Values | Second line |
|---|---|---|
| Upstream | "0 behind", "13 behind", "Running", "Stopped" | the next sync; how long it has run; when Stopped, the retry or the halt's age |
| Sync PR, Integration | "0", "1", a Today member's word such as "To review" or "Failing", "Running" | the pull request; when red, its age; at 0, when the last one merged |
| Integration, a sync merged and no cascade | "Waiting" before the next Cascade Monitor; "Didn't start" in amber after a monitor passed and started nothing | "at 10:00", "due 10:00" |
| Main | "Passing", "Failing", "Running", "?" | the pull request the result covers and its age; the failing workflow, or "re-running" |
| Environment | its version when ready, "Ready" when another fork uses it, "In use" when this fork does, "Maintenance" | "ready"; the version and "1 busy"; how long this fork has had it; the version |
| Template, Release, Dependabot, Other PRs | a count or a Today member's word; Template also "Running"; Release adds its PR's age | none |

- A cell with a Today member takes that member's first Status word and tone: red for Blocked, amber for To do. A failing pull request is red whichever section holds it. A member kept from an older read gives its word and no colour.
- A cell whose own sources were not all read is never green, and no unread cell reads 0. "13 behind" is amber only when a Today member sits on Upstream. Running is blue and Waiting is grey.
- Main keeps its last decisive result, and the pull request that result covers, until a newer merge's run decides it. The covered pull request is the one the run's title names, when the merged pull requests read hold it.
- A cell that holds an Overview row opens that row and focuses it. Main Passing opens Runs, "0 behind" and Waiting open Upstream, and Environment opens its place. "0" is static. An unread cell opens its tab, and its triangle is its own link to Evidence.

## Tabs

Overview, Upstream, PRs and issues, Runs, Security, Threads.

| Tab | Its count |
|---|---|
| Overview | "1 blocked" and "2 to do", the first Status number of each row summed; a count of none is left out |
| Upstream | Blocked and To do when it has them, else the commits queued outside a pull request |
| PRs and issues | Blocked and To do when it has them, else open pull requests and issues |
| Runs | failed workflows, red only for the failures Overview's Blocked holds |
| Security | alerts in shipped code, without tests, in its section's tone when one is critical in shipped SPI code |
| Threads | threads waiting on you in amber, else those working in grey |

A count carries "+" when a source that could hide one of its rows was not read, and never for a source that could not. The triangle stands in place of an unknown count and beside a lower bound: "6+ ⚠". Open pull requests, open issues and Activity are read and marked apart, so a failed Activity read leaves a proven open count alone. In a narrow centre the tabs drop their grey counts and chip words to stay on one line; red and amber numbers, waiting threads and the triangle stay, and a bar that still overflows scrolls and keeps the selected tab in view.

## What counts

- The fork's count is its part of Today's: the Status its own members hold in Blocked and To do, plus 1 when a template dispatch names it. A Today line that counts 1 across the fleet counts 1 on each fork it names.
- Overview's chips, its Blocked and To do and the sidebar's mark are that one sum.
- A run in flight is under Automation and not counted. A pull request at Checks running is under Automation too, stays in every count it would be in from Backlog, and never turns the sidebar's mark to the refresh. Pending requests are not counted. A row kept from an older read is in no total.

## Rows

The second column names the part of the fork in place of the fork's name: Upstream sync, Sync PR, Integration PR, Main, Release PR, Critical alert and so on. The icon is that part and its colour is the row's state; a failing pull request's icon is red on every tab. A row for a Today member keeps Today's id and Status.

A Blocked or To do row's What is its cause, or the commit count for a sync pull request, and never repeats its headline. Under it, in grey: where it failed or what it carries, the retry when one is scheduled, and "3 queued" when a failed or halted sync holds commits outside a pull request. On every tab but Overview the next move follows after "→", left out when it only repeats the Status.

Blocked and To do are ordered: red Main first, then deadlines soonest first, then failing, then oldest, with rows kept from an older read last.

## Overview

The sections are Blocked, To do, pending requests, Automation and Backlog. Blocked's box has a red border and To do's an amber one; no row is washed red. What finished is not listed: each scheduled sync in Automation says how its last run ended, and Runs and PRs and issues hold the history.

Status is a word when its count is one, as "Review" or "✕ Failing", and a number with its word when it is more. A count of none that is good reads "✓ Latest". "2 behind" keeps its number at any count, and so does a count not read whole. In Backlog and Automation the word is grey, except for what runs, "✓ Latest" and a last run that failed.

No Overview row opens. Open is the one link out, and the rest is on a card that shows on hover, on focus and, pinned, on a click of What:

- A Blocked or To do row's card holds the next move, the row's own groups without their links, and Ask about this. A failing pull request's card leads with one line of reason and the job and step it came from. With the job and no reason it says "Cause not known"; with neither, "Cause not read". The next move follows, unless it only says to open the failed job. A status the fork's own run posted is not a reason.
- A release PR's card reads "What v2.1.0 would release": its notes by kind, a repeated line once with "×6", at most eight lines and then "and 3 more". It has no card when its notes were not read.
- Alerts have no card. What names each package or rule once, with "×2" when it repeats. Criticals in shipped upstream code have a Critical alerts row above High alerts, with "upstream's to fix" in grey; a lone one with a fix reads "name → version". A critical in SPI code is a To do row.

A scheduled sync in Automation ends its grey line with its last run: "✓ passed 14h ago", "✕ failed 3h ago", "nothing new", "waiting for approval", "effect unknown", or "last run not read" with the triangle. It says nothing while a re-run hides how the first attempt ended. A failed Sync Upstream is a Blocked row instead, whether or not a sync PR is open; a cancelled or running retry leaves it Blocked, and a later passing run clears it.

Backlog is Today's Backlog one fork deep: the release PR, Dependabot PRs, other PRs and alerts. A lone request says its gate in place of "1 open", and so does each member of a fold ([An open pull request's gate](#an-open-pull-requests-gate)). Two or more Dependabot or other PRs share a row whose Open is an "n PRs" pill.

After a sync merges with no integration PR, a monitor that passes without starting the cascade raises "Cascade didn't start" in To do. When Blocked and To do are empty the calm line is Today's, then in grey what Backlog holds: "Backlog: 1 critical, 1 to review, 1 to update". It names, in this order and only when there are any, critical alerts and the pull requests that are failing, ready to merge, to review and to update, a fold's members one each. It leaves out rows kept from an older read, every other gate, issues and high alerts. While a sweep runs it reads "as of 15:21 · Backlog: 1 critical". The partial read's line and the waiting threads' take nothing beside them. When threads waiting on you are the only work it is "1 thread waiting ›", which does not change the mark.

### An open pull request's gate

One gate for a fork's open pull request, on every tab. It is for a row that only holds a request: Backlog's, a fold's members and the ones that move to Automation. A row in Blocked or To do, and the flow's own rows in Automation, keep their Status. The first match wins, and all are grey but Checks running, which is blue.

| Status | When | Grey line adds |
|---|---|---|
| ✕ Failing | a check fails | the failed checks |
| Draft, Merge conflicts, Update branch, Changes requested, Needs review, Needs reviewer | Today's gate says so | |
| Open | GitHub gives no review decision | |
| ◐ Checks running | approved, and a workflow's check has not finished | "Validation · 38m", the running one that started first, or "Validation · queued" when none is running yet |
| Ready to merge | approved, the checks all read, GitHub's merge state is clean, and at least one workflow's check ran and all that ran passed | |
| Approved | approved, and GitHub blocks the merge | "GitHub blocks the merge" |
| Approved ⚠ | approved, and the checks were not all read | "checks not all read" |
| Approved ⚠ | approved, and no merge state is known | "merge state not known" |
| Approved | approved, anything else | |

- A check with no workflow counts for nothing here: CodeQL's own report is neutral and `license/cla` stays queued for ever.
- The Ready to merge test is the one osdu-spi's own pull requests use ([Template](spi-code-template.md)). Only the test is shared; they keep their own words.
- A pull request at Checks running sits in Automation on Overview and on PRs and issues, after what runs and before what is scheduled. Only its Status is blue. One with a row in Blocked, To do or Automation keeps that row.
- An approved one from a list kept from an older read says "Approved" and no more, and never moves to Automation. That holds too when the sweep put GitHub off, or read the list more than two sweeps ago, and the row still counts.

The Environment lane row reads "PR #127 · <branch>" when the open pull requests were read whole and exactly one, with its head in the fork's own repository, has that branch. Else it names the branch alone.

## Opened rows

The rows of every tab but Overview open in place: the row's own groups (failed jobs, proof, conflicts, commits), then the pull request's body, links out, links to other tabs and Ask about this. No link goes to the tab the row is on. A pull request's body is the same on every tab: Author, Branch into target, Reviewers, Checks, labels and its tracking issue. Reviewers tells none, not read and a partial list apart; Checks leaves out checks that say nothing about the request and reads "No checks reported" when none are left.

Ask about this is on the rows core holds an item for: Blocked and To do on any tab, and a failed run Overview holds. Other rows have none; the tab row's New thread covers them. A row a thread owns shows that thread's title and status instead.

## Upstream

The Upstream place for this fork, from the place's one classification ([Upstream](spi-code-upstream.md)). The sections are Blocked, To do, pending requests, Automation, Open upstream and Synced; a section proven empty is left out. Blocked and To do hold Overview's rows for the sync, the sync PR and the integration PR. The Upstream sync row opens to the commits in a pull request and those queued outside one.

Status is Overview's: a word for one, a number and its word for more. Upstream sync reads "Latest" or "2 behind". A merge request says "In review", "Near merge" or "In conflict", and what else it needs, as "To upgrade", second in grey. A sync or integration pull request with no row in Blocked, To do or the flow's Automation says its gate.

Synced has one row per sync PR merged in the last 14 days, opening to the commits between sync targets, or "range not read". An older sync's commits are read last and once, only in a sweep that put off no other read. A merge stays merged, so a kept "1 synced" keeps its number and takes the triangle.

## PRs and issues

The sections are Blocked, To do, pending requests, Automation, Backlog and Activity, then All issues ↗. Every open pull request and issue is in one section, or rides on its sync PR as its tracking issue, which is not counted. In To do, Status is the gate in Today's words, and "To rule", "To upgrade" and "To adapt" keep their "To"; in Backlog it is the pull request's gate as Overview says it. An issue says "Open". A fold keeps "3 open" and "1 failing", and each member says its gate. A row kept from an older read says its word in grey. There are no filters. A link to a pull request or issue opens and focuses its row; one the tab does not hold opens the tab.

## Runs

Failed, then Workflows over the last 14 days, or since the oldest run held when a workflow's history does not reach that far.

Failed holds main's latest decisive result per workflow, passed or failed and never cancelled, or the named branch's for a workflow that runs nowhere on main. A failure stays until a later decisive result supersedes it or the workflow is gone, even past 14 days. A pull request's run neither makes nor clears a failure. A Failed row uses Overview's cause, names its attempt and its verdict (Environment or Real), and is red only when Overview's Blocked holds it. The next move stays on Overview.

Workflows has one row per workflow, failing first. Its What is one bar per attempt on main, and any run in flight elsewhere: grey passed, red failed, blue running, hollow skipped. A pass is not an event, so it is not green. An attempt that was not read draws no bar, and an unknown result is the triangle, never passed.

- Status is "Passed" or "Failed" in grey. A run in flight adds a second line: "◐ Running" in blue, or "Queued" or "Waiting" in grey. A pending or requested run is Queued. With several in flight it is the newest attempt.
- Open is Run, the very run and attempt Status names, and under it Live run, the newest in flight. With no result yet, Live run stands alone beside the triangle and the live state.
- The grey line says where each run in flight is and how long it has run: "running on PR #127 for 38m", "queued on main". A run whose start is not known has no time. There is no usual time and no estimate.
- A workflow that runs nowhere on main says "No runs on main · " and the branch of the run Status names, or "No runs on main" and the triangle when it has none. One whose runs on main are all older than 14 days says nothing about main.
- Housekeeping workflows with no failure share one row, "8 more workflows", which names the first and how many are left: "Cascade Monitor and 7 others". It claims nothing about their results; it opens to each name and its result.

## Security

The sections are Shipped SPI code, Shipped upstream code and Tests, with "and tooling" added to a group holding tooling alerts. The critical SPI row comes first. Severity is in weight, never colour. Status is "Open" for one alert and "2 open" for more; a count not read whole keeps its number. A link to an alert reads "Alert #24", and its hover and accessible name give the scanner, "Dependabot #24", because two scanners can both have a #5. Overview's To do row for a critical in SPI code links the same way. A pull request that fixed an alert and was closed unmerged is a grey link on its row. What counts as shipped SPI code, shipped upstream code and tests is in [Security](spi-code-security.md).

## Threads

The sections are To do, Working, Open and Settled. Each thread is in one section; an Open thread whose request no sweep holds yet says "1 pending". Settled is one folded row and in no count. The second column is where the thread lands ([Threads](spi-code-threads.md)).

## Pending requests

A request a thread opened is a dashed row that opens its thread, until a sweep row holds its URL: a GitHub pull request on Overview and PRs and issues, a GitLab merge request on Overview and Upstream. A sweep that only counts the request does not clear it. Once a row holds it, that row carries the thread's owner marker. A thread marked done draws no dashed row; one settled by inactivity still does. A Template or Environment request shows on Today only.

## Not read

A total backed only by rows kept from an older read is "?". "7+" is a current read that proves seven and may have missed more.

| Not read | The page |
|---|---|
| A list with rows kept from an older read | they sit last in their section under "⚠ Pull requests not read · Showing the read from 15:41", and are in no total |
| A list with no rows kept | its section keeps its heading, as "⚠ Open upstream not read", linked to Evidence |
| A scheduled sync's runs | its Automation row says "last run not read" |
| Part of the sync history in the last 14 days | Synced carries "+" |
| Everything that could hold a Blocked or To do row, with none found | "No action found · partial read", only when no such row is current or kept |
| GitLab, or GitHub | the other forge's sections stand |

## Sidebar and Find

A service row in the sidebar has one mark: the blocked and to-do count, red when any is Blocked and with "+" when it is a lower bound; else the triangle when anything was not read; else the blue refresh while the fork's own work runs; else the check. Its hover says which. A Find result for the service draws the same mark. The fork's threads nest under its row.

A service result in Find opens Overview. Under it, Find lists the fork's open pull requests and issues by number and title, then its tabs with their counts. Choosing a pull request or issue opens and focuses its row on PRs and issues.

## The next move on a failed run

One rule decides whether a failed run is re-run, for Main on the service page and Today, the fork lanes and a template rollout alike. A run is eligible when every failed job was read, at least one carries a failure-level Environment annotation, it is attempt 1, and no failed job without that annotation has a class other than ENV or INFRA. Validation Summary repeats the other jobs and never decides a run. The first state that matches wins. Main's Next reads:

| State | Next |
|---|---|
| A later attempt is queued or running | Re-run in flight (attempt N). If it fails again, diagnose the failed jobs. |
| Not read: a failed job is unread, or the attempt's job list is incomplete | Cause not read yet. Open the run attempt, or ask Copilot to diagnose. |
| Real: a failed job without an Environment annotation is not ENV or INFRA | the step for that class, then "fix it on main" |
| Already retried: attempt 2 or later | Already retried once. Diagnose the failed jobs. |
| ENV or INFRA with no Environment annotation | Failed with no Environment verdict. Open the run attempt to decide. |
| Eligible, environment ready | Re-run the failed jobs once. If it fails again, diagnose. |
| Eligible, environment held | Re-run the failed jobs once the environment reads ready. |

The lanes and a template rollout use the same judgement in their own words: a real failure, or an environment failure already retried, stops the line and is fixed forward with no re-run; an eligible one re-runs its failed jobs once, after the stack reads deployable and the other lanes drain ([Template](spi-code-template.md)).

A closed row, or Overview's card, prints Next's first sentence, and the opened row or the card's lines the rest. The move is the failed attempt's pill, "Attempt 1", which opens the attempt where GitHub's own re-run sits. While a re-run is in flight the row stays Blocked and shows both attempts, the failed one first: "1 failing" with Attempt 1 and "1 running" with Attempt 2, on Overview and Runs, with no row in Automation. Main stays red until a decisive result clears it.

A row folds into another only in core, with proof of the same repository, run and job, and only when acting on the surviving row also addresses it: a failed lane deploy folds into red Main this way. Overview, Today's count, the sidebar mark and Find then drop it together, and the surviving row names the lane and attempt it was proven against. Without that proof both rows and both counts stay.

The app does not re-run a failed run yet. When it does, Re-run failed jobs is offered only in the two Eligible states, and in the held state it waits for the environment to read deployable. Its card binds the run id, attempt and failed conclusion, and is refused before dispatch, at approval and when its wait fires if a newer run of that workflow on main is queued or running.

Refused for good: automatic re-runs or standing orders, row text Copilot wrote, log excerpts beyond a failing request's one line of reason, run strips on Overview, bulk actions, and "probably flaky" without evidence.
