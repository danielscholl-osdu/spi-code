# Upstream place

- Core's upstream files take contract types only from `packages/core/src/upstream/contract.ts`. Its one `export type` line is matched by its exact text in `packages/core/scripts/pack.mjs`, so a new type is added to both, on one line.
- `classify.ts` gives each open merge request and queued commit once. The queue is the upstream area's compare; the radar holds only its diffs, so a failed merge request list does not lose a fork's queue. A member with `read: false` was held from an earlier sweep and is outside every count.
- A section (`open.ts`, `queued.ts`, `synced.ts`) returns its own cell and whether every source it draws on was read. `cells.ts` draws green only for a complete one, and sums the chips from each Status pair's `section`, not from the section the row is drawn in.
- The place's gap ids are `upstream:<fork>:<source>`. Evidence does not list them yet, so a mark in the pane opens Evidence for the whole sweep.
