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

Run it from the bead's worktree or from the main checkout, and stay with it: it waits for CI, usually 10 to 15 minutes. It:

1. refuses if `main` is broken, unless this bead is the fix;
2. takes the merge slot, so landings happen one at a time; with `--wait` it queues for the slot instead of refusing;
3. syncs `main` from the remote, rebases `bead/<id>` onto `main`, and runs `scripts/check --static` (lint, typecheck, headers; no tests);
4. checks the review: a pass from a provider other than the author's, for a commit that, merged onto `main`, equals what is landing (or `review:exempt` for qualifying docs);
5. waits for the Packaged smoke workflow to pass on the exact commit: it uses a green run from the bead's branch when the rebase changed nothing, and otherwise pushes the commit to a new `land/<id>--…` branch, waits for that run, and reruns failed jobs once. When the first-parent diff contains only [eligible docs](../../../scripts/smoke-docs.mjs) and that parent has a proven six-job pass, the workflow reports the same six checks with the SHA that ran full smoke;
6. checks again that `main` isn't broken, fast-forwards `main` to that commit, pushes it, deletes every `land/<id>--…` branch, and closes the bead with "Landed <sha>";
7. removes the worktree and branch if they are under `.worktrees/`; otherwise the harness that made them cleans them up.

A checkout with no remote has no CI: there, steps 3 and 5 are one step, the full `scripts/check` on this machine.

## When it refuses

| Message | Do |
|---|---|
| main is broken | Wait, or help fix it (`stop-the-line`). |
| the merge slot is held | Another landing is running. Use `--wait`. If the slot is stale after a crash: `bd merge-slot check`, then `bd merge-slot release`. |
| does not rebase cleanly | Rebase in the worktree and resolve. Resolving a conflict is new work: get a review round on it. |
| differs from the reviewed commit | Something was written after the review. The message names a `git diff` that shows it; get a review round on that. |
| no longer merges cleanly with main | A landing since the review touched the same lines. Rebase, resolve, and get a review round on the resolution. |
| the diff changed since review | A pass recorded the old way, against the whole diff's patch-id, and the diff or its context has changed. Get a review round; it will record `review.head`. |
| CI failed twice, on a watch fixture test | Regenerate the fixtures (`pnpm build && TZ=UTC node scripts/watch-snapshot.mjs && pnpm biome check --write && pnpm biome format --write --files-max-size=4000000 fixtures/watch/snapshot-1106.json`), commit, and land again. The review stands. |
| scripts/check --static failed | The rebase left a lint, type or header error. Fix it in the worktree. The fix is new work: it needs a review round. |
| CI failed twice | The message names the run. Read its failed job (`gh run view <run id> --log-failed`). A failure in your bead's code is yours to fix, with a review round. A failure in a test your bead does not touch is a flake: file it as a bug with the run id, then land again. |
| CI did not finish | Run `scripts/land --wait <id>` again; it picks up the same run. |
| gh is required | Install or sign in to `gh`. Use `SPI_LAND_LOCAL=1` only when CI itself is down, and say in a bead comment that you did. |
| uncommitted changes | Commit or discard them. Never land a dirty tree. |
| moved while checks ran | Something committed to the branch during the checks. Make sure the work is finished, then run it again. |
| the push failed | The commit is on local `main`, and the bead stays open. Fix the remote, then rerun `scripts/land <id>`; it pushes and finishes. Don't push by hand. |

After landing, check `bd ready --parent <epic>` and say which beads this one released. The landed commit carries the checks from its bead or landing branch.
