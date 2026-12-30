---
title: The shared backing environment refuses lanes
when: lanes are refused, maintenance stays set, or an Environment Upgrade or Environment Refresh run failed
checked: Azure/osdu-spi-stack main at v0.35.10 on 2026-11-27
---

The lifecycle runs in the stack repository: Environment Refresh on weekdays at 04:00 UTC, Environment Upgrade when a change to ops/environments/shared.yaml merges to main, and Environment Reset only by hand.

Each run sets maintenance while it works and clears it only after its own verification passes. A run that fails before that leaves maintenance set and every fork's lane refused. One that fails later, loading data, has already cleared it, so read the environment's current state from the sweep instead of inferring it from the run's result. Maintenance is fail-closed: the fix is a run that passes, never clearing the flag by hand.

When a run failed:
1. Read its first attempt before any re-run. A later attempt can fail only because the first already changed maintenance.
2. If image resolution was refused by the registry for every service, a fork has published a new acceptance or load package that is still private. Make that package public, then re-run the failed jobs.
3. If several forks' lanes fail the same way, read the environment's own state before any fork's code.

A stack release shows as a draft for two or three minutes after its release pull request merges, while its assets upload. That is not a failure.

A fork pull request that depends on a stack change waits until an Environment Upgrade has brought the shared backing environment to the stack release that carries it.
