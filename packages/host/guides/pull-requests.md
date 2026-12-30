---
title: Pull requests on the fleet
when: you open a pull request, or Check Code Quality or pr-title fails on one
checked: Azure/osdu-spi main 7a3166a and Azure/osdu-spi-stack main b60faef on 2026-12-30
---

Give every pull request a conventional title: a type, an optional scope, a colon, then what changed, such as "docs: clarify the version note". Release versions and changelogs are computed from these types, so choose the one that fits the change.

- On a fork the types are feat, fix, docs, style, refactor, perf, test, build, ci, chore and revert.
- On the stack they are feat, fix, docs, refactor, test, ci, style and chore.

What enforces it: on a fork's pull request into main, Check Code Quality fails at its Validate Commit Messages step. Validation Summary can be green while it fails, so read that check itself. On the stack the check is pr-title.

To fix a title:
1. Change it with `gh pr edit <number> --repo <owner>/<repo> --title "docs: clarify the version note"`. Calling open_request again pushes commits and leaves the title as it was.
2. On the stack the edit starts the check again by itself. On a fork it does not, so re-run the failed job with `gh run rerun <run id> --repo <owner>/<repo> --failed`. The re-run reads the new title.

Do not open a second pull request for a title, and do not ask the operator to rename it or to close and reopen it.
