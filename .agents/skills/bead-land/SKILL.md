---
name: bead-land
description: Land a reviewed spi-code bead on main with scripts/land. Use when a bead has a recorded review pass and is ready to integrate, or when asked to land, merge or ship a bead.
---

# Land a bead

`scripts/land` is the only way onto `main`. Never commit, merge or push to `main` by hand.

```bash
bd sync                    # the review may have been recorded on the other machine
scripts/land --wait <id>
bd sync                    # the close and land.sha reach the other machine
```

Land from the Mac only. The merge slot and the `main-broken` check read this machine's copy of the beads, so two machines landing at once would not see each other.

Run it from the bead's worktree or from the main checkout, and stay with it: it waits for CI, usually about ten minutes. It:

1. refuses if `main` is broken, unless this bead is the fix;
2. takes the merge slot, so landings happen one at a time; with `--wait` it queues for the slot instead of refusing;
3. syncs `main` from the remote, rebases `bead/<id>` onto `main`, runs `scripts/regenerate` when both changed a generated file (about 15 seconds; the result joins the bead's last commit), and checks the review: a pass from a provider other than the author's, for a commit that, merged onto `main`, equals what is landing (or `review:exempt` for qualifying docs);
4. runs `scripts/check --static` (lint, typecheck, headers; no tests);
5. waits for the Packaged smoke workflow to pass on the exact commit: it uses a green run from the bead's branch when the rebase changed nothing, and otherwise pushes the commit to a new `land/<id>--…` branch, waits for that run, and reruns failed jobs once. When the first-parent diff contains only [eligible docs](../../../scripts/smoke-docs.mjs) and that parent has passed all six checks, the workflow reports the same six with the SHA that ran full smoke;
6. checks the claim, the review and `main-broken` again, because any of them can change while CI runs; then pushes that commit to `main`, deletes every `land/<id>--…` branch, and closes the bead with "Landed <sha>";
7. removes the worktree and branch if they are under `.worktrees/`, or says why not: they hold commits or files that did not land. It leaves a worktree elsewhere to the harness that made it.

Beads that are ready together land on one run. Start `scripts/land --wait` for each, one after another in dependency order, without waiting for the first to finish: the landing that needs a run takes along those queued behind it, each held to the same gates and to a CI pass on its own branch. A bead taken along ends with "landed as <sha> on the run of a bead ahead of it" and exit 0. One left out stays queued, and the landing ahead prints why; its own landing comes next. If the shared run fails twice, each of its beads lands on a run of its own. Until your landing ends, leave the bead and its branch alone: if it no longer passes its gates after the run, every bead on that run needs another.

A checkout with no remote has no CI: there, steps 4 and 5 are one step, the full `scripts/check` on this machine.

## When it refuses

| Message | Do |
|---|---|
| main is broken | Wait, or help fix it (`stop-the-line`). |
| the merge slot is held | Another landing is running. Use `--wait`. If the slot is stale after a crash: `bd merge-slot check`, then `bd merge-slot release`, and `git worktree remove` what it left in `.worktrees/`: a `land-<id>-…`, or a landed bead's worktree under `landed-…`. |
| local main has commits origin/main lacks | Someone committed in the main checkout. Leave them there, and show the maintainer `git log origin/main..main`. |
| cannot move to the rebased bead/<id> | A file git ignores is in the way of one the rebase brings. Move what git names out of the worktree, then land again. |
| does not rebase cleanly | The conflict is in a file the landing cannot write for you. Rebase in the worktree and resolve; in a generated file take either side, then run `scripts/regenerate`. Resolving a conflict is new work: get a review round on it. |
| scripts/regenerate failed, changed more than the generated files, or its files could not join the last commit | Nothing moved. Rebase in the worktree and run it there to see why; a commit hook can cause the last two. The fix is new work: it needs a review round. |
| differs from the reviewed commit | Something was written after the review. The message names a `git diff` that shows it; get a review round on that. |
| no longer merges cleanly with main | A landing since the review touched the same lines. Rebase, resolve, and get a review round on the resolution. |
| the diff changed since review | A pass recorded the old way, against the whole diff's patch-id, and the diff or its context has changed. Get a review round; it will record `review.head`. |
| CI failed twice, on the pack test or a watch fixture test | A generated file is behind what it is made from. Run `scripts/regenerate`, commit, and land again. The review stands. |
| scripts/check --static failed | The rebase left a lint, type or header error. Fix it in the worktree. The fix is new work: it needs a review round. |
| CI failed twice | The message names the run. Read its failed job (`gh run view <run id> --log-failed`). A failure in your bead's code is yours to fix, with a review round. A failure in a test your bead does not touch is a flake: file it as a bug with the run id, then land again. |
| CI did not finish | Run `scripts/land --wait <id>` again. It picks up the same run, or gets a new one if beads were sharing that run. |
| gh is required | Install or sign in to `gh`. Use `SPI_LAND_LOCAL=1` only when CI itself is down, and say in a bead comment that you did. |
| uncommitted changes | Commit or discard them. Never land a dirty tree. |
| moved while checks ran, or during the landing | Something committed to the branch. Make sure the work is finished and reviewed, then run it again. |
| the push failed | Nothing landed. If `main` moved on origin meanwhile, rerun `scripts/land <id>`; otherwise fix the remote first. Don't push by hand. |

When the bead has landed, "the main checkout could not follow origin/main" is not a refusal: someone switched or edited that checkout during the run, or it holds a file git ignores where the landing has one. Tell the maintainer, because nothing lands next until it can follow.

After landing, check `bd ready --parent <epic>` and say which beads this one released. The landed commit carries the checks from its bead or landing branch.
