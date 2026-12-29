# Rollout

The Rollout page shows one template change on its way to every fork, one bar per fork, and is where it is approved, sent and merged. A template change has to reach every fork of osdu-spi: a sync opens a pull request (PR) on the fork, its checks deploy to one shared environment, a person approves it, it merges, and CI on the fork's main deploys again. Core works out every state, word and press on the page and hands it over as one `RolloutPage`; the window keeps only the layout, the selection and the slide.

## What the maintainer has ruled

1. Its own page, not a thread. Little prose. State is shown by shape, position and fill, not by lists of names.
2. A person can approve from the app, and an approval can start the merge. Approving is very easy.
3. When one fork fails, the others carry on.
4. The app runs the merges in batches. Storage, indexer and search never go together. Not slow for the sake of it.
5. Clicking a bar shows that PR. There is a manual way and an "orchestrate for me" way.
6. Stateless: the app works out where the rollout is from GitHub when it opens, and keeps little beyond the orchestrate switch.
7. Another handful of services must fit.
8. osdu-spi is not changed.
9. Activity is always shown, newest at the top, with the name of who did each thing.
10. The time bar stays, always shown, with only Start and Finish. No time beside the headline.
11. A rollout may sit partway for days, on purpose.
12. It should still feel like SPI Code.

## The page

Drawn with the app's own parts: the real top row and sidebar, colour roles so all four looks work, no text larger than 24 px, at most 960 px wide. The card, its bars and its labelled facts are this page's own; every other rule of [the window](spi-code-window.md) holds.

One card: a headline with the count done; one bar per fork in a fixed place; a count for each state present; the time bar. Selecting a bar opens its facts under the time bar. Below the card, Activity.

- **What the headline names is already selected**: the forks to approve, or the first fork in rollout order that needs a person. So the usual next step takes one press. A selection the person made is never changed by a read; Escape goes back to the headline's. The bars marked, the facts, the control and what it sends are always the same forks. While the pointer or focus is on the control a read changes none of them, with one exception: a held approval keeps the exact PRs and heads it showed, and once any of them is no longer up for approval at that head, what the page offers now takes its place, and if that is another verb or takes in another fork it is off until both have left. After a press no other button takes its place until both have left. Undo and the approving count show at once all the same.
- **One place to act: the top right**, on what is selected. Only Approve acts on many forks. Every other press is for one fork and names it: `Re-run storage`. A button that cannot be pressed keeps its verb and says why: `Re-run after indexer`.
- **Every press that sends waits out an 8-second Undo**, the app's usual length, in the same spot, with the press's own words beside it. Nothing is sent before that. Closing or reloading the window ends it, and no new press is taken until the window is back. A link opens at once.
- **Click a bar** to select it, **click a count** to select every fork in it, **hover or arrow keys** name a bar. Bars never move.
- **Read only**: when presses cannot be sent the page has no Auto switch and no press but links. Before the first full read it draws the bars empty, with no count, time or activity; with nothing read at all it says `Rollout not read`.
- **Room** is judged by the centre, which can be 520 px with the sidebar open. When a bar would be under 18 px, bars take two rows. Under 760 px the facts wrap, and a long headline wraps above the button.

**Colour**: green is done, blue is running or will go by itself, amber needs you, red failed, grey waits or was set aside, accent is only selection and actions. Each state also has its own mark or fill.

### Who has a bar

Every fork that takes the change **T**: the newest osdu-spi main commit that changes what forks take. This is core's existing rule (`member` in `forkFacts`).

### What a bar says, and what can be done

The first line that holds, read from the top.

| Bar | When | Press |
|---|---|---|
| Not read (dotted, `?`) | a read this fork needs is missing, or older than 12 minutes | none |
| Merging, Checking | the app sent it something in the last 10 minutes that GitHub does not show: a merge or main re-run is Merging, a sync or PR re-run is Checking | none |
| Stuck (amber, `…`) | that send does not show after 10 minutes, or GitHub refused it; its facts say why, in the app's own words | the same send again |
| Taken out (grey, back arrow) | main does not carry T because a person reverted it here, or closed a PR for T unmerged, and no PR for T has an approval at its head since. Work still running on it counts for a place | Open PR ↗, when one is open |
| **Main carries T** | as core settles the merge (`settleMerge`) | |
| Done (full, tick) | main CI passed, a later run is core's proven repair, or it is proved not to run | none |
| Merging (rising, upper half) | main CI, or a newer run on main, is running; or none has shown and the merge is under 10 minutes old | none |
| Failed (red, `!`) | main CI is red | Re-run, if that run is for main's head; else Open run ↗ |
| Stuck | no main CI 10 minutes after the merge | Open Actions ↗ |
| **An open PR on T** | | |
| Checking (rising, lower half) | a sync is rebuilding it; its checks are running; or none has shown and the push is under 10 minutes old | none |
| Stuck | no checks 10 minutes after the push | Send again |
| Failed | its Validation run failed at this head | Re-run |
| Blocked (amber, `×`) | behind main, or a conflict | Send again |
| | draft, changes requested, an open conversation, auto-merge on, any other failed check, anything under The PR itself (see Approving), a review that did not count (`Needs a code owner`), or approved and GitHub still says blocked | Open PR ↗ |
| Approved (half blue, thumb) | an approval at this head, and GitHub's decision is Approved | Merge, unless Auto will |
| Different (amber, `≠`) | checks passed, not approved, and it is not exactly the template | Open PR ↗ |
| To approve (half amber, `=`) | checks passed, not approved | Approve |
| **Neither** | | |
| Checking | a sync run for T is going, or ended green under 10 minutes ago | none |
| Failed | the newest sync run for T failed or was cancelled | Send again |
| Stuck | the newest sync run for T ended green over 10 minutes ago and left no PR | Send again |
| Unsent (dashed) | **no** sync run has begun on this fork since T landed, and the app has sent none | Send |

GitHub says `BLOCKED` for every PR that only lacks a review, so that alone is never Blocked. It says `UNKNOWN` while it works out whether a PR can merge: it is asked again, and no merge is sent until it is known; after 10 minutes it is Blocked.

**Slow** (amber edge, clock, Open run ↗) sits on top: the run has gone past twice its usual time and at least 60 minutes. **Waiting** (grey, pause) replaces Approved and Unsent when rule 3 puts the fork after one that is Failed, Stuck, Blocked or Slow.

**Taken out** matters because the nightly sync opens a new PR for that fork. It is a person's choice, so it asks for nothing, holds nothing back, and is never in the group to approve. Approving that PR on GitHub, or reopening the closed one, brings it back. The automation always opens a new branch and has not closed a PR unmerged on the forks checked, so both are a person's act.

### The headline

First that holds:

1. `Done`, when every fork is Done or Taken out: `23 of 24 done`
2. `Not read`: osdu-spi, or every fork that is not Done, is not read
3. `storage failed`, or `3 failed`
4. `Nightly sync`, inside its window
5. `Approve`, when anything can be approved, whatever else is running
6. `file stuck`, `file blocked`, `file different`, `file not read` after 10 minutes, or `3 need you`
7. `storage slow`, then `Environment held`
8. `Merging` or `Checking`, while something runs or Auto has a move
9. `Ready`, when nothing has been sent for T
10. `Merge` or `Send`, when Auto is off and a press is missing
11. `Waiting`, when only other work holds the places

A blue headline means nobody is needed.

## The next move

One pure function in core returns the moves allowed now and, for every other fork, why not. The page's buttons, a press and Auto all use it, for one fork or many. Nothing else decides.

**For Auto and for a press:**

1. **Five places**, `rollout.json`'s cap. A fork holds one from the send until its bar leaves Checking, Merging or Slow. Core's other uses still count: upstream PR checks, main CI, cascades, and forks not read or whose list was cut short, whoever started them. A merge of any template commit counts for the 10 minutes before its main CI shows. **A press may take a sixth place, one at a time**, as the same press on GitHub would.
2. **One of storage, indexer and search at a time**, across everything rule 1 counts, older commits included. Three names in core's config; another slow service is one more name. A press does not skip this. One whose merge GitHub shows but whose main CI has not started keeps the turn, Stuck or not.
3. **Order**, from `rollout.json`: search after storage and indexer. A sync waits for their checks to pass, a merge for them to be Done. A fork Taken out is not waited for.
4. **The nightly sync.** Nothing is sent or approved from 30 minutes before its slot until every fork's scheduled run for it has ended, or 60 minutes after the slot. It rebuilds the PRs and clears approvals.
5. **Environment held** holds everything that deploys.
6. **Fresh reads.** Nothing goes before one full read begun after the app opened. Just before each send that fork, the places and osdu-spi main are read again; the places may be up to a minute old.

**Auto only:**

7. **First alone.** Until some fork has passed checks on T, one sync at a time. Until some fork is Done on T, one merge at a time. Rollout order, the three slow ones last.
8. **Two reds in a row.** When the last two results on T, by when their runs began, are both Failed, Auto sends nothing more. The switch reads `Auto stopped`; pressing it carries on from now. A green from a run begun after the second red does the same. A re-run still going counts as the red it replaces.

Merges go before syncs, a slow one first when its turn is free, then rollout order. A PR or merge core has proved does not deploy (`borrow.ts`) skips rules 1, 2 and 5.

## Auto

One switch, kept as "on, for T, since when". On: the app makes every allowed move, and merges a PR on T that GitHub says is approved, whoever approved it. Off: nothing is sent without a press.

- Ready offers both: `Start Auto`, and the next move by hand, `Send partition`.
- Opening the app with it on reads first, then waits out the same Undo. Turning it off sends nothing more; what GitHub is running carries on.
- **Auto sends a fork once.** Failed, Stuck, Blocked, Different and Taken out are never sent by Auto.
- When T moves, Auto is off.
- While Auto has something running the computer is asked not to sleep. Quitting asks nothing, because nothing is lost.

Turning Auto off is how a rollout is left for days. Nothing to pause, resume, end or expire. The nightly sync still opens and rebuilds PRs, so an approval left overnight is gone: approve when it is time to merge.

## Approving

The forks to approve are already selected, so approving is one slide at the top right: `Approve and merge 22` with Auto running, else `Approve 22`. A slide, because one press reaches 22 forks; a plain click nudges the handle to show it slides; on the keyboard, Enter. Then the 8-second Undo, then `Approving 3 of 22` until each is posted and read back. The set is the one on screen when the slide began, and it belongs to the finger or pointer that began it: a second one, a cancel or a lost capture approves nothing. A click from assistive technology acts as Enter does.

**Exactly the template** is what puts a fork in the group: the PR makes the whole change this fork should take, and nothing else. Core already works out what a sync of this fork should add, update and remove (`next-sync.ts`). Every one of those is in the PR, no other file is, and each result has the content and mode of osdu-spi's file at T, at the path `sync-config.json` maps it from. The marker file names T, or a later osdu-spi commit with nothing for forks between them. A read that is cut short is Not read; anything else is Different. So the first fork and the last are proved like any other, and no fork is compared with another.

**The PR itself**, as `template-proof.ts` (`assessed`) checks it now: it is the automation's, from its `template-sync/` branch in the same repository to main; its merge base is main's head; the branch rules are strict; checks passed; auto-merge is off.

Both are read again just before each review is posted, bound to that head. Before each merge, sent with `--match-head-commit`, the PR itself is read again with its approval; a Different PR a person approved on GitHub merges like any other. One that fails is skipped and its bar says why. Every other press is bound the same way, to the PR head or to the run and attempt it was drawn from: if that has changed by the end of Undo, nothing is sent.

The change links to one of the PRs on GitHub. One approval never covers a PR that opens later. No Copilot tool can approve, merge, send or turn Auto on.

## What is kept on disk

1. **The Auto switch**: on, for which T, since when.
2. **Sends not yet seen**: for each sync, merge or re-run, the fork, T, the time, and why it was refused, in the app's own words: GitHub's text is never kept or shown. Written before the send. Usually empty.

A line goes when a read begun after it shows the run, the merge or the new attempt, when the fork has moved on (a new head, run or merge), or when a person sends again. No send is repeated without a person. A second sync at worst rebuilds the same PR.

Not kept: everything else the old rollout stored. If someone did half by hand, the first read draws it so. **Use one computer to send.** Two sending at the same moment can pass the cap or put two slow forks together, because GitHub holds no lock and the app cannot make one. Nothing wrong can merge that way.

## The time bar

Two ends, Start and Finish, filled to now. Start is the first sync for T, with its day once there are two. Finish comes from running the next moves forward over usual times: `Finish after 21:36` while an approval or a person is still needed, `Finish 21:36` once only machine work is left, the real time when Done. With nothing to go on (Slow, the nightly sync, a usual time missing, Auto off and nothing running) there is only Start.

## Activity

Newest first. One line for what the same person did within 2 minutes, split by day once there are two. A selected fork shows only its own. If the reader has scrolled, the list stays where they are.

`Sent` · `Ready` the PR's checks passed · `Approved` · `Merged` · `Done` · `Failed`. Each has its own icon. All of it is what GitHub shows, so a send that never appeared is in the bar's facts and not here. The name is the GitHub login that did it; `nightly` marks a scheduled sync. Ready, Done and Failed have no name, because CI did them.

## Being told

Once per fork, state and run in a session, when a read changes a fork to Failed, Stuck, Blocked, Different or Slow; when a press held by the order, a slow turn, a place, the nightly sync or a held environment can now go; and when the rollout is Done. A press that waited only for a read is not told of. With Auto on, also when there is something to approve, when reads have failed for 10 minutes, and 2 hours before the nightly sync when approved PRs will not all merge in time. Nothing for what was already so when the app opened. When presses cannot be sent, no notice asks for one. A press that ran out its Undo and then sent nothing always says so, with the page in front too.

The sidebar row, `Rollout` with its count done, sits under Today and is never a pin. It is there while any fork is neither Done nor Taken out, and for a day after. Template's `Rollout 7a3166a ›` and Find open the same page.

## Reads

Forks with something under way or next to go: each minute. The rest, and everything when nothing runs: the sweep's 5 minutes. New or wider: runs since T with who started them, for the sync, PR checks and main CI (today's lists stop at 5); each review's commit, login and time; auto-merge and open conversations; template PRs merged or closed since T; file modes and osdu-spi's tree at T. Usual times stay as `readPhaseRunDurations` reads them.

## Copilot

`rollout_status` and `read_run_log` answer in any thread, from this page's own `RolloutPage`. `rollout_status` holds back what the page does: before the first full read it says only that GitHub was not read, it names each fork not read, and while the page is read only it gives links and no button, next move or Auto. No tool sends, merges or approves. From a failed bar, Ask Copilot opens a thread on that run, as elsewhere.

## Not in this

One approval covering PRs that open later; other fleet-wide changes; an app-side revert; an in-app diff; working out by itself which services are slow; anything in osdu-spi.
