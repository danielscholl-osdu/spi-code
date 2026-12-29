# Template

Today's Template tab shows where the template rollout stands: which template commit each fork has, what moves next, and what osdu-spi itself holds. The tab is read-only. A rollout is run from the [Rollout page](spi-code-rollout.md), or from its thread while the sweep carries no such page, as [rollout phases](spi-code-rollout-phases.md) describes.

The tab holds four things, top to bottom, and nothing else: the name line, the Timeline, Next move and osdu-spi's own table. Core computes every word, count and group; the window draws them. A count that may be short carries `+`, and something not read says not read.

## The tab is read-only

- No button on the tab changes anything: no merge, no sync, no approval, no typed card. The tab links to GitHub, links to the rollout, and offers Ask about this.
- The operator gives every review on GitHub. No tool submits an approval.
- The cards that send anything are raised and decided in a thread: the rollout's phase cards in the rollout thread, and the single-fork `sync_template` and `merge_pr` cards in the thread that raised them ([threads](spi-code-threads.md)).

## The target

What matters to the template system is which template commit each fork has, not the release version.

- The target is the newest osdu-spi commit that reaches forks. A commit that changes only osdu-spi moves main but not the target, so it neither resets the rollout nor renames it.
- A pull request carries the target when its template marker is at or past it.
- A fork whose only changes ahead are osdu-spi's own is current.
- A fork that Sync Template would still change (a CODEOWNERS or NOTICE plant, a Dependabot re-render, a dropped file) is behind, with that reason.
- A fork not read is never placed as current or behind.

## The name line

`osdu-spi` opens the repository menu. Then a pill with the template's version: the newest release, plus `+` and main's short SHA when main is past it, as `v2.0.0+dd100f6`. It never says `main`. A fork's version reads the same way: the newest release it has all of, plus its own commit when it has more.

The state sits at the right end of the line. It is one of:

| Word | When |
|---|---|
| Not rolled out | With rollout phases on: no phase has ever started for the target, and not every fork has it on main |
| Rolling out | Any fork still lacks the target, or its merge is not settled on main |
| Current | Every fork has the target and its merge is settled on main |
| Not read | The rollout was not read; the word links to Evidence |

The state never says Stopped, Held or Ready. A failure shows as a red group on the Timeline and a red row in Next move, and the state stays Rolling out.

Its hover and focus card says `Started` with the day and time and how long ago while it is moving, or `Finished` with the day and time once it is Current. The clock starts when the target landed. A newer target that lands mid-rollout keeps the earlier start while a stop stands or a merge made since is not settled.

## The Timeline

One line of nodes, oldest on the left, with SHAs and tags as angled labels.

- **What is drawn**: commits that reach forks, releases, and latest. A commit that changes only osdu-spi is never a node; it appears only in the hover of the release or latest that holds it. The one exception is the oldest commit read: with no node before it, the line starts there.
- **Latest** is the target and everything after it. When a release falls inside it, it reads `latest · v2.1.0` and carries a small tag.
- **Where it starts**: the older of the oldest placed fork's commit and the newest release that latest does not hold. While latest is itself a release, the line still starts at the release before it.
- **Hovers**: a commit lists its pull request and title. A release lists every pull request since the release before it, the release pull request first. Latest lists what it holds, newest first. A card opens on keyboard focus and stays open while the pointer is on it.
- **Key**: `commit` and `release` always, then `behind`, `verifying`, `failed` and `not read`, each only while a group on the line is in it.
- **Width**: the line never scrolls sideways. Past eight nodes, a run of commits that no fork sits on folds into one node, `n commits`, whose hover lists them. A node a fork sits on, a release and latest are always drawn.

Core reads the newest releases and the first-parent changes between them and past the newest one. A fork older than that still starts the line, from its own compare. When the history was not read the card says Not read with Evidence, and Next move still lists every fork.

## Forks on the line

A fork hangs under the newest drawn node whose changes it has all of. A fork whose commit is not a node hangs on the node before it and keeps its own commit in the hover. A node can hold several groups, one per state:

| Group | Colour | Label | Means |
|---|---|---|---|
| current | green | `12 forks` | Has every change that reaches forks, and its merge is settled on main. Not "deployed". |
| behind | amber | `1 fork`, or `1 behind` beside another group | Lacks a change that reaches forks |
| verifying | blue | `1 verifying` | Merged; its main run is not settled |
| failed | red | `1 CI failed`, `1 checks failed`, `1 sync failed` | Its main run, its pull request's Validation or its Sync Template run failed |

- A fork that merged and whose main run is red or unsettled is never green.
- A group's hover lists one fork a line, with the commit its marker names and its pull request.
- A fork not read, or whose commit is not on main's line, is never placed. It is counted in a dashed `n not read` pill off the right end, with its reason on hover.

## Next move

The header reads Next move, then the link to the rollout, then Ask about this.

- While the sweep carries the Rollout page the link reads `Rollout <short SHA> ›` and opens [it](spi-code-rollout.md). Without one it opens the rollout's thread.
- The thread's link reads `Plan rollout ›` while no phase is sending for the target: none has started, or the last one ended. Otherwise it reads `Rollout <short SHA> ›`. It is gone once the state is Current. No link sends anything.
- The header has no next-sync chip.

One table, To do, Version, Link and Status, holding every fork that is not green on latest and, last, osdu-spi's release pull request. Most urgent first: failed, not read, behind, verifying, the release pull request. Among behind rows, Merge comes first, then Review, then the rest.

| Row | Link | Status |
|---|---|---|
| Main run failed after the merge | `CI run` | `CI failed on main`, its age, red |
| Validation failed on the pull request | the pull request | `checks failed`, its age, red |
| Sync Template failed, no pull request | `Sync Template run` | `sync failed`, its age, red |
| Not read | Evidence | `not read` |
| Pull request open | the pull request | its checks, its review, then what else holds it, as `checks passed · review required`, and its age |
| No pull request | none | `no PR`, `· environment held` when the environment holds it, and when the next scheduled sync opens one |
| Syncing | `Sync Template run` | `syncing` |
| Merged, verifying | `CI run` or the merged pull request | `CI running`, `CI not started`, `no CI run` or `can't read CI`, blue |
| Release pull request | the pull request | `open` or `draft`, its age |

An open pull request that carries the target names its move first, in To do:

| Move | When | To do | Status lead |
|---|---|---|---|
| Merge | approved, checks passed, and no hold but `mergeability not read` | `Merge 2 forks`, `Merge partition` | `approved`, in green |
| Review | review required, checks passed or running | `Review 15 forks`, `Review partition` | `review required` |

- Behind forks on one node with the same move and the same checks word, or else the same words, are one row, as `17 forks`. A hold only some of them have does not split the row: Status names the holds every member shares, and a hold only some have is on that fork's line and in the row's hover.
- A grouped row opens to list each fork with its commit and pull request. While the header links to the rollout, the row's name opens the same place instead.
- `mergeability not read` never reaches the Status words, since GitHub works out mergeability only when asked. It is in the hover, and the fork still reads Merge.
- With no row left and forks still to release, the card reads `Release the forks`, how many are on latest and how many have released, and links Fleet Release.

The rollout thread draws this table with the same renderer for its own forks, with an Action column ([threads](spi-code-threads.md)). The tab's copy stays read-only. The next move on a failed run is on [the service page](spi-code-service-views.md).

## osdu-spi's own table

osdu-spi's own pull requests, Dependabot pull requests, issues and alerts share one table in Overview's form: Blocked, To do, pending and Backlog, as core homes them.

- An Alerts row in Backlog opens Security at osdu-spi's repository pile.
- osdu-spi's runs are in the repository menu's Actions. When they were not read, or only partly read, a Backlog row says so with Evidence.
- No repository column, tags, self-link or thread list.

## Links

A link out is the app's link pill and nothing else: a pull request in the accent colour with the pull-request icon, an issue in the work colour, a run in muted ink with the play icon, each ending in ↗. A link inside the app is the place link, as `Security ›`.
