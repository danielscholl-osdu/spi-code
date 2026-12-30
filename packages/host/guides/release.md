---
title: Get a fork ready to release
when: a fork's release is being weighed, or Dependabot pull requests have piled up on it
checked: Azure/osdu-spi main db4159d on 2026-11-27
---

A release marks a clean state, so start by listing what is open on the fork: issues, pull requests, coding agent follow-ups and anything still running. Each one closes before the release pull request merges, even a test-only change that would not alter the image.

Dependabot:
1. Batch the open bumps into one pull request per fork, so the fork builds and borrows the environment once. Bumps to the same pom conflict with each other when merged one at a time.
2. Leave out a bump that fails its own Dependabot validation, and close it with the reason.
3. After the batch merges, Dependabot closes the superseded pull requests itself, most within half an hour. A comment "@dependabot recreate" on a straggler makes it re-check at once.
4. Closing a Dependabot pull request by hand only ignores that exact version.

The release pull request comes from release-please. It is a bot's pull request, so license/cla stays pending on it and is not required.
