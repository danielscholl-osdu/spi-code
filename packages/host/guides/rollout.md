---
title: Roll one change out across the forks
when: a template change, a Dependabot batch or any other fleet-wide pull request has to reach every fork
checked: Azure/osdu-spi main db4159d on 2026-11-27
---

The template repository carries the working procedure and its script: .github/skills/spi-fleet/SKILL.md and fleet.py beside it. In a Template thread, read that file; it wins over this summary.

- The fleet is the forks list in the stack's ops/environments/shared.yaml. The template's .github/fleet/rollout.json sets lanes, the number of validations allowed at once, and the few ordering exceptions.
- Start no more than lanes validations, then wait until none is pending before starting more. Forks take a template change from the template's main through Sync Template, daily at 08:00 UTC or dispatched.
- Judge each fork by the Validation run for its pull request's head commit. A failure titled Environment means the environment stayed undeployable, the pin stayed refused or the digest never went live: one re-run, after the other lanes drain. Anything else is a failure of the change.
- Merge green, approved pull requests in fleet order into the lanes left free, wait for each merge's run on main, and stop the line on any failure.
- Never patch a fork by hand to get it green. Fix forward in the template.
- Approving, merging and re-running are the operator's decisions.
