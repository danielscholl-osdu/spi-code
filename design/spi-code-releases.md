# Releases

The Releases tab shows the releases forming now, the shared components the fleet is built on, and the release months with their notes. Releases is a tab of [Today](spi-code-today.md); its chip and its New thread control are Today's. Core sends every sentence; the window draws it.

## The reading

Core's Releases reading comes first: its headline ("13 release PRs open, 1 failing (#89)."), a qualifier when there is one, three tiles (Release PRs open, Failing, and Current release, or Last release when no month is open), and its items in their groups.

When GitHub's read was put off, the release PRs the last good read found stay, counted with "+": "13+ release PRs open, 1 failing (#89).". With none found the headline is "Release PRs put off." and both release PR tiles say "put off". It never says none are open or none are failing. The qualifier then ends "so a release PR or month could be missing."

Three sections follow, in this order: Forming releases, Shared components, Release months. Each carries the evidence note when a source feeding it is not fresh.

## Forming releases

The release PRs open across the fleet and the template, and what each will ship. The section is left out when core sends nothing for it.

- The heading carries a ⌀ button when a feeding source was not read, failed or was cut. Its hover names each source and its state; a click opens Evidence.
- Under the heading sits core's sentence, or "not read" when a feeding source was not read or failed. With GitHub's read put off, the sentence counts "at least" the release PRs found, or says "Unreleased changes put off this sweep" when there were none.
- Each release PR is the service's chip, which opens its [service page](spi-code-service-views.md), or a "template" chip, then its "PR #198" badge. The badge opens the item's popover when core has an item for the PR, else the PR on GitHub.
- Under it come the PR's changelog entries, each with its kind (breaking, new, improved, fixed, security or other). A PR whose body was not read says "not read" in their place.

## Shared components

- **Stack**: the stack's version.
- **Template**: the released version, then "→" and the proposed version with its release PR badge when one is open.
- **core-lib-azure**: one row per service with the version it builds with, or "not read".

## Release months

A table of the months, newest first: Month, Notes, Headline and State.

- Month reads "SPI 2026.11" and opens the month's popover.
- Notes is the release notes' state: APPROVED in green, DRAFT in amber, NOTES FILE INVALID in red, and NO NOTES YET, amber for an open month and grey for a closed one.
- Headline and State are core's words for the month.

With no months, the section says "Reading releases…" while releases are being read and "No releases read yet." when there is no reading. When the reading already speaks, the section is left out.

The popover holds the month's document, one line per related entry with its state. While it is read it says "Reading release document…"; a failed read shows the reason. Its last button, "SPI 2026.11 ›", opens the month whole.

## A month whole

A month opens inside the tab, under "‹ Releases" and the month's name. It shows the month's reading, then:

- **Figures**: one tile per figure core gives, such as "?/13" services released from SPI forks. A figure core marks bad is red; one that reads "?" draws a dashed tile.
- **Key changes**, left out when there are none.
- **Document**, as in the popover.

A month the snapshot does not hold says "Reading releases…" while releases are being read, and otherwise "This month has not been read yet."

Links to the old Releases place, its two sections or a month resolve to this tab and keep their section or month.
