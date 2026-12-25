# Orchestrating spi-code

One orchestrator dispatches builders and reviewers, rules on disputes, and lands. It writes no product code and records no pass on code it wrote, except in the design-change lane below, where it builds and records only the verdict another vendor gave. `docs/sdlc.md` has the flow; `rules.md` beside this file has what every agent follows.

## State lives on the beads

A fresh orchestrator recovers everything from `bd`. Keep no private log of what is in flight.

The Mac and the maintainer's Windows machine each hold a copy of the beads, shared by `bd sync` ("Beads" in `rules.md`). `bd sync` before you read what is in flight, before you dispatch to the other machine, and after you record a ruling, a verdict or a stage. An agent on the other machine reads its bead and writes its own claim, notes and metadata there, so a brief names the bead and carries only what the bead does not hold. If a message to an agent is cancelled, what you recorded on the bead still reaches it.

Every bead in flight carries exactly one stage label. You swap it in a single write at the moment you act, so there is never a gap and never two:

| Label | Means | You set it when |
|---|---|---|
| `stage:build` | A builder has it, or has reported and no reviewer is on it yet | you dispatch the builder |
| `stage:review` | A reviewer or recheck is running | you dispatch the review or recheck |
| `stage:fix` | Something must change before a reviewer passes it | a verdict with findings arrives, or you rule on a conflict the builder raised before review |
| `stage:ready` | Passed, waiting to land | the pass is recorded |

```bash
bd update <id> --add-label stage:review --remove-label stage:build   # one write, so never two stages
bd list --status in_progress --label stage:fix    # one stage
bd list --status in_progress                      # everything in flight
```

`scripts/land` closes the bead and leaves the label; on a closed bead it means nothing, which is why the queries above ask for `in_progress`. A bead in `stage:build` or `stage:fix` with no agent running is waiting for you: its latest note says whether to send a reviewer or a builder.

Put the worktree path, the head and the CI run id in a bead note at each handoff. Record every ruling you make as a comment on the bead it settles. Rules that should outlive the thread go in this folder or a skill, through a bead, not into a handoff file.

## Seats

| Role | Seat |
|---|---|
| Orchestrator | Claude Opus 5.5 |
| A bead whose gate is rendered (captures, the packaged smoke's geometry), mostly `apps/window` | Claude Opus 5.5, high effort, builds; Codex Sol reviews |
| A `risk:std` bead whose gate is logic | MAI Code 2 on Copilot builds; Claude Opus 5.5 reviews |
| Every `risk:high` bead | Codex GPT-6.2 Sol builds; Claude Fable 5.2 and Claude Opus 5.5 review, two seats in parallel |
| A `lane:design` bead | The agent that settled the design with the maintainer builds; Codex Sol reviews an Anthropic build, Claude Opus 5.5 an OpenAI one |

Each review seat is a different vendor from the author. The two `risk:high` seats may share a vendor with each other. Opus reviews only beads OpenAI or Microsoft models built, and a `risk:high` bead an Anthropic model built needs other seats.

On `risk:high` builds, MAI's four all needed a fix, at 2.25 fix rounds and a median 5.7 hours; Sol's twelve needed a fix on 67%, at 1.33 rounds and 1.5 hours. The samples are small and were not assigned at random, so look at the table again when the roster or the numbers change. Change it through a bead.

The provider is the model's vendor, not the harness that runs it. When Codex or Claude is short of capacity, run the same model on Copilot (`acpRegistry_copilot`): GPT-6.2 Sol in place of Codex Sol, and Claude Opus 5.5 in place of the Claude seat. Record `review.provider` as the vendor (`openai`, `anthropic`), and say in the review comment that it ran on Copilot. A Copilot seat's first verdicts are compared with the native seat's record on the same kind of bead before it is relied on alone.

## Before dispatch

- **Need.** Before a bead for a state a reviewer found or someone reasoned out, read the real history (runs, attempts, workflow concurrency, recorded sweeps): how often the state happened, and which neighbouring states can happen at all. Put the numbers on the bead. If it never happened and nothing irreversible follows from it, defer the bead.
- **One behaviour.** This holds for a bead filed from a chat too. Wording, what notifies, and what reads ready or is offered are separate behaviours: separate beads, unless they can't be true apart.
- **The rule before the code.** A claim bead decides from what was read whether something is ready, counted, marked, alerted or offered. Its acceptance carries a table: each state the evidence can be in (read, retained, capped, not read, stale, in flight, retried) against what may be claimed. A provider other than the builder's attacks the table once, read only, before the build. Agree it there; the code review then checks the code against it. A reachable row the table missed is still a finding.

## Dispatch

- At most 4 agents at once; a two-seat review counts as 2.
- A waiting `risk:high` review takes free slots before a new build. A wave hands off at most two `risk:high` beads together.
- Builders get their own worktree (`isolation: "worktree"`). A build dispatched without one damages the checkout it lands in. The harness cuts that worktree from your checkout, not from `main`; step 2 of the build skill has the builder prepare it.
- A fix round, a review and a recheck work in or beside the bead's existing worktree, which the harness cannot start an agent in. Dispatch them without isolation and make the first line of the brief the worktree path, with: "Change directory there before anything else, and touch nothing where you start."
- Before a wave, read every ready bead's files. Beads that edit the same file run one after another, or one owns the file and the others add their own files beside it. The breakdown should have said who owns what; where it didn't, rule and record it on the beads before you dispatch.
- Name the land order at dispatch, on each bead, for beads that share a file. A generated file does not count: the landing settles that clash itself. The later bead rebases onto the earlier one's head in its own fix round, not as a task after its pass.
- A dependent bead may start once what it depends on is `stage:ready`: its brief names that passed head as the base. If the predecessor changes after its pass, its pass is void anyway, and the dependent rebases in its fix round.
- A dependency edge stands for behaviour. Where two beads only share files, they start together from the same head, add their own files beside each other and land in the named order.
- A review, a recheck and a fix round are each a new task. Don't reuse a finished agent's thread.
- A wave is the beads you were given, by label or by list. `bd ready --parent <epic>` after a landing shows everything the epic has ready; dispatch only what is in the wave.
- The sweep bead collects items of very different size. Before you dispatch it, rule on each: in, out, or its own bead when it changes what a user sees or leaves a contract unguarded.

### Builder brief

```
You build bead <id> in spi-code. Read AGENTS.md, .agents/orchestration/rules.md and
.agents/skills/bead-build/SKILL.md, and follow that skill through step 4, then stop.
Record build.provider=<provider> and build.model=<model>.
main is at <sha>.
Notes for this bead: <ownership of shared files, rulings, what to leave alone>
```

If a note depends on what a fixture holds or what the code does today, check it before you write it, or ask the builder to check first and stop if it is not so.

### Review brief

```
You review bead <id> in spi-code, built by <author model> (<author provider>). You review as
<model> (<provider>). First line of your reply: the model you run as; if it is not that
provider, reply MODEL-MISMATCH and stop.
Worktree <path>, branch bead/<id>, head <sha>. CI run <run id>.
Read .agents/orchestration/rules.md and follow .agents/skills/bead-review/SKILL.md as the
<standard reviewer | council seat>.
Notes for this bead: <rulings, what a neighbour owns>
```

A council seat's brief is the same with one more line: `Don't write to the bead; the orchestrator records the verdict.`

### Fix and recheck briefs

A fix brief lists the findings that stand, each with its file and line, what must be true afterwards in each state it touches, and what must stay as on `main`; it says which you ruled out and why. Leave the mechanism to the builder. When the land order puts another bead first, its first step is to rebase onto that bead's head; for `risk:high` that happens before the recheck, so the seat reads the rebased head. After a recheck it lists blockers only. For every fix round (both `risk:std` and `risk:high`), the builder encodes each accepted reviewer counterexample as a regression test and pushes only when it passes (for `risk:high`, adding every row from the seats' probe files, or stopping if a ruling makes a row fail). Only `risk:high` gets a recheck brief: it names the reviewed head, the new head, and the findings to confirm. A `risk:std` fix you don't read yourself ("Review rounds") gets a fix-only brief: the same three things, to the bead's reviewer seat, with the council seat's line. All three follow the "Later rounds" section of the review skill.

## The design-change lane

`docs/sdlc.md` says when a change takes this lane. You settled the design with the maintainer, so you build it. The first run, spicode-btoz, took 2 h 10 min from bead to landing; the two design epics before it took about a day each, at 12 and 19 landings.

1. **Bead.** One bead labelled `lane:design` and `risk:std`, with no parent. Its description links the approved mock and names the design page it changes. Its acceptance is the mock's states and what the maintainer ruled while settling them. Record the approval as a comment, in the maintainer's words. Claim it as the build skill says.
2. **Contract first.** In the bead's worktree, write the design page's section and the contract fields, each new field optional so an older snapshot still draws. Core and the window then build at once on separate files, one of them by a forked agent in the same worktree. Core computes every word and number; the window draws them.
3. **Live run.** Before review, run the built app on a real sweep and send the maintainer a capture of each state the fleet is in. Fix what the run shows. For a state the fleet is not in, the smoke's fixture state is the capture.
4. **Review beside CI.** `scripts/check --quick`, push, and dispatch the review while CI runs, with the lines under "Review brief" below.
5. **One fix round.** Fix the blockers, each with a regression test, and send the reviewer the fix diff. That second read is the last.
6. **Pass or the maintainer.** Record the reviewer's pass with its `review.provider` and `review.model`, quote the verdict in the comment, and land. With no pass after the second read, stop: take the open finding to the maintainer with how often the fleet reaches the state, and what you would do. Never record a pass the reviewer did not give.
7. **Follow-ups.** There is no sweep or hardening bead. A finding that changes what a user sees, or a bug, is its own bead (`--deps discovered-from:<id>`); the rest are one comment on the bead.
8. **Report.** At landing, tell the maintainer each place the build differs from the mock and the bead that holds it. Cut a release only when asked.

The lane's review brief is the review brief above, with:

```
This is a lane:design bead: it has no epic and no size cap, and the mock at <link> is its acceptance.
A blocker is wrong behaviour in a state the fleet's recorded history reaches, a broken gate or red CI.
For each blocker, say how the state is reached. A fault already on main that this bead does not
worsen, and a state nobody has met, are follow-ups: list them; they do not hold the pass.
Don't write to the bead; the orchestrator records the verdict.
```

## Review rounds

- One review round. After round 1, only a blocker buys another cycle. A fix round adds no behaviour outside acceptance.
- After a `risk:std` fix round, read the fix diff, confirm CI green and record the pass citing the review. Use the reviewer's `review.provider` and `review.model`, and pin the fixed head with `scripts/review-head`. When the builder is from your own vendor, or the fix changes more than about 150 product lines, send its reviewer a fix-only brief instead: the reviewer reads the fix diff only and gives the verdict, and you confirm CI green, record that verdict and pin the head. Write on the bead who read each fix. Send no other recheck.
- Send both seats of a `risk:high` review at once, on the same head. Wait for both, write one synthesis on the bead, and send one fix round. One seat rechecks.
- When a round 1 blocker is one member of an open class, the synthesis rules the structural fix then, or asks the maintainer then. It also names the cut that lands with no further round if the recheck fails.
- A `risk:std` synthesis with a blocker also names the part that can land alone. If whoever reads the fix finds a blocker of the same kind, that part lands: one cut, no recheck when its diff only removes reviewed code and CI is green. The rest becomes its own bead, held to "Before dispatch". With no such part, take the approach to the maintainer.
- A recheck finding graded `should` or follow-up goes to the epic's hardening bead as a comment, and the passing head lands. The first such finding files that bead: `risk:high`, two seats, blocking the closing checkpoint.
- A `risk:high` fix that changes only tests gets no recheck. You confirm it when it removes or loosens no assertion or fixture row on a gate and CI is green on the platform that was red, then record the pass citing the review.
- Only wrong behaviour against acceptance, a broken gate or red CI blocks a pass. Put nits, test tidy-ups, evidence gaps and captures in comments on the epic's sweep bead. Break-and-restore evidence is required only for stores, state machines, parsing and gates.
- Reviewers check CI once: red blocks, running is fine. They don't wait. `scripts/land --wait` still lands only a commit CI passed.
- The roughly 800-line size cap counts product code only, not tests, smoke or fixtures.
- When a finding is a disagreement with the design, rule on it and record the ruling; don't let it ride through fix rounds. The same goes for a conflict a builder raises before review: rule, send the fix, and only then send the reviewer.
- A reviewer's note about the bead's text (a missing statement, an unclear line) is yours: edit the bead and say so in a comment. It needs no recheck.
- If a fix round changes nothing in the diff's own lines (generated files only), the review stands; send no recheck.
- If the `risk:high` recheck finds the same kind of failure, the cut the synthesis named lands with no further round: you confirm its diff removes or narrows only what the synthesis named and CI is green. With none named, stop and take the approach to the maintainer.

## Landing

A branch run takes about nine minutes, longer when runs overlap, and its first jobs report from about five. Never call `scripts/land` on a head whose branch run is red, and don't hold a green bead behind one whose CI is not green.

`scripts/land --wait <id>` once the bead is `stage:ready`. It queues on the merge slot, runs lint and typecheck here, and waits for CI on the exact commit, so several can wait at once without loading this machine. Run it the way your harness keeps a long command alive: in the foreground with a long timeout, or as a tracked background command you wait on, never one you walk away from. Start the landings of beads that are ready together one after another, in dependency order, without waiting for the first to finish: the one that needs a CI run takes along those queued behind it, so they land on one run ("Several beads on one run" in `docs/sdlc.md`). One whose branch CI has not passed yet is left out. After each landing, read `bd ready --parent <epic>`.

If a landing refuses because CI failed on the pack test or a watch fixture test, a neighbour's landing changed what a generated file is made from without changing the file itself. You run `scripts/regenerate` in the bead's worktree and commit the result with the bead trailer; it is generated output, not authored code, and the review stands.

A probe, a `spike` bead whose only output is an answer, does not land. When its branch is pushed and its findings are on its bead, close it with that reason.

A harness worktree outlives its task. When a bead has landed, remove its worktree and branch yourself, after the ignored-files check in `rules.md`.

`bd sync` before `scripts/land` and after it, and land from the Mac only: the merge slot is this machine's until a sync.

## A new machine

A machine gets its copy of the beads once, from the main checkout, after `gh repo view danielscholl/spi-code-beads` shows it can read the private repository:

```bash
mkdir .beads
printf 'sync:\n    remote: "git+https://github.com/danielscholl/spi-code-beads.git"\n' > .beads/config.yaml
printf '{"backend":"dolt","dolt_database":"spicode"}\n' > .beads/metadata.json
bd bootstrap --dry-run     # must say it clones from that remote into database spicode
bd bootstrap --yes
bd config set no-git-ops true
git config beads.role maintainer
bd count                   # the same number as the other machine after its bd sync
```

Use the bd version the other machine runs (`bd version`). Without `metadata.json` the database is named `beads` and will not match.

## Checkpoints

Rulings that need no new evidence are asked once, in the breakdown's `decision` bead, and answered with the approval. A checkpoint inside the epic is for what needs evidence the epic produces, or the maintainer's own eyes or machine: before screenshot or parity work, before a milestone closes, before anything irreversible or wider in scope. Model each as a `decision` bead that blocks the next wave, post what to look at as a comment on it, and stop dispatching past it.

A gate CI cannot prove lands switched off. The bead that turns it on carries the evidence, so it waits for the checkpoint that gathers it.

## Handing over

When the thread grows long, start a fresh orchestrator when few agents are in flight. Give it the epic id. If you need to tell it anything the beads don't hold, that is a gap: put it on a bead first.
