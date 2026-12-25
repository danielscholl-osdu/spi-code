---
name: bead-review
description: Adversarial review of one spi-code bead by a different provider than its author, recorded on the bead so scripts/land can verify it. Use when a bead is ready for review, when asked to review a bead or a bead/<id> branch, or when acting as a bead's reviewer.
---

# Review a bead

The reviewer is always from a different provider than the author (`build.provider` on the bead). The review is read-only: the reviewer changes no files in the bead's worktree and makes no commits. Its writes are the verdict on the bead, the follow-ups below and, on a `risk:high` review without a pass, its probe rows. Read `.agents/orchestration/rules.md` first.

## Scope of a review

- **Intent:** the bead's description and acceptance (`bd sync`, then `bd show <id>`) and the requirements they name.
- **Diff:** `git diff main...bead/<id>`, run in the bead's worktree.
- **Look for:** bugs, acceptance criteria not actually met, a test that cannot fail, the case the code cannot prove reported as a claim, broken callers, security and durability holes, and anything the PRD forbids.
- **The builder's evidence:** the bead note lists, for each acceptance line, the test and its result. Break-and-restore evidence is required only for stores, state machines, parsing and gates. For those, repeat at least one mutation yourself, and every one that looks weak. Evidence gaps go as comments to the epic's sweep bead; they don't block a pass.
- **Tests:** ask for a missing test only when a real regression would get past without it. A missing test for copy, markup, layout or spacing is not a finding: the capture covers it (`.agents/orchestration/rules.md`, "What to test"). A new test that breaks those rules is a `nit`; name the row to fold it into, or say delete it.
- **Your own probes:** at least one beyond the builder's tests: an edge case, a split input, a failure path. This is where a review earns its cost. On a `risk:high` review without a pass, write every probe row you ran (input, expected, observed; synthetic values only) as JSON to `~/.t3/userdata/attachments/spi-review/<id>-<seat>.json`, which every provider can read. The fix round adds them to the bead's tests. Mutate to show a test can fail, one or two mutants for each rule of a gate, not to list every way the code could be wrong; "Checks and load" in the rules says how a long run goes.
- **Your copy:** mutations and probes run in your own copy of the worktree, which needs `pnpm install --frozen-lockfile` and `pnpm build` before anything runs, and a rebuild of any package you mutate before a dependent's test will see it.
- **Checks:** run the bead's own test files and your probes in your copy (`pnpm vitest run <path>`, after `pnpm build`), not `scripts/check --quick`: CI's run on the same head is the suite. Check the bead branch's CI run once (`gh run list --branch bead/<id> --limit 1`). A green run is the cross-platform and packaged-smoke evidence. Red blocks a pass; running is fine. Don't wait for CI. Don't run the full `scripts/check` or `pnpm package:mac`: CI runs both, and `scripts/land --wait` still lands only a commit CI passed.
- **Screens:** when the bead changes what a place draws, compare the captures for the surfaces it touches with the design section the bead names, and say match or mismatch per surface. Take them from the run's macOS smoke artifact: `gh run download <run id> -R <owner>/<repo> -n smoke-mac-arm64-<head sha> -D <scratch dir>` (the `-R` lets it work outside a checkout; `git remote get-url origin` names the repository). The captures are whole pages; `smoke.json` beside them records where each surface and measured row sits, which is quicker than finding it by eye. Never package locally to get them.
- **Gates and state machines:** a bead that changes a gate (`scripts/land`, a sandbox, a credential path) states in its acceptance what the gate must never allow and how far it must keep working when things go wrong. Hold it to that, and grade what you find by it:
  - the thing the gate must never allow, by any route, is a `blocker`;
  - a silent wait or a wrong refusal after ordinary work or an ordinary interruption (a killed script, a flaky run, a neighbour's landing) is a `should`;
  - a state someone must arrange by hand, or that needs a coincidence, is a follow-up, provided the gate ends with a message and lets nothing through.

  In round 1, write out every state the code can start in against every outcome, and probe each cell, so the builder gets the whole table at once. One new cell per round is how such a bead reaches six rounds.
- **The bead's own text:** if the acceptance is missing something it should state (a threat model, an owner, which of two readings is meant), that is a note for the orchestrator, who owns the text and can fix it without a new commit. Say it in your verdict. It is not a finding against the code and does not hold up a pass. Adding a path to the generated list in `scripts/land` is covered by the statement in `docs/sdlc.md` and the test that pins the list; it needs no statement of its own.

Each finding gets a severity (`blocker`, `should`, `nit`), a file and line, and the smallest fix.

## Follow-ups

When the bead carries a state table, check the code against its rows first, then look for a reachable row it missed. For a blocker, say how the state is reached in ordinary use. One that needs two independent failures at once, and that only misleads until the next sweep, is a follow-up; one that loses data, leaks, acts on its own, or hides a standing failure is a blocker however rare.

Something outside the acceptance is not a finding. A fault already on `main` is a comment, with how often it happens; it becomes a bead only when that is shown. In a recheck, a `should` or follow-up goes to the epic's hardening bead ("Later rounds"). Otherwise, decide what it is:

- **It changes what a user sees, or leaves a contract unguarded:** file a bead (`bd create ... --deps discovered-from:<id>`), and say so in your verdict.
- **It is polish, a test tidy-up, an evidence gap, a capture or an edge nobody has hit:** add one line to the epic's sweep bead (`bd comment <sweep id> "<file:line> <what>"`). The epic's breakdown names the sweep bead; it is built once, near the end.
- **It is a nit inside the diff:** add it as a comment to the epic's sweep bead too. It doesn't hold up a pass.

## Pick the tier

| Bead | Review |
|---|---|
| `risk:std` | One reviewer from another provider. One review round; after a fix round only the fix is read ("Later rounds"). |
| `risk:high` | Two seats, each a different vendor from the author, reviewing the same head at the same time. They may share a vendor with each other. Neither writes to the bead. The orchestrator writes one synthesis, sends one fix round, and one seat rechecks. After that only a blocker buys a cycle. Keelson's `adversarial-review` workflow is the alternative. |
| `review:exempt` | None. `scripts/land` checks that the diff really is Markdown or pages in `design/`. The maintainer's approval is the review. |
| `lane:design` | One reviewer from another vendor, two reads: the bead, then the fix. See below. |

The roughly 800-line size cap counts product code only, not tests, smoke or fixtures.

## A `lane:design` bead

A design change the maintainer settled in a mock is one bead with no epic and no size cap ("The design-change lane" in `.agents/orchestration/README.md`). The mock your brief links is the acceptance: compare the captures with it state by state.

- A blocker is wrong behaviour in a state the fleet's recorded history reaches, a broken gate or red CI. Say how the state is reached.
- A fault already on `main` that the bead does not worsen, and a state nobody has met, are follow-ups. List them in your verdict; they do not hold the pass.
- You read the bead once and the fix diff once. Give everything you have in the first read: nothing buys a third.
- Don't write to the bead. The orchestrator records your verdict and files the follow-ups; there is no sweep bead.

## Later rounds

After a `risk:std` fix round, the orchestrator reads the fix diff, confirms CI green and records the pass citing the review, with the reviewer's `review.provider` and `review.model`. It pins the fixed head with `scripts/review-head`.

When the builder is from the orchestrator's own vendor, or the fix changes more than about 150 product lines, the fix comes back to you with a fix-only brief: the reviewed head, the new head and the findings to confirm. Read `git diff <reviewed head> <new head>` only, and reply with the verdict; a finding holds it up only when it is a `blocker`. Don't write to the bead: the orchestrator confirms CI, records the verdict and pins the head. No other recheck follows a `risk:std` fix.

`risk:high` keeps a recheck, except for a fix that changes only tests, which the orchestrator confirms as "Review rounds" in `.agents/orchestration/README.md` says. The review is full; its recheck covers only the fix and the open findings:

- Read `git diff <reviewed head> <new head>`, not the whole bead again.
- For each finding, rerun the probe that found it. Confirm the new test fails without the fix only for stores, state machines, parsing and gates.
- A finding holds up the pass only when it is a `blocker`. One graded `should` or follow-up goes as a comment to the epic's hardening bead, and you record the pass.
- Without a pass, write your probe rows as in "Your own probes".
- When the round changed only the bead's text and the head is the same, there is nothing to rerun: confirm the text and record the pass.
- If this round's finding is the same kind as the last round's, say so plainly. The cut the synthesis named lands; with none named, the approach needs changing, and the orchestrator takes it to the maintainer.

## Record the verdict

Only wrong behaviour against acceptance, a broken gate or red CI blocks a pass. Nits, test tidy-ups, evidence gaps and captures go as comments to the epic's sweep bead. Record a pass when no blocking finding remains. After round 1, a finding holds up a pass only when it is a `blocker`. Run this in the bead's worktree, at the commit being passed:

```bash
head=$(scripts/review-head <id>)
bd update <id> --set-metadata review.verdict=pass \
               --set-metadata review.head=$head \
               --set-metadata review.provider=<anthropic|openai|panel> \
               --set-metadata review.model=<model id>
bd comment <id> "Review pass, <model>, round <n>: <one-line summary; follow-ups filed>"
```

Without a pass, record the findings as a comment and leave the metadata alone. Either way, finish with `bd sync`.

`scripts/review-head` pins the commit being passed (the worktree must be clean) and prints it. `scripts/land` merges that commit onto the `main` it lands on and requires the bead to match the result, file for file. A rebase and a neighbour's landing keep the review valid. So does regenerating the watch fixtures that `scripts/watch-snapshot.mjs` writes, because the full check, which CI runs on the commit being landed, compares those with fresh output. Anything else written after the pass voids it: a `risk:std` fix is read as in "Later rounds"; `risk:high` needs a recheck pass, or the orchestrator's confirmation of a fix that changes only tests.
