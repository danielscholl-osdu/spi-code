# Template

This page owns what Today's Template tab shows: where the template rollout stands, its next move, and osdu-spi's own pull requests, issues, runs and alerts. Its mock is [spi-code-template.html](spi-code-template.html), with buttons for each state the rollout can be in. For what Template shows, this page wins over [Today's tabs](spi-code-today-tabs.md), [Today](spi-code-today.md), the window layout, the window design and the visual design. The maintainer approved it, with its three rulings, on 2026-12-10. On 2026-12-15 the maintainer settled a redesign of the tab, [The tab by template commit](#the-tab-by-template-commit) below, with rulings 4 to 6; its mock is the Rethink board of [this canvas](https://claude.ai/artifact/2NjDBtKYhMtdCNb1z46Xyf#play-Rethink), and where it disagrees with T1 to T18 or the older mock it wins. On 2026-12-18 the maintainer ruled where the rollout's cards are decided: in a thread, as [Cards from a thread](#cards-from-a-thread) says, with ruling 7. On 2026-12-20 the maintainer approved [rollout phases](spi-code-rollout-phases.md), with rulings P1 to P19 (spicode-svy.49): the rollout runs in its thread as two phases the operator starts, Deliver and Merge, in place of the wave cards (T26 to T29, ruling 8). For the rollout thread, and for the tab's link to it and its Not rolled out chip, that page wins over this one.

## The tab

The tab answers three questions, in order: where the rollout stands, what the next move is and whether it is safe, and what osdu-spi itself holds. It follows Stack: a name line, a status line, one picture, then one table in Overview's form. Icons and colour carry state; words go to hover and accessible names (T17). Every state and move comes from core's `RolloutModel`; the window draws it.

The rollout is a conveyor with five stations: Deliver (no PR on the target yet), Review, Merge, Verify (merged, its main run not settled) and Current. Stopped and Not read appear only when they hold a fork. The live fleet on 2026-12-10, the mock's first state: osdu-spi at v2.0.0, main +8; the target main +7, the newest commit that reaches forks; 14 green template PRs waiting on review; 3 forks Current with only template-only changes ahead; nothing deploys, so the rollout takes no lanes.

## The tab by template commit

The release version does not matter to the template system. What matters is which template commit each fork has, so the tab is drawn around that. It holds four things, top to bottom, and nothing else: the name line, the Timeline, Next move and osdu-spi's own table. The page is read-only: it links to GitHub and offers Ask about this, and holds no button that changes anything (ruling 4). Every word, count and group still comes from core. The mock's five states are Today (live), After #114 merges, After 2.1.0 is released, 1 commit after 2.1.0 and Something broke.

### T19. Name line and state

`osdu-spi` opens the repository menu, then a pill with the template's version: the newest release, plus `+` and main's short SHA when main is past it, as `v2.0.0+dd100f6`. It does not say `main`. A fork's version reads the same way: the newest release it has all of, plus its own commit when it has more.

The state sits at the right end of the line and is one of two words: Rolling out in amber or Current in green (Not read when the rollout was not read). With rollout phases on, a third word comes first: Not rolled out, while no phase has started for the target and not every fork has it on main ([rollout phases](spi-code-rollout-phases.md#the-template-tab)). It never says Stopped, Held or Ready; a failure shows as a red group and a red row (ruling 6). Its hover and focus card says `Started` with the local day and time and how long ago, or `Finished` with the day and time. The clock starts when the rollout's target landed and ends when the last fork is green on main; it is the same through ready, held and stopped. A newer target that lands mid-rollout keeps the earlier start while a merge made since is unsettled or a stop stands.

### T20. The Timeline

One line of nodes, oldest on the left, SHAs and tags as angled labels.

- **What is drawn:** commits that reach forks, releases and latest. A commit that changes only osdu-spi is never a node; it appears only in the hover of the release or latest that holds it. A fork whose commit is one of those hangs on the node before it and keeps its own commit in the hover. The one exception is the oldest commit read: with no node before it, the line starts there.
- **Latest:** the newest commit that reaches forks and everything after it (T3's effective target). When a release falls inside it, it reads `latest · v2.1.0` and carries a small tag.
- **Where it starts:** the older of the oldest fork's commit and the newest release that latest does not hold. So while latest is itself a release the line still starts at the release before it, and it moves on only when one commit that reaches forks lands past the new tag.
- **Hovers:** a commit lists its PR as a link pill and its title. A release lists every PR since the release before it, the release PR first. Latest lists what it holds, newest first. A card stays open while the pointer is on it and opens on keyboard focus.
- **Key:** `commit` and `release` always, then `behind`, `verifying`, `failed` and `not read`, each only while a fork group on the line is in it. Latest has no entry: its node is labelled.
- **Width:** the line never scrolls sideways. Past eight nodes, a run of commits no fork sits on folds into one `···` node whose hover lists them. A node a fork sits on, a release and latest are always drawn.

Core reads the three newest releases and the first-parent changes between them and past the newest one. A fork older than that still starts the line, from its own compare. When the history was not read the card says Not read and Next move still lists every fork.

### T21. Fork groups on the line

A fork hangs under the newest drawn node whose changes it has all of. A node can hold several groups, stacked, one per state:

| Group | Colour | Label | Means |
|---|---|---|---|
| current | green | `12 forks` | Has every change that reaches forks, and its merge is settled on main. Not "deployed". |
| behind | amber | `1 fork`, or `1 behind` beside another group | Lacks a change that reaches forks |
| verifying | blue | `1 verifying` | Merged; its main run is not settled |
| failed | red | `1 CI failed`, `1 checks failed`, `1 sync failed` | Its main run, its PR's Validation or its Sync Template run failed |

A fork that merged and whose main run is red or unsettled is never green. A fork whose only changes ahead are osdu-spi's own is current and sits on latest (T6). A group's hover lists one fork a line: its dot, its name, the commit its marker names and its PR as a link pill. A fork not read, or whose commit is not on main's line, is never placed: it is counted in a dashed `1 not read` pill off the right end, with its reason on hover.

### T22. Next move is one table

Header `NEXT MOVE`, then the link to the rollout, then Ask about this at the right. The header has no Next sync chip. The link reads `Plan rollout ›` while nothing has been sent for the target, then `Rollout <short SHA> ›`, and is gone once every fork is Current. Either opens the rollout's thread and sends nothing ([rollout phases](spi-code-rollout-phases.md#the-template-tab)). A rollout's thread draws this table with the same renderer, for its own forks, with an Action column and evidence ([threads](spi-code-threads.md#the-rollout-board)); this tab stays read-only. One table, To do, Version, Link and Status, holding every fork that is not green on latest and, last, osdu-spi's release PR. Most urgent first: failed, not read, behind, verifying, the release PR.

| Row | Version | Link | Status |
|---|---|---|---|
| Main run failed after the merge | its commit | `CI run` | `CI failed on main`, its age, red |
| Validation failed on the PR | its commit | the PR | `checks failed`, its age, red |
| Sync Template failed, no PR | its commit | `Sync Template run` | `sync failed`, its age, red |
| Not read | its commit, when read | Evidence | `not read`, amber |
| PR open | its commit | the PR | its checks, its review, then what else holds it, as `checks passed · review required`, and the PR's age |
| No PR | its commit | none | `no PR`, and `opens Wed 02:00` when the next sync opens one |
| Merged, verifying | its commit | `CI run` or the merged PR | `CI running`, `CI not started`, `no CI run` or `can't read CI`, blue |
| Release PR | `release 2.1.0` | the PR | `open`, its age |

Forks behind from one node with the same words are one row, `17 forks`, that opens to list each fork with its commit and PR. A fork whose words differ keeps its own row. A fork that waits on the environment says so in its status. Rows do not open in place.

### T23. The move leads the row

Settled 2026-12-19 in [this mock](spi-code-template-next-move.html), after 15 forks to review and 2 approved on one commit read as two rows that differed only in the middle of their Status. Where it disagrees with T22, it wins.

An open PR that carries the target names its move before its name, in To do:

| Move | When | To do | Status |
|---|---|---|---|
| Merge | approved, checks passed, and no hold but `mergeability not read` | `Merge 2 forks`, `Merge partition` | `approved · checks passed`, `approved` in green |
| Review | review required, checks passed or running | `Review 15 forks`, `Review partition` | `review required · checks passed`, or `· checks running` |

Forks behind from one node with the same move and the same checks word are one row: a hold only some of them have does not split it. Status names the holds every member shares; a hold only some have is written on that fork's line when the row opens, and in the row's hover. `mergeability not read` never reaches the Status words, since GitHub works mergeability out only when it is asked: it is in the hover, and the fork still reads Merge. Among behind rows Merge comes first, then Review, then the rest. Every other row keeps T22's words and grouping.

With no row and the forks still to release, the card says `Release the forks`, how many are on latest and how many have released, and links Fleet Release. It replaces "Nothing ready yet".

### T23. osdu-spi's table is flat

Open, Link and Status, one row per open thing, most urgent first: a failing run on main, then what is failing or high, then the rest. A kind icon leads each row (pull request, Dependabot, issue, alert, run). An alerts row opens Security at osdu-spi with the app's place link; everything else is a link pill. It replaces T16's four sections; nothing Next move holds is repeated.

Not built yet. Until it is (spicode-ww4x), osdu-spi's rows keep T16's form under the two cards, and the release PR shows both there and in Next move.

### T24. Links

A link out is the app's link pill and nothing else: a PR in the accent colour with the pull-request icon, an issue in the work colour, a run in muted ink with the play icon, each ending in ↗. A link inside the app is the place link, as `Security ›`.

## Cards from a thread

Ruling 4 stands: the tab raises and decides nothing. The rollout's cards come from a thread. In an All services thread the operator asks which template PRs still need their approval, then asks Copilot to merge or sync; Copilot raises a card, and the operator decides it in that thread's composer strip (AU-10). A service thread raises the single-fork cards for its own fork ([threads](spi-code-threads.md#cards-a-thread-raises)). Reviews are given on GitHub (T12): no tool submits one, and `approve_and_merge_template_prs` (T11) is not offered. Decided on 2026-12-18 (spicode-svy.12, S1 to S16); the wave cards come after the single-fork cards in build order (S16).

On 2026-12-20 the wave cards were superseded (spicode-svy.49, P16). T25 stands. T26 to T29 no longer carry the template rollout: its thread runs it as two phases the operator starts, with the four cards [rollout phases](spi-code-rollout-phases.md#the-cards) defines. T26 to T29 stay below as the record of what was settled.

### T25. One template PR is one `merge_pr` card

A Change card for one fork's template PR, bound and looked up as the PRD's appendix A says (S6, S7). The same contract decides whether Copilot may raise the card and whether the operator's approval sends it. When the PR has merged at the bound head, the card says whether the operator's account merged it, which is this card's receipt, or someone else did, shown apart as merged outside the app. An older PR the operator names is its own `merge_pr` card, never part of a wave.

### T26. A wave is one Consequential card

`roll_out` merges a wave of approved template PRs, and `sync_all_forks` dispatches Sync Template to a wave of forks. Merges come first, then syncs. Each is one card per wave with one ledger entry per fork (RN-04).

- `roll_out` plans from core's `RolloutModel`: which PRs carry the target, ordering, stop and recovery, environment holds, and T13's settled gate before the next wave. The host feeds its recorded merge receipts into the plan, so a merge the sweep has not yet seen still holds the next wave. Only a PR approved at its bound head is merged; one that needs review is named on the card and never merged (S8).
- `sync_all_forks` takes each fork that a single `sync_template` card would take, paced by lane room, and names every fork it leaves out with the reason. Each target is bound again under admission and dispatched one at a time (S9).

### T27. The wave's name is typed

When a wave card is raised, the store gives it its campaign, the rollout's target, and its wave number, both at once. The card's phrase is `Template <target short SHA> wave <n>`, as `Template dd100f6 wave 1`; it replaces the `Template v2.0.0 +7 wave 1` form T3, T13 and T14 use. The field starts empty, Approve stays disabled until the text typed equals the phrase exactly, and the host checks the phrase too, not only the window. Membership is kept from Sync to Merge, a part-done wave keeps its phrase, superseded bindings are kept (T13), and a retarget keeps the numbers (T14): after a fix forward the next press is `Template <the fix's short SHA> wave 3` (S10).

### T28. What a wave card shows

Before it is decided: its phrase; each target and what it will do; the held and waiting forks, each with its reason, a held one linking the card that holds it; the empty field; Approve and Decline.

After approval it shows its ledger, a row per target with its state in the operator's words:

| State | Means |
|---|---|
| Approved | Not sent yet; it waits its turn under admission |
| Executing | Sent; its outcome not yet read |
| Applied | Merged at the bound head, with its merge SHA, or dispatched with the run identified as this send's. A merge someone else made at the bound head shows apart, as merged outside the app |
| Not applied | Proved not to have happened, by a refusal or the bounded lookup |
| Outcome not known | Neither proved. It is never sent again, and the fork is held out of new waves and named (RN-04) |
| Binding failed | A binding changed before the send. The row names the field, and the old binding is kept as superseded |

A wave can end part-done, with applied rows beside not applied, failed or unknown ones. It stays the same wave under the same phrase: its next card offers the members still eligible, a member whose head moved shows again with its new head before it can be pressed, and an unknown member stays held (T13). Whether an applied merge has settled on main (T13) is read apart and never changes its row's state.

### T29. What a card holds

A live single card holds its fork. A wave member that is pending, executing or unknown holds its fork; a resolved member frees its fork once the wave's gate allows. Held and waiting rows on a wave card hold nothing. A fork held by another card is listed on a new wave as held, linking that card (S11).

## Before M4

The app sends no writes before M4. PS-04 says an SPI Code operation takes no space until the window can send it, so until then the move card names the move as a sentence, with its count, its links and Ask about this, and draws no button and no typed card. These arrive with M4: the move card's buttons and typed cards (T8, T13), `approve_and_merge_template_prs` (T11), Merge n approved (T12), the wave ledger with membership held from Sync to Merge, scheduled PRs joining the next unbound wave and superseded bindings (T13), `--match-head-commit` on `roll_out` (AU-07), and a notification when the last wave verifies (ruling 2).

## Decisions

Numbered T1 to T18 so beads can cite them. They replace decision 4 in [Today's tabs](spi-code-today-tabs.md). The four rules there hold throughout: core computes every word and number, a count carries an at-least flag, something not read says not read, and new contract fields are optional, so a snapshot without them draws today's tab.

### T1. The tab answers three questions, in this order

Where the rollout stands (status line and track), what the next move is and whether it is safe (the move card and What the forks take), and what osdu-spi holds of its own (the table).

### T2. Name line

`osdu-spi` opens the repository menu (decision 30), then in muted ink the latest tag and how far main is past it: `v2.0.0 · main +8`. The SHA is in the menu and on hover.

### T3. The target is the newest commit that reaches forks

ADR-046's effective target: a template-only commit moves main but not the target. A PR carries the target when its marker is at or past it. A fork is on target when its marker is at or past it, it has no open template-sync PR, and the next sync would stage nothing for it. So `#314` and the release PR `#309` neither reset the rollout nor rename it. The campaign is named for the target, `Template v2.0.0 +7` today, and keeps that name until a change that reaches forks lands. A forward fix is such a change (T14). Core's `carries` and `onTarget` move from exact main to the effective target.

### T4. Status line

The state and its length, then three small facts in every state: the next sync (a clock, amber while it would undo work, T9), the lanes (pips, busy of cap, or `no lanes`) and the target. There is no why sentence: the move card's headline is the why. This differs from Stack's status line on purpose, since Stack has no move card. The last event is on the length's hover.

| Core reads | State | Length from |
|---|---|---|
| head or fork reads missing | Not read, with Evidence | none |
| `phase: stopped` | Stopped | the first stop's failed run (new `stops[].at`) |
| `next: env` | Held | new `held.since` |
| `phase: ready` | Ready to deliver | new `target.at`, the target's commit time |
| `phase: rolling` | Rolling out | `started` |
| `phase: done`, or no rollout and every fork read | Current | `finished`, when the last fork became Current, after any grace; else new `current.since`; none when unread |

Before the first sweep the tab shows the name and the waiting line. A partial read keeps every count as a lower bound with `+` and links Evidence.

### T5. Five stages, emitted by core

Deliver, Review, Merge, Verify, Current; Stopped and Not read only when they hold a fork. Core names each fork's stage once, extending `classifyRolloutForks`.

- **Deliver:** no PR, or a PR that does not carry the target, noted `PR carries +6`.

- **Review:** a PR carrying the target that waits on review or running checks. A PR with another gate (draft, conflicts, behind main, changes requested, red) is here too, with that gate as its note and an amber icon, and is not on the review list. Core reports every gate a PR has, not only the first.

- **Merge:** approved, required checks green, carrying the target; `heldBy` and lane waits are its note.

- **Verify:** merged, its main run on the recorded merge SHA not yet finished.

- **Current:** on target, noted `green on main`, `no CI run` (a proven path-filtered push, T7) or `template only ahead`. Every Current fork completes the rollout. The campaign's meter (TH-11) keeps its meaning, verified on the target, and counts only green on main, so TH-11 and PS-09 are unchanged.

- A fork owed an environment re-run stays where it is with `re-run owed`. A fork not read is Not read, never Deliver or Current.

### T6. A fork with only template-only changes ahead is Current

Core's `templateImpact` already says so; every other reader still uses `behind`, and all change together: `syncPlan`, `RolloutFork.onTarget` and `dispatchable`, the flow cell's "n to dispatch", Today's Template check and `verifiedForks` (PS-18). A fork Sync Template would still change (a CODEOWNERS or NOTICE plant, a Dependabot re-render, a dropped file) is in Deliver with that reason.

### T7. Borrowing is three facts per fork, from that fork's Validation

Whether its PR borrows the environment, whether its merge borrows, and whether its merge starts a main run at all. Core reads them from the PR's paths, or before a PR exists from the change's synced paths and any plant the sync would add, against that fork's `validate.yml` (Check Paths and the push `paths-ignore`), not from reach kinds. A fact core cannot read counts as borrowing. Today's change touches only `.github/`: partition #267 skipped Deploy and Test, and its merge starts no main run.

- When nothing borrows: merges take no lane room, every fork merges in one wave, no merge enters the RN-09 queue, ordering rules do not hold it, and the lanes fact says `no lanes`.
- Sync Template takes no target and syncs whatever osdu-spi main is when it runs, so a change landing after the press could make an unpaced sync deploy everywhere. A dispatch therefore always passes lane admission; only merges, whose content the bound head fixes, skip it. A `template_ref` input on the workflow would lift this later.
- The tab cannot pace the scheduled run. For a change that deploys, the 08:00Z sync opens a PR on every fork without one and re-pushes every open PR, so their Validation runs deploy together. The tab warns through the clock fact, and the lane count takes those runs as they start. Pacing the scheduled run needs an osdu-spi change (skip forks with an open campaign PR, or a `template_ref`), filed beside the input. Today's rollout borrows nothing, so it is not affected.
- Core holds on the environment only when something borrows; a rollout that borrows nothing is never held.

- A merge counts as `unvalidated` after the runbook's grace only when its push is proven path-filtered. An expected run that is missing or not read holds the next wave.

- Verification matches the main run to the recorded merge SHA, not by time. The lane count holds a PR's pending Validation only when that PR borrows.

### T8. One move card, from `RolloutModel.next`

One primary button at most, then its links, then Ask about this on every card. The card is where the rollout's cards are decided (AU-10, ruling 3). Core adds one value, `review`: PRs that carry the target with review as their only gate. `review` and `merge` share one card and one button. With the tool, Approve and merge n approves the PRs on the review list and then merges them, and merges the PRs already approved without approving them again. The typed card lists the two sets apart (`approve and merge 12 · merge 2`); without it, the card asks for the GitHub approvals and its button is Merge n approved. During a stop the list holds only the stopped forks' fix PRs.

| `next` | Headline | Button |
|---|---|---|
| review | Approve and merge 14 template PRs (T11), or Approve 14 template PRs on GitHub (T12) | Approve and merge 14…, or Merge n approved… |
| merge | the review card, when every PR on it is already approved | Merge n… |
| start, dispatch | Sync n forks to the target | Sync n… |
| rerun | Re-run storage's failed jobs once | Re-run failed jobs… (one Change card) |
| stopped | Fix storage forward in osdu-spi | none: the failed run, last good main |
| retarget | Sync storage to the fix first | Sync storage… |
| env | Held: the environment is in maintenance | none: Open Stack |
| wait | the gate that holds it: Waiting for a lane (4 of 5 busy), Checks running on n PRs, or, while merges verify on main, Waiting on CI (until 14:10 when no run has started), 2 forks count as current at 14:10 (every merge changed only files CI skips), Can't check CI (a merge's main runs were not read) or CI failed on main (a merge's main run did not pass) | none |
| release | Rollout done, with `n of 17 released` on its line; Fleet Release counts only forks whose latest release records the target | Run Fleet Release · publish off |

### T9. The next sync is a deadline chip while it would undo work

On every run Sync Template resets each open template PR's branch to the fork's main, commits the sync again and force-pushes (the Dec 10 run gave partition #267 a new head). It pushes only when the staged diff is not empty, but an open PR is never merged, so fork main still holds the old marker, the run finds updates, and the rebuilt branch differs from main by the PR's whole change. The recommit is a new commit, so every open PR gets a new head each night, its approval is dismissed and its Validation re-runs, even when the target has not moved. The sync also opens PRs for forks that have none (`schedule.templateOpens`). The clock fact turns amber while any template PR is open or `templateOpens` is above 0, in any state, Held included. The fact is focusable, and its reason is its tooltip and accessible name. Approving and merging inside one card (T11) before then is the safe path.

### T10. Review once, per group, and prove the group

Forks are grouped by the marker they move from and the target. What the forks take lists the changes past the oldest marker, newest first, with what each reaches and whether it deploys. Core compares each PR's delta with its group's: every path, its change type, and its blob before and after. The group's review link is one member's Files tab at its reviewed head, and the review is bound to that head and the merge base it was compared against. A PR that differs gets its own review and an `own diff` tag whose hover gives the reason (`also re-renders .github/dependabot.yml`). Live: the 13 match, and secret, which moves from v2.0.0 +6, is tagged `from +6` and reviewed on its own.

### T11. Approve and merge is one card per wave (ruling 1)

Forks dismiss stale approvals on push and require the last push to be approved, so an approval given hours before its merge can be lost. `approve_and_merge_template_prs` works on the card's review and merge lists and nothing else; the card and the host read the same lists through the same planner. For each PR it binds: the operator is a code owner; the head SHA and the base it was compared against; the required checks green (Validation Summary, CodeQL; not `license/cla`); authored by the template automation on the template-sync branch; the group's delta match; auto-merge off.

- A PR that borrows is admitted to the lane before it is approved.

- It approves through the reviews API with `commit_id` set to the bound head, then merges with a merge commit and `--match-head-commit` (AU-07). `roll_out` sends `--merge` without it today, and gains it (What core changes).
- GitHub holds the base, not the host: the forks' rulesets require strict status checks, so GitHub refuses the merge when fork main has moved past the PR's base, and the head check refuses a moved head. Core reads the ruleset per fork; where strict checks are off or not read, the fork's PR stays off the card with that reason.

- The ledger records the approval and the merge apart. After an interruption, an approval at the bound commit is applied, and so is a merge at the bound head, so each write reconciles on its own.

- Never offered to Copilot.

### T12. Without that tool, the app still carries the rollout

`next: review` reads "Approve the 14 template PRs on GitHub"; each PR pill opens its Files tab, approvals are counted as the sweep reads them, and Merge n approved runs `roll_out` on approved PRs that carry the target, no others. A dismissed approval shows on its row. A PR with auto-merge on is left off the approval list, with that reason, until auto-merge is off, since approving it on GitHub would merge it outside the card and the lane queue.

### T13. Waves are typed cards in one campaign

The rollout is TH-11's engineering campaign, with the plan record read from the target, the forks, and `lanes` and `ordering` in `rollout.json` (ruling 3). Sync next n, Approve and merge n and Merge n are Consequential cards confirmed by typing the campaign and wave, `Template v2.0.0 +7 wave 1` (AU-04), in place of today's "type the number of PRs". Each holds a ledger entry per fork (RN-04) and passes through the lane queue (RN-09) when it borrows. At execution the host re-reads every binding, merges at the bound head and records each merge SHA. A fork is settled when its latest merge in the campaign has a green main run on its merge SHA, or a proven path-filtered push past the grace. The next wave is offered only when every fork merged in the last one is settled; an unmerged PR, a red main or an expected run not read holds it. An ordering rule (search after storage and indexer) waits for the same settled state, so a path-filtered predecessor never blocks it. The meter still counts only green on main. Re-run stays a one-target Change card at its row, as Appendix A has it.

- A wave is bound when its first card is confirmed and keeps its members from sync to merge. PRs the scheduled sync opens join the next unbound wave.
- The ledger holds each wave's bound members and each one's approval and merge outcome. A wave that ends part-merged, on either path, stays the same wave: the card offers its remaining eligible members under the same phrase, and both paths use the same planner and gate.
- Every press binds the heads current at that press. A member whose head moved since its last press (a retarget, the nightly rewrite) is shown again on the card with its new head before it can be pressed; the ledger keeps the old binding as superseded.
- A dispatch binds osdu-spi main's head and checks that it is at or past the target. Fleet Release's `template_target` takes the target, an ancestor of main, which it accepts.

### T14. Stopped, recovery and held

The runbook stops a rollout on a real failure, and so does core: a merged fork's red main, a PR's Validation failing on its own code, or a second environment failure. Its length runs from the failed run.

- Fix it forward in osdu-spi, never on the fork. The fix reaches forks, so it becomes the target and the campaign takes its name, `Template v2.0.0 +10`.

- The rename keeps the campaign, its ledger and its wave numbers, so the next press is `Template v2.0.0 +10 wave 3`.
- Core's `retarget` then syncs the stopped forks first. Their fix PRs come to the move card as its review list, scoped to them, while every other fork holds.
- A stop before merge lasts through the PR's replacement until the fix PR is green. A stop after merge clears when the stopped fork is settled again: its latest fix merge has a green main run or a proven path-filtered push; the failed run on the original merge SHA goes green on a re-run and the fork still carries its marker; or a later main push repairs the same template merge. For a later push, its run must be the newest main Validation run and green, its own Deploy and Test job must have passed in a jobs list read whole, and fresh evidence must prove descent from the merge through the repair to current main, all with the same marker. A newer running or red run, a moved marker, or proof not read does not clear the stop. The red run stays in the ledger as superseded, so the earlier wave's gate passes and the fix is not held behind the wave it repairs. After a fix merge, the rollout resumes at the new target, and a fork merged at the old one is behind again only if the fix reaches it.

- An environment failure is not a stop: `rerun` offers one re-run once the other lanes drain.

- When the environment is not deployable (`next: env`), nothing that deploys is offered and the card links Stack. A rollout that borrows nothing is never held.

### T15. Forks table, sectioned by stage

Sections follow the track (Stopped and Not read first, then Deliver, Review, Merge, Verify), and the track's segments, all but Current, jump to them. A row is the fork, its PR number, a checks icon, a review icon, its wave in a small circle (dashed when an ordering rule holds it) and its age. What a whole section shares, such as the marker most members move from or `held by the stop`, sits once on its header. A row's one tag slot names what sets it apart, in amber when it keeps the PR off the card: `conflicts`, `draft`, `behind`, `changes requested`, `PR carries +6`, `re-run owed`; in grey otherwise: `from +6` for a member moving from another marker, `own diff` for a member whose delta differs. A Verify row is the fork, its merged PR in purple, one tag and the age since the merge, with no checks or review icon: `CI running` in blue, `no CI run` and `CI not started` in grey, `can't read CI` in amber, whose title says what was not read, and `CI failed` in red for a main run on the merge that did not pass. Verify has no section note; the wait card says what the section waits on. Current has no section: the track's Current segment carries its count, and the segment's title tallies its notes in short words, leaving out a zero count, as in `12 green on main · 3 no CI run · 2 nothing to take`, where `no CI run` stands for `unvalidated` and `nothing to take` for `template only ahead`. When every fork is Current, the table is one muted line: `All forks current`. A row opens in place to the PR's body (author, branch, reviewers, checks), its delivery run and Ask about this, as the service page's rows do. A Verify row opens to why it waits instead: `Only .github/ files changed, and CI skips those.` for a merge with no CI run, then its CI run, its delivery run and Ask about this. A row not read says so with its Evidence link. Pending requests a thread opened draw dashed on their row, which carries the thread's marker (decision 14). Old routes keep their targets (decision 12): a rung selection opens that fork's row, or on a Current fork focuses the track's Current segment. Fork Dependabot PRs stay on Forks and Overview.

### T16. osdu-spi's own rows share one table in Overview's form

as Stack's do: Blocked, To do, pending, Backlog. A failing osdu-spi run on main is Blocked, since forward fixes land there. The release PR, other PRs, Dependabot PRs and issues take their gate's section. An Alerts row opens Security at osdu-spi's repository pile. Other runs are in the repository menu's Actions; when they were not read or only partly read, a Backlog line says so with Evidence, as `Own.tsx` does now. Nothing the move card holds is repeated. No repository column, tags, self-link or thread list.

### T17. Icons and colour carry state; words go to hover

T17 introduces these row icons, drawn in Today's tile colours (red, amber, blue, grey, and green only for good): a green tick, a red cross, a blue dot for running, an amber eye for needs review, a ticked circle for approved, a grey merge mark for merged, a pause for held. Each one's word is its title and its accessible name, so a screen reader hears what the eye sees. Words stay on screen only where they are the decision: the move card's headline and its one muted line, the stage names, the reach tags and the row tags (T15).

### T18. One count, the same on Overview

The rollout is one row on Overview and on Template, with the same Status, and counts by Today's rule that a row naming n forks counts n: the forks its move touches (review 14, merge n, sync n, retarget n). A stopped fork counts blocked. Held, wait and release count nothing. The chip adds osdu-spi's own Blocked and To do rows, and a partial read adds `+`. Live: 14 and #309, `15 to do`.

## What the redesign retires

| Was | Now |
|---|---|
| The status line and its facts (T4) | The state word on the name line and its hover (T19); the next sync is Next move's chip |
| The track of five stages (T5) | The Timeline's groups (T21). Core still names each fork's stage. |
| The move card, its headline and its buttons (T8) | Next move's table (T22) |
| What the forks take | The hovers of the Timeline's nodes (T20) |
| Approve and merge, and the typed wave cards (T11, T13) | Not offered on the tab (ruling 4). The operator opens the PR on GitHub or asks Copilot, and decides the card Copilot raises in that thread (ruling 7). |
| Stopped as the rollout's state (T14) | A red group and a red row; the state stays Rolling out (ruling 6) |
| The forks table by stage, and rows that open in place (T15) | Next move's rows, which link out (T22) |
| osdu-spi's rows in Overview's form (T16) | One flat table (T23), once it is built |
| Icons carry state, words go to hover (T17) | On this tab the status is in words (ruling 5) |

T18's count is unchanged. The count rule the redesign proposes (each failed, behind and not-read fork and the release PR, plus osdu-spi's Blocked rows, and no verifying fork) is not built; it waits for its own bead, since it changes Overview too.

## What core changes

| Change | For |
|---|---|
| `carries` and `onTarget` use the effective target; `templateImpact` drives every "behind" reader | T3, T6 |
| New `next: review` and its target list, shared by the card and the tool; `roll_out` takes only PRs that carry the target | T8, T11, T12 |
| Three borrow facts per fork from its `validate.yml`; no lane room, one wave and no queue when nothing borrows; the lane count holds only borrowing PRs | T7 |
| Verification by recorded merge SHA; unvalidated only for a proven path-filtered push; the next-wave gate | T7, T13 |
| `stops` include a PR's real failure and a second environment failure, with `at`; `retarget` syncs stopped forks first | T14 |
| Typed phrase is the campaign and wave for every wave card; the ledger keeps each wave's members and outcomes, and a part-merged wave resumes | T13 |
| Report every gate a PR has, not only the first (`heldBecause`) | T5, T8 |
| A dispatch binds main's head, at or past the target, and always passes lane admission | T7, T13 |
| `target.at`, `held.since`, `current.since` | T4 |
| `phase: done` when every fork is Current and settled (T13), not `every(green)`, so a rollout of path-filtered merges finishes | T4, T5 |
| `roll_out` sends `--match-head-commit` with the bound head (AU-07); with M4 | T11, T12 |
| Hold on the environment only when something borrows | T7, T14 |
| Read each fork's ruleset (code owners, stale-review dismissal, last-push approval, required checks) and each PR's auto-merge; for a fork with no PR, whether the next sync would stage anything (a plant, re-render or drop) | T9, T11, T12 |
| Per-PR delta comparison within a group | T10 |
| Stage words, state words and the move card's text in `brief/rollout.ts` | T5, T8 |

## What goes

| Now on the tab | Where it goes |
|---|---|
| Ten stage boxes with fork chips | One segmented track, a mark per fork; names on hover (T5) |
| Where each fork's template is | The Review section's header and `own diff` tags (T10, T15) |
| Details › Fleet repositories facts | Forks tab, which carries issues and PRs per fork |
| Details › the rollout row with Plan, Watch and Reaches | The move card (Plan), the deadline chip (Watch) and What the forks take (Reaches) |
| Details › Repository section and its lines | The osdu-spi table (T16) |
| "on Today: the 7 forks the template hasn't reached" | The tab chip (T18) |
| Next sync and Template sync rows | The status line's facts (T4) |
| osdu-spi runs under the rollout | A failing one is Blocked; unread runs a Backlog line; the rest in the menu's Actions (T16) |
| Thread list | Already gone, 10 Dec: threads nest under Today in the sidebar |

## Rulings

Answered by the maintainer on 2026-12-10.

1. **Approve and merge from the app: yes.** AU-11 and Appendix A's Not offered row forbade any tool that submits a review approval. They now except one: `approve_and_merge_template_prs`, Consequential, operator only, for template-sync PRs, bound as T11 says. Without it, T12 is the design.
2. **One press per wave: yes.** TH-11's card per wave, with a notification when the last wave verifies. A change that borrows nothing has one wave, so the live rollout is one press. Advancing waves on its own, as the fleet script's `merge --go` does, can come later.
3. **A read-only plan, decided on the tab: yes.** TH-11 has the operator edit a plan record in a campaign thread and decide wave cards there. For the template rollout the plan is `rollout.json` and the target, and the cards are raised and decided on Template's move card. TH-11 and AU-10 carry that case; a campaign thread stays one Ask about this away.

Answered by the maintainer on 2026-12-15, with the redesign.

4. **The tab is read-only.** No button on Template changes anything: no Approve and merge, no Merge n approved, no Sync next n, no typed card. The operator follows a link to GitHub or asks Copilot. This sets aside rulings 1 to 3 for the tab; the tools they describe are not removed by it.
5. **Status in words on this tab.** Next move and osdu-spi's table write their status as words, coloured by how urgent it is, in place of T17's icons.
6. **The state is Rolling out or Current.** A failed fork does not change the rollout's state word; its group and its row turn red.

Answered by the maintainer on 2026-12-18, with the template rollout slice of M4 (spicode-svy.12).

7. **The rollout's cards are decided in a thread.** A card Copilot raises, one `merge_pr` or a wave's `roll_out` or `sync_all_forks`, is decided in that thread's composer strip (T25 to T29). Ruling 4 stands: the tab draws no card and no button, and no card is decided on a move card as ruling 3 had it.

Answered by the maintainer on 2026-12-20, with rollout phases (spicode-svy.49, P1 to P19).

8. **One start per phase.** The template rollout runs in its thread as two phases, Deliver and Merge, each started by one card the operator approves and carried out by the app. This replaces ruling 2's press per wave and the wave cards of T26 to T29. osdu-spi is not changed for it. Ruling 4 stands: the tab only links to the rollout's thread. [Rollout phases](spi-code-rollout-phases.md) owns the rest.
