# Releases

The Releases tab shows what the next release holds, and is where one will be cut. Releases is a tab of [Today](spi-code-today.md); its chip and its New thread control are Today's, and it carries no to do count. Core sends every word and number; the window draws them.

A release here is the fleet's. Each repository versions itself through its own release PR, and osdu-spi's `fleet-YYYY.MM.DD` release records a day's versions in a bill of materials. A milestone is the release where every repository takes the same new major.

## Last release

"Last release 2.0.0", then its date and how many services its bill holds: "1 December · 13 services". A service the bill leaves out is not counted. The release is named by the version when every service in the bill shares one, and by its date alone when they differ. Two pills open the release notes and the bill of materials on GitHub.

- A release whose bill was not read yet says "bill not read" where the count goes.
- With osdu-spi's releases not read it says "Last release not read", and with none, "No fleet release yet". Neither has pills.
- A line under it names each service released since that bill, with its version. It is left out when there is none. The stack releases often and is never on this line.

## Next release

How many release PRs are open: "19 release PRs open, 17 services and 2 shared". The number takes a "+" when any repository's list of PRs was not read whole. Below it are the lists, each in the fleet's order, the order the bill uses. A repository with no open release PR is on none of them, and a list with nothing in it is left out.

| List | Holds | A row says |
|---|---|---|
| Code changes | Every release PR with a line that is not upkeep | Each such line once |
| Changes not read | A release PR whose changelog was not read, and one that would be a first release or upkeep but is kept from an earlier read | "Changelog not read" or "From an earlier read" |
| First releases | A repository that has never released. This wins over the other lists | "First release", and any breaking change |
| Upkeep only | Release PRs with nothing but upkeep, folded behind Show PRs | One sentence for them all, naming the kinds present: "Syncs, notices, tests and CI only." |
| Shared by every service | osdu-spi and SPI Stack | Each line that is not upkeep, with its scope: "build: …". With upkeep only, the kinds |

Every row also has the next version, the PR's pill and how long ago the PR opened. A breaking change is marked, and so is a new major. A service's name opens its [service page](spi-code-service-views.md).

**Upkeep** is an allowlist: syncs, notices, chores, tests, CI, docs and style. A feature, a fix, a performance change, a dependency, a revert, a refactor, a build change, a breaking change and any heading core does not know are all code. The kind comes from the changelog's heading and never from the commit's scope, except for three that core knows by the line itself:

- A dependency bump is code under any heading.
- A notice refresh and a template sync are upkeep under any heading.
- "Sync upstream changes from e6a322d4" is upkeep only when the commit it names is another line of the same changelog, since that line then says what came in. Otherwise it stays, because it is the only sign of the change.

The lists are as good as the changelogs. A change no commit message mentions is on none of them.

**What a PR waits on** is under its pill when it is something to act on or to wait for: a failing check, merge conflicts, changes requested, a draft, a branch to update, checks running, or a gate that was not read. An open PR waiting for review says nothing, because every release PR waits for the maintainer. "GitHub blocks the merge" is grey for the same reason: it is how the stack's release PRs wait. The folded list says how many of its PRs have one of the others.

A repository with two open release PRs has a row for each, both marked "2 release PRs".

With no release PR open, the tab says "No release PRs open." It says so only when every repository's PRs were read. A repository whose PRs were not read is named above the lists, and is never shown as having no release PR, as a first release or as upkeep.

A release PR's changelog is read again in the first sweep that finds the PR at a new head, and the releases are read again in the first sweep that finds a new one, so a cut release shows within a sweep.

## Cut a release

The button opens a panel over the tab with one choice, and under it every repository with its version now and next. "none" is a repository that has never released.

- **Release** merges each open release PR. A repository without one is skipped, and is not listed.
- **Milestone 3.0.0** takes every service, osdu-spi and SPI Stack to one major above the highest any of them has released. It says "Cut a milestone after OSDU freezes a release." When any of their releases was not read, the version is "not known". A fleet release's tag is never read as osdu-spi's version.

The panel repeats what a PR waits on, but not that GitHub blocks it. A repository with two release PRs has no single next version, and says "2 release PRs".

The button at the foot, "Cut release" or "Cut milestone 3.0.0", is disabled, with "Not in the app yet" beside it. This is the one exception to the window's rule that a feature that is not there takes no space: the maintainer asked for the panel first, to settle what a cut does before the app does it.

## Old links

A link to a release month, or to a section the tab used to have, opens the tab. The release months, the full changelogs and the shared component versions are still collected for Copilot's tools, which answer from them in a thread.
