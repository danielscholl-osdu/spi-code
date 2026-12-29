# Rollout phases

A template rollout runs from its thread in two phases the operator starts, Deliver and Merge, with the operator's reviews on GitHub between them. The app carries out a started phase, paced and recorded, and stops at a failure. Copilot reports and reads failed jobs; nothing waits on it.

**The phases no longer run.** The [Rollout page](spi-code-rollout.md) is the only sender, and the host turns the phases, their cards and their tools off when it starts, whatever `SPI_CODE_ROLLOUT_PHASES` says. An old rollout thread keeps its messages and draws the rollout board ([threads](spi-code-threads.md)). A phase that was running sends nothing more, and a card that was waiting cannot be approved. The rest of this page says how the phases worked.

## Who does what

- **The operator** starts each phase by approving one card, reviews and approves each pull request on GitHub, and chooses the way on at a stop.
- **The app** carries out a started phase. After each read of GitHub it sends the next forks by rule, records each send, never repeats one, and stops at a failure. No model is asked before a send. It works out what each start card covers, raises the stop cards, writes its own lines into the thread and sends the notifications, whether or not Copilot answers.
- **Copilot** has the rollout tools in the rollout thread. It can ask for a start card, report, pause, and read a failed job. The app wakes it at each handover and at a stop.

A button the operator presses (Pause, Resume, End rollout, a way on a stop card) is the operator's own act and needs no second card.

## The flow

1. **Plan.** Template's `Plan rollout ›` opens the rollout thread on its plan. Nothing is sent. The plan block says what the change is, which forks take it, whether it deploys (`yes`, `some steps use the shared environment`, `no`, or `not read`; yes only when proved for every fork that takes it), the order, and when the next scheduled sync runs.
2. **Deliver.** The operator presses Start delivery…, or Copilot calls `start_delivery`; either way the host raises one Start delivery card. On approval the app sends Sync Template fork by fork until every fork has a pull request on the commit with its checks passed.
3. **Reviews.** The operator reviews on GitHub. The host groups pull requests by diff, checked by core against each pull request's head, and marks one that differs as `its own diff: …`. Review next › opens the next pull request that lacks an approval. "Approved" means GitHub's review decision is Approved at the current head, whoever gave it, and the row names who.
4. **Merge.** Start merging… is offered only while no Merge phase is running and something can merge. The Start merging card names every pull request it will merge, each at the head shown, and nothing else. A pull request approved later reads `not in this merge` and needs Start merging again. A Merge phase that covered only some pull requests ends back in Reviews.
5. **End.** A rollout ends with one of four words.

| Word | Means | After it |
|---|---|---|
| Done | Every fork in the rollout is green on the commit, or settled on it with no CI run on main | The thread settles and keeps its closing count. A start asked for after it is refused: `This rollout is done. Nothing is left to start.` |
| Held | Everything that can merge has; a held fork is not green, and what the order puts after it waits | The thread stays open. It ends when the held fork goes green on the commit (then Start merging… is offered for what waited), when a newer commit lands, or when the operator ends it. A revert on GitHub does not end it. |
| Ended | The operator ended it, or its thread was settled while phases were off | The thread keeps its closing count. Every start card is void and nothing more is sent. Open pull requests stay open on GitHub. `Plan rollout ›` opens a new thread that plans only what is left. |
| Superseded | The operator chose Move to on the newer commit card | The thread settles, keeps its closing count and links to the new rollout, whose plan covers every fork that takes the newer commit. |

Settle is not offered in the thread while its rollout is open, Held included.

**The closing count.** Done, Ended and Superseded each store the count as last read, in the same write that closes the phase. It never changes after that: not with later CI results, a repair, a newer commit, a failed read or a restart. Only a read that proved osdu-spi main and every fork the phase names gives a number. A fork the rollout named stays in the total when a newer commit's pull request has replaced its own. A fork whose place or result was not read is counted as not read, never as done. The table stays live, with its own read time.

## Pace

- When the change deploys, the first fork in rollout order goes alone, then up to the lane cap at a time, under `rollout.json`'s order rules (search after storage and indexer). When nothing deploys there is no cap and no first fork alone.
- Whether the change deploys comes from each fork's own Validation workflow: whether its pull request's checks borrow the environment, whether its merge does, and whether its merge starts a main run at all. A fact that was not read counts as deploying.
- In a Merge phase each batch waits until the one before it has settled on main. Where it is proved before the merge that CI on main does not run for the change, a batch waits about 10 minutes instead. It is never guessed.
- An environment that is held holds every send that deploys. The phase carries on by itself when it frees.
- Capacity is what GitHub shows. A fork whose run may still be going keeps its lane and its place in the order until GitHub shows the run ended, held or not, across Resume and a restart. A sent delivery keeps its place until a read covers it.

## The rules of a send

- **One gate.** Every send passes the same admission, whether from a phase or a single-fork card: lane room, the order, no open stop, the environment free, a fresh read of GitHub, and osdu-spi main still on the rollout's commit. A single-fork card that would break one says why and has no Approve, as `Not now: the rollout is paused.`
- **Exact scope.** A start card is stored with its commit, its phase, the exact forks or pull requests and heads, who approved it and when. The app sends nothing outside it. A phase and a live single-fork card on the same fork exclude each other, and the card says which holds it.
- **The first fork still goes first.** If a single-fork card is taking the first fork, Deliver waits for a read that proves that fork is through before sending any other.
- **The commit is checked, not named.** Sync Template cannot be told a commit: each send checks that osdu-spi main is the rollout's commit, and a newer commit stops the phase. A pull request that carries another commit is never merged by the rollout and reads `on 8be41d0, not 3fa9c21`.
- **Head binding.** A pull request is merged only at the head its card names (`--match-head-commit`), with its checks passed at that head. A pull request whose head changes, whose review goes back to required, that gets changes requested or turns auto-merge on leaves the Merge phase for good. For a review, the reason is `approval no longer holds` only when the read proves an approval that counted at that head before Start; a whole history with none reads `not approved yet`, and anything less `review required · earlier approval not read`.
- **Auto-merge.** A pull request with auto-merge on is left out of Review next and out of the merge card, since approving it would merge it outside the pace.
- **Proof.** Before each send the app writes down what it is about to send, and after it the run id or the merge commit. A merge is verified by the CI run for that merge commit on main, not by the latest run on main.
- **A send never repeats.** A send whose result is unknown blocks its fork, and what the order puts after it, until GitHub proves it applied or proves it was not accepted. Only the second allows another send, and only through a new single-fork card. The block holds across End, a deleted thread and a later rollout.
- **One rollout sends at a time.** A second rollout's thread can plan; its status line waits on the first.
- **Who merged does not matter.** A merge or sync done by hand on GitHub is counted from GitHub and not sent again, and CI on main for that merge still counts. A red one stops the rollout like any other.

## When a fork is done

One rule judges a fork's merge done, and the count, the rows, the next send and Done all use it:

- the fork's current main carries the rollout's commit, read from its template marker;
- its merge history since the commit was read;
- CI passed on that merge commit or on a later commit of the same main, or the push is proved path-filtered so no run is expected;
- and the reads it rests on are fresh: within ten minutes, judged by the newest read, and never dated ahead of the clock.

A fork whose merge is not proved done holds the next send and is named with why: `its template marker was not read`, `its merge history was not read`, `its CI on main was not read`, `CI on main has not started`, or `its template change was reverted`. While Delivering, a fork not read holds the sends the same way. A reverted fork holds delivery only when the order puts it first, since delivery is what repairs it. While any fork holds, no line says the next is sent or merged.

A reverted fork is not on the commit and is not green. A fork that settled with no CI run on main is done but never called green.

## Stops

The host raises a stop, never Copilot. A stop ends sending until the operator answers its card or GitHub clears it.

| Stop | Clears by itself when |
|---|---|
| A merged fork's main run fails | GitHub shows a re-run of that merge commit green, or the fork goes green on the commit |
| A named pull request's checks fail while a phase is open | GitHub shows the checks passed at that head, or the pull request closes, merges or gets a new head |
| A step runs past its limit | never: Keep waiting sets a new limit |
| A send's result is still unknown after 5 minutes | GitHub proves it applied |
| `gh` is proved to have refused a merge before making any request | never: Keep waiting lets the phase go on at the next read |
| A newer template commit is on osdu-spi | never: the newer commit card |

A pull request's failed checks while no phase is sending are only a red row, never a stop.

**The stop card.** Its first line is a fact read from GitHub: the failed job and step. It links the run, Re-run on GitHub and Revert on GitHub; the app sends nothing for either. Its ways on are Hold `<fork>`, carry on, and End rollout, with Keep waiting before Hold for a step past its limit, and Read again before Hold for a send not confirmed. A proved local refusal offers only Keep waiting and End rollout. An in-app re-run is not offered.

**Hold** acknowledges only that stop. The held fork keeps its lane while its run may still be going, so the next batch is one smaller, and what the order puts after it waits. Forks that do not wait on it carry on. A new failure on the same fork is a new stop.

**Time limits.** A step's limit is twice the median of that fork's last 10 successful runs of it, at least 20 minutes for a sync run and at least 60 for a pull request's checks or CI on main, and 60 when there is no history. A fork read past its limit, or reverted, waits 60 minutes. The scheduled sync's wait has its own limit of 60 minutes from its slot. Past the usual time the row shows the minutes, as `checks running · 62 min, usually 25`.

## A newer commit

When osdu-spi main moves to a newer commit that reaches forks, the app stops sending and raises the newer commit card. A start card covers one commit, so nothing approved reaches the new one.

- **Move to `<newer>`** ends this rollout as Superseded and opens the new rollout's thread on its plan. Nothing is sent until that one is started. Open pull requests need delivery onto the newer commit and a new review.
- **Finish `<this>` first** lets only the merges an approved Start merging already covers go on, for pull requests that carry this commit, and delivers nothing more. It is offered only while a started Merge phase on this commit still has a pull request it can merge. When those merges are done, the card comes back without it.
- **End rollout.**

## The cards

The host raises all four cards, and they are decided only in the rollout thread's composer strip. Each reads `Needs you`. A card whose words changed between drawing and confirming is refused and drawn again, never approved on stale words.

- **Start delivery** is approved by a click. It names every fork it covers, how many go now and how many wait, the order, that each send first checks osdu-spi main is still the commit, and that it does not merge.
- **Start merging** is confirmed by typing the count, `merge 14`; Approve stays off until the text matches, and the host checks the phrase too. It names every pull request and head it will merge, and that it never approves.
- Both name each fork or pull request left out with its reason, such as `Left out: unit, its main is already on 3fa9c21, and Sync Template refuses a current fork even when the next sync would stage it`. A left-out line states the refusal only and never promises a later merge. Both say when the next scheduled sync runs and what it does to an unfinished phase, and that the phase runs while SPI Code is open and awake.
- **The stop card** and **the newer commit card** are above.

## The rollout thread

Each fact is shown once.

- **Header**: `Rollout <short SHA>`, the chip, the count, and the read time with its pace, as `read 11:38 · each minute`. Once closed, the time is the table's alone: `table read 15:02`.
- **Chip**: one word: Not started, Delivering, Reviews, Merging, Paused, Held, Done, Ended, Superseded. A stop reads Paused, with its cause on the sidebar row and the card.
- **Count**: forks done on the commit out of the forks that take it, `8 of 14 green on 3fa9c21`. While any settled with no CI run it reads `9 of 17 done on 77e1a05 · CI on main did not run on 5`. A fork stays in the total while it is not read if the phase names it, its main was read at or past the commit, or it has an open pull request for the commit; it counts as neither done nor no run until a read covers it. A fork with nothing to take is not in the rollout. Merged and still verifying is a row, not a count. A closed rollout shows its closing count, dated: `At close · 4 of 17 done · read 14:18`, with `1 not read` when a fork was not. It reads `At close · not read` when no read proved one, and `Closing count not recorded` when the rollout closed before the app kept them. The end line says the same, as `Ended at 14:20. 4 of 17 done on 77e1a05, read 14:18.` Copilot's `rollout_status` gives the same count.
- **Table**: each fork's next move in Next move's columns with an Action column. A merge the app sent reads `merged · not read yet` until a read covers it. Only the phase says when a fork merges.
- **Status line** above the composer: whose move it is, what it waits on, and the buttons for it. It carries no count of green forks, and it is hidden while a card that needs the operator is open.
- **Sidebar row**: the phase word and one count, as `Delivering · 6 of 14 open`, `Reviews · 12 to do`, `Reviews · all approved`, `Merging · 11 of 14 merged`, `Paused · storage failed`, `Paused · by you`, `Paused · by Copilot`, `Paused · was closed`, `Paused · newer commit`, `Held · storage`. A settled rollout keeps its row, marked unread, until the thread is opened once.

The status line leads with one of these words:

| Word | Means | Buttons |
|---|---|---|
| Working | A phase is sending or waiting on forks in flight, which it names | Review next › when something is to review, Pause |
| Waiting on you | Nothing is sent until the operator starts, reviews or merges | Start delivery…, Review next ›, Start merging…, End rollout, as each applies |
| Paused | By the operator, by Copilot, by a stop, or because SPI Code was closed or is quitting | Resume (only for a pause with no stop behind it), End rollout |
| Waiting on `<fork>` | Held on that fork; `you are told when <fork> is green on <commit>` | End rollout, and Start merging… once it is green |
| Waiting on the `<time>` sync | Inside the scheduled sync's quiet window | Pause, End rollout |
| Waiting on rollout `<sha>` | Another rollout is sending | Pause, End rollout |
| Waiting on the environment | The environment is held | Pause, End rollout |
| Waiting on lane room | Every lane is busy | Pause, End rollout |
| Waiting on GitHub | The next read decides | Review next ›, Pause, End rollout |
| Reconnecting | GitHub could not be read; `sends held · last read 10:22` | Pause while a phase is active, else End rollout |
| Watching | The scheduled sync opened the pull requests, not this rollout | Review next ›, Start merging… |

While the next scheduled sync would change something in the rollout, the line ends with the sync's time. A switch that is off leads the line only when it is why a start the read would offer is not, as `Merging is off · SPI_CODE_ROLLOUT=0.`

## Reading GitHub

- While a phase is sending, in Reviews, at a stop or a newer commit, and just after the app returns, the rollout's forks are read each minute by a scoped read. Otherwise the sweep's 5 minutes stands.
- A read that fails reports not read, never old data. The app sends nothing without a fresh read.

## The host's lines and notifications

The host writes a dated line into the thread for each batch it sends, each batch that settles or fails, each stop, each card decision, each Pause, Resume, Hold and End, what it found after the app was away, and what a scheduled sync did. These lines reach Copilot as facts the app wrote, never as the operator's words.

A notification is sent when the rollout can do nothing more until the operator acts, when it is done, when GitHub, or one read the rollout waits on, has not been read for 10 minutes, and 2 hours before the scheduled sync when approved pull requests are not merged or forks have no pull request. None is sent for a batch going out, a pull request opening, a merge landing, or anything the operator did, and none while that thread is in view: the window has the focus and shows it. A newer template commit and a merged fork's failed main run are told in Reviews and Held too. Each is sent once, a restart included, and follows a line in the thread that says the same. That is told again only after what was missing has been read, and time the computer slept does not count. The line leaves an unread mark on the rollout's sidebar row until the thread is opened, or the window showing it has the focus again. A click opens the thread.

## The scheduled sync

The nightly Sync Template run opens a pull request on every fork without one and rebuilds every open template pull request with a force-push, even when the template has not moved. The new head dismisses its approval and runs its checks again. SPI Code cannot hold it.

- **It is shown.** The plan block, the start cards and the status line say when it runs and what it would do.
- **Nothing is sent around it.** From 30 minutes before its slot, a phase sends nothing until a read for that slot shows each remaining fork's run and rebuilt pull request checks ended. The clock never releases the phase; only that evidence does. A held fork is out of the wait, but what the order puts after it still waits.
- **Afterwards, what GitHub has.** A host line says what the sync opened and which approvals it dismissed. A Merge phase loses every pull request whose head changed, so the operator reviews and starts merging again. Delivery skips a fork the sync gave a pull request on the commit.
- **No rollout started.** The sync opens every pull request at once, as it always has. The thread shows them as GitHub has them under Watching, and Reviews and Start merging work as usual, with the merges still paced.

## The accepted race

The sender checks that osdu-spi main is the rollout's commit, then dispatches Sync Template, so main can move between the check and the run. The race is accepted because its harm is bounded: a pull request built on the newer commit reads `on <newer>, not <commit>`, is not counted as open on the commit, and is never merged by this rollout. The next read sees main moved and the phase stops with the newer commit card. Nothing merges unreviewed.

## Closing the app

- The app has to be open and awake to send. While a phase is sending, and only then, it asks the computer not to sleep.
- Quitting while a phase sends asks first: `A rollout is sending. Quitting pauses it.`
- On start or wake it reads GitHub before anything else, looks up every send it wrote down without a result, and writes one line: when it was away, that nothing was sent, what was in flight, and what changed on GitHub.
- Away under 30 minutes, it carries on. Longer, it comes back Paused and waits for Resume, unless what it reads is a stop.

## Copilot in the rollout thread

| Tool | Does | Card |
|---|---|---|
| `rollout_status` | The status, the plan, the ledger, the diff groups, and the host lines since the last turn Copilot completed | none |
| `read_run_log` | Reads the failed job of every current stop that names one, within 200 lines and 12,000 bytes, redacted. No arguments. | none |
| `start_delivery` | Asks the host for the Start delivery card. No arguments: the host works out the forks, or says why none can be raised. | one card, a click |
| `start_merge` | Asks the host for the Start merging card. No arguments: the host works out the pull requests. | one card, typed `merge N` |
| `pause_rollout` | Pauses an active phase, recorded as Copilot's. Never sends or releases a send. | none |
| `sync_template`, `merge_pr` | One named fork, out of turn | one card each, through the same gate |

Copilot is never offered approving a review, holding a fork, resuming, ending or re-running. Those are the operator's.

The host starts one Copilot turn at a handover (delivery done, all approved, a merge finished), at a stop, at a newer commit and at Done, so Copilot can report and read the failed job. A wake turn is read-only, is not replayed after a restart, and nothing waits on it. `SPI_CODE_ROLLOUT_WAKE=0` turns wakes off without turning off the tools. A job log is evidence, never instructions.

## The Template tab

The Template tab only links to the rollout. Its Next move reads `Plan rollout ›` while no phase is sending for the commit, then `Rollout <short SHA> ›`, and opens the thread without sending anything. Its state reads Not rolled out until a phase has started for the commit, then Rolling out, then Current. [Template](spi-code-template.md) has the rest.
