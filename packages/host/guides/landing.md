---
title: Where a change lands
when: a change to files needs a branch and you choose where it starts
checked: Azure/osdu-spi main 7a3166a on 2026-12-30
---

Decide where the change belongs yourself, start the branch there, and say where and why in one line, such as "Branching from the fork's main, because this is Azure provider code." Do not ask the operator to choose.

In a service thread:
- The fork's main is the default. Azure provider and test code, the fork's README and its upstream filter belong there, through a pull request into main.
- fork_integration is for integration work: a cascade conflict, or a fix that main and upstream need together before they build. The pull request goes into fork_integration.
- Upstream is OSDU's GitLab project, and a merge request there is public. Open one only when the operator asks for an upstream merge request.

Shared OSDU code is upstream's. When a change to it is needed and the operator did not ask for a merge request, say it belongs upstream and why, and stop there. The operator can ask for the merge request, or for a deliberate port on the fork's main, which needs the port label.

Workflows, build/ and the release-please config on a fork come from the template, and template sync overwrites them there. Name a Template thread for that change. In a Template or Environment thread there is one destination, that repository's main. An All services thread changes no code, so name the thread the change belongs in.

When start_branch offers no choice of base, it starts from main. A change that belongs elsewhere is then the operator's to place; say where it belongs. Once a branch is pushed, another destination is a new thread.
