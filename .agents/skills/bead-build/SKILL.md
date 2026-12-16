---
name: bead-build
description: Build one spi-code bead from claim to a reviewed branch ready to land. Use when given a bead id to implement, when asked to "work", "build" or "take" a bead, or when picking up ready work in this repo.
---

# Build a bead

One bead, one worktree, one branch. You build it, someone from another provider reviews it, and `scripts/land` puts it on `main`.

## 1. Claim

Check before you claim. Stop if:

- the bead's epic (`bd show <id>` shows the parent) lacks the `breakdown:approved` label. A bead labelled `main-broken` is the exception: it has no epic and needs no approval. So is a bead labelled `lane:design`: it has no epic, and a comment on it records the maintainer's approval of the design.
- a bead labelled `main-broken` is open and this isn't it.

Pick a worker name once, your model plus four random hex characters (for example `sol-7f3a`), and pass it as `--actor` on every `bd` write. bd treats a repeat claim by the same actor as success, so two agents sharing a name could both claim one bead.

```bash
bd sync                           # the other machine's claims and rulings
bd show <id>                      # read the description and acceptance
bd update <id> --claim --actor <worker>
bd update <id> --actor <worker> \
  --set-metadata build.provider=<anthropic|openai> \
  --set-metadata build.model=<model id>
bd sync                           # the other machine sees the claim
```

Stop if the claim fails: someone else holds it. "Beads" in `.agents/orchestration/rules.md` says what each `bd sync` exit code means.

## 2. Get a worktree

From the main checkout:

```bash
git worktree add .worktrees/<id> -b bead/<id> main
```

If your harness already gave you a worktree (T3 Code, a Keelson lease), it was cut from whatever its parent had checked out, under a name of the harness's choosing. Prepare it:

```bash
git status -sb                 # a clean worktree at a path made for this task, with no commits of its own:
git log --oneline main..HEAD   # prints nothing. If either is not so, the checkout is someone else's: stop.
git reset --hard main          # the local main ref is current; scripts/land moves it
git branch -m bead/<id>        # scripts/land finds the bead by this name
pnpm install --frozen-lockfile
pnpm build                     # packages import each other's built output
```

Never edit files in the main checkout.

## 3. Build

- Read the acceptance against the design or requirement it names before you write code. If they disagree, or a line can be read two ways, stop and ask the orchestrator; a ruling now costs minutes, and the same question found in review costs a round.
- Do what the acceptance criteria ask, and nothing more. Something else you notice becomes a new bead: `bd create "<title>" -t task --parent <epic> --deps discovered-from:<id>`.
- The roughly 800-line size cap counts product code only, not tests, smoke or fixtures. A `lane:design` bead has no cap, and "The design-change lane" in `.agents/orchestration/README.md` has its steps.
- Write the test named in the acceptance first when you can. "What to test" in `.agents/orchestration/rules.md` says which lines get a test and which a capture proves instead.
- Follow `AGENTS.md` and `.agents/orchestration/rules.md`: the MIT header on new source files, no comments that narrate the change.
- What you learn that a later builder could not get from the code and tests goes in `docs/notes/<area>.md`, in a line or two. Never in `docs/sdlc.md`.
- A probe, a `spike` bead whose only output is an answer, does not land. Push its branch, write its findings on its bead and stop; it is closed with that reason. Its note lands with the first bead that builds on the answer.
- Commit with a message from the aipr skill when the harness has it; otherwise write a conventional-commit message by hand. Put it in a file and keep the bead trailer:

  ```bash
  git commit -F <message file> --trailer "Bead: <id>"
  ```

- For work that runs long, keep the claim alive: `bd heartbeat <id> --actor <worker>`.

## 4. Check, push and show your evidence

```bash
git fetch origin && git rebase origin/main   # or the base your brief names
scripts/check --quick
git push origin bead/<id>
git log origin/main..HEAD --format=%s        # no empty line
```

`--quick` runs lint, typecheck, license headers and, once, the tests your diff reaches: the ones that import what you changed, every package that depends on a package you changed, every test that reads a changed source, style, doc, workflow or design file from disk, generated watch-fixture readers when a generator input changes, and every project when committed `fixtures/`, the lockfile, base tsconfig or generator scripts change. Don't hand off while it fails.

It takes from one minute for a window-only change to about six for a change in core, which most of the repository depends on. Give it a ten-minute timeout, or run it as a background command your harness lets you wait on. A bead written before 2026-11-11 may ask in its acceptance that `scripts/check` pass: CI's run on your pushed branch is that.

Don't run the full `scripts/check` on this machine: it runs every test twice, and several agents share the CPU. The push starts CI, which runs the full check and the packaged smoke on macOS and Windows. Run the unbundled desktop smoke (`pnpm --filter @spi-code/desktop smoke`) when changing `apps/desktop/src/smoke*` or a selector the smoke reads, and always before pushing again after a red packaged UI run on the branch (recording its verdict on the bead note). Run `pnpm package:mac` locally only when changing packaging itself (`.agents/orchestration/rules.md` lists what).

Then write the evidence a reviewer will check, as a bead note:

```bash
bd note <id> "Built <sha> on main <sha>. CI run <run id>.
1. <acceptance line>: <test file:line and result>; for stores, state machines, parsing and gates, fails when <the change you made to see it fail>.
2. ...
Not proven: <anything the acceptance asks that no test shows, and why>."
```

Break-and-restore evidence is required only for stores, state machines, parsing and gates. For those acceptance lines, break the code the test guards, run that one test, see it fail, and restore the code (`git checkout -- <file>`; the shared stash is off limits). When the test lives in another package, rebuild the package you broke first (`pnpm --filter <package> build`), or the test runs the old build and passes; rebuild again after restoring. For other behaviour, cite the test and its result. Include the case the code cannot prove: when it cannot know an order, a read or a membership, it must report the quieter state, and a test must show that.

For all collectors, parsers, and `jq` or GraphQL queries (as well as all `risk:high` runtime boundaries), a fixture in a runtime's shape comes from a capture of the real runtime — exercised through the real production collection/parsing pipeline with `null`/missing fields and page limits — not a synthetic shape written by hand, and every error path crosses the same boundary as the success path.

Two kinds of line need a capture or command instead of a test:

- a line about how a place looks or reads (copy, markup, layout, spacing), which the reviewer judges from a capture compared with the design: write "reviewer's: <what you looked at and saw>". Don't add a test for it;
- a line only a command can show, such as a lint warning gone: write the command and its output.

A bead that touches non-test files under `apps/window/**` (excluding `*.test.*` and `*.test-helper.*`) waits for both package jobs on its branch run, about seven minutes in, before it hands off, and after each fix push. A red packaged smoke is fixed first — reproduce and verify the fix locally with `pnpm --filter @spi-code/desktop smoke` before pushing again. A fix never hides or removes what a gate measures (a glyph, a label, a state); if the gate cannot pass otherwise, stop and say so.

Otherwise don't wait for CI before handing off; give the run id. The reviewer checks once: red blocks a pass, running is fine. Reviewers don't wait; `scripts/land --wait` still lands only a commit CI passed.

Only wrong behaviour against acceptance, a broken gate or red CI blocks a pass. Nits, test tidy-ups, evidence gaps and captures go as comments to the epic's sweep bead.

## 5. Hand off

Run `bd sync` so the evidence note reaches the other machine. Stop here when an orchestrator dispatched you: reply with the worktree path, the branch, the head, the CI run id and the evidence note, and keep the claim. The orchestrator sends a reviewer from another provider.

When you work alone, follow `.agents/skills/bead-review/SKILL.md` to get that review yourself, fix the findings that hold up, push back on the ones that don't, and land with `.agents/skills/bead-land/SKILL.md` once the pass is recorded.

One review round. After round 1, only a blocker buys another cycle. In a fix round you work in the bead's existing worktree, under your own `--actor` name; the claim stays with the bead. Change only what the findings name and add no behaviour outside acceptance. Encode every accepted reviewer counterexample as a regression test (for `risk:high`, adding every row from the seats' probe files named in the brief) and push only when every row passes; if a ruling makes a row fail, stop and say so. Add to the evidence note a line per finding: the test and its result, with break-and-restore evidence only for stores, state machines, parsing and gates. After a `risk:std` fix round, the orchestrator reads the fix diff, confirms CI green and records the pass citing the review, with the reviewer's `review.provider` and `review.model`. When the builder is from the orchestrator's own vendor, or the fix changes more than about 150 product lines, the reviewer reads the fix diff instead and gives the verdict, and the orchestrator confirms CI green and records it. No other recheck. `risk:high` keeps a recheck, except for a fix that changes only tests, which the orchestrator confirms as "Review rounds" in `.agents/orchestration/README.md` says.

If you stop early, leave a note saying where you got to (`bd note <id> "<state>"`) and keep the claim, so the next agent can pick it up.
