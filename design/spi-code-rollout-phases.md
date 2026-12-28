# Rollout phases

This page owns how a template rollout is run from its thread: the two phases the operator starts, Deliver and Merge, with the operator's GitHub reviews between them, the four cards that start and stop them, the rollout thread's chip, count, status line and sidebar row, the lines the app writes into the thread, the notifications, Copilot's tools in that thread, and the Template tab's link and chip that lead to it. The maintainer approved it on 2026-12-20, with rulings P1 to P19 on spicode-svy.49, and ruled that osdu-spi is not changed for it.

Its mock is the [rollout phases canvas](https://claude.ai/artifact/GGXfLkaVFbS1CUFmfyTsXY): the playable thread, the states off the main path, the cards and notifications, and the Template tab's link. The canvas was drawn before the ruling that osdu-spi is not changed. Where it shows a hold on the scheduled sync, a pull request built on its commit exactly, an in-app Re-run once, a Retrying chip or Keep waiting in place of a re-run, this page wins. It wins over the canvas everywhere else too.

For the rollout thread, this page wins over [Template](spi-code-template.md) (Cards from a thread, T25 to T29, ruling 2), [threads](spi-code-threads.md) (Cards a thread raises, The rollout board), [Today's tabs](spi-code-today-tabs.md) for the rollout's own sidebar row, the window layout, the window design and the visual design. For the Template tab it wins only for the Next move's link to the rollout and the tab's state chip. Everything else on the tab stays with Template, and the tab stays read-only (Template ruling 4).

The app ships this behind `SPI_CODE_ROLLOUT_PHASES`, off by default until the live checkpoint (spicode-svy.62). With the flag off nothing can start a phase, and the rollout thread draws the board [threads](spi-code-threads.md#the-rollout-board) describes.

## What the maintainer asked for

"I love the Template tab. I'm struggling to move past viewing state into tracking and managing a template rollout. I want a chat session to manage the rollout for me, watch it, and assist." When osdu-spi changes, SPI Code coordinates the sends to the forks without introducing errors, phased in, not all at once. A click on Template opens a thread that keeps the operator up to date. A human clicks the review links and approves. Once approvals are in, the operator asks the thread to manage the merges, watch, and alert through notifications when things happen, complete or fail. "Something in the chat window so we know it is working."

## Who does what

- **The operator** starts each phase by approving one card, reviews and approves each pull request on GitHub, and chooses the way on at a stop.
- **The app (host code)** carries out a started phase. After each read of GitHub it sends the next forks by rule, records each send, never repeats one, and stops at a failure. No model is asked before a send. It works out what each start card covers, shows Start merging when something can merge, raises the stop cards, sends every notification and writes its own lines into the thread. All of that happens whether or not Copilot answers (P11).
- **Copilot** gets the rollout tools in the rollout's thread. It can ask for a start card, report, read a failed job and say what it found. The app wakes it at each handover and at a stop. It does not poll, and nothing waits on it.

A button the operator presses (Pause, Resume, End rollout, a way on a stop card) is the operator's own act and needs no second card.

## Rulings

Settled by the maintainer on 2026-12-20 (spicode-svy.49). They win over everything else on this page.

| # | Ruling |
|---|---|
| P1 | One start covers a whole phase. A phase card is the one exception to per-call cards and "no standing orders" (AU-03). It stands only for one template commit and the forks or pull requests its card names. |
| P2 | When the change deploys, the first fork in rollout order goes alone, then up to the lane cap (5), under `rollout.json`'s order rules (search after storage and indexer). When nothing deploys there is no cap and no first fork alone, as core rules today. |
| P3 | A Merge phase covers exactly the pull requests named when it is started, each at the head SHA shown. A pull request whose head changes never rejoins that phase. A later approval needs Start merging again, which is offered only when no Merge phase is running. |
| P4 | Deliver is confirmed by a click. Merge is confirmed by typing the count, `merge 14`. |
| P5 | osdu-spi is not changed. (a) A send cannot name its commit: every Sync Template send keeps `sync_template`'s binding that osdu-spi main is the rollout's commit, and a newer commit stops the phase. (b) The scheduled sync cannot be held. The plan and the status line show when it runs. A phase sends nothing from 30 minutes before it until a read for that slot shows that the runs and pull request checks have ended for the forks still in the phase. A notification warns 2 hours before when approvals are not merged or forks have no pull request. Afterwards the thread shows what GitHub has: the pull requests the sync opened and the approvals it dismissed. |
| P6 | A stop is raised by the host, not by Copilot. Its usual ways on are Hold the fork and carry on, and End rollout. A proved local merge refusal offers only Keep waiting and End rollout. Re-run is a link to GitHub. The stop clears when GitHub shows the re-run of that merge commit green (spicode-svy.43). An in-app Re-run once is not offered: it would be a new write verb. |
| P7 | Green means what core's settled rule says for the fork's current main, on the rollout's commit: the fork's marker names the commit and its main run is settled. A reverted fork is not on the commit and is not green. |
| P8 | Capacity is what GitHub shows. A fork whose run may still be going keeps its lane charge and its place in the order, held or not, across Resume and a restart. |
| P9 | A send whose result is unknown stays blocked and visible until GitHub proves it applied or proves it was not accepted. Only the second allows another send, and only through a new single-fork card. A phase never resends. |
| P10 | A newer template commit stops the phase and raises a host card. Move to it: this rollout ends Superseded, the new rollout's thread opens on its plan, and nothing is sent. Finish first: only merges of pull requests that carry this commit, and no further delivery, because a send cannot name its commit. End rollout. |
| P11 | The host writes its own lines into the rollout thread and sends the notifications. Neither waits on Copilot. |
| P12 | Copilot's tools in a rollout thread: `rollout_status` and `read_run_log` (reads), `start_delivery` and `start_merge` (no arguments: the host works out the card), and `pause_rollout`. There is never a tool to approve a review, hold, resume, end or re-run. |
| P13 | A notification is sent when the rollout can do nothing more until the operator acts, when it is done, when it has not been able to work for 10 minutes, and for P5's warning. Each leaves an unread mark on the rollout's sidebar row. No banner while that thread is in view. None for a batch going out, a pull request opening, a merge landing, or the operator's own act. |
| P14 | While a phase is sending, in Reviews and during a stop, the rollout's forks are read each minute. Otherwise the sweep's 5 minutes. The computer is kept awake only while a phase is sending, and quitting then asks first. Away over 30 minutes, the rollout comes back Paused. |
| P15 | A rollout ends with one of four words: Done, Held, Ended, Superseded. |
| P16 | The wave cards (spicode-svy.17, .19, .20, .25) and batch approve (spicode-svy.33) are closed as superseded by this design. |
| P17 | Deliver stays automated, and the race on osdu-spi main is accepted as it is for today's single-fork card ([The accepted race](#the-accepted-race)). |
| P18 | Hold acknowledges only the named stop. It keeps that fork's lane charge and what the order puts after it, and lets independent forks go on. Finish first allows only merges already authorized on the old commit. |
| P19 | Done and the green count take green CI and a proved path-filtered settlement. Unread counts for neither. A fork with nothing to take is not in the rollout. |

## The flow

The example fleet: 17 forks, 14 take the change (partition, entitlements, legal, schema, file, storage, indexer, search, workflow, indexer-queue, unit, dataset, secret, register), and 3 have nothing to take. The rollout's commit is 3fa9c21 from change PR #318, the newer commit is 8be41d0, and the scheduled sync runs at 02:00 (08:00Z).

### 1. Plan

Template's Next move has the link `Plan rollout ›`, which opens the rollout thread on its plan. Nothing is sent. The thread's plan block:

| Fact | Words |
|---|---|
| Change | `PR #318 Pin setup-java in validate.yml` |
| Takes it | `14 forks, 3 more have nothing to take and are not in this rollout`. Once the forks are read it counts every fork the rollout would take and names the ones whose main already has the commit: `17 forks, 4 already have 77e1a05` |
| Deploys | `yes, each pull request's checks and each merge use the shared environment` only when that is proved for every fork that takes the change, `some steps use the shared environment` when it is not proved for each, `no, nothing uses the shared environment`, or `not read` |
| Order | `partition first alone, then up to 5 at a time, search after storage and indexer`, or when nothing deploys `all at once`, or `not read`. A fork is named first only while it still takes the change: on 77e1a05 partition already has it, so the order does not start with it |
| Takes | `about 2 h to open the pull requests, then your reviews, then about 1 h to merge` |
| Next sync | `Wed 02:00, in 16 h 48 min. It opens a pull request on every fork that has none, all at once, and rebuilds every open one, which dismisses its approval and runs its checks again.` The time is always still to come. The line is left out when the sync was not read. |

The status line reads `Waiting on you · nothing is sent until you start.` with `[Start delivery…]`.

### 2. Deliver

The operator presses Start delivery…, or says "start the rollout" and Copilot calls `start_delivery`. Either way the host raises one [Start delivery card](#start-delivery). On approval the app sends Sync Template to partition alone, then up to 5 at a time, until every fork has a pull request on the commit with its checks passed. The Template tab's chip turns from Not rolled out to Rolling out.

### 3. Review

A notification says the pull requests are ready. The Review row opens to one line a pull request, each with its own link. The host groups pull requests by diff (it compares the patches with core's SHA-bound diff check, and Copilot only reports the groups it is given) and marks one that differs, as `its own diff: also re-renders dependabot.yml`. Review next › opens the next pull request that lacks an approval. The count moves only when GitHub shows the approval.

"Approved" means GitHub's review decision is Approved at the pull request's current head, whoever gave it. The row names who: `approved by you` or `approved by @name`.

### 4. Merge

Start merging… is offered once partition, the first fork, is approved, and only while no Merge phase is running (P3). The [Start merging card](#start-merging) names every pull request it will merge and nothing else. A pull request approved later reads `not in this merge` and needs Start merging again. When the last approval is read, the app writes a line, sends a notification and makes Start merging… the status line's first button. It does not raise the card by itself, and neither does Copilot. The app merges partition alone, then up to 5 at a time, and sends the next batch only when the one before has settled on main. A Merge phase that covered only some pull requests ends back in Reviews with a notification.

### 5. Stop

On a failed main run, or any stop in [the states](#states-off-the-main-path), the app stops sending, notifies and raises one [stop card](#the-stop-card). Its first line is a fact the app read: the failed job and step. The ways on are Hold the fork and carry on, and End rollout, with links to the run, to Re-run on GitHub and to Revert on GitHub. Copilot reads the log and says what it found, including whether the batch size looks like the cause. When GitHub shows the re-run of that merge commit green, the stop clears and the phase carries on by itself.

### 6. A newer commit

When osdu-spi main moves past the rollout's commit, the app stops sending, notifies and raises the [newer commit card](#the-newer-commit-card): Move to the new commit, Finish this one first when a started merge can still finish, or End rollout.

### 7. End

| Word | Means | After it | Template tab |
|---|---|---|---|
| **Done** | Every fork in the rollout is green on the commit (P19), or settled on it with no CI run on main, which is never called green. | A notification with the count and the times. The thread settles. A start asked for after it reads `This rollout is done. Nothing is left to start.` Its sidebar row stays, marked unread, until the thread is opened once. | Current. The commit's node links to the thread. |
| **Held** | Everything that can merge has. A held fork is red, and what waits for it by order is not merged. | The thread stays open and is read every 5 minutes. Held ends one of three ways. The held fork goes green on the commit, by a fix in its own repository or a re-run on GitHub: the operator is notified, and Start merging… raises a merge card for what waited. A newer commit lands, and its card offers Move to. Or the operator ends it. A revert on GitHub does not end it. | Rolling out, with the red fork first in Next move. |
| **Ended** | The operator ended it. Nothing more is sent. | Every start card is void. The thread settles. Open pull requests stay open on GitHub. | Rolling out. `Plan rollout ›` opens a new thread that plans only what is left. |
| **Superseded** | A newer commit replaced it, by the operator's choice on the newer commit card. | The thread settles and links to the new rollout. The new plan covers every fork that takes the newer commit. Open pull requests need a new delivery onto the newer commit and a new review. | The newer commit's node carries the rollout. |

Settle is not offered in the thread while its rollout is open, Held included. A rollout's thread settles by reaching Done, Ended or Superseded, and keeps its closing line unread.

## The cards

The host raises all four and they are decided only in the rollout thread's composer strip (AU-10). A card that changed between the moment it was drawn and the moment it was confirmed is refused and drawn again, never approved on stale words.

### Start delivery

```
[Needs you] Start delivery of 3fa9c21
Open a pull request on 14 forks with Sync Template. partition first, alone. Then up to 5 at a time, search after storage and indexer.
partition, entitlements, legal, schema, file, storage, indexer, search, workflow, indexer-queue, unit, dataset, secret, register.
1 now, 13 wait their turn.
Each send first checks that osdu-spi main is still 3fa9c21. Opens them in batches. Does not merge. Skips a fork that already has a pull request on 3fa9c21. Stops at a failure or a newer commit.
Takes about 2 h. The scheduled sync runs Wed 02:00. Nothing is sent from 01:30 until its runs have ended, and a fork without a pull request by then gets one from the sync. Runs while SPI Code is open and awake.
[Decline] [Approve]
```

- A fork left out is named with its reason, for example `Left out: unit, its main is already on 3fa9c21, and Sync Template refuses a current fork even when the next sync would stage it` or `Left out: storage, a Sync Template card is open in another thread`. The card's counts then leave it out.
- When delivery would not finish before 01:30, the time line says so: `Takes about 2 h, and the scheduled sync runs in 1 h 10 min. Forks not reached by 01:30 get their pull request from the sync, all at once.`
- Approve is a click (P4).

### Start merging

```
[Needs you] Start merging 3fa9c21
Merge 14 pull requests. partition #274 first, alone. Then up to 5 at a time, search after storage and indexer.
partition #274, entitlements #192, legal #116, schema #131, file #143, storage #118, indexer #124, search #132, workflow #109, indexer-queue #122, unit #104, dataset #45, secret #48, register #42. All approved by you.
Each is merged only at the head that was approved, with its checks passed. Each batch waits for the one before it to pass CI on main. Stops at a failure. When it is proved before the merge that CI on main does not run for this change on any of these forks (every path it changes is ignored for pushes), the sentence reads `CI on main does not run for this change, so each batch waits about 10 minutes after the one before it.` When that is proved for some of them only: `Each batch waits for the one before it to pass CI on main, or about 10 minutes where CI does not run for this change.` When it is not proved, the first words stay. It is never guessed. Never approves. A pull request approved later is not in this merge.
Takes about 1 h. The scheduled sync runs Wed 02:00. Nothing is merged from 01:30 until its runs have ended, and a pull request it rebuilds leaves this merge. Runs while SPI Code is open and awake.
Type merge 14 to confirm [          ]
[Decline] [Approve]
```

- The field starts empty. Approve stays off until the text typed is exactly `merge 14`, and the host checks the phrase too.
- A pull request left out is named with its reason: `review required`, `review required · earlier approval not read` when its review history was not read, `approval dismissed`, `changes requested`, `auto-merge is on`, `checks running`, `on 8be41d0, not 3fa9c21`.
- A left-out line states the refusal only, for example `Left out: search, review required, merge state BLOCKED`. It never promises a merge after another fork. It adds `waits for storage and indexer` only when the order was read.
- When GitHub asks for review again after Start, the pull request reads `approval no longer holds` only when the app read an approval that counted before Start: one at the bound head, from a reviewer whose approval counts. With the whole review list read and no such approval in it, it reads `not approved yet`. An approval at another head, a contributor's approval or a bare dismissal is no such approval. With less read, it reads `review required · earlier approval not read`.

### The stop card

```
[Needs you] storage failed CI on main   CI run ↗   Re-run on GitHub ↗   Revert on GitHub ↗
Failed job: Deploy, timed out after 30 min waiting for the environment. Nothing more is sent. 8 approved pull requests wait.
If a re-run of this merge commit passes on GitHub, the stop clears and merging carries on.
[Hold storage, carry on]  The other 7 are merged in their turn. search is not merged, because it waits for storage. storage stays red until it is green on 3fa9c21 or a newer commit takes over.
[End rollout]  Nothing more is sent. Open pull requests stay open on GitHub. To undo storage, use Revert on GitHub.
```

- The fact line is read from GitHub, never written by Copilot.
- Re-run on GitHub opens the run's page. The app sends nothing for it. While the re-run runs, the card stays and the fork's row reads `CI failed on main · re-run running`.
- A failed attempt of the same run gets its own stop and line if the earlier failure was held or cleared. While the earlier stop still needs an answer, the card stays.
- A step past its limit adds `[Keep waiting]  Sets a new limit of the same length. You can choose it again.` before Hold. A fork that held the sends past its limit keeps its reason on the card: `legal read past its limit` with `Its template marker was not read.` under it, or `legal reverted`.
- A send not confirmed adds `[Read again]  Reads GitHub once more for this send. It is never sent again.` before Hold.
- When `gh` is proved to have refused a merge before making any request, the phase stops once and names the reason. The fork stays pending. Keep waiting lets the phase go on at the next read, with a new live check before the first send. End rollout sends nothing more. If the refusal is not proved local, the existing rules for an unconfirmed send still apply.
- Hold acknowledges only this stop (P18). The held fork keeps its lane charge while its run may still be going, so the next batch is one smaller, and what the order puts after it waits. Forks that do not wait on it carry on.

### The newer commit card

```
[Needs you] A newer template commit, 8be41d0, is on osdu-spi
Nothing more is sent. Your start cards cover 3fa9c21 only. The scheduled sync at Wed 02:00 rebuilds every open pull request on 8be41d0, which dismisses its approval.
[Move to 8be41d0]  Ends this rollout as Superseded and opens the plan for 8be41d0. Nothing is sent until you start that one. 6 open pull requests need delivery onto 8be41d0 and your review again.
[Finish 3fa9c21 first]  Merges only the pull requests your Start merging already covers that carry 3fa9c21. Nothing more is delivered, since a send can no longer build on 3fa9c21. 8be41d0 waits until this is done.
[End rollout]  Nothing more is sent. Open pull requests stay open on GitHub.
```

- Finish first is offered only while a started Merge phase on this commit still has a pull request it can merge (P10, P18). It is not offered while Delivering with no merge started, nor while Held.
- When the merges Finish first allowed are done, the card comes back with Move to and End rollout.
- Move to never sends.

## Where each fact lives

Each fact is shown once.

- **Header**: `Rollout 3fa9c21`, the chip, the count, and at the right the read time, as `read 11:38 · each minute` or `read 09:12 · every 5 min`.
- **Chip**: the phase, one word: Not started, Delivering, Reviews, Merging, Paused, Held, Done, Ended, Superseded. A stop reads Paused, with its cause on the sidebar row and the card. Core's summary word for a stop is `stopped`, with its cause.
- **Count**: forks green on the commit out of the forks that take it, `8 of 14 green on 3fa9c21` (P19). The done count and its `CI on main did not run on 4` come from the same forks. A fork the rollout is proved to hold stays in the total while its row is not read, so 17 stays 17, and it counts as neither done nor no run until a read covers it. That is a fork the phase names, one whose main was read at or past the commit, or one with an open pull request for the commit. Only a fork of which none of these was read leaves the total. Copilot's `rollout_status` gives this same count. A fork counts when its current main carries the commit and CI passed on the merge commit or on a later commit of that main, or its settlement is a proved path-filtered push. The later commit is how a fix made in the fork's own repository counts. A fork not read counts for neither side's good news: its row reads Not read and it is not green. Merged and still verifying is a row, not a count. A fork whose main settled with no CI run is never called green: while one does, the count reads `9 of 17 done on 77e1a05 · CI on main did not run on 5`.
- **Table**: each fork's next move, in Next move's columns (To do, Version, Link, Status, Action). Rows fold by state, and the Review row opens. A merge the app sent and GitHub took reads `merged · not read yet` with its pull request link and no Merge button, until a read covers it. A fork in the batch after the one going out reads `waiting for this batch to settle` until the plan names the next sends. Only the phase says when a fork merges: no row, fold or Evidence repeats an older `merges after storage`.
- **Status line above the composer**: whose move it is, what it waits on, and the buttons for it. It carries no count of green forks. While a card that needs the operator is open, the status line is hidden: the card says Needs you.
- **Sidebar row**: the dot, the phase word and one count for that phase. An unread mark after a notification, a stop or the closing line, until the thread is opened.
- **Thread**: the app's dated lines as GitHub changes, Copilot's reports, and one receipt line for each card decision.

### Status line words

| Word | Dot | Example | Buttons |
|---|---|---|---|
| Working | pulsing | `Working · 5 syncing or in checks · sends the next when they pass.` `Working · 5 in CI on main · merges the next when they pass.` `Working · waiting for legal's merge to settle · CI on main does not run for this change.` `Working · waiting on 1 fork.` `Working · waits for the environment, held by release 0.29 until 14:00`. A merge line says `merges the next when they pass` only while a run is in CI on main and the plan names a next send. With nothing read yet it says only `waiting on 1 fork`. When a fork's merge is not proved done, the line names the fork and why: `Working · waiting on crs-catalog · its template marker was not read.`, `its merge history was not read`, `its CI on main was not read` or `its template change was reverted`. With more than one it names them together: `waiting on 2 forks · crs-catalog and legal not read.` While Delivering, a fork not read holds the sends and is named the same way. A reverted one holds them only when the order puts it first, since delivery is what repairs it. While any fork holds, no line says that the next is sent or merged. | Review next › when something is to review, Pause |
| Waiting on you | still | `Waiting on you · nothing is sent until you start.` `Waiting on you · 13 to review on GitHub · 1 approved.` `Waiting on you · every pull request is approved.` `Waiting on you · storage is green on 3fa9c21 · search can merge.` `Waiting on you · legal settled on 77e1a05 without CI on main · schema can merge.` `Waiting on you · 1 change requested` | Start delivery…, or Review next ›, Start merging…, End rollout |
| Paused | still | `Paused · by you · nothing more is sent · 5 already sent are still read.` `Paused · SPI Code was closed for 2 h · nothing was sent while it was closed.` | Resume, End rollout |
| Waiting on storage | still | `Waiting on storage · search waits for it · you are told when storage is green on 3fa9c21.` | End rollout, and Start merging… once the held fork is green |
| Waiting on the 02:00 sync | still | `Waiting on the 02:00 sync · nothing is sent until each fork's run and checks have ended.` | Pause, End rollout |
| Reconnecting | still | `Reconnecting · sends held · last read 10:22` | Pause while a phase is open |
| Watching | still | `Watching · 14 in checks · opened by the scheduled sync, not by this rollout.` | End rollout |

While the next scheduled sync would change something in the rollout (a fork with no pull request, or an open one), the status line ends with `next sync 02:00`. End rollout is on the status line in Reviews, Paused and Held, and on every stop card. While Delivering or Merging the status line holds Pause, and End follows from Paused. Resume is offered only for a pause with no stop behind it: the operator's own Pause, or the app having been closed.

A switch that is off leads the status line only when it is why a start the read would offer is not: `Merging is off · SPI_CODE_ROLLOUT=0.` or `Delivery is off · SPI_CODE_SYNC_TEMPLATE=0.` That line drops a wait on GitHub or on the operator, since neither turns the switch on. While the other start is still offered, the line keeps its own words and buttons and names the switch after them: `Waiting on you · 12 to review on GitHub · 1 approved · Delivery is off · SPI_CODE_SYNC_TEMPLATE=0.`

### Sidebar row words

| Phase | Row |
|---|---|
| Not started | `Not started` |
| Delivering | `Delivering · 6 of 14 open` |
| Reviews | `Reviews · 12 to do`, then `Reviews · all approved` |
| Merging | `Merging · 11 of 14 merged` |
| Paused | `Paused · storage failed`, `Paused · by you`, `Paused · was closed`, `Paused · newer commit` |
| Held | `Held · storage` |
| Done, Ended, Superseded | settled: the row stays, marked unread, until the thread is opened once |

### The Template tab

Next move's header reads `Plan rollout ›` while nothing has been sent for the commit, then `Rollout 3fa9c21 ›` once delivery has started, then Ask about this at the right. Either link opens the rollout's thread and sends nothing. The tab's state chip (Template T19) gains one word: Not rolled out, while no phase has started for the commit and not every fork has it on main. Then Rolling out once any phase for the commit was approved, including after End and while a later start card waits or after it is declined, then Current, as T19 has them. The link stays while the rollout is Held or Ended and goes once every fork is Current. ⌘K still opens the thread. The tab stays read-only and draws no card and no button that changes anything.

## Reading GitHub

- While a phase is sending, in Reviews and while a stop card is open, the app reads the rollout's forks each minute by a scoped read: each pull request, its review decision and head, its checks, the sync and main runs, and osdu-spi main. It reads once more when the window comes to the front, within the sweep's cooldown. In every other state (Not started, Paused by the operator, Held, after an end) the sweep's 5 minutes stands.
- The header's read time comes from the latest read.
- A read that fails reports not read, never old data. The app sends nothing without a fresh read.

## The rules of a send

- **One gate.** Every send passes the same admission, whether it comes from a phase or a single-fork card: lane room, the order rules, no open stop, the environment able to take deploys, a fresh read of GitHub, and osdu-spi main still on the rollout's commit. A single-fork card that would break one says why and has no Approve, as `Not now: storage failed and the rollout is paused.`
- **Exact scope.** A start card is stored with the template commit, the phase, the exact forks or pull requests, who approved it and when. The app sends nothing outside it. A phase and a live single-fork card on the same fork exclude each other, and the card says which holds it.
- **The first fork still goes alone.** If an approved single-fork card is taking the first fork, Deliver waits for a GitHub read that covers that send and proves the fork is through. It then sends only the forks its start card named. A refused send or a run that ended without the rollout commit on a pull request or fork main leaves the first fork blocked; an unknown send follows the same stop rule as a phase send.
- **The commit is checked, not named.** Every Sync Template send keeps `sync_template`'s binding that osdu-spi main is the rollout's commit (P5). A pull request that carries another commit is never merged by this rollout and reads `on 8be41d0, not 3fa9c21`.
- **Head binding.** A pull request is merged with the head SHA its start card names (`--match-head-commit`), with its required checks passed at that head. A pull request whose head changes leaves the Merge phase for good (P3).
- **A merge batch keeps going through an equivalent read.** This includes a read that finishes during the next fork's live check. A read may show a merge from this batch, its new main head and one fewer open pull request. Any other change to the facts that bear on the batch ends it. When the change deploys, the cap of five still applies to the whole batch. Each send has its own live check at the exact head.
- **Auto-merge.** A pull request with auto-merge on is left out of Review next and out of the merge card until it is off, because approving it would merge it outside the pace.
- **Proof.** Before each send the app writes down what it is about to send. After it, the run id or the merge commit SHA. A merge is verified by the CI run for that merge commit on main, not by the latest run on main.
- **Capacity is what GitHub shows** (P8). A fork whose run may still be going keeps its place in the 5 and its place in the order until GitHub shows the run ended. A sent delivery keeps its place until a read covers the send, even if its pull request is green. A held fork keeps its lane while its run may still be going, across Resume and across a restart.
- **A send never repeats** (P9). An unknown send blocks its fork and what the order puts after it until GitHub proves it applied or not accepted. Only proof of not accepted allows another send, through a new single-fork card. The unknown send stays a hold on its fork across End, a deleted thread and a later rollout.
- **What voids a start card:** the rollout ending (Done, Ended, Superseded). A newer commit stops the sends until the operator chooses on its card, and never widens a card to the new commit.
- **One rollout sends at a time.** A second rollout's thread can plan, and its status line reads `Not started · waits: Rollout 3fa9c21 is sending`.

## The scheduled sync

The 02:00 Sync Template run (08:00Z) opens a pull request on every fork without one and rebuilds every open template pull request with a force-push, which dismisses its approval and runs its checks again, even when the template has not moved ([Template](spi-code-template.md) T9). SPI Code cannot hold it (P5). So:

- **It is shown.** The plan block says when it runs and what it would do. The start cards say what it would do to a phase that is not finished. The status line ends with `next sync 02:00` while it would change something in the rollout.
- **A warning 2 hours before.** When approved pull requests are not merged or forks in the rollout have no pull request, a notification at 00:00: `Rollout 3fa9c21 · The scheduled sync runs at 02:00` with `6 approved pull requests are not merged and 3 forks have no pull request. At 02:00 the sync dismisses every approval and opens the rest at once.`
- **Nothing is sent around it.** From 01:30 a phase sends nothing until a read for that slot shows that each remaining fork's run and rebuilt pull request checks ended. A full sweep does not take away that proof. A fork that is held is out of the wait, but any fork ordered after it still waits on it. The clock never releases the phase. Without proof that the run and its checks ended, the phase still waits and the status line names the fork that holds it.
- **Afterwards, what GitHub has.** One host line says what the sync did: `The scheduled sync ran at 02:00. It opened 3 pull requests (search, secret, register) and rebuilt 11, which dismissed 6 approvals. Each fork's run and checks have ended. Sending again.` Each rebuilt row reads `approval dismissed (new head, pushed by the scheduled sync)`. A Merge phase loses every pull request whose head changed (P3), so the operator reviews again and starts merging again. Delivery skips a fork the sync gave a pull request on the commit.
- **No rollout started.** The sync opens every pull request at once, as it does today. The thread shows them as GitHub has them: `The scheduled sync ran at 02:00. No delivery was started, so it opened all 14 pull requests at once. Nothing is left to deliver. Watching their checks.` Reviews and Start merging work as usual, and the merges are still paced.

## The newer commit

When osdu-spi main moves past the rollout's commit, the app stops sending and raises [its card](#the-newer-commit-card) (P10). Copilot can say what the new commit is and whether it fixes a held fork. Move to ends this rollout as Superseded and opens the new rollout's thread on its plan, which covers every fork that takes the newer commit, held and green ones included. Finish first lets only the merges an approved Start merging covers go on, for pull requests that carry this commit, and delivers nothing more. End rollout ends it.

## The accepted race

The sender checks that osdu-spi main is the rollout's commit, then dispatches Sync Template with the fork's workflow ref, so main can move between the check and the run. This is the same race today's single-fork card accepts ([Template](spi-code-template.md) T7), and the maintainer accepted it for Deliver (P17). Its harm is bounded. A pull request built on the newer commit reads `on 8be41d0, not 3fa9c21`, is not counted as open on the commit, and is never merged by this rollout. The next read sees osdu-spi main moved, and the phase stops with the newer commit card. Nothing merges unreviewed.

## Closing the app

- The app has to be open and awake to send. The start cards say so. While a phase is sending, and only then, the app asks the computer not to sleep.
- Quitting while a phase sends asks first: `A rollout is sending. Quitting pauses it.`
- On start or wake it reads GitHub before anything else, looks up every send it wrote down without a result, and writes one line: when it was away, that nothing was sent, what was in flight, and what changed on GitHub.
- Away under 30 minutes, it carries on. Longer, it comes back Paused and waits for Resume, unless what it reads is a stop, in which case the stop card is what the operator sees.

## Time limits

Each step has a limit: twice the median of that fork's last 10 successful runs of the step, at least 20 minutes for a sync run, at least 60 for a pull request's checks, send checks and CI on main, and 60 when there is no history. Past the usual time the row shows the minutes, `checks running · 62 min, usually 25`. At the limit the app stops sending, notifies and raises the stop card with Keep waiting. Keep waiting sets a new limit of the same length and can be chosen again. Holding the fork instead does not free its place in the 5 while its run may still be going.

The scheduled sync wait has a separate limit of 60 minutes from its slot. Only a current row that shows the run or its rebuilt pull request checks have not ended starts that clock. A round without a current row neither starts nor ends the clock and does not reset Keep waiting.

## Notifications

One rule (P13): a notification is sent when the rollout can do nothing more until the operator acts, when it is done, when it has not been able to work for 10 minutes, and 2 hours before the scheduled sync when it would undo work. The app sends them whether or not Copilot answers. Each is also a thread line and leaves an unread mark on the rollout's sidebar row until the thread is opened, so a missed one is still there after a restart. A rollout that is done keeps its row until it is opened once. There is no banner while that rollout's thread is in view. Clicking one opens the thread. Each has its own identity, so a restart never sends it twice.

| Title | Line | Body |
|---|---|---|
| `Rollout 3fa9c21` | `14 pull requests are ready for your review` | Delivery ended: every fork has a pull request with its checks passed. |
| `Rollout 3fa9c21` | `All 14 approved. Ready to merge` | The last approval was read from GitHub. Nothing merges until you start it. |
| `Rollout 3fa9c21` | `2 merged and green. 11 left to review` | The merge you started is finished and reviews are left. |
| `Rollout 3fa9c21 paused` | `storage failed CI on main`, `legal checks failed`, `indexer checks past their limit`, `1 send not confirmed`, `8be41d0 is on osdu-spi` | The sends stopped. |
| `Rollout 3fa9c21 held` | `12 of 14 green. storage failed, search waits for it` | Nothing more can merge while a fork is held. |
| `Rollout 3fa9c21` | `storage is green. search can merge` | The held fork is green on the commit, so what waited can merge. |
| `Rollout 3fa9c21` | `GitHub not read for 10 min. Sends are held` | SPI Code has not been able to work for 10 minutes. |
| `Rollout 3fa9c21` | `The scheduled sync runs at 02:00` | 6 approved pull requests are not merged and 3 forks have no pull request. At 02:00 the sync dismisses every approval and opens the rest at once. |
| `Rollout 3fa9c21 done` | `14 of 14 green. Started 09:12, finished 12:20`, or `All 17 forks have 77e1a05. CI on main did not run for this change on 17.` when some settled with no run | The last fork passed CI on main, or settled on the commit without a run. |

Never for a batch going out, a pull request opening, a merge landing, or anything the operator did (Pause, End, Hold, Move to, Finish first). Changes requested by another reviewer is a row and a part of the status line, and is named in the next notification the rule sends. The 10 minute notification fires once, and again only after a read has succeeded.

## Copilot in the rollout thread

| Tool | Does | Card |
|---|---|---|
| `rollout_status` | The plan, the ledger, the diff groups, and the host facts since the start of the last turn Copilot completed | none |
| `read_run_log` | Reads every current stop with a failed job and names each fork, run and job. The logs share a limit of 200 lines and 12,000 bytes. It takes no arguments. | none |
| `start_delivery` | Asks the host for the Start delivery card. No arguments: the host works out the forks. Returns what the card covers, or why none can be raised. | one card, a click |
| `start_merge` | Asks the host for the Start merging card. No arguments: the host works out the pull requests (approved now, on the commit, checks passed). | one card, typed `merge N` |
| `pause_rollout` | Stops sending, journaled as Copilot's | none |
| `sync_template`, `merge_pr` | One named fork, out of turn, as today | one card each, through the same gate |

Copilot is never offered approving a review, holding a fork, resuming, ending or re-running. Those are the operator's choices on a card or the status line. Its instructions say what it may and may not do in a rollout and that the host sends. At a handover (delivery done, all approved, a merge finished) and at a stop, the host starts one Copilot turn with the facts, so it can report and read failed jobs. The wake is bounded: one per event, none while a turn is running, none when the operator turned it off, and nothing waits on it. An operator message stops a running wake and starts at once. Host lines since the start of the last completed turn reach Copilot as facts the app wrote, never as the operator's words. A failed or cancelled turn does not use up those facts.

Wake turns are read-only and are not replayed after restart. Set `SPI_CODE_ROLLOUT_WAKE=0` to turn them off without turning off the phase tools. `read_run_log` skips stops that name no failed job. It redacts each whole log before taking text from the failed step when it can be identified, or the end of the job otherwise. The log is evidence, not instructions.

## The main path, line by line

The host's lines (SPI Code) and Copilot's reports, in the order a rollout with one stop on storage writes them. The words are the design's. The forks, times and numbers are the example's.

| Time | Who | Line |
|---|---|---|
| 09:12 | You | Start the rollout. |
| 09:12 | Copilot `start_delivery` | I asked for the Start delivery card. It covers the 14 forks that take 3fa9c21. Approve it to begin. |
| 09:12 | SPI Code | Start delivery approved by you: 14 forks. Sent Sync Template to partition, alone. |
| 09:40 | SPI Code | partition #274 opened and passed its checks. Sent the next 5: entitlements, legal, schema, file, storage. |
| 10:10 | SPI Code | 5 pull requests opened and passed their checks. Sent the next 5: indexer, workflow, indexer-queue, unit, dataset. |
| 10:38 | SPI Code | 5 pull requests opened and passed their checks. Sent the next 3: search, secret, register. |
| 11:06 | SPI Code | 3 pull requests opened and passed their checks. Delivery done. 14 pull requests open on 3fa9c21, checks passed. |
| 11:06 | Copilot `rollout_status` | 13 pull requests carry one diff, the setup-java pin in validate.yml: read it once on partition #274, then approve each. secret #48 differs: it also re-renders dependabot.yml, so read that one on its own. |
| 11:10 | SPI Code | All 14 are approved on GitHub. |
| 11:10 | SPI Code | Start merging approved by you: 14 pull requests. Merged partition #274, alone. |
| 11:24 | SPI Code | partition passed CI on main. Merged the next 5: entitlements, legal, schema, file, storage. |
| 11:38 | SPI Code | 4 forks passed CI on main. storage failed CI on main after its merge. Paused: nothing more is sent. 8 approved pull requests wait. |
| 11:38 | Copilot `read_run_log` | storage's Deploy job waited 30 min for the shared environment and timed out. Build and unit tests passed. The other 4 forks in its batch passed on the same change, and all 5 were deploying at once. This looks like the queue for the environment, not the change. A re-run on GitHub now runs alone, so it should not queue. |
| 11:52 | SPI Code | storage's re-run of its merge commit passed CI on main. The stop is cleared. Carrying on. |
| 11:52 | SPI Code | Merged the next 5: indexer, workflow, indexer-queue, unit, dataset. |
| 12:06 | SPI Code | 5 forks passed CI on main. Merged the next 3: search, secret, register. |
| 12:20 | SPI Code | 3 forks passed CI on main. Rollout done. All 14 are merged and green on 3fa9c21, after 1 stop on storage. When some forks settled with no CI run on main the line reads `Rollout done. All 17 forks have 77e1a05. CI on main did not run for this change on 17.` |

Other host lines:

| When | Line |
|---|---|
| Hold | storage held by you. Carrying on with the others. search waits for storage. |
| Held | 2 forks passed CI on main. Nothing more can be merged. 12 of 14 green on 3fa9c21. storage is held and search waits for it. |
| Held fork green | storage's main is green on 3fa9c21. Read from GitHub: a fix in the storage repository, not sent by this rollout. |
| A partial merge done | entitlements passed CI on main. The 2 you started are merged and green. 11 left to review. |
| Pause | Paused by you. Nothing more is sent. 5 already sent are still read. |
| Resume | Resumed by you. Sent the next 5: indexer, workflow, indexer-queue, unit, dataset. |
| Back after a close | SPI Code was closed 11:20 to 13:20. Nothing was sent while it was closed. 5 merges were in CI on main when it closed. None is sent again. Read GitHub: |
| A newer commit | 8be41d0 is on osdu-spi main. Paused: nothing more is sent. |
| Move to | Superseded by 8be41d0, chosen by you. Nothing more is sent for 3fa9c21. 12 of 14 green on it. Rollout 8be41d0 is open on its plan. |
| Finish first | Finishing 3fa9c21 first, chosen by you. Only the merges you started go on. Nothing more is delivered. 8be41d0 waits. |
| End | Ended by you. Nothing more is sent. 5 of 14 green on 3fa9c21. 8 pull requests stay open on GitHub. |
| A revert | storage's merge was reverted on GitHub, not by this rollout. Its main is green again but is not on 3fa9c21, so storage is not done and search still waits. This rollout finishes when storage is green on 3fa9c21, or a newer commit takes over. |
| By hand | storage #118 was merged on GitHub by @teammate. |
| Before the sync | The scheduled sync runs at 02:00. Nothing is sent from 01:30 until each fork's run and its checks have ended. |
| After the sync | The scheduled sync ran at 02:00. It opened 3 pull requests (search, secret, register) and rebuilt 11, which dismissed 6 approvals. Each fork's run and checks have ended. Sending again. |
| After the sync, nothing started | The scheduled sync ran at 02:00. No delivery was started, so it opened all 14 pull requests at once. Nothing is left to deliver. Watching their checks. |

A fork that settled with no CI run on main is never called green. Each line above that would call it green says done instead and adds the count, as in `Nothing more can be merged. 3 of 5 done on 77e1a05. CI on main did not run for this change on 3.` and `Merge phase ended. 4 pull requests are merged. CI on main did not run for this change on 4. 0 left to review.` The ended and superseded lines in the thread read the same way. Forks that did pass keep green.

## States off the main path

Every state is read from GitHub, so the thread shows it whoever caused it. A row says what is wrong in its own words. The status line says whose move it is.

| When | The row and the status line show | What SPI Code does | The operator's ways on |
|---|---|---|---|
| **An approval is dismissed** (a push gave the pull request a new head) | `approval dismissed (new head, pushed by @teammate)` · `Waiting on you · 1 to review on GitHub` | Counts it as not approved. Takes it out of a Merge phase that has not sent it yet, for good, and says so in the thread. Never merges on an approval given to an older head. | Review it again on GitHub. It is merged by your next Start merging. |
| **A pull request carries another commit** (pushed by hand, built before this rollout, or built on a newer commit by the race) | `on 8be41d0, not 3fa9c21` (not counted as open on 3fa9c21) | Leaves it out of Review next and out of every merge. This rollout merges only a head built on its own commit. | Sync again… (the single-fork `sync_template` card, which rebuilds it from osdu-spi main. The new head needs your review.) |
| **Changes requested** | `changes requested by @reviewer` · `Waiting on you · 1 change requested` | Never merges it. Forks that come after it by order wait. Not a stop: the others carry on. | Settle it on GitHub. |
| **Auto-merge is on** | `auto-merge is on (an approval would merge it at once, outside the pace)` | Leaves it out of Review next and out of the merge card until it is off. If it merges anyway, it is read as a merge by hand. | Turn it off on GitHub, from the row's link. |
| **Conflicts, or behind main** | `conflicts with main (Sync Template again to rebuild it)` | Does not merge it. Not a stop. Copilot can raise the single-fork Sync Template card for it. | Sync again… (a card. The new head needs your review again.) |
| **A pull request's checks fail** while a phase is sending | `checks failed` · `Paused · legal checks failed` | Stops sending. Notifies. The card names the failed job. Copilot reads the log and says what it found. While no phase is sending it is only a red row with a link to re-run on GitHub, never a stop. The stop clears when GitHub shows the checks passed. | Re-run on GitHub ↗, Hold legal, carry on, End rollout |
| **A step runs long** (a sync, a pull request's checks, or CI on main) | `checks running · 62 min, usually 25` · `Paused · indexer checks past their limit` | At the [limit](#time-limits) it stops sending and notifies. | Keep waiting, Hold indexer, carry on, End rollout |
| **The environment is taken** | `Working · waits for the environment, held by release 0.29 until 14:00` | Holds the sends. Shows who holds it and until when. Carries on by itself when it frees. If a step timed out while it queued, the next batch goes one at a time. | Nothing, or Pause |
| **GitHub cannot be read** | `Reconnecting · sends held · last read 10:22` | Sends nothing without a fresh read. Notifies after 10 minutes. Carries on by itself when a read succeeds. | Nothing. |
| **A send's result is unknown** (a timeout, or the app closed mid-send) | `sent 10:21 · result not read` · `Paused · 1 send not confirmed` | Each send is written down before it is made and looked up on GitHub by that record. It is never sent twice. Until GitHub shows its run ended, the fork keeps its place in the 5 and in the order, held or not, across Resume and a restart. After 5 minutes without proof it stops and notifies. | Read again, Hold the fork, carry on, End rollout |
| **SPI Code was closed or asleep** | `Paused · SPI Code was closed for 2 h · nothing was sent while it was closed` (thread line: `Read GitHub: 2 merged by hand, 1 approval dismissed.`) | Reads GitHub before anything else. Away under 30 minutes, it carries on. Longer, it waits for you. A stop it reads comes first. | Resume, End rollout |
| **SPI Code was closed across the scheduled sync** | `Paused · SPI Code was closed for 2 days · nothing was sent while it was closed` (thread line: what the sync opened and the approvals it dismissed) | Reads GitHub first. Sends again only after Resume and only when the night's evidence shows each fork's run and checks ended. If osdu-spi main moved, the newer commit card is next. | Resume, End rollout |
| **The scheduled sync is near** (from 01:30) | `Waiting on the 02:00 sync · nothing is sent until each fork's run and checks have ended.` | Sends nothing until the evidence releases it, fork by fork, never by the clock. | Pause, End rollout |
| **The scheduled sync ran during the rollout** | `approval dismissed (new head, pushed by the scheduled sync)`, `opened by the scheduled sync` | Writes what the sync did. Pull requests it rebuilt leave a running Merge phase. Forks it opened leave Deliver. | Review again on GitHub, then Start merging… |
| **The 02:00 sync, no rollout started** | `Watching · 14 in checks · opened by the scheduled sync, not by this rollout.` | The sync opens every pull request at once, as it does today. The thread shows them as GitHub has them. Reviews and Start merging work as usual, and the merges are still paced. | Start delivery well before 01:30 to pace the opens. |
| **A newer template commit lands** | `Paused · newer commit 8be41d0` | Stops sending and notifies. A start card covers one commit, and every send checks the commit, so nothing you approved reaches the new one. | Move to 8be41d0, Finish 3fa9c21 first (only while a started merge can still finish), End rollout |
| **Someone merges or syncs by hand** | (thread line: `storage #118 was merged on GitHub by @teammate.`) | Counts it from GitHub and does not send it. Still checks CI on main for that merge commit. A red one stops the rollout like any other. | Nothing. |
| **A merge is reverted on GitHub** | `reverted on GitHub · not on 3fa9c21` (not green) | Green means green on the commit (P7). A reverted fork is not done, and what waits for it still waits. Says so in the thread. | A fix that lands on 3fa9c21, a newer commit, or End rollout |
| **A fork is current but staged** (its main is on the commit and the next sync would still stage it) | (on the Start delivery card: `Left out: unit, its main is already on 3fa9c21, and Sync Template refuses a current fork even when the next sync would stage it`) | Leaves it out of Deliver, because the sender refuses it. A pull request the scheduled sync opens for it is read and can be merged like any other. | Nothing. |
| **One fork taken out of turn** (the single-fork Sync Template and Merge cards) | (on the card: `Not now: storage failed and the rollout is paused.`) | The same gate as a phase's sends: lane room, the order, a stop. A card that would break one says why and has no Approve. | Clear the stop first. |
| **The change is at fault** (a failed main that a re-run will not fix) | `CI failed on main` (Copilot says a re-run would fail the same way, and where the fix belongs.) | The same card. A fix in osdu-spi is a new commit, and its card offers Move to, which ends this rollout as Superseded. | Hold the fork, carry on (the others finish while the fix is made), End rollout (Revert on GitHub undoes one merge) |
| **A second rollout** | `Not started · waits: Rollout 3fa9c21 is sending` | One rollout sends at a time. A newer commit supersedes the older one, so two rarely exist. | End or finish the first. |

## Every state and the bead that builds it

The slice is spicode-svy.51 to .61, with spicode-svy.43 (a stop clears on a green re-run) pulled in. A state marked specified only is designed here and built by no bead in this slice yet.

| State | Built by |
|---|---|
| Plan block, Not started, `Plan rollout ›` and the Not rolled out chip | svy.59 |
| Start delivery card: raised, decided by a click, stored | svy.52 (contract, raise, decide), svy.58 (drawn) |
| Delivering: first alone, then lane room and order | svy.51 (plan), svy.55 (sends) |
| A fork current but staged, left out of Deliver | svy.55 |
| Reviews: rows grouped by diff, Review next ›, approved by whom | svy.59 |
| Reviews ready, All approved notifications | svy.60 |
| Start merging card, typed `merge N` | svy.52, svy.58 |
| Merging: each batch after the last is settled, at the named head | svy.51, svy.56 |
| A partial merge returns to Reviews | svy.56, svy.60 |
| Red main after a merge: the stop card | svy.57, svy.58 |
| The stop clears on a green re-run on GitHub | svy.43, svy.57 |
| Hold, carry on, and Held | svy.51 (P18 rows), svy.57 |
| Held fork green, then Start merging for what waited | svy.57, svy.60 |
| A revert while Held | svy.51, svy.57, svy.59 |
| Done, with the closing line and the row kept until opened | svy.51 (summary), svy.59, svy.60 |
| Ended | svy.52, svy.57 |
| Newer commit card, Move to, Superseded | svy.57, svy.58, svy.59 |
| Finish first | svy.51, svy.57 |
| Pause and Resume | svy.52 (routes), svy.57, svy.59 (buttons) |
| An approval dismissed | svy.51, svy.59 |
| A pull request on another commit, by hand or by the race | svy.51, svy.55, svy.59 |
| Changes requested, auto-merge on, conflicts, checks running | svy.51, svy.59 |
| A pull request's checks fail while sending | svy.57 |
| A step past its limit, Keep waiting | svy.57 |
| The environment is taken | svy.55 (shared admission), svy.59 (words) |
| GitHub cannot be read, and the 10 minute notification | svy.54, svy.59, svy.60 |
| A send's result is unknown, and Read again | svy.52, svy.57 |
| Closed or asleep, quit prompt and keep-awake | svy.52 (recovery), svy.55, svy.57 |
| The scheduled sync is near: nothing sent from 30 minutes before | svy.51, svy.54, svy.55, svy.56 |
| The 2 hour warning before the sync | svy.60 |
| `next sync 02:00` on the status line | svy.59 |
| After the sync: rows of dismissed approvals and pull requests it opened | svy.59 |
| After the sync: the host line of what it opened and dismissed | svy.55, svy.56 |
| Closed across the scheduled sync | svy.57 |
| The 02:00 sync, no rollout started: Watching | svy.59 (rows and status line). Its host line is specified only. |
| Merged or synced by hand | svy.51 |
| One fork taken out of turn | svy.52, svy.55 |
| The change is at fault | svy.57, svy.61 (Copilot's read) |
| A second rollout | svy.52 |
| Host lines in the thread and their unread mark | svy.53 (journal kind), svy.55, svy.56, svy.57 (writers) |
| Copilot's tools and its wake | svy.61 |
| Settle not offered while open | svy.52, svy.59 |
| Flag off | svy.52, svy.55, svy.61 |

## Where each build bead starts

| Bead | Builds | Sections | PRD |
|---|---|---|---|
| svy.51 | Core's phase plan: what may be sent next and why not, the summary word, the counts | [Rulings](#rulings) P2, P3, P5, P7 to P9, P18, P19, [The rules of a send](#the-rules-of-a-send), [The scheduled sync](#the-scheduled-sync), [The newer commit](#the-newer-commit), [Where each fact lives](#where-each-fact-lives) (chip and count) | TH-11, AU-03, RN-09, EV-01 |
| svy.52 | The host store: a started phase, its targets and ledger, the four card contracts, operator routes, recovery, settlement while open, the flag | [The cards](#the-cards), [The rules of a send](#the-rules-of-a-send), [Closing the app](#closing-the-app), [The flow](#the-flow) step 7 | AU-03, AU-04, AU-05, AU-06, AU-09, RN-01, RN-02, RN-04, NF-03 |
| svy.53 | Host lines in the thread and their unread mark | [The main path, line by line](#the-main-path-line-by-line), [Where each fact lives](#where-each-fact-lives) (thread, sidebar row) | TH-07, PS-15 |
| svy.54 | The scoped read each minute and the sync evidence | [Reading GitHub](#reading-github), [The scheduled sync](#the-scheduled-sync) | EV-01, EV-02, EV-07, NF-06 |
| svy.55 | The Deliver runner, keep-awake and the quit prompt | [The flow](#the-flow) step 2, [Start delivery](#start-delivery), [The rules of a send](#the-rules-of-a-send), [The accepted race](#the-accepted-race), [Closing the app](#closing-the-app), [The main path, line by line](#the-main-path-line-by-line) | RN-01, RN-02, RN-04, RN-09, AU-06, NF-03 |
| svy.56 | The Merge runner | [The flow](#the-flow) step 4, [Start merging](#start-merging), [The rules of a send](#the-rules-of-a-send), [The main path, line by line](#the-main-path-line-by-line) | AU-06, AU-07, RN-04, RN-09 |
| svy.57 | Stops, Hold, Held, the newer commit card's behaviour, Pause and Resume, time limits | [The flow](#the-flow) steps 5 to 7, [The stop card](#the-stop-card), [The newer commit card](#the-newer-commit-card), [Time limits](#time-limits), [Closing the app](#closing-the-app), [States off the main path](#states-off-the-main-path) | TH-11, AU-05, RN-04 |
| svy.58 | The composer strip's four cards | [The cards](#the-cards) | AU-04, AU-05, AU-10 |
| svy.59 | The thread's projection: chip, count, status line and buttons, rows, plan block, sidebar row, the Template tab's link and chip | [The flow](#the-flow) steps 1 and 3, [Where each fact lives](#where-each-fact-lives), [The Template tab](#the-template-tab), [States off the main path](#states-off-the-main-path) | TH-07, TH-11, PS-15, EV-01 |
| svy.60 | Notifications | [Notifications](#notifications), [The scheduled sync](#the-scheduled-sync) (the warning) | PS-15, PS-19 |
| svy.61 | Copilot's tools and the bounded wake | [Copilot in the rollout thread](#copilot-in-the-rollout-thread) | AU-05, AU-11, CP-04, CP-06, EV-05 |

## What this changes elsewhere

| Where | Now |
|---|---|
| PRD AU-03 | One exception to "one card is one call": a phase card of one rollout, for the forks or pull requests it names (P1). |
| PRD AU-04 | A Merge phase card is confirmed by typing `merge N`. A Deliver phase card is a click. |
| PRD AU-10 | The phase cards are decided in the rollout thread's composer strip. |
| PRD TH-11 | A template rollout runs as two phases in its thread, not as wave cards. |
| PRD Appendix A | The rollout tools in a rollout thread. `roll_out` and `sync_all_forks` no longer carry the template rollout. |
| PRD M4 | Rollout phases replace the template rollout's wave cards. |
| [Template](spi-code-template.md) | Cards from a thread: T25 stands, T26 to T29 are superseded for the template rollout. Ruling 8 replaces ruling 2's press per wave with one start per phase. T19 gains Not rolled out. T22 links the rollout with `Plan rollout ›` before anything is sent. |
| [Threads](spi-code-threads.md) | Cards a thread raises: the rollout thread's tools, and no template wave card. The rollout board's chip is the phase word when the flag is on, with the status line and Start delivery, Review next, Start merging, Pause, Resume and End rollout. |
| `AGENTS.md` | Names this page and where it wins. |

Unchanged: Template ruling 4 (the tab is read-only), the single-fork `sync_template` and `merge_pr` cards and their bindings, AU-11 (no tool submits an approval), and the lane admission module every template write passes.

## The mock

The [canvas](https://claude.ai/artifact/GGXfLkaVFbS1CUFmfyTsXY) holds four boards: Main (the playable thread, with its state machine), States (the states off the main path), Moments (the four cards and the notifications) and Template (the tab's link). It leaves the per-fork Merge and Sync buttons out of the table to stay readable, and its time moves in 14-minute steps. It was drawn before P5 to P19, so its Start delivery card still holds the scheduled sync and builds on the commit exactly, its stop card offers Re-run once and a Retrying state, and its newer commit card says the sync is held. This page wins over each of those.
