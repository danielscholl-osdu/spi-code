# Today

The mock is [spi-code-today.html](spi-code-today.html). Open it directly from the file; its controls switch read, flow, theme and width states, and a hash selects a combined state. Sample data is illustrative.

This page owns Today: its header, fleet flow, Yours and Forks tabs, rows, counts, not-read mark, sidebar marks and narrow layout. Where the mock and this page differ, this page wins.

## What Today answers

In a few seconds: is anything broken, what is mine to do now, what is running or coming, and can I trust what I am reading? Every word on screen does work. Nothing explains the interface.

## Colour

Red means blocked, failing or stopped. Amber means attention is needed: to do, not read or maintenance. On the Forks sheet an outline is a step below its fill: an amber outline is a routine step, and a light red outline marks a human-required issue. Blue means running now. Green means a complete read came back empty or good. Grey means nothing to act on now. Teal means a link, the selected tab or a new dot.

Use the existing tokens only. Text in a tone sits on that tone's surface or passes AA on the page's surface.

## Header

“Today” and the date, then an amber pill “⚠ 3 not read” when the read is partial. The pill opens Evidence on all gaps. The header has no read time, fork count, progress or Read again: the sidebar's footer sweep says when the last read was and how a running one stands, and starts one (PRD EV-03).

The tick stays visible while reading again. No read status uses ⌀ on Today.

When Blocked and To do are empty, the first line is “No action needed”. While reading again it keeps that line with muted “as of 15:21”. A partial read says “No action found” with “partial read” and an amber alert triangle. A first read says “Reading the fleet.” Maintenance alone is not an action.

## The fleet flow

The shape never changes; only colour does. Upstream, Sync PR, Integration, Main and Environment are always boxed, at fixed sizes. Template, Release, Dependabot and Other PRs never are. Arrow lengths, the tile size within each group and the value weight stay fixed. There are no filled cell tints.

Every cell has an icon tile. The icon is the station or place; the tile carries its state. Red or amber colours the tile, the value and a boxed cell's border. In a cell, state is ordered red, then value, then running, then clear. Green appears only for a complete read that came back empty or good.

- Upstream reads “0 behind”, “13 behind” or “3 stopped”.
- Open pull-request counts are bare values: “0”, “13” or “8 · 6 failing”. Screen readers also hear “open”.
- Template reads “7 to dispatch”; Sync PR and the other counts follow the same `<number> <word>` pattern, such as “13 waiting” and “1 running”.
- Main reads “13 passing”; a failure reads “2 failing” over “11 passing”; a running read reads “12 passing” over “1 running”. `passing` and `failing` replace `green` and `red` as Main words on Today.
- Environment shows the version alone when good, with “Ready” for screen readers. When it is not green, it reads “Ready” over the version and busy lanes. Maintenance reads “Maintenance” over the version in amber.
- Main is a readout, never a destination button; a failing Main still filters Yours.
- There are no chevrons in the flow. A clickable cell shades on hover and its title names the destination.
- A small teal dot on the corner of the Dependabot or Other PRs tile says a PR opened on a fork since the last look on an earlier day. The tile stays grey and the count stays bare; hover and the accessible name say “2 new since 11-27 17:40”. No other cell has one.
- The lane label is “Direct to main”, in sentence case.

### Destinations and filters

Upstream and Environment open their places. Template opens its tab. A door opens only when it has a target.

A red or amber cell filters Yours, including a failing Main. Sync PR, Release, Dependabot and Other PRs filter Yours whenever they hold a PR. The pressed cell gets a dark outline; pressing it again shows all. A filter draws one row per PR: Sync PR keeps its To do and Blocked members, each a fork's row with its own PR, and hides pending requests and Backlog; Release, Dependabot and Other PRs keep only their Backlog row, drawn as one row per PR with its fork, what it is, “1 open”, its PR and its age. Other flow cells do not dim. The filter's own scope, such as “Integration · 8 waiting”, sits at the right of the tab row beside “Show all”. The Yours tab keeps fleet totals while a filter is active.

The flow keeps the same reading width on both tabs, so it does not move when the tab changes.

## Not read

A small amber `alert` triangle sits beside a cell label. Separately, the value reads `?` in amber when nothing was found but not all was read, `12+` for at least twelve, and “Not read” on Environment. Its tile is grey.

Hover or focus names what was not read. Click opens Evidence for that one item. The target has about a 25 px hit area, is reachable by Tab, has its own link and is never nested inside another link.

The header pill “⚠ 3 not read” opens Evidence on all gaps. There is no “Not read” line under the flow and no ⌀ on Today. `At least` applies everywhere the same count appears: flow, tab chips, sidebar marks, rows and Forks.

A Yours row is marked only when its own source was not read.

## Tabs

There are two tabs: Yours and Forks. There is no Activity tab and no right-hand column.

- **Yours** carries the split as counts, for example “3 blocked 15 to do”. A count of none is omitted.
- **Forks** shows “8 stopped” for the whole fleet when any fork is stopped.

Counts on the tabs and sidebar are the sum of `Status` over Blocked and To do. An operation whose Status is one thing counts 1: one critical alert across 13 forks counts 1, and provider changes count 1 on Upstream because their changes are counted there.

## Yours

Sections appear in this order:

1. Blocked
2. To do
3. pending
4. Automation
5. Backlog
6. Activity

The sections share one table. A solid dot is red for Blocked, amber for To do, blue only when Automation is running, otherwise grey. The pending box has an accessible name.

The columns are:

- **icon** — part of the flow's vocabulary; red in Blocked, amber in To do, blue for running work, otherwise grey
- **Where** — one fork or “n forks”
- **What** — a noun, with grey detail beneath
- **Status** — `<number> <word>`, with a right-aligned number and an optional second pair
- **Open** — a link, or a pill whose card holds a fork's several PRs
- **When** — relative time, with the exact time on hover; a deadline chip replaces the age and moves age to hover. Relative times refresh each minute.

The What, Status, Open and When headings sit on the first section's heading line. They are hidden at the narrowest width.

### What counts

- A row that says “n forks” counts n.
- One operation across many forks counts 1 when its Status is one thing.
- A rerun or check still in flight is not the maintainer's yet. It appears under Automation and is not counted.
- Pending requests are not members.
- A red Main becomes one Blocked row, “2 forks · Main · 2 failing”, and is counted on Today.

### An open sync PR

A fork with an open upstream sync PR has one move, the PR's own: review it or fix it.

- An os-core-common bump the PR is proved to hold is part of that move. It raises no Upgrade row and no step to upgrade the fork first.
- The PR's row, or its fork's line on the row's card, says the version the PR's tree ends on, as “brings os-core-common 10.1.0”. The Forks tab's Sync PR card says it after the next step. The version comes from the upstream commit the PR syncs to and that commit's first parents. A release branch can name a version its merge into upstream's main drops, so a version only such a branch names is not said. Nothing is said when a commit on that path was not read whole.
- The app asks this of each bump, from the bump's own commits. A bump the PR is not proved to hold is its own Upgrade row, and one the PR holds never hides it.
- A Java bump always keeps its Upgrade step, because the fork pins its own Java version.
- When the sync run opened or updated the PR and only its Sync Build failed, the PR is Failing with “fails Sync Build” and links the PR. No Sync failed row is raised for that run. When the PR or the failed job was not read, the run's own row stays.
- A sync run that stopped at “Check for active cascades” raises no row. The cascade in flight already says what the fork waits for.
- While a cascade is active on a fork, the next sync skips it, so none of its rows is due then.

Queued commits that share a second are placed by the order GitLab's compare returns them. Commits whose times contradict that order prove nothing.

| The sync PR | Its checks | What Today says |
|---|---|---|
| None open, or not read | | Upgrade, due at the next sync unless a cascade is active |
| Holds the bump | Passing | Its Review, with what it brings |
| Holds the bump | Failing | Its Failing with the cause, and what it brings |
| Holds the bump | Running | Its own wait, with what it brings |
| Not proved to hold the bump | Any | Upgrade, and the PR's own move apart |

### Rows

- No row on Today opens in place, and there are no chevrons or folds. A group's Where is an “n forks” pill, amber in To do and red in Blocked. Hover, focus or a click on it shows a card: the row's next step, one line per fork with its PR and age, then Ask about this. A click pins the card; Escape or a click elsewhere puts it away. A rollout's card adds the forks with no open sync PR.
- A row of one fork shows its next step in a card on its What, with Ask about this.
- Ask about this on a row of several forks starts a Program thread; on a row of one fork, a thread in that fork.
- An alert's card leads with its next step. Its foot says how many open vulnerabilities it holds, such as “26 open vulnerabilities in SPI-owned shipped code”.
- A card that is showing fits its pane again when the window or the pane resizes.
- A link that used to open a row now marks it: the row scrolls into view and is outlined until a click elsewhere.
- Deadlines come first in Blocked and To do, soonest first. Failing rows follow, then the rest, oldest first.
- A deadline is a clock chip on its row: “Tue 02:00”, red in Blocked and amber in To do, with the reason on hover.
- A proved cause follows the headline in muted text.
- A row whose own source was not fully read carries a small amber alert beside When. That link names the missing read.
- A teal dot marks a row that holds something new. New means since the last look on an earlier day, so the dots last all day and Friday night’s work is still marked on Monday. With no earlier look there is no dot. It is not a count and not an action: it changes no figure, chip, sidebar mark or “No action needed”.
- A rollout row draws its bar across its forks, with the tally beneath.
- › is never a separator in copy.

### Automation

Automation lists every job the flow shows as running, then scheduled work. Running and scheduled rows use the flow's own words, such as “0 behind” and “0 to dispatch”, and are ordered by time.

The scheduled Upstream sync row counts the forks the next run will try, which leaves out a fork with an active cascade.

### Backlog

Backlog holds work a person can take later, on forks only: osdu-spi's PRs live on Template and osdu-spi-stack's on Stack. It has four rows at most: Release PRs, Dependabot PRs, Other PRs and High alerts, with Issues when a fork holds one. A row's Where is a grey “n forks” pill whose card lists what it holds:

- Release PRs: each fork's release PR and its age.
- Dependabot PRs: grouped by package family and target version, as “netty → 4.1.142.Final”, when the same bump is open on two or more forks; then Others, one line per fork with each PR and its package.
- Other PRs and Issues: grouped by title, the title on most forks first.
- High alerts: forks by count, most first, with the SPI and upstream split above them. Alerts kept from a list this sweep did not read have a line of their own, “3 open, not read this sweep”, and are in no count of alerts. The pill and the number cover the same repositories: the forks when any fork has a high alert, read or kept, otherwise osdu-spi and osdu-spi-stack. One is named and several are counted, each once. osdu-spi and osdu-spi-stack beside a fork are lines in the card and in neither the pill nor the number, so one alert on file and three on osdu-spi-stack read “file”, “1 open”. The pill opens the card when it has more than one line or any kept alert. When every alert the pill covers was kept, the row reads “? open”, and for several repositories the card starts with how many the last read found, “26 open, not read this sweep”.

A row of one fork names the fork; its Open is the PR, or an “n PRs” pill with the same card when it holds several. A remainder counted above, such as “2 more in To do”, sits at the card's foot.

The alert row is named **High alerts** and reads “121 open”, with no colour. Hover or focus gives “24 SPI · 97 upstream”. A critical alert in SPI code stays its own item above it. Backlog rows show their oldest age.

Dependabot and Other PR rows carry the new dot for a PR opened since the last look on an earlier day; hover says “2 new since 11-27 17:40”. A PR whose repository’s pull requests were not fully read is never marked. These rows count forks only; program repositories' PRs never add a word or a dot to them.

An open osdu-spi-stack release PR is a To do row, as osdu-spi's is, and counts on Overview and on Stack.

The rows and cards are on the [Overview canvas](https://claude.ai/artifact/M81VUwqREfkUGRvywBZbh2).

Human-required issues remain in Backlog.

### Activity

Activity lists only what ran. Its heading carries a grey clock and the read window's length, such as “4m”; hover says “Since you last looked, 13:10”. With no seen time it reads “24h” and “The last 24 hours”. A red or green result word is coloured while the row's icon stays grey.

## Forks

The sheet takes the full centre width, with no cap. Its columns are Fork, Upstream, Sync PR, Integration and Main, then, past a 2px line, Template, Release and Backlog. Forks that hold something come first, a fork with anything in Backlog among them. Forks proven to hold nothing but a release PR come last, with no rule between. No row opens and there is no fold. The sheet is the “Forks tab, compact” board of the [Overview canvas](https://claude.ai/artifact/M81VUwqREfkUGRvywBZbh2), settled 2026-12-22.

Upstream and Main show state: “0 behind” and “✓ Passing”, or a red “✕ Failing” for Main. Sync PR and Integration show an open count or a word, in three weights:

| Weight | Words | Means |
|---|---|---|
| Solid red | “✕ Blocked”, “✕ Failing” | Nothing moves until someone acts: a stopped Upstream, a stopped cascade with no integration PR, a row in Overview's Blocked, or a red sync or integration PR |
| Filled amber | “Didn’t start” | Something to look at: a cascade that never started |
| Amber outline | “Dispatch”, “Upgrade”, “Review”, “Approve” | A routine step that waits on you; the word drops Overview's “to” |

An Integration cell with an integration PR or a failed run opens a card like Sync PR's, and the cell shows its age, as “Approve · 3d”. The Forks tab's badge counts the forks with a Blocked cell or a failing Main, as “2 blocked”, and names them on hover. A failing sync or integration PR is To do's, so the badge leaves it out.

Template, headed with the layers icon, reads “✓ Latest”, or the short osdu-spi commit the fork is on, in amber; hover says how many commits it is behind the target. A rollout's step or a running sync shows its word instead. Release, headed with the tag icon, reads the version its open release PR would cut and the PR's age, as “2.0.1 · 4d”, from the proposed version or else the PR's title, or “Open” when neither names one, and a grey 0 with no release PR. A not-read cell reads “⚠ ?”.

Backlog, headed with the inbox icon and no key, is as wide as its widest cell. It shows each kind with its icon and count: Dependabot PRs and other PRs, a thin divider, then the issues: a human-required issue as a light red outline with the person icon and its count, upstream sync issues with the Upstream icon, then any other issue. An issue labelled both human-required and upstream-sync counts once, as human-required. A kind with none is left out; a cell with none reads a grey 0. Its accessible name spells each count out, as “3 Dependabot PRs, 1 upstream sync issue”.

A Sync PR, Integration, Release or Backlog cell with something open opens a card on hover, focus or click, the same card Overview uses. Sync PR's is headed “`<fork>` · sync PR” (or integration PR, release PR) and lists each PR as a link pill with what it is and its age; the sync PR line names its next step, and a release PR line its title, or “Release PR” when the sweep has none. Backlog's card lists its Dependabot PRs, its other PRs and its issues under those headings, each issue with its kind's icon. A pull request a thread opened that no sweep has read yet is a dashed line under Other PRs, its thread's title and “pending, not yet in a sweep”, and a dashed count in the cell. Backlog's card aligns to the cell's end, and cards in the lower half open upward. A link that names one fork's PR marks that fork's row and focuses the card that holds it.

The fork name opens its [service page](spi-code-service-views.md). Fork names never break at a hyphen.

## Sidebar

Today, Environment and Template carry marks:

| Precedence | Mark |
|---|---|
| Count | A red blocked or stopped count; otherwise an amber To do count |
| Wrench | Amber for maintenance that needs attention |
| Triangle | Amber when the place was not fully read |
| Refresh | Blue while work runs; Today keeps its check when no action is needed |
| Check | Green when the place is good |

There is no mark on a first read. Every mark has its sentence on hover and in its accessible name.

Today's check appears exactly when the page says “No action needed”. Environment and Template use the same mark precedence. Template is green once every fork has merged the target: every fork is read, nothing remains to dispatch or review, nothing is checking and there is no open template PR. Verification stays on the Template page and does not hold the check.

Upstream's mark is [Queued's](spi-code-upstream.md#queued) blocked count in red, else its to-do count in amber, else the near-sync clock, else nothing. Template's count is the flow's count.

## Narrowest centre

The flow folds below 945 px of its own width. It keeps its rail at 520 px: each lane ends in its own → into the rail down the right edge, the rail turns along the bottom and one ↓ lands on Main, then one → leads from Main to Environment. No arrow sits under a door.

At 840 px a second Status pair aligns under the number. At 520 px Status sits directly under Where and a second pair wraps under it. Rows use two lines: fork and headline, then Open and When. The tab row wraps, putting the filter scope and “Show all” on a second line.

## Left for later

- The alert trend, such as “4 new this week”, waits until core keeps a baseline.
- ⌀ on places other than Today, Upstream and the service page is later work.
