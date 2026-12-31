# Host, sweep and Settings behaviour

What builders recorded about the host's setup and sweep messages, notifications, the tool rows in Settings and the shared Sweep control. The code and its tests are the authority; these notes say what is not obvious from them.

Copilot tool observations have no SDK turn key: the host binds their sender to the
active serialized turn; a callback from an earlier turn arriving during a later
turn cannot be distinguished. Callbacks outside a turn are logged and dropped.

In the Copilot sandbox tests, a rejected send can precede completion of the session's
`shell-*` cleanup. Await `release()` before removing the fixture root. On Windows,
overlapping recursive removals can fail with `EPERM` on the shell directory.

The host's stores borrow one `openStore` connection; only `openRunStore` owns an
extra connection for external callers.

`facts_snapshots` holds one row per fleet: each sweep deletes and reinserts it in one
transaction, and AUTOINCREMENT keeps the cursor rising across replacements and restarts.
Acknowledge never reads that row. The routes record the seen items and runs observation
in `snapshots_shown` as they push a snapshot, and a shown cursor acknowledges for a day
after it was last shown (each fleet's newest always). The v6 migration that moved stores
to this shape is the only place the store runs VACUUM; a crash between its commit and
the VACUUM leaves the file at its old size with the space free for reuse.

The saved view and its inspection use the collector's resolved service roster, not
the startup defaults. The Dec 12 capture (cursor 1342) had 17 discovered forks and
13 startup forks; the reduced replay keeps the 19 GitHub read records and the five
release PRs' ages, but replaces identifying PR and run fields.

The host's `setup.check` request rechecks every readiness row, bypasses the Copilot
seat cache, and publishes `setup.state` with the check time in `checkedAt`, even
when readiness is unchanged. Ordinary refreshes retain the last check time.
Concurrent requests share one check. After publishing readiness, a five-second,
abortable read of GitHub's REST `rate_limit` endpoint refreshes the GraphQL points
without entering the sweeper's reservation queue. It runs only when gh is usable
and merges the figures into the latest `sweep.status`, retaining its floor,
deferred areas, next sweep, schedule and last sweep. Failed budget probes report unavailable points rather than stale
ones. Older state fixtures may omit the timestamp; tests use fixture tools and
never a live credential or Copilot seat.

The tool rows and the sweep judge a sign-in in one place, core's `signin.ts`. gh prints the
source `default` when it finds no token: after it removed a login whose refresh token was
rejected, and while the keyring is locked. Both read signed out, since Sign in is the only way
out of the first and the next good check ends the second. glab names a keyring it could not
read, so that stays could not check. Never look for `gh auth login` in gh's stderr: gh 2.108
also prints it in a warning about a token it can read but not renew. Exit 4 is the sign.
Never take a status from the server's text in an error: gh's `api --include` prints the
answer's own status line, and glab, from 1.37 on, ends its error line with `(HTTP nnn)`, or
prints only `glab: HTTP nnn`. glab gets no `--include`: it would put GitLab's session cookie
in a sweep recording. gh before 2.40 prints its login line after a failed check too, and
exits 1; glab 1.37 exits 0 after one. A gh check that began before an in-app sign-in finished
is dropped whole, and the check that follows gates and publishes.

`setup.check` also reads the login-shell PATH again when the last read failed; a read that
worked is kept for the session. Holders take `capturedPath` as a getter over the host's one
`LoginPath`, so copying those options with a spread freezes the old value. A Copilot runtime
already running keeps the PATH it was spawned with until it next starts; its gh token
reads use the new one at once.

The first readiness read of a host run starts the sweep once git and gh pass, before glab
or the Copilot seat answers, so `sweep.progress` can precede the first `setup.state`. A
sweep saved before glab was read has a partial doctor, and one more sweep runs once glab
answers and that sweep has ended. A first read that rejects still spends the early start, and
a first start that throws or rejects waits for the next read. Later reads start or stop the
sweep only when they finish; one whose start throws rejects with that error, so Check Again
reports it, and the next read tries again.

The host always publishes `forceCooldownUntil` in `sweep.status`: the epoch-millisecond
deadline 60 seconds after the last forced sweep ended, or `null` when no cooldown
remains. Joined and cooldown-downgraded requests, and later ordinary sweeps, do not
move this session-only anchor. Failed and cancelled forced sweeps start it too.
Expiry publishes `null`; subscription replay also clears expired deadlines and
keeps snapshot, progress, status order. The field is optional in the contract
so existing fixtures still parse.
Consumers treat an absent or past deadline as no cooldown.
Desktop Interrupt notifications consume committed snapshot tiers and `seen.since`,
coalescing new or worsened items into one native banner per sweep. Dedupe keeps the
most severe notified rung per item, only in memory for the app run; a focused
BrowserWindow suppresses delivery, not a merely
visible one. The first snapshot after relaunch summarizes unacknowledged Interrupts;
the first-ever sweep keeps its existing "Today is ready" hand-over. Acknowledgements
on the outgoing host channel close covered native handles without changing the
snapshot or Today count. Clicks open Today with the item selected through the
validated preload/renderer route. Both layers limit item ids to 256 UTF-16 code
units and reject blank or edge-whitespace ids, control characters, Unicode
line/paragraph separators, the reserved names __proto__, constructor and prototype,
any .. path segment, %2e in either case, and .. adjacent to / or %2f in either case.
Other percent encodings, including campaign ids containing %20, stay valid.
They reject path and URL shapes while retaining namespaced repository-qualified
ids; the renderer extends IdentifierSchema locally, without changing contracts.
Banners use bounded, single-line item titles, truncate by code point, redact
credential shapes and absolute/home paths, and never read diagnostic fields.
Settings > General shows Copilot, git, gh and glab in that order, with no action on ready
rows. Settings does not show the GitHub API budget; Evidence names each read it
holds back and when it resumes. Sign-in codes and GitLab tokens stay in their own
fields; waiting gh and Copilot sign-ins offer Cancel. Check all stays disabled
until its request-correlated `setup.state` arrives after the budget read. An
uncorrelated readiness refresh can update the Checked time without unlocking
the check; a correlated failure or a host reconnect releases it for retry.
If the host supervisor gives up, pending checks and sign-ins are cleared before
the stop message is surfaced, so the controls in Settings do not stay locked.
The shared `components/sweep/SweepNow` control takes `onViewSweep` and
`onOpenReadiness` callbacks; its parent closes Settings before opening the
requested destination. It calls the store's `requestSweepNow` forced path, while
`requestSweep` remains the non-forced Try again path. Saved feedback waits for
the requested sweep's terminal progress, status and committed snapshot.
`forceCooldownUntil` is the host's session-only deadline, not a local guess from
`lastSweep.requested`; the control expires it and retry promises on its own
clock even when no further status arrives. Joining a routine sweep follows it
without a forced follow-up.
Evidence reuses that control beside its saved or live sweep time; View sweep there
keeps Evidence open. Its next sweep time and the freshness field's hover and
accessible name disappear at the scheduled deadline, without waiting for another
host event. The strip's compact visible time and source counts stay unchanged.
The first not-ready setup state opens Settings on General once over the Watch
gate. Its banner names only blocking git and gh states; tools that need an update
remain usable, and Copilot or glab attention does not block Watch. The gate offers
Open Settings after the dialog closes. Host readiness, the banner and the window's
test fixtures share the contracts' `blocksWatch` predicate, whose tests pin usable
updates. The host's `watchReady` alone says whether Watch runs: it stays true over a
failed gh row while gh's last proven answer was good. That proof is for one account: a finished
sign-in, or a failed check that names another account, ends it. If Watch becomes ready while Settings is open, the
banner turns green with Go to Today; Settings stays open, and either that button
or closing the dialog lands on Today. A later readiness loss opens nothing, and
ordinary Settings visits preserve the place behind them.

An inspect id resolves through `resolveInspect` in `packages/host/src/inspect/resolve.ts`,
outside the `inspect.request` route, so thread context or Diagnose can ask the same
question. Its table is ordered and only the first row that claims an id answers; a new
id kind is a new row, and a row whose lookup finds nothing answers undefined.
A row that composes a time passes `deps.ctx` on (core's boards take it as `context`), so
the app's instant style reaches Detail; `fixtures/watch/inspect-1106.json` is answered in
that style, and `inspect/instants.test.ts` fails on a clock time in any kind's answer.

The host package emits declarations, so an exported watch step whose inferred return type reaches a core type core does not export (`Since`, `HorizonStages`, `PlaceRow`) fails `tsc` with TS2883 or TS4058. Spell the return type from exported types and `ReturnType<typeof fn>`, as `ProjectedBriefing` in `watch/briefing.ts` does.

M0 probes still live: `process/store-probe.ts` runs through the packaged persistence smoke;
`copilot/probe.ts` runs through the host's `probe:copilot` script. `sandbox/probe.ts` supplies
`runSandboxProbe` and `ghConfigPath` to `sandbox/seatbelt.test.ts`, including the macOS
confinement checks. The [sandbox decision](../decisions/m0-sandbox-probe.md) documents
the current test command and the historical manual CLI, which still runs after a build.
No unused probe implementation is presently identified. Name and prove an entry point
unreferenced before removal; a missing package-script or packaged-smoke caller is insufficient.

When spicode-djg.14 moves the Detail action, preserve the mirrored external-link gate and
its desktop parity table in `panels/detail-kinds.test.tsx`; it checks the real desktop
handler without crossing package build boundaries. Both gates require HTTPS explicitly:
`blob:https://github.com/id` has an allowed origin but must never open.

Item evidence uses core's `itemEvidence` for both inspect and briefing rows;
inspect binds the whole item with the empty JSON pointer.
`provenance[].attributed` distinguishes an item attribution from the unchanged whole-model
area fallback (`sweep`). Lane occupancy in a sweep does not confirm that the other lanes
have drained before a re-run; those items keep that question in inspect's `notRead` list.
On the whole-sweep Evidence page a failed or partly read source row takes the cause of the failed
reads it carries; Failed reads lists only groups no row carries. Repo-level reads name no
collecting area, so a read goes to the partly read row whose failure sentence (the host's
`failedReadsReason`) names its service, else to the row of its own source key. A failed row says
every cause it carries, and keeps the host's reason unless a carried group has the same code.
A cut row says `n of m read` from its envelope once the snapshot holds this read, else from the
sweep's own read counts.
