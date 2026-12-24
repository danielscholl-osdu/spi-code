# SPI Code

A macOS and Windows desktop app for running the OSDU SPI program, with GitHub Copilot as its only agent. The design lives in `design/`:

- `design/spi-code-product-brief.md`: what the product is and why
- `design/spi-code-prd.md`: requirements with IDs, milestones and checks; appendix C maps each capability to its source
- `design/spi-code-window-design.html`: the window's information design (the strip, Today, the Line sheet, places, threads, attention and agents)
- `design/spi-code-window-layout.html`: the window's layout (the top row, flush and resizable panes in a width budget, where rows and popovers open, and the Settings dialog with Readiness and Appearance)
- `design/spi-code-visual-design.html`: the palette, the component kit, the thread and hand-off design, and the T3 Code source map
- `design/spi-code-today-and-places.md` with its mock `design/spi-code-today-and-places.html`: the settled Today table, rows that open in place, popovers on the places, the Evidence page, and no side panel outside a thread
- `design/spi-code-today.md` with its mock `design/spi-code-today.html`: Today with its read and action states, fleet flow, icon and not-read marks, Yours and Forks tables, count rule, sidebar marks and narrow layout
- `design/spi-code-service-views.md` with its mock `design/spi-code-service-views.html` and, for Overview's rows, `design/spi-code-service-overview-rows.html`: the home of one fork, its header, flow and six tabs, its pinned sidebar row and its search result
- `design/spi-code-service-home.md` with its mocks `design/spi-code-service-home.html` and `design/spi-code-service-overview.html`: the next move on a failed run, and what `spi-code-today.md` does not restate about Today and its Forks tab
- `design/spi-code-environment.md` with its mocks `design/spi-code-stack.html` and, where they differ, the older `design/spi-code-environment.html`: the Environment place, who has the environment and for how long, its timeline and its Stack lanes
- `design/spi-code-threads.md` with its mock `design/spi-code-threads.html` and, for the thread view, the canvas it links: threads, their scopes and Lands in, how a thread starts, what Copilot is told, and what Copilot may do in the sandbox
- `design/spi-code-security.md` with its mock `design/spi-code-security.html`: the Security place, where open alerts pile up by rule and by repository, what is not read and where ≥ sits
- `design/spi-code-upstream.md` with its mocks `design/spi-code-upstream.html` and, for Queued by fork, `design/spi-code-upstream-queued.html`: the Upstream place, its Open upstream, Queued and Synced stages by fork and by change, and what is not read
- `design/spi-code-today-tabs.md`, with its boards on a canvas it links: Today's six tabs (Overview, Forks, Template, Stack, Releases, Security) and the places that move into them, the sidebar of services that hold their threads, the new-thread control, and the words a thread's state uses
- `design/spi-code-releases.md`: what Releases shows, its forming releases, shared components and release months
- `design/spi-code-template.md` with its mock `design/spi-code-template.html` and the canvas it links: what the Template tab shows, its timeline by template commit, the forks each node holds, its one Next move table and osdu-spi's own table, and the rulings that make the tab read-only
- `design/spi-code-rollout-phases.md`, with the canvas it links as its mock: a template rollout run from its thread as two phases the operator starts, Deliver and Merge, the four cards that start and stop them, the rollout thread's chip, count, status line, sidebar words, host lines and notifications, Copilot's tools there, and the scheduled sync it cannot hold
- `design/spi-code-settings.md`: the Settings dialog, its icon nav and Readiness count, Readiness, Models, Sweep, Appearance and About, each state with its words, and the narrow picker

Each page owns its own topic. For rollout phases (the phases, their four cards, the rollout thread's chip, count, status line, sidebar row, host lines and notifications, Copilot's tools in that thread, and the Template tab's link to the rollout and its Not rolled out chip), `spi-code-rollout-phases.md` wins over its canvas, `spi-code-template.md`, `spi-code-threads.md`, `spi-code-today-tabs.md`, the window layout, the window design and the visual design. For Today's tabs, the sidebar, the new-thread control and the words a thread's state uses, `spi-code-today-tabs.md` wins over `spi-code-today.md`, over `spi-code-threads.md`, over the sidebar rows and pins in `spi-code-service-views.md` and `spi-code-upstream.md`, and over every page those win over. For where the Template, Environment, Releases and Security pages live, it wins over `spi-code-environment.md`, `spi-code-security.md` and `spi-code-today-and-places.md`; what each of those pages shows stays with it. For what Releases shows, `spi-code-releases.md` wins over the window layout, the window design and the visual design. For what Template shows, `spi-code-template.md` wins over `spi-code-today-tabs.md`, `spi-code-today.md`, its mock, the window layout, the window design and the visual design. For Today and its Forks tab, `spi-code-today.md` wins over its mock and over every page below, except where `spi-code-today-tabs.md` rules. For the service page, its pinned sidebar row and its search result, `spi-code-service-views.md` wins over its mock, `spi-code-service-home.md`, `spi-code-today-and-places.md`, the window layout, the window design and the visual design, except where `spi-code-today-tabs.md` rules. For the next move on a failed run, and for what `spi-code-today.md` does not restate about Today and the Forks tab, `spi-code-service-home.md` wins over its mocks, `spi-code-today-and-places.md`, the window layout, the window design and the visual design. For the Settings dialog, `spi-code-settings.md` wins over the window layout, the window design and the visual design. For the Environment place, `spi-code-environment.md` wins over its mock, the window layout, the window design and the visual design, except where `spi-code-today-tabs.md` rules. For the Security place, `spi-code-security.md` wins over its mock, `spi-code-today-and-places.md`, the window layout, the window design and the visual design, except where `spi-code-today-tabs.md` rules. For the Upstream place, `spi-code-upstream.md` wins over its mocks, `spi-code-today-and-places.md`, the window layout, the window design and the visual design, except where `spi-code-today-tabs.md` rules. For threads (the thread view with its card and side panel, how a thread starts, scopes, Lands in, the owner warning, what Copilot is told and what it may do), and for Ask about this on a row or popover, `spi-code-threads.md` wins over its mock, `spi-code-service-views.md`, `spi-code-service-home.md`, `spi-code-today-and-places.md`, the window layout, the window design and the visual design, except where `spi-code-today-tabs.md` rules. Elsewhere, the window layout wins, then the window design, then the visual design. The exception is the visual design's palette tables, which still name Today's On the horizon block as the `upstream` role's use: there `spi-code-today-and-places.md` wins until those tables are rewritten to match it. All of them win over the original combined design (`design/spi-code-design.pdf`).

## How work moves

Work is tracked in beads (`bd`, prefix `spicode`), built in parallel worktrees, reviewed by a different provider, and landed by `scripts/land`. No GitHub issues or pull requests. `docs/sdlc.md` has the whole flow.

1. Work only on a claimed bead, in its own worktree, on branch `bead/<id>`. Never edit in the main checkout.
2. Before you claim a bead and after each handoff, run `bd sync`. "Beads" in `.agents/orchestration/rules.md` has the rest.
3. One bead, one author, one review, one landing. Anything outside the bead's acceptance becomes a new bead.
4. A different provider reviews what you wrote, and the pass is recorded on the bead.
5. Land with `scripts/land <id>`. The maintainer can make a direct design or process change by first passing CI on a `land/` branch, then fast-forwarding `main` to that commit.
6. If a bead labelled `main-broken` is open, fixing it comes first.
7. Never close a bead without a landed commit or a stated reason.
8. A design change the maintainer settled in a mock is one bead labelled `lane:design`, with no epic: "Design-change lane" in `docs/sdlc.md`.

| Skill | Use it to |
|---|---|
| `.agents/skills/epic-breakdown/SKILL.md` | Break a milestone epic into beads and dispatch the ready wave |
| `.agents/skills/bead-build/SKILL.md` | Claim and build one bead |
| `.agents/skills/bead-review/SKILL.md` | Review a bead from another provider and record the verdict |
| `.agents/skills/verify/SKILL.md` | Check a window change by using the hidden app |
| `.agents/skills/bead-land/SKILL.md` | Land a reviewed bead on `main` |
| `.agents/skills/stop-the-line/SKILL.md` | Fix a broken `main` |
| `.agents/skills/factory-dashboard/SKILL.md` | Open the factory dashboard over the beads, or report from its numbers |
| `.agents/orchestration/README.md` | Orchestrate an epic: seats, stages, briefs and limits |

Every agent follows `.agents/orchestration/rules.md`. `scripts/check --quick` is the pass to run while building or reviewing; CI runs the full `scripts/check` and the packaged smoke on macOS and Windows, and `scripts/land` lands only a commit CI passed. What a builder learned about the product is in `docs/notes/`. The beads database (`.beads/`) is git-ignored; every worktree finds it through git's common directory. Each machine holds its own copy, and `bd sync` shares it through a private Dolt remote: "Beads" in `.agents/orchestration/rules.md` says when.

## License headers

SPI Code is MIT. Every source file starts with:

```ts
// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT
```

- **New files:** use the header above.
- **Code extracted or ported from keelson-rib-spi or Keelson:** replace the Apache-2.0 header with the MIT header above. Daniel Scholl holds the copyright in both, so the code is relicensed as it moves. The source repositories stay Apache-2.0.
- **Files copied from T3 Code:** keep T3 Tools Inc.'s copyright and MIT permission notice as they are. Do not replace it.
- **Code ported from T3 Code:** put the Daniel Scholl line above T3 Tools Inc.'s copyright and MIT permission notice, and keep that notice. MIT requires it in substantial portions, even when the code is rewritten without Effect.
- **Bundled third-party packages:** list them in the packaged app's third-party notices file (PRD NF-08).

## Source repositories

Read-only references the PRD cites, at the commits in the brief's Built from table:

| Repository | Local path |
|---|---|
| keelson-rib-spi | `/Users/danielscholl/keelson/keelson-rib-spi` |
| Keelson | `/Users/danielscholl/keelson/keelson` |
| T3 Code | `/Users/danielscholl/source/github/t3code` |
