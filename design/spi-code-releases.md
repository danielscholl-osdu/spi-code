# Releases

This page owns what Releases shows: the releases forming now, the shared components the fleet is built on, and the release months with their notes. It describes the Releases place as the window draws it on main (`apps/window/src/views/releases`), from 2026-12-08. [Today's tabs](spi-code-today-tabs.md) moves the place whole into Today's Releases tab; the last section says what that changes. For what Releases shows, this page wins over the window layout, the window design and the visual design.

## The page

The title row reads "Releases", with the pin. Under it sits the Releases reading core sends: its headline, such as "13 release PRs open, 1 failing (#89).", a qualifier when there is one, three tiles (Release PRs open, Failing, Current release), up to five items in their groups, and the folded line naming the rest. With no reading, the title row stands alone.

When GitHub's read was put off, the release PRs the last good read found stay, counted with "+": "13+ release PRs open, 1 failing (#89).". With none found the headline is "Release PRs put off." and the two release PR tiles say "put off". It never says none are open or none are failing. The qualifier is "Some reads were put off, so a release PR or month could be missing.".

Three sections follow, in this order: Forming releases, Shared components, Release months. Each carries the one-line evidence note (EV-03) when a source feeding it is not fresh.

## Forming releases

The release PRs open across the fleet and the template, and what each will ship. The section is left out when core sends nothing for it.

- The heading carries a ⌀ button when a feeding source was not read, failed or was cut. Hover names each such source with its state; a click opens Evidence.
- Under the heading sits core's sentence for the forming releases, or "not read" when a feeding source was not read or failed. With GitHub's read put off, the sentence counts "at least" the release PRs found, or says "Unreleased changes put off this sweep" when there were none.
- Each release PR is one block: the service's chip, which opens its [service page](spi-code-service-views.md), or a "template" chip; then the PR's badge, "PR #198". The badge opens the item's popover when core has an item for the PR, and otherwise the PR on GitHub. A link that fails to open says "Could not open the link in your browser." beside the badge.
- Under the block come the PR's changelog entries, each a kind chip (breaking, new, improved, fixed, security or other) and the entry's title. A PR whose body was not read says "not read" in place of its entries.

## Shared components

What the fleet's releases are built on.

- **Stack**: the stack's version.
- **Template**: the released version, then "→" and the proposed version with its release PR badge when one is open. The badge opens as a forming release's does.
- **core-lib-azure**: one row per service, its chip and the core-lib-azure version it builds with, or "not read".

## Release months

A table of the release months, newest first, with the columns Month, Notes, Headline and State.

- **Month** is a button reading "SPI 2026.11". It opens the month's popover; the open month's row is marked as selected.
- **Notes** is a chip for the month's release notes: APPROVED in green, DRAFT in amber, NOTES FILE INVALID in red, and NO NOTES YET, amber for an open month and grey for a closed one.
- **Headline** is core's sentence for the month, such as "Releases for November 2026 are not fully read yet."
- **State** is core's state words, such as "In progress, closes Nov 30".

With no months to list, the section says "Reading releases…" while releases are being read, and "No releases read yet." when they are not and there is no reading. When the reading already speaks for the place, the section is left out.

### A month's popover

The popover opens over the row, titled "SPI 2026.11". It holds the month's document: one line per related entry, its state in muted text and its text, a link to the browser when it has one. While the document is read it says "Reading release document…"; a failed read shows the reason; an empty document shows nothing. A last button, "SPI 2026.11 ›", opens the month's full view.

## A month's full view

The title row reads "SPI 2026.11", or "Release 2026-11" when the snapshot has no such month, with no pin. Under it sits the month's reading: its headline and its tiles, such as Notes, Services released and Actions. Then, for a month in the snapshot:

- **Figures**: one tile per figure core gives the month, its short name above the figure and its label below, such as "Services released", "?/13", "services released from SPI forks". A figure core marks bad is red. A figure that reads "?" draws a dashed tile.
- **Key changes**: the month's key changes as a list, left out when there are none.
- **Document**: the month's document, as in its popover.

A month the snapshot doesn't hold says "Reading releases…" while releases are being read, and otherwise "This month has not been read yet."

## Routes

| Route | Opens |
|---|---|
| `#releases` | The place |
| `#releases/forming-releases` | The place, scrolled to Forming releases |
| `#releases/shared-components` | The place, scrolled to Shared components |
| `#release/2026-11` | That month's full view |

## In Today's Releases tab

[Today's tabs](spi-code-today-tabs.md) decision 6 moves the page into the tab whole, so everything above stays. What changes:

- The title row becomes the Releases tab; the place's pin goes.
- A month's full view opens inside the tab, with a way back to the tab.
- The routes above resolve to the tab and keep their section or month (decision 12).
- The tab's chip counts the Blocked and To do members core homes on Releases (decision 10).
- The tab's header button starts a Program thread (decision 27).
