# The service page

The mock is [spi-code-service-views.html](spi-code-service-views.html). Open it directly from the file; its controls switch state, palette, theme and width, and a hash such as `#red-overview-kmain-dark-520` selects a state, tab, opened row, theme and width. An opened row is its cell's name, as in `kmain`, or its place on the tab, as in `r0`. Sample data is illustrative; the alerts' paths, numbers, packages and versions are made up.

This page owns the home of one fork: its header, its flow, its six tabs, its rows, what opens under them, what it says when something was not read, its pinned sidebar row and its Find result. Where the mock and this page differ, this page wins.

Overview's rows follow a later mock, [spi-code-service-overview-rows.html](spi-code-service-overview-rows.html), settled 2026-12-24: Status in words, a card on hover in place of an opened row, tiles coloured by state, and three sections. Its alerts are made up too.

## What the service page answers

Is this fork all right, what is mine to do here, and what is the next move. Then what is coming from upstream, what is open, what ran, what is vulnerable, and which threads are about it.

Core computes every number and word. The window prints them. A count is a number with an at-least mark.

## Taken from elsewhere

What this page does not restate about a part it takes is on that part's page.

| From | What |
|---|---|
| [Today](spi-code-today.md) | Colour meanings, icon tiles, sentence case, the flow's shape, the column grid, section names and dots, Status as `<number> <word>` with an optional second pair, relative When with the exact time on hover, deadline chips, the new dot, the not-read triangle, “?” and “12+”, the header pill, the calm lines and the 840 and 520 px layouts |
| [Upstream](spi-code-upstream.md) | Open upstream's members, readiness and effect, what opens under a sync, and the sync range |
| [Service home](spi-code-service-home.md) | [The next move on a failed run](spi-code-service-home.md#the-next-move-on-a-failed-run), the fold of one row into another, Q3's failed sync, and the one-unit ages of its One clock |
| [Security](spi-code-security.md) | What counts as shipped SPI code, shipped upstream code and tests |
| [Threads](spi-code-threads.md) | Ask and Ask about this, the owner marker, and what a pending request is |

The page has no ⌀, ≥, legend or banner. No row or section is washed red, because a Blocked section's border is red already; a red word and its icon's tile are. Overview's rows say more on hover, and the other tabs' rows open in place. Nothing on it counts or lists ports.

## Header

The fork's name and released version, then “⚠ 2 not read” when the read is partial, the pin and Ask. The not-read pill opens Evidence on the fork's gaps. The fork's name opens the repository menu, the same on every tab: its GitHub pages, its upstream project on GitLab, and Copy clone URL ([today's tabs](spi-code-today-tabs.md#the-repository-menu), decision 30). The header has no GitHub or GitLab pill. The header wraps when narrow, as Today's does.

The header has no release PR, next version or template mark. The Release and Template cells and the Release PR row hold them.

## Flow

Today's flow for one fork: the same nine cells in the same places. A value is the word Today's Forks tab showed for that fork and cell before the compact sheet of 2026-12-22, and Environment's is the word on Today's flow: the page keeps Overview's “To review”, says “Stopped” where Forks says Blocked, and keeps its own Template, Release, Dependabot and Other PRs cells. Upstream, Sync PR, Integration, Main and Environment have a second line that says which or when, left out when that fact was not read. Nothing filters, so no cell is pressed.

| Cell | Value | Second line |
|---|---|---|
| Upstream | “0 behind”, “13 behind”, “Running”, “Stopped” | The next sync; how long it has run; when Stopped, the retry or the halt's age |
| Sync PR, Integration | “0”; “1” with a pull request and nothing to do on it; a Today member's word, such as “To review”, “To upgrade”, “To approve”, “Failing”, “Failed” or “Stopped”; “Running” | The pull request; when red, its age; at 0, when the last one merged, as in “merged 1d” |
| Integration, with a sync merged and no cascade | “Waiting” before the next Cascade Monitor, “Didn’t start” in amber after a monitor passed and started nothing | “at 10:00”, “due 10:00” |
| Main | “Passing”, “Failing”, “Running”, “?” | The pull request the result covers and its age, as in “PR #82 · 3h”; the failing workflow, or “re-running” |
| Environment | Its version when ready; “Ready” when another fork is using it; “In use” when this fork is; “Maintenance” | “ready”; “v0.35.10 · 1 busy”; how long this fork has had it; the version |
| Template | “0”, “To dispatch”, “To review”, “Running”, or a Today member's word | None |
| Release, Dependabot, Other PRs | As Forks: “1 · 43d”, “2”, “1” | None |

- A cell takes its Today member's first Status word and its tone, red for Blocked and amber for To do. “Didn’t start” is amber and a failing pull request is red, whichever section holds them. A red value carries “✕” on a filled chip. A member kept from an older read gives its word and no colour.
- Otherwise the first that applies decides the cell: not read, red, its value, running, clear. A cell whose own sources were not all read is never green, and no unread cell reads 0.
- “13 behind” is amber only when a Today member sits on Upstream, and never for one that is in flight or held.
- Running is blue. “Waiting” is grey.
- Main has no Waiting. The workflows that decide main are core's. When none ran for a newer merge, Main keeps its last decisive result and the pull request that result covers. The pull request is the one the run's title names, when the merged pull requests read hold it; otherwise the line is the age alone. The line drops the age, then cuts the name, when it is too long, and hover gives the rest.
- Each open pull request belongs to one station or door.

A cell that holds an Overview row goes to that row, scrolls to it and focuses it, which shows its card. Main Passing opens Runs, “0 behind” opens Upstream and Environment opens its place. “0” is static. An unread cell opens its tab. A triangle is its own link to Evidence, beside the cell.

## Tabs

Overview, Upstream, PRs and issues, Runs, Security, Threads.

| Tab | Its count |
|---|---|
| Overview | “1 blocked” and “2 to do”, the first Status number of each row, summed. A count of none is omitted |
| Upstream | Commits queued outside the open sync PR |
| PRs and issues | Open pull requests and issues |
| Runs | Failed workflows, red only for failures Overview's Blocked holds |
| Security | Alerts in shipped code, as a number without tests. In its section's tone when one is critical in shipped SPI code |
| Threads | Waiting on you in amber, else Working in grey |

- Upstream and PRs and issues, when they lead with Blocked or To do, show that sum in place of their grey count, Blocked in red first, then To do in amber.
- A chip carries “+” when a source that could hide one of its rows was not read, and never for one that could not. The triangle stands in place of an unknown count and beside a lower-bound one: “6+ ⚠”.
- Open pull requests, open issues and Activity are read and marked apart. A failed Activity read leaves a proven open count alone, on the tab and on the flow's doors, and a failed issue read beside six read pull requests shows “6+”.

## What counts

- A fork's count is its part of Today's: the Status its own members hold on Blocked and To do, plus 1 when a template dispatch names it. A line that counts 1 across the fleet counts 1 on each fork it names.
- Overview's chips, its current Blocked and To do and the sidebar's mark are that one sum.
- A Today row that groups forks is this fork's member here, with its own Status.
- A critical rule or package is one action. Security counts its alerts.
- A run or check in flight is under Automation and not counted. Pending requests are not counted. A row kept from an older read is in no total.

## Rows

The grid is Today's, with a 156 px second column. That column is the part of the fork in place of the fork's name: Upstream sync, Sync PR, Integration PR, Main, Release PR, High alerts. The icon is that part, and its colour is the row's state. A failing pull request's icon is red on every tab. A row for a Today member keeps Today's id and Status.

A Blocked or To do row reads, in What:

1. the cause, or the commits for a pull request, as in “10 commits”. It is not Today's What, and a cause that repeats its headline is not repeated
2. in grey, where it failed or what it carries, the retry when one is scheduled, and “3 queued” when a failed or halted sync holds commits outside a pull request, joined by “ · ”. A failed sync that says its retry has no second row in Automation
3. after “→”, on every tab but Overview, the next move, one sentence from core, left out when it only repeats the Status. On Overview it is on the row's card

A halt's or a dispatch's deadline is its When, on Today's chip. Blocked and To do are ordered: red Main, deadlines soonest first, failing, then oldest.

The next move on a failed run is [the service home's](spi-code-service-home.md#the-next-move-on-a-failed-run). A closed row, or Overview's card, prints its first sentence, and the opened row or the card's lines the rest. A re-run in flight shows both attempts, the failed one first: “1 failing” with Attempt 1, “1 running” with Attempt 2, on Overview and Runs. It has no row in Automation.

## Opened rows

The rows of every tab but Overview open in place.

- **Order.** The row's own groups (failed jobs, proof, conflicts, commits), then the pull request's facts, links out, links to other tabs and Ask about this. No link goes to the tab the row is on, or repeats one in Open.
- **Proof.** Proof a row folded in, as in “Deploy lane · failed in attempt 1 · 08:44”, is in the opened row. The environment reads “ready”.
- **A pull request** has one body on every tab: Author, Branch into target, Reviewers, Checks, its labels and its tracking issue, under a grey “PR #77” when the row has groups of its own. Reviewers says none, not read and a partial list apart. Checks says skipped apart, and “No checks reported” for an empty list. It leaves out the checks that say nothing about the request, as everywhere in the app: `license/cla` on one an app opened, where it never finishes, and a `Docker Build` skipped by design. One left with none reads “No checks reported”. The row's own groups may differ by tab.
- **A single alert** opens to its rule and path.
- **Ask about this** is on the rows core has an item for: Blocked and To do, on every tab that draws them, and a Failed run Overview holds. A dispatch, and a pull request, alert or failed run Overview does not hold, has none; the header's Ask is for those. An owned row shows its thread's title and status instead.

## Overview

The sections are Blocked, To do, pending, Automation and Backlog. Blocked's box has a red border, To do's an amber one, and the rest are plain. What finished is not listed: each Automation sync row says how its last run ended, and Runs and PRs and issues hold the history.

**Status is a word when the count is one**, as in “Review” or “✕ Failing”, and a number with its word when it is more, as in “3 open”. None of what is good at none is “✓ Latest”. “2 behind” keeps its number at any count, and so does a count not read whole, with its mark. A failed and a running attempt show both words. The tab badges, the sidebar's mark and the sums do not change. In Backlog and Automation the word is grey, but for what runs, “✓ Latest” and a last run that failed.

**No row opens, and there is no chevron.** Open is the one link out. The rest is on a card that shows on hover, on focus and, pinned, on a click of What:

- **Blocked and To do.** The next move, the row's own groups without their links, then Ask. A failing pull request leads with one line of reason, and the job and step it came from, when core read them. With the job but no reason it says “Cause not known” and names the job; otherwise “Cause not read”. Both have the next move under them. A status posted by the fork's own run is not a reason.
- **A release PR.** “What v2.1.0 would release”, its notes by kind, a repeated line once with “×6”, and at most eight lines, then “and 3 more”. No card when its notes were not read.
- **Alerts** have no card. What names each package or rule once, with “×2” when it repeats. Open leads to Security.

**An Automation sync row** ends its grey line with its last run: “✓ passed 14h ago”, “✕ failed 3h ago” in red, “nothing new”, “waiting for approval” or “effect unknown”, and “last run not read” with the triangle. It says nothing with no run held, or while a re-run hides how the first attempt ended. A failed Sync Upstream is a Blocked row and has none here.

**A lone Backlog request** says its gate in place of “1 open”: “Needs review”, “Needs reviewer”, “Draft”, “Update branch”, “Merge conflicts”, “Changes requested” or “Approved”, or “✕ Failing” in grey before any gate.

A fork Today lists as to dispatch has one To do row, “Template · 1 to dispatch”, which opens Template. A critical alert in SPI code is a row in the section Today gives it. Automation lists every job the flow shows running for the fork and then what is scheduled, none twice. Backlog is Today's Backlog one fork deep: a release PR, its Dependabot PRs, its other PRs and its alerts. Two or more Dependabot or other PRs share a row whose Open is an “n PRs” pill; its card lists each PR with what it is, its gate words and its age. A Dependabot PR says its package and target, as “netty-all → 4.1.142.Final”, as Today's cards do.

When Blocked and To do are empty the calm line is Today's. When threads waiting on you are the only work, it is “1 thread waiting ›” in amber, above “No action found · partial read” on a partial read. A thread does not change the mark.

## Upstream

The Upstream place for this fork, classified once, by the place. The sections are Blocked, To do, pending, Automation, Open upstream and Synced (14d). A section proven empty is left out.

- **Blocked and To do** are Overview's rows for the sync, the sync PR and the integration PR.
- **The Upstream sync row** opens to the commits in a pull request and the commits queued, with links. Commits already on the Sync PR row are one link to it.
- **A sync PR** opens to Needs action, Check in review, Arrives, Dropped with its reasons, and Merge commits.
- **Open upstream** has readiness and effect: near merge, in review, in conflict, not read, newest first within each, then drafts and quiet as one row each.
- **Synced** has one row per sync PR merged in the last 14 days: “2 commits”, “1 synced”, with the commits between sync targets opened under it, or “range not read”, whose opened row says “not asked for”, “failed” or “cut”. An older sync's commits are read last and once, and only in a sweep that put off no other read and met no throttle. It never says “on main”. Its integration, waiting or running, is in Automation.

## PRs and issues

The sections are Blocked, To do, pending, Automation, Backlog and Activity (14d), then “All issues ↗”. Every open pull request and issue is in one section, or rides on its sync PR as its tracking issue. A tracking issue is not counted. Every row opens.

What is the request's title. In To do, Status is the gate, in Today's words. In Backlog it is “1 open” and the gate is grey. A failing check adds “1 failing”, which counts pull requests. Passing checks are not stated.

There are no filters. Open is every section before Activity; merged and closed are Activity; older is on GitHub. A link to a pull request or an issue opens and focuses its row, inside a folded one if need be. One that is not held opens the tab.

## Runs

Failed, then Workflows, whose heading says “14d”, or the age of the oldest run held when a shown workflow's history does not reach back that far.

**Failed** is main's latest decisive result per workflow, passed or failed and never cancelled, or the named branch's for a workflow proved to run nowhere on main. A failure stays until a later decisive result supersedes it or the workflow is gone, even past 14 days, and an unread one stays with the triangle. A pull request's run neither makes nor clears a failure. For the workflow that decides main, Runs shows Overview's failure while it stands. A Failed row uses Overview's cause, links to Overview when Overview has its row, and opens to its failed job and its run. The count, the section's dot and border and the row's icon are red only for a failure Overview's Blocked holds, else grey. The next move stays on Overview.

**Workflows** has one row per workflow, failing first, the rest in one order.

- What is one bar per attempt on main, and any run in flight elsewhere, oldest to newest: grey passed, tall red failed, tall blue running, hollow skipped. A pass is not an event, so it is not green. A bar's name gives the result, the time when known, the attempt, and main or the pull request. It opens its run. Bars that don't fit drop, oldest first. An attempt that was not read draws no bar.
- Status is the bare word of that latest decisive result, and When its time. A workflow that never runs on main names its branch in grey. An unknown result is the triangle, never passed.
- A run in flight on main adds “running 2m”. One elsewhere is grey in What, as in “running on PR #112”. A branch's and a pull request's can both show, joined by “ · ”.
- Housekeeping workflows with no failure share one row with no Status.

Finished pull-request runs are on the pull request's Checks.

## Security

The sections are Shipped SPI code, Shipped upstream code and Tests. A group holding tooling alerts adds “and tooling”. The critical SPI row is first.

The second column is severity, in weight and never colour. A row with several alerts opens to each, with severity, path and age. Mixed severity says the split in grey. A pull request that fixed an alert and was closed unmerged is a grey link on its row, matched by package and manifest directory.

## Threads

The sections are To do (“1 waiting”), Working (“1 working”), Open and Done, then New thread. Each thread is in one section. An Open thread has no Status, or “1 pending” when its request is. Done is one folded row and in no count. The second column is where the thread lands.

## Pending requests

A request a thread opened is a dashed row that opens its thread, until a row of a sweep has its URL: a GitHub pull request on Overview and PRs and issues, a GitLab merge request on Overview and Upstream. A sweep that counts the request without drawing it does not clear it, so a draft merge request stays dashed while Open upstream only counts drafts. Once a row holds it, that row carries the thread's marker. A thread marked done draws no dashed row, here or on Today, though one done by inactivity does. A Template or Environment request shows on Today only.

## Not read

A total backed only by rows kept from an older read is “?”. “7+” is for a current read that proves seven and may have missed more. A merge stays merged, so a kept “1 synced” keeps its number and takes the triangle.

| Not read | The page |
|---|---|
| A list with rows kept from an older read | They sit under “⚠ Pull requests not read · Showing the read from 15:41”, a line inside the section's box directly above those rows and no others. On Overview too. They are in no total |
| A list with no rows kept | Its section keeps its heading: “⚠ Open upstream not read”, linked to Evidence. So for Activity, Synced, Workflows and each Security source |
| A scheduled sync's runs | Its Overview row says “last run not read” with the triangle |
| Part of the sync history in the last 14 days | Synced carries “+” |
| Everything that could hold a Blocked or To do row, with none found | “No action found · partial read”, and only when no such row is current or kept |
| GitLab | GitHub's sections stand, and the reverse |

On a first read the page says “Reading search.” and draws no flow.

## Sidebar and Find

A pinned service has one mark: the red blocked or amber to-do count, the triangle, the blue refresh while work runs, or the check, in Today's order and with its sentence on hover. A Find result has the same mark. The fork's threads nest under its pinned row.

A service result opens Overview. Under a service, Find lists its open pull requests and issues by number or title, then its tabs with their counts. Choosing a pull request or an issue opens and focuses its row on PRs and issues.

## Narrowest centre

At 520 px the grey counts and the chip words drop, so the six tabs stay on one line. Red and amber numbers, waiting threads and the triangle stay. When the bar still overflows it fades at the edge with more tabs, scrolls, and keeps the selected or focused tab in view.

## Reading homes

| Area | Home |
|---|---|
| Service page | PS-02 exempts the route from the Briefing and Releases field walk |
| Upstream sync detail | The flow's Upstream, Sync PR and Integration cells. Upstream holds what is queued |
| Repository fields | PRs and issues, and Security |
| Reading and Attention | Overview lists the fork's rows, and Today keeps the member |

## Left for later

- Re-run failed jobs, on a row's card or an opened row, arrives with M4, under the service home's rules and card. Declining or approving the card returns focus to the row.
- Sync now, on the Upstream sync row, arrives with M4, with Upstream's eligibility and card.
