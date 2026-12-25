# How work moves in spi-code

Work is tracked in beads, built in parallel worktrees, reviewed adversarially by a different provider, and landed on `main` by a gate script. GitHub issues and pull requests are not part of the path.

```
epic ──breakdown──▶ beads ──claim──▶ worktree ──build──▶ review ──land──▶ main
  (when we start)     (wave plan)    (one per bead)    (other provider) (scripts/land)
                                                                          │
                                       stop the line ◀── main breaks ◀────┘
```

This file is the process and nothing else. What a builder learned about the product goes in `docs/notes/`, and only when the code and its tests don't already say it. Those files merge with git's union driver, so two beads that each append a note rebase without a conflict, though with no blank line between the two notes. Union merge keeps both sides of any clash without a word: two edits to the same line keep both lines, and a line one side deleted comes back if the other side edited it, so a reviewer still reads the notes diff of a later landing. Change the process through a bead, like any other change.

## Pieces

| Piece | Role |
|---|---|
| **bd** (beads) | Source of truth for work: epics, beads, dependencies, claims, stage labels, review results, the merge slot. Prefix `spicode`. Lives in `.beads/`, git-ignored, one copy per machine; every worktree finds it through git's common directory. `bd sync` shares the copies through a private Dolt remote. |
| **Orchestrator** | One agent that dispatches builders and reviewers, rules on disputes and lands. `.agents/orchestration/README.md` is its guide. |
| **`.agents/orchestration/rules.md`** | What every agent follows: where to work, secrets, commits, checks and load. |
| **`scripts/check --quick`** | The builder's pass: lint, typecheck, license headers and, once, the tests the diff reaches (imports, workspace dependents, disk-reading tests and generated watch-fixture readers). |
| **`scripts/check`** | Everything: lint, a strict TypeScript build, every test twice (the second time 400 days ahead in another time zone), license headers and third-party notices. CI splits it over several runners on each platform, and on macOS repeats only the test files Windows may skip part of. |
| **CI** | Packaged smoke reports six checks on macOS and Windows for pushes to `bead/**` and `land/**`: two package and smoke the app, and four pass only when every runner's share of the tests did. It runs the full checks and smoke unless the commit qualifies to inherit them. The GitHub ruleset ([`.github/rulesets/main.json`](../.github/rulesets/main.json)) requires those six checks on the commit before `main` moves. |
| **`scripts/land`** | The only way onto `main`. It is deterministic, so it behaves the same whichever harness or model calls it. |
| **Generated files** | The recorded sweep's snapshot and details (`fixtures/watch/snapshot-1106.json`, `inspect-1106.json`) and the core tarball's hash (`packages/core/test/pack.sha256`). `scripts/regenerate` writes them and tests compare each with a fresh copy, so no review covers them and two beads may both change one. |
| **`scripts/factory-dashboard.ts`** | A read-only page over the beads: what waits on the maintainer, what is in flight or quiet, each epic, the backlog, and how landings and reviews are going. Skill: `factory-dashboard`. |
| **Keelson** | The beads board shows the wave map and the decisions waiting on the maintainer. The `adversarial-review` workflow is an alternative to a two-seat review for `risk:high` beads. |

## 1. Epics, created up front

There is one epic per milestone (M0 to M7), and one for each design pass the maintainer approves between them. Its description is the PRD's milestone row, or the approved design, and the requirement IDs it ships. Open maintainer questions are `decision` beads until the breakdown gathers them into one. Nothing finer is planned until an epic starts.

A change to how the window looks or reads starts as a prototype bead: its own worktree, no review, no CI, never landed. The maintainer runs it against a live sweep and iterates there. What survives becomes a design-pass epic, and its builders start from the prototype's diff. A change the maintainer settles in a mock instead takes the design-change lane below.

A probe, a `spike` bead whose only output is an answer, never lands either. It pushes its branch, writes its findings on its bead and is closed with that reason. Its note lands with the first bead that builds on the answer.

The maintainer changes the design pages and these process docs through a `review:exempt` bead or takes the CI-first path for direct changes in §6. Agents make direct changes only when the maintainer asks.

## 2. Breakdown, when an epic starts

Skill: `epic-breakdown`. One agent breaks the epic into beads:

- **Size:** one behaviour that one reviewer can hold, in one worktree: up to about 800 changed lines of product code, not tests, smoke or fixtures. A bead costs about an hour of review and CI whatever its size, so split by behaviour, never by file.
- **Requirements:** each bead names the requirement IDs it satisfies. Its acceptance criteria are their "Verified by" checks, made concrete, including the case the code cannot prove.
- **Dependencies:** set with `bd dep`, so `bd ready` shows what can run at once. `bd swarm validate` confirms the graph.
- **Risk:** label `risk:high` for credentials, the sandbox, approvals and tiers, durability and intents, and the Copilot session boundary. Label everything else `risk:std`.
- **Decisions:** every ruling that needs no new evidence, in one `decision` bead, each with a recommendation, answered with the approval.
- **Checkpoints:** a `decision` bead, blocking the wave after it, for what needs evidence the epic produces or the maintainer's own eyes or machine.

A bead that decides what may be claimed from what was read carries a state table, which another provider attacks before the build. A bead for a state nobody has met carries its history first ("Before dispatch" in `.agents/orchestration/README.md`).

A reviewer from another provider checks the breakdown. The maintainer then approves it once, and the epic gets the `breakdown:approved` label. **This is the human gate: once per epic, not once per change.**

## 3. Allocate

`bd ready --parent <epic>` lists the current wave. The orchestrator gives each ready bead to one builder in its own worktree, at most 4 agents at a time, by the seat table in `.agents/orchestration/README.md`.

The builder claims the bead atomically with `bd update --claim`, under a worker name of its own (`--actor`), because bd treats a repeat claim by the same actor as success.

Every bead in flight carries one stage label, swapped by the orchestrator as it acts: `stage:build`, `stage:review`, `stage:fix`, `stage:ready`. A fresh orchestrator finds everything in flight with `bd list --status in_progress`.

## 4. Build

Skill: `bead-build`. Work happens only in the bead's worktree, on branch `bead/<id>`, never in the main checkout. Commit messages come from the aipr skill when the harness has it; otherwise write a conventional-commit message by hand. Put it in a file and run `git commit -F <message file> --trailer "Bead: <id>"`, with no `-s` or AI attribution.

The builder runs `scripts/check --quick`, pushes the branch so CI reports its checks on both platforms, and hands off with evidence: for each acceptance line, the test and its result, or the capture or command that proves it. Break-and-restore evidence is required only for stores, state machines, parsing and gates. After a red packaged UI run on the branch, the builder runs `pnpm --filter @spi-code/desktop smoke` locally before pushing again. Anything outside the bead's acceptance is a follow-up.

## 5. Review

Skill: `bead-review`. The reviewer comes from a different provider than the author. The review is read-only against the bead's acceptance and `git diff main...bead/<id>`. The reviewer checks the builder's evidence, runs its own probes, and does not rerun the full check.

Only wrong behaviour against acceptance, a broken gate or red CI blocks a pass. Nits, test tidy-ups, evidence gaps and captures go as comments to the epic's sweep bead. Reviewers check CI once: red blocks, running is fine. They don't wait; `scripts/land --wait` still lands only a commit CI passed.

| Tier | Review |
|---|---|
| `risk:std` | One reviewer from another provider. One review round; after a fix round only the fix is read. |
| `risk:high` | Two seats, each a different vendor from the author, in parallel on the same head, then one synthesis, one fix round and one seat's recheck. Or Keelson `adversarial-review`. |
| `review:exempt` | None. Only for Markdown and the pages in `design/`, which `scripts/land` enforces. The maintainer's approval of the design or the breakdown is the review. |

After a `risk:std` fix round, the orchestrator reads the fix diff, confirms CI green and records the pass citing the review, with the reviewer's `review.provider` and `review.model`. It pins the fixed head with `scripts/review-head`. When the builder is from the orchestrator's own vendor, or the fix changes more than about 150 product lines, the reviewer reads the fix diff instead and gives the verdict, and the orchestrator confirms CI, records it and pins the head. The bead says who read each fix. `risk:high` keeps a recheck.

After round 1, only a blocker buys another cycle, and a fix round adds no behaviour outside acceptance. A recheck finding graded `should` or follow-up goes to the epic's hardening bead, which the first such finding files and which blocks the closing checkpoint; the passing head lands. A `risk:high` fix that changes only tests gets no recheck: the orchestrator confirms it when it removes or loosens no assertion or fixture row on a gate and CI is green on the platform that was red.

A pass is recorded as bead metadata, which `scripts/land` reads:

| Key | Holds |
|---|---|
| `build.provider`, `build.model` | Who built the bead (set at claim) |
| `review.provider`, `review.model` | Who reviewed it |
| `review.verdict` | `pass` |
| `review.head` | The passed commit, pinned and printed by `scripts/review-head` |
| `land.sha` | The commit the bead is landing as, or landed as, so a rerun after an interruption can finish |
| `land.from` | The branch head that commit was made from; it differs from `land.sha` for a bead that landed on another's CI run |

`scripts/land` merges the passed commit onto what the bead lands on, `main` or the beads ahead of it on the same run, and requires the bead to equal the result, apart from the generated files. A rebase, a neighbour's landing and writing the generated files again keep the review. Anything else written after the pass, whitespace included, voids it: a `risk:std` fix is read as above; `risk:high` needs a recheck pass, or the orchestrator's confirmation of a fix that changes only tests.

The gate guards against ordinary work landing unreviewed: a late commit, an amend, a conflict resolution. It is not a boundary against someone who tampers with the repository or writes the review metadata by hand.

## 6. Land

Skill: `bead-land`. `scripts/land <id>`:

1. Refuses while a `main-broken` bead is open, unless this bead is that fix.
2. Takes the merge slot, so landings happen one at a time.
3. Syncs `main` from the remote and rebases the bead onto it, but stops rather than write over a file git ignores. Where both changed a generated file, it runs `scripts/regenerate` on the rebased bead and puts the result in its last commit; a conflict in any other file refuses the landing. Then it verifies the review: a pass from a provider other than the author's, for a commit that still equals what is landing once merged onto `main`.
4. Installs the pinned dependencies (the rebase may bring new ones) and runs `scripts/check --static`: lint, typecheck and license headers, no tests, so a busy machine cannot refuse a landing.
5. Waits for Packaged smoke to pass on that exact commit. A green run from the bead's own branch counts when the rebase changed nothing; otherwise the commit goes to a new `land/<id>--…` branch to get a run, along with the beads queued behind it. Failed jobs are rerun once; a second failure refuses the landing.
6. Checks the claim, the review and `main-broken` again, because any of them can change during the run. Then it pushes the exact commit CI passed to `main`, closes the bead with "Landed <sha>", and removes the bead's worktree under `.worktrees/`, unless that holds commits or files that did not land. If the push fails, nothing has landed. If the script is cut off after the push, rerunning it finishes the landing.

**Several beads on one run.** A landing that needs a run of its own takes along the beads whose `scripts/land --wait` is queued behind it, in that order. It rebases each onto the one before, in a worktree of its own, settling a clash in the generated files the same way, and holds it to the same gates: claimed, a clean worktree, its own review, no AI attribution, `scripts/check --static`, and a CI pass on its own branch. A bead that fails one stays in the queue, and the output says why. One run tests the last commit, which holds them all, and `main` moves to it. If that run fails twice, each of its beads lands on a run of its own. If one it took along no longer passes after the run (its branch moved, its claim or review is gone, or it left the queue), the first bead lands on a run of its own and the others stay queued.

For every push to a bead or landing branch, Packaged smoke compares the pushed commit with its first parent. When every changed path is in the [docs table](../scripts/smoke-docs.mjs) and the parent has passed all six checks backed by real smoke, the same six record the source SHA, and nothing is built, tested or packaged. Code changes, a missing pass or evidence GitHub cannot confirm trigger the full jobs. The workflow checks the commit's diff against its parent even when the push updated an existing branch. After a rebase, `scripts/land` still waits for the exact landing SHA.

The GitHub ruleset ([`.github/rulesets/main.json`](../.github/rulesets/main.json)) requires the six GitHub Actions check contexts on the target commit, blocks force pushes and deletion, and has no bypass actors. GitHub can accept skipped or neutral checks, and passing checks can come from an unreviewed branch. Release preflight requires all six checks to succeed on a commit that ran full smoke and verifies any intervening docs changes. Administrators can change or disable the ruleset.

For a direct design or process change, push the commit to a fresh `land/` branch, wait for Packaged smoke to pass on that SHA, then fast-forward `main` to it. A push to `main` starts no run. A checkout with no remote runs the full check locally in place of steps 4 and 5.

`scripts/land --wait <id>` queues behind other landings and may finish on the run of one ahead of it. When CI is down, `SPI_LAND_LOCAL=1` runs the full check on this machine. That pass covers this platform only and omits the packaged smoke. For a remote landing without CI results, the maintainer disables the ruleset for the landing and reactivates it immediately afterward.

## 7. Stop the line

Skill: `stop-the-line`. When `main` breaks, locally or in CI, open a P0 bug labelled `main-broken`. `scripts/land` then refuses everything else. Revert if the cause isn't clear within about 30 minutes; otherwise fix forward. The fix gets a `risk:std` review and lands. If the break got past the checks, the fix adds the missing one.

## Design-change lane

A change to how the window looks or reads, settled with the maintainer in a mock, is built as one bead and one landing. The lane replaces §1 to §5 for that change; §6 and §7 hold as written. "The design-change lane" in `.agents/orchestration/README.md` has the steps.

- **Entry:** the maintainer approves the mock, and the change is `risk:std`. A part that is `risk:high` is its own bead on the normal path.
- **One bead**, labelled `lane:design`, with no epic, no breakdown and no size cap. The design page, core and the window land together. The mock is the acceptance, and the bead records the approval.
- **Builder:** the agent that settled the design with the maintainer, contract first.
- **Live run:** before review, the built app runs on a real sweep and the maintainer gets its captures.
- **Review:** another vendor reads the bead once and the fix once. A blocker is wrong behaviour in a state the fleet's history reaches, a broken gate or red CI. With no pass after the second read, the finding goes to the maintainer.
- **Differences from the mock** are told to the maintainer at landing, each one a follow-up bead.

## Release

The maintainer dispatches the Release workflow on `main` for a version. It builds
a draft from the CI-passed commit. The maintainer reviews, verifies and publishes
the draft using the [release runbook](release.md).

## Not doing

- **Pull requests.** Review is recorded on beads and the maintainer signs off at checkpoints. Revisit when beads are shared with a second engineer.
- **A workflow that runs breakdown, dispatch and landing on its own.** The orchestrator does this by hand, from the guide.
- **Planning beyond epics.**
