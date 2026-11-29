# Today as redrawn

What the redrawn Today (epic spicode-ilge) taught that the code and tests don't show. Counts and members are in [today-count.md](today-count.md).

- The flow's connectors (each →, the narrow rail, its turn and the ↓) must be aria-hidden DOM elements. The smoke's rail rule (`smoke-flow-rail.ts`) measures elements and can't see a pseudo-element. An arrowhead is a bordered, rotated element rather than a text glyph: a glyph's box includes its side bearings, so a gate that measured it passed heads drawn across a border. `getBoundingClientRect` includes the rotation, so the head measures about 3 px wider than its CSS width.
- `.today` reserves its scrollbar gutter (`scrollbar-gutter: stable`), so the flow keeps its left edge and width when Yours turns into the taller or shorter Forks sheet. Local macOS uses overlay scrollbars, so a width that passes in a local smoke can still fail on CI's macOS and Windows runners. Trust the CI package jobs for widths.
- “Behind upstream” means commits the sync has not handled yet: a commit already evaluated by the filter is not coming, even when no filtered change was pushed to `fork_upstream`.
- Today's lines, rollout tally and in-flight moves come from one projection (`todayProjection` in core), which classifies the rollout once. The host briefing runs it once and passes its `flights` to `todaySummary`. The service home does not get those flights: `serviceHome` calls `todayInFlight` once per build, the same projection over the model and items it is given, so Overview and Automation share the rules, not the call.
- A member leaves its counted line only on its own proven re-run or running check. A runs read that fails keeps the earlier read's data, and that kept run still moves the member today (spicode-ilge.10).
- The Forks sheet classifies forks with `sortForks`, and the reachability helper follows it for placement. Classification tests therefore assert through the rendered sheet (`table.test.tsx`), never through the helper.
- Smoke captures of Today states the three mornings don't show (Quiet, Main red, the Integration filter, a pending request beside a Now row, an opened non-rollout group, a red Blocked deadline chip focused by Tab) are variants of the calm and busy snapshots built in `smoke-today-states.ts`. A pending request comes from a `threads.result` fixture, which is a response, not an event.

## What epic spicode-mknz taught

- Every Yours row is one `Row` (`parts.tsx`) and a section is a grid in a box, not a table. The restack is a container query on `.today` under 640 px, where Status sits under Where, left-aligned. Right-aligned numbers are only true of the wider layouts, and the packaged smoke checks them only there.
- A count and whether it is "at least" come from one place, `counts.ts`. The tab chips, the sidebar's Today mark, the hidden sidebar's dot and Find all read it. A '+' is owed when either section is at least, including a section that counts nothing.
- Core names the gaps (`fleet.gaps`, keyed by area and by figure). `today-gaps.ts` decides which cell or row a gap hides, through one pair of tables. A view never works out from a fork's missing data that something was not read.
- The sidebar's Environment and Template marks are built from the flow's own cells, so a mark cannot say something its tile does not. Read the cell's tone and gap; don't parse the summary again.
- "?" and "n+" are different claims. "?" is nothing found and not all read. A known positive count beside a missing read is "n+", or exact with a triangle when the count itself was read and only its age was not. A zero that was not read is never drawn.
- A core moving row and a flow station can name the same job. Automation drops the station's copy by `station:fork` and by the words drawn, so every running station has exactly one row.
- A smoke variant changes every place core would have changed. The red Main variant sets the stations, the homes, the Forks totals and the environment together. One that set only the flow drew a check in the sidebar beside a Maintenance tile.
- A tinted word's padding moves its text. Where words share a left edge with plain ones, the tint takes a negative margin equal to its padding.
- A fractional border rounds differently by display scale: 1.5 px is 1 px at scale 1 and 1.5 at scale 2, and it moves a rotated head's box. CI's runners draw at scale 1, so a flow change is run at `--force-device-scale-factor=1` and `=2` before it is pushed.
- Activity counts a fork only on that fork's own finished run in the window. A catch-up slot's "done" or "occupied" describes the fork now, and a fork already on the target with no run gets it too.
