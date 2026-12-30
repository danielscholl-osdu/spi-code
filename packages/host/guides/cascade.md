---
title: A cascade that stopped or will not start
when: a cascade stopped on a conflict, will not start, or an open Sync to Main PR needs a newer upstream fix
checked: Azure/osdu-spi main db4159d on 2026-11-27
---

How it runs: Cascade Integration merges main into fork_integration first, then fork_upstream, builds, and opens the Upstream Sync to Main PR from a release/upstream-* branch.

What holds it: it will not start while a release/upstream-* pull request into main is open, or while an issue labelled conflict and cascade-blocked is open. It exits green and opens "Upstream Changes Held". Closing what holds it is what frees it.

A conflict:
1. Read the conflict issue first. Its steps come from the fork's own workflow and win over this guide.
2. On fork_integration, merge origin/main first, then origin/fork_upstream. Skipping main lets the upstream merge delete a file the fork owns without a conflict.
3. A modify/delete conflict on a file the filter now strips, such as README.md or NOTICE, is expected once after that filter change. Keep the fork's copy. It does not recur.
4. Push fork_integration, then close the conflict issue before any retry: an open one still reads as busy.
5. Retry by dispatching Cascade Integration with the tracking issue's number. Removing human-required from a tracking issue that still carries cascade-failed lets the hourly Cascade Monitor retry instead.

An open Sync to Main PR that needs a newer upstream fix cannot receive it, because that open pull request holds the cascade. Close it, dispatch Integration Branch Cleanup to reset fork_integration, merge the waiting sync pull request into fork_upstream, then run the cascade. The new Sync to Main PR carries both changes.

A Sync to Main PR that is approved but does not merge: look for "Could not arm auto-merge" in the Cascade Integration log. The repository's auto-merge setting is off, and the weekly Settings Apply turns it back on.
