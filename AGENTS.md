# SPI Code

A macOS and Windows desktop app for running the OSDU SPI program, with GitHub Copilot as its only agent. The app is the spec. `design/` holds what the code cannot show: the rules each place keeps, what Copilot may do, and why. One page per topic; none overrides another.

- `design/spi-code-product-brief.md`: what SPI Code is for, who it serves and the rules behind every feature
- `design/spi-code-prd.md`: requirements with IDs, and Appendix A, the tool table with each tool's tier, binding and outcome lookup
- `design/spi-code-window.md`: the window-wide rules: the top row, the sidebar's frame, panes and widths, where details open, Evidence and colour roles
- `design/spi-code-today.md`: Today, its six tabs, counts and not-read marks, the sidebar of services, the new-thread control and the words a thread's state uses
- `design/spi-code-service-views.md`: the service page, and the next move on a failed run
- `design/spi-code-template.md`: the Template tab and why it is read-only
- `design/spi-code-rollout.md`: the Rollout page: one bar per fork, what each state allows, approving, and Auto
- `design/spi-code-rollout-phases.md`: a template rollout run from its thread in two phases, Deliver and Merge
- `design/spi-code-environment.md`: the Stack tab: who has the shared environment and for how long
- `design/spi-code-releases.md`: the Releases tab
- `design/spi-code-security.md`: the Security tab
- `design/spi-code-upstream.md`: the Upstream place
- `design/spi-code-threads.md`: threads, their scopes and Lands in, what Copilot is told and what it may do
- `design/spi-code-settings.md`: the Settings dialog

A change to a rule changes its page in the same commit. A bug fix that brings the code back to a page's rule leaves the page alone. Where a page and the code disagree, the code shows what the app does; fix the page or file a bead.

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

Read-only references SPI Code was built from:

| Repository | Local path |
|---|---|
| keelson-rib-spi | `/Users/danielscholl/keelson/keelson-rib-spi` |
| Keelson | `/Users/danielscholl/keelson/keelson` |
| T3 Code | `/Users/danielscholl/source/github/t3code` |
