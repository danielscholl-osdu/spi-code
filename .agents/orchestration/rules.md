# Rules for every agent in spi-code

Builders, reviewers and orchestrators all follow these. A brief can add to them; it cannot relax them.

## Where you work

- The main checkout is the first entry of `git worktree list`. Never edit, commit or `git checkout` there.
- A builder works only in its own worktree, on `bead/<id>`. If you were not given one, stop and say so; do not rename or reset a branch someone else is on.
- A reviewer changes nothing in the bead's worktree. Mutations and probes go in your own copy, in your harness's scratch directory or `/tmp`: `git -C <worktree> worktree add --detach <dir>/<you>-<id> HEAD`, removed when you finish. Enter it by its physical path (`cd "$(cd <dir>/<you>-<id> && pwd -P)"`) before installing or building: on macOS `/tmp` is a link to `/private/tmp`, and TypeScript treats the two spellings as different files.
- Before removing any worktree, run `git status --ignored` in it. `node_modules/`, `dist/`, `build/`, `coverage/`, `.turbo/`, `*.tsbuildinfo`, `.DS_Store` and `fixtures/watch/generated/` are rebuilt and safe to lose. Anything else ignored, such as `fixtures/exec/local/`, is data: move it out first. Never use `git worktree remove --force` without that check.

## Secrets and remotes

- Never run `gh` or `glab` with an auth subcommand (`auth token`, `auth status`, `auth login`, `api user`), even with a fake config directory: `gh` reads real tokens from the keychain and prints them. Test sign-in behaviour only with fixture `gh` and `glab` scripts on a test `PATH`. Reading runs (`gh run list`, `gh run view`) is fine.
- If a real credential appears in your output, stop, do not repeat it, and say so first in your reply.
- Push only your own `bead/<id>` branch. Never push `main`, never add or change a remote. Only `scripts/land` moves `main`.
- Agents never change GitHub settings, rulesets or environments, push tags, or publish, edit or delete releases. Start the release workflow only when the maintainer asks.
- The repository is public. Private repository names may appear; credentials, email addresses and the contents of private repositories may not.

## Beads

- Each machine has its own copy of the beads database, in the main checkout's `.beads/`. The copies meet at a private Dolt remote, `origin` in `bd dolt remote list`. A write stays on the machine that made it until `bd sync` runs there, and reaches the other machine when `bd sync` runs on that one. A sync pulls, merges and pushes; it takes from 5 seconds to about a minute.
- Before you claim: `bd sync`, then `bd show <id>` to see the bead is still free, then claim, then `bd sync` again so the other machine sees the claim.
- Before you read a bead someone on the other machine may have written to (a brief, a ruling, a verdict, an evidence note): `bd sync`.
- After the writes of a handoff (the evidence note, a verdict, a ruling, a stage label, a new bead): `bd sync`. Once per handoff, not once per write.
- A `bd` command can wait silently for up to a minute behind a sync, and `bd sync` can take a few minutes while it pushes. Never wrap `bd` in `timeout` or kill it; report one still waiting after five minutes.
- Exit 0 means published. Exit 3 is a lost race: run it again. Exit 2 is a conflict and exit 4 a stuck working set: stop and tell the orchestrator. Never resolve either yourself.
- Never run `bd dolt push --force`, and never add, change or remove the Dolt remote. It is never the git origin: that repository is public, and bd offers to adopt it when no remote is set.

## Commits

- Commit messages come from the aipr skill when the harness has it; otherwise write a conventional-commit message by hand. Put it in a file and run `git commit -F <message file> --trailer "Bead: <id>"`, with no `-s`. The aipr CLI is retired.
- No AI attribution: no `Co-authored-by` naming an agent, no "Generated with" line. `scripts/land` refuses both. Before you stop: `git log main..HEAD --format=%B | grep -i co-authored-by` prints nothing.
- New source files start with the MIT header in `AGENTS.md`. No comments that narrate the change.

## Checks and load

Several agents share this machine. The full `scripts/check` runs every test twice and belongs to CI, which `scripts/land` waits on.

- A builder runs `scripts/check --quick`. It runs import-reached tests, workspace dependents, every test that reads a changed source, style, doc, workflow or design file from disk, and generated watch-fixture readers when a generator input changes (falling back to all projects when committed `fixtures/`, the lockfile, base tsconfig or generator scripts change). Every local test run, direct `pnpm vitest run` included, uses 3 workers unless `VITEST_MAX_WORKERS` says otherwise, so concurrent worktrees do not saturate the machine. It falls back to `$HOME/.bun/bin` when an older `bun` appears earlier on `PATH`. It takes one to six minutes depending on how much depends on what you changed; give it a ten-minute timeout. A builder pushes its branch and lets CI run the rest, and puts the run id in a bead note. A reviewer runs only the bead's own test files and its probes, and pushes nothing.
- Reviewers check CI once. Red blocks a pass; running is fine. They don't wait. `scripts/land --wait` still lands only a commit CI passed.
- Packaged smoke runs both `scripts/check` passes, split over several runners by recorded test time, and builds and smokes the app on macOS and Windows. It takes about nine minutes, and longer when runs overlap, because macOS jobs then wait for a machine. Pushes to `bead/**` and `land/**` start it. The GitHub ruleset in `.github/rulesets/main.json` requires its six check contexts before `main` moves. For a direct design or process change, the maintainer pushes the commit to a fresh `land/` branch, waits for Packaged smoke to pass on that SHA and then fast-forwards `main` to it.
- To see which test files are slow, read a run's timings instead of running the suite: each `tests` job's summary lists its ten slowest, and `gh run download <run id> -R <owner>/<repo> -p 'timings-*' -D <scratch dir>` gives every file's seconds in each pass.
- To run one test file: from the repository root, `pnpm vitest run <path>`. Tests in one package run another package's built output, so after changing a package run `pnpm --filter <package> build` (or `pnpm build`) first.
- A builder runs the unbundled desktop smoke (`pnpm --filter @spi-code/desktop smoke`, ~2–3 minutes; writes per-worktree output to `apps/desktop/build/smoke-local/smoke.json` by default) when the diff changes `apps/desktop/src/smoke*` or a selector the smoke reads, and **must** run it before pushing again after any red packaged UI run on the branch (recording its verdict on the bead note). Run `pnpm package:mac` locally only when changing packaging itself (`scripts/package*.mjs`, `scripts/packaged-host.mjs`). A reviewer never runs packaging or desktop smoke locally; CI packages and smokes every pushed branch on macOS and Windows.
- A test outside your diff that fails on a 30-second timeout is load. Rerun that file alone and report both results. Never rerun everything for it, and never run a load generator to reproduce one.
- A run of many mutants or simulated cases goes one case at a time, over the bead's own test files with `VITEST_MAX_WORKERS=1`, never the whole suite, and one such run at a time.
- Wait for a command or a CI run with one blocking wait, or the longest yield your harness allows. Repeated sleeps and status checks spend model capacity and finish nothing sooner.
- Never end your turn while a command you need is still running: your task ends with no result. Run long commands in the foreground, or in the background only when your harness lets you wait on them.

## Scope

- Build or review exactly the bead's description and acceptance. Something else you notice is a follow-up; see "Follow-ups" in `.agents/skills/bead-review/SKILL.md` for when it earns its own bead.
- The roughly 800-line size cap counts product code only, not tests, smoke or fixtures. A `lane:design` bead has no cap.
- When code cannot prove something (an order, a read, a membership), it reports the quieter, honest state: not read, unknown, holds nothing. It never reports a claim. Test that case.
- Don't edit a package's `index.ts`, `package.json`, root config, `vitest.config.ts` or `pnpm-lock.yaml` unless your bead owns that package. Don't add a dependency unless the bead cannot be done without it.
- One review round. After round 1, only a blocker buys another cycle, and a fix round adds no behaviour outside acceptance. Every fix round (including `risk:std`) encodes each accepted reviewer counterexample as a regression test before pushing. After a `risk:std` fix round, the orchestrator reads the fix diff, confirms CI green and records the pass citing the review, with the reviewer's `review.provider` and `review.model`. When the builder is from the orchestrator's own vendor, or the fix changes more than about 150 product lines, the reviewer reads the fix diff instead and gives the verdict, and the orchestrator confirms CI green and records it. No other recheck. `risk:high` keeps a recheck, except for a fix that changes only tests. A recheck finding graded `should` or follow-up goes to the epic's hardening bead, and the passing head lands. "Review rounds" in `.agents/orchestration/README.md` has the whole rule. A `lane:design` bead follows "The design-change lane" there instead: two reads by its reviewer, and no sweep bead.
- Only wrong behaviour against acceptance, a broken gate or red CI blocks a pass. Nits, test tidy-ups, evidence gaps and captures go as comments to the epic's sweep bead.

## What to test

A test is code the next redesign has to rewrite. Write the ones that guard behaviour and leave the rest out.

- Test behaviour that can break: the model and briefing, projections, parsing of forge and tool output, stores and state machines, credentials, tiers and durability, and the logic a bug fix changed.
- For all collectors, parsers, and `jq` or GraphQL queries (not only `risk:high`), test through the real production collection/parsing pipeline using captured live-shaped responses — including `null`/missing fields, pagination limits, and non-JSON/raw output — rather than hand-shaped synthetic mocks that bypass parsing.
- Keep desktop smoke assertions structural, not fragile: derive counts, headings and badge text from the rendered snapshot rather than hardcoding volatile fixture counts or strings, and never leave bead-specific theme×palette screenshot loops in the desktop smoke.
- Leave out tests for what the types already guarantee, copy text, static markup, class names, layout, spacing and callback wiring. The packaged smoke's capture is the proof of how a place looks and reads.
- Extend before you add. When an existing test or table covers the behaviour, add a row there.
- Break-and-restore evidence is required only for stores, state machines, parsing and gates.
- Test at one layer, the lowest one that fails without the change. A rule proven in core is not proven again in the host and the window.
- A rule that holds across the whole window stays one test over every fixture: the text rules, the upstream boundary, reachability. Add the case there, not a copy beside each view.

## This machine

- The shell is zsh. A word starting with `=` is expanded as a command path, so quote it (`echo "====="`).
- The repository requires pnpm 12.27.0. A pnpm 12 install switches to the
  `package.json` pin on its own. On macOS, a machine whose own pnpm is 10 must run
  `pnpm self-update 12.27.0` from outside the repository; that route is unproven on
  Windows. Going back from a pnpm 12 install to a pnpm 10 pin in the same worktree
  requires removing `node_modules` first.
- A fresh worktree has no `node_modules` and no built packages: `pnpm install --frozen-lockfile && pnpm build` before anything else.
- Mac: Node 26.15.0, Bun 1.3.13 by default with Bun 1.4.5 at
  `~/.bun-1.4.5/bin`, pnpm 12.27.0 and bd 1.4.0. Put the pinned Node and default Bun
  ahead of Homebrew's:
  `export PATH="$HOME/.local/share/fnm/node-versions/v26.15.0/installation/bin:$HOME/.bun/bin:$PATH"`
- Surface: Node 26.15.0 at `%USERPROFILE%\.node-26.15.0\node.exe` while the
  default remains 26.12.1; Bun 1.4.5, pnpm 12.29.0 from winget and bd 1.4.0.
  Developer Mode is off, so symlink tests fail with `EPERM` there and are not a
  branch's fault.
- After main moves under you, run `pnpm install --frozen-lockfile` before checking.
- Fixture regeneration: `pnpm build && TZ=UTC node scripts/watch-snapshot.mjs && pnpm biome check --write && pnpm biome format --write --files-max-size=4000000 fixtures/watch/snapshot-1106.json`; `snapshot-1106.json` is over Biome's 1 MiB limit, so the check alone skips it. Commit only `fixtures/watch/snapshot-1106.json` and `inspect-1106.json`; the other snapshots are git-ignored in `fixtures/watch/generated`, which `scripts/check` and packaging regenerate with `node scripts/watch-generated.mjs`. Run that after `pnpm build` before a single test file that reads them.
