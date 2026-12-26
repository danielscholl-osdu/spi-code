# Checks, test conventions and fixtures

How the checks are put together, the window's text rules, time formatting, fixture regeneration, the shifted-clock pass and the license notices.

When Bun is on PATH, `scripts/check` requires Bun 1.3.13 or newer for the
record-sweep proxy tests.

Development requires Node 24 or newer, matching `engines` in `package.json`, and pnpm 12 (the exact pnpm version is in `package.json`).

Changing `pnpm-lock.yaml` on a machine whose registry is configured through a proxy
needs care: pnpm 12 records that feed's tarball URLs and sha1 integrity for the
entries it resolves. Remove the tarball fields before committing because CI refuses
them; spicode-stqx is where the residual integrity policy is settled.

`pnpm run build` compiles all six workspaces; `pnpm run lint`, `pnpm run typecheck`,
`pnpm run test` and `pnpm run check:headers` run individual checks. Vitest discovers
`src/**/*.test.{ts,tsx}` in each workspace, `packages/core/test/**/*.test.ts` and
`scripts/**/*.test.ts` (`vitest.config.ts`).
The header check covers tracked and untracked, non-ignored sources, including
extensionless shebang scripts. Build output and dependencies are ignored.
Biome excludes only the oversized recorded inputs `packages/core/test/fixtures/upstream.json`, `upstream-1106.json` and `upstream-1116.json`: they are captured verbatim and never hand-edited. `upstream-1116.json` is the facts of the sweep behind the Today and places mock (Mon 16 Nov 19:06 Chicago), copied from the desktop store's `facts_snapshots` row; `packages/core/test/sweep-1116.ts` loads it, and later beads add their own fixtures beside it rather than editing it.

The window's text rules render every Watch snapshot named in
`test-utils/watch-fixtures.test-helper.ts`, one `app/text-rules.<stem>.test.tsx` per
snapshot (Vitest runs a file in one worker, so a file per fixture keeps each under the
timeout). A new `fixtures/watch` snapshot, committed or generated, fails
`watch-fixtures.test.ts` until it is listed with its file or excluded with a reason. The walk covers places,
strip, Line sheet, sidebar, command palette and Detail kinds. It checks headline length,
internal names, title emoji and empty or placeholder sections, with rule mutations.
Injected emoji cases cover Detail fields, Today sublines, template queue rows and
environment repository lines; ordinary symbols and navigation glyphs stay intact.

Core and window duration formatters share `timeUnit` from contracts. It binds each
number to its unit with U+00A0; compound durations may wrap between pairs. Title
cleanup preserves those bindings. After changing core time copy, regenerate Watch
fixtures with `TZ=UTC node scripts/watch-snapshot.mjs` after building, then format
`fixtures/watch`. The generator writes what `packages/host/test/watch/outputs.ts`
lists, running the host and the builders compiled from their current sources into a
temporary directory; it never loads `dist` or `packages/host/build`. It refuses and
writes nothing while `tsc -b --dry` would rebuild them, or when a module they import
has no current source.
Only `snapshot-1106.json` and `inspect-1106.json` are committed.
`snapshot-1106.json` is past Biome's 1 MiB default, so `pnpm biome check --write` skips it with a warning and leaves the generator's expanded arrays; format it with `pnpm biome format --write --files-max-size=4194304 fixtures/watch`.
`node scripts/watch-generated.mjs` writes the rest into the git-ignored
`fixtures/watch/generated` with a digest of the sources it read, and leaves them alone while
that digest still matches. Tests read those files
through `scripts/watch-generated.mjs`, which refuses them, naming the command, when the
folder is missing or the digest no longer matches the checkout. `scripts/check` and
packaging run it first. The digest covers the broad source folders listed in
`scripts/watch-inputs.mjs`. `--quick` runs every project whole only for a change the
generator can see: a module `packages/host/test/watch/outputs.ts` imports, directly or
not, its package's manifest or build settings, a fixture it reads, or its scripts.
A change to a `design/` file runs whole only the workspace projects whose tests name it.
A window `.css` change reaches no test by import, so `--quick` skips
`apps/window/src/views/today/upstream-boundary.test.tsx`, which reads every stylesheet
from disk; run it alone after touching an `--upstream` token.
Recompute the models digest with
`SPI_RECORD_MODEL_DIGEST=1 pnpm vitest run packages/core/test/inspect/identity.test.ts`.
The frozen rib oracle stays unchanged; its comparison ignores only U+00A0.

`scripts/check` repeats Vitest with `SPI_TEST_CLOCK_SHIFT=1`, moving the wall
clock 400 days forward to catch expiring fixtures before they break main.
The shifted clock still ticks, leaves real timers alone, and allows explicit
fake clocks.
Both passes generate the Watch fixtures and respect `VITEST_MAX_WORKERS`. Tests with dated fixtures
should inject a clock or pin their own fake time rather than read today's date.
The shift moves only the test process's clock. File times and a script's `date` stay real, so
date a file from its own time, never from `Date.now()`.

Packaged smoke splits each pass over several runners per platform, for example
`scripts/check --as-is --shard 2/5`. `scripts/test-shards.mjs` deals out the test files by the
seconds in `scripts/test-weights.json`. A file with no recorded time counts as a small one and
still runs. Vitest runs a file in one worker, so a file that takes minutes sets how long its
shard takes: split it. When a shard runs much longer than its neighbours, record the times
again from a green run:

```bash
gh run download <run id> -p 'timings-*' -D <scratch dir>
node scripts/test-shards.mjs record <scratch dir>
```

On macOS the second pass is `--shifted-mac`. It covers only the test files Windows may skip
part of: those that name `process.platform` or call `skipIf`, `runIf`, `skip` or `todo`.
Windows runs every file with the clock shifted, and fails when any other file skips a test.
The exceptions are the two files `clockFree` in `scripts/test-shards.mjs` names. They run
`scripts/land` in an environment of its own, which the shift does not reach, and Windows skips
them, so CI runs them on macOS as they are and in no shifted pass.

GitHub's limit is [five macOS jobs at once](https://docs.github.com/en/actions/reference/limits)
for an account. A Packaged smoke run takes four, the package job and three shards, so when two
runs overlap some macOS jobs wait for a machine. Count before adding one: with a fourth shard,
a single run would take all five.

The first as-is shard on each platform also runs lint, the type check, the header check and
the notices. The other shards and the package jobs build with `--noCheck` and set
`SPI_UNCHECKED_BUILD=1`, which has the fixture generator, the core packer and packaging accept
a build nobody type-checked. Set it only where another job checks the same commit; the release
workflow never does. Packaged smoke also packs at the lowest compression, so its artifacts are
larger than a release's.

Host tests open their stores without waiting for the disk, which is most of a store test's time
on Windows (`packages/host/test/without-fsync.ts`). The tests in `packages/host/src/store/` keep
the real setting.

`scripts/check` also validates production dependency licenses offline and writes
`build/THIRD_PARTY_NOTICES.md`. `package:mac` repeats generation against the staged
production install plus the renderer's production dependency closure, then ships
the result in `Contents/Resources/THIRD_PARTY_NOTICES.md`. Missing license text or
an identifier outside the generator's allowlist fails the build. Electron's
`LICENSE.electron.txt` and `LICENSES.chromium.html`
remain supplied by electron-builder.

Pinned notice repairs in `scripts/third-party-notices.mjs` cover npm archives
that omit their upstream MIT text. The `@microsoft/copilot-sdk` 2.0.2 manifest
points to `github/copilot-agent-runtime`, which returned 404. The public SDK
tag v2.0.2 identifies the same package in `nodejs/package.json`. Its
[LICENSE](https://github.com/microsoft/copilot-sdk/blob/v2.0.2/LICENSE) names
GitHub, Inc. Blob `28a50fa22639e32febe14e4ffc7a732b0ba8c90a` matches
`scripts/licenses/copilot-sdk-MIT.txt` byte for byte. The SDK and its platform
packages use that notice at 2.0.2. Each Koffi platform package, 3.2.1 or 3.3.7,
uses the matching installed `koffi` package's LICENSE.txt. Other missing notices
fail the build. Recheck these repairs when updating the pins. The generator
also keeps supplemental notices shipped in the archives.
`scripts/licenses/t3-code-MIT.txt` preserves T3 Code's LICENSE for copied or
ported portions, following its `docs/internals/open-source-licenses.md`.

Host and window tests import `@spi-code/core` from its built `dist`, not its source. When you
mutate core to see a host test fail, run `pnpm tsc -b packages/core` before the test, and again
after restoring; `pnpm run typecheck` also rebuilds it.

Watch fixtures use instant text through briefing and place readers; oracle inputs keep the default clock style. The reading context must reach service, engineering and environment readers as well as releases.

Desktop's boundary scan includes tests. Package imports use their public entry points;
the one named tooling exception is `scripts/watch-generated.mjs`, in desktop tests only.

`CoreContext.words` is the wording twin of `timeStyle`: the default `"boards"` keeps the words of the retired rib, which core's older tests still read, and the host and `appStyle` set `"app"` (ready, in maintenance). The app draws only the `"app"` words, so a changed string goes there; brief/places.ts, brief/verdict.ts and the readings are app-only.

Happy DOM binds Storage methods on each instance: a spy on `Storage.prototype.setItem` does not
refuse writes. Stub `localStorage` itself and assert the stored list before Undo as well as after it.

Today’s lower sections are additive `briefing.today` (core `todaySummary`); `canWaitOf` remains the legacy projection so places keep their counts. On 16 Nov Today's members and their sync engine companion issues take seven of the 15 human-required issues, leaving the eight CODEOWNERS issues.

Saved seen-cursor replays rebuild both `since` and `today.history` from the same stored sweep and window. Workflow gaps use `workflowEvidence` beside `itemEvidence`; an unread result stays in `notRead`, separate from a known failure.

The 16 Nov workflow history predates the Sync Upstream jobs read. Search's
open sync PR keeps the recorded failure Blocked with the step still unread.
Cascade Monitor runs on UTC hour boundaries, with 15 minutes for dispatch.

Station lines are core's words (`clockWord`: en-US "Nov 9", a seven-day window); the window's
`when()` writes "9 Nov" within six calendar days. They disagree beyond a week until core moves.

The repository-wide Actions run list reports the current attempt. The Runs tab can carry an observed failure into a retry of the same run from an earlier sweep. Replaying sweeps taken before the dedicated read leaves Runs unread. That carried failure is the only record of the earlier attempt, so its strip square comes from the carry, and a run's attempts compare by attempt number alone: a queued retry's start can read earlier than attempt 1's. The listing's `head_branch` is what scopes a strip's label to main; a sweep without it labels the strip "any branch".
The service's closed-issues connection orders by GitHub's update time and displays the
recorded close time. The Nov 6 and Nov 16 sweeps predate that connection and the reviewer
connections, so their replay can show open issue counts and PR history with those reads absent.
