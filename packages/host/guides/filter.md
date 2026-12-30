---
title: Change what a fork takes from upstream
when: a sync halted on an entry the filter does not list, or a fork should own or drop an upstream file
checked: Azure/osdu-spi main db4159d on 2026-11-27
---

.github/upstream-filter.yml on the fork's main decides what a sync keeps. A top-level entry is keep or strip, and strip is how a fork takes ownership of a top-level file such as README.md or NOTICE. provider/ and devops/ are dropped whole on purpose: upstream is removing its providers, and the Azure provider lives only in the fork.

A halt: the sync stops rather than guess when upstream adds an entry the filter does not list, and its issue names the entry. Classify the entry in the filter with a pull request into main, then re-run Sync Upstream and close the halt issue. Keep schemathesis-tests in every fork. Other forks usually lack the same entry, so say which ones.

A filter change regenerates fork_upstream on the next sync, and the result arrives through the normal Sync to Main PR.

Taking ownership of a file upstream still carries: the pull request that first edits it on main needs the port label, because the file is still on fork_upstream. Put the new content and the strip rule in that one pull request. The next cascade stops once on a modify/delete conflict for that file; keep the fork's copy, as the cascade guide says.

Each fork owns its filter. The template's copy under .github/fork-resources only seeds a new fork, so a fleet-wide filter change is one pull request per fork.
