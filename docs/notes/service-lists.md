# The service page's lists

`brief/read-of.ts` is the one reading of a list: what its record proves, and when its rows were read. A record with `retainedFrom` is a missed read even without a `failure`, so its rows are held. The radar's open-MR list records its last good read in the radar cache (`list:<project>`), so a per-fork failure can say how old the retained rows are.

Alerts in tooling paths (`.github`, `scripts`, `docs` and the like) do not ship, so they join the tests group, which then reads "Tests and tooling". Neither counts toward the Security tab.

The security area keeps a repository's two alert lists whole together: one failed list keeps both old ones, and one failed in every repository fails the area. `facts.securitySources` is the same two requests kept apart, saved even where the area failed. Every place judges alerts by it, through `alertLists` and the `reads` on each repository row; an array of alerts being present proves no read. An area whose first read failed and one the budget put off leave the same shape of record, one that names only the area: `deferred` tells them apart by `DEFERRED_READ`, and only the second makes a whole list read as cut. A list GitHub hides (403 or 404) keeps no rows.

A failed GitHub read of a fork keeps the rows `retain()` put back as held rows, in no count.

## Upstream

- The tab classifies nothing: its members, groups and Open upstream rows are the Upstream place's, filtered to the fork. `sync-queue.ts` splits the queue by the open sync PR, and proves no split when that PR is not the copy the queue was read with (`openSync`).
- A merged sync's range is matched by its whole key: the PR, and the targets in its own title and the title of the sync before it. The 6 and 16 Nov sweeps hold no range and no commit parents; `packages/core/test/fixtures/upstream-1116-ranges.json` is the forks' public compares of the 16 Nov older keys in GitLab's shape.
- The newest sync's range is the upstream area's (`facts.upstream`). The older ones are `facts.syncRanges`, read after every area with their own records, so the Upstream place, Today, the radar's cadence and Copilot's tools do not see them. That fact is their only store: `cache.upstream` holds 40 compares and takes none of them, and is only looked up for a range that was the newest's. One that was read stays until its sync leaves the 14 days.
- `evidence.ts` takes a gate1 member's "to upgrade" from the radar, so a cause diff that was not read whole holds the row as the radar's.
