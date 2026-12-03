# spicode-rj5b SQLite 1546 on Windows after a host is killed

Measured on 2026-12-02 on a Surface running Windows 11 build 26300, with Electron 44.10.0
(Node 24.22.1, SQLite 3.53.4).

**Cause.** Error 1546 is `SQLITE_IOERR_TRUNCATE`. In SQLite's `os_win.c`, a connection that
wins the exclusive lock on a WAL store's `-shm` file treats itself as the store's first user
and truncates the file to zero. `SetEndOfFile` fails while another process still maps a view
of it. When a utility host is killed, Electron reports its exit after its locks are released
and after `process.kill(pid, 0)` already returns ESRCH, but before Windows unmaps the dead
host's `-shm` view. The next opener then gets 1546 when it truncates. This happens in two
places:
- **Quit:** `stopHostAndReleaseLeases` opens the store right after the host's exit to release
  its leases.
- **Host start:** a host restarted after a kill or crash fails at `openStore`'s
  `PRAGMA journal_mode = WAL`.

macOS does not fail this way: truncating the unix `-shm` file does not fail while another
process maps it.

**Measured.** A utility process held the store open with `openStore`. Main killed it and
opened the store as soon as Electron reported the exit:

| Kill | Without the fix, 1546 | With the fix |
| --- | --- | --- |
| `kill()`, 40 and then 60 runs | 4 and 8 | |
| `SIGKILL`, 40 and then 60 runs | 6 and 10 | |
| Built `stopHostAndReleaseLeases` with `kill()`: 80, 80 and then 120 runs | | 21, 14 and 11 hit 1546; all 280 released |

- **How long the error lasted:** each 1546 cleared 23 to 360 ms after the exit was
  reported, on the 2nd to the 23rd retry at 2 ms. With the fix, the 11 releases that hit it
  in the last run finished 52 to 120 ms after the exit.
- **Control:** when the host closed its connection before it was killed, 0 of 60 runs hit
  1546. So the cause is the killed host's own mapping, not Defender or another scanner.
- **Host start:** a fresh utility process opening the store with no retry hit 1546 in 0 of
  80 runs, because starting the process took longer than the mapping lasted. The smoke run
  below is the only time host start hit it.

**Fix.** On Windows only, both callers retry only 1546, every 25 ms, then rethrow it. On
macOS, SQLite's unix VFS can also return 1546 when a truncate fails, and there it means
something else, so both callers propagate it at once.
- **Quit:** the lease release waits asynchronously, for up to `LEASE_RELEASE_WAIT_MS` (1000,
  about 2.8 times the slowest measured window) in `apps/desktop/src/lifecycle.ts`. Each try
  takes the write lock with `BEGIN IMMEDIATE` under a busy timeout of what is left of that
  wait, then rechecks the deadline holding the lock and rolls back if it has passed: SQLite's
  busy wait overshoots its timeout on Windows, and a writer unlocking 10 to 50 ms after the
  deadline was otherwise cleared at 1051 to 1070 ms. A retry whose timer wakes after the wait
  rethrows the last 1546. Quit still keeps a
  host's leases rather than clearing them while the host's mapping is present. One window per
  app: the first release claims it before it opens the store, so when a failed quit's cleanup
  stops the host again it keeps the leases whatever the first release did, and they expire on
  their own. macOS has no `-shm` wait and no window, and keeps its 5000 ms busy timeout. The
  wait lives in the desktop so that quit doesn't load the host package into Electron's main
  process.
- **Quit's configured shutdown budget** is `quitWorstCaseMs` in
  `apps/desktop/src/host-tree.ts`: the window's acknowledgement `LEAVE_WAIT_MS` (500), the
  host tree's `QUIT_BUDGET_MS` (7500) and the lease release's wait, so 9000 ms on Windows and
  8000 ms on macOS. The macOS figure excludes the release's 5000 ms busy timeout, which a
  competing lock can add there, as it could before this change.
- **Host start:** `openStore` waits synchronously, for up to `SHM_RELEASE_WAIT_MS` (2000) in
  `packages/host/src/store/shm.ts`, before the host serves anything. Only opening the
  connection and entering WAL are retried. The migrations run once after that, and a 1546
  from them, such as at the shrink's `wal_checkpoint(TRUNCATE)` after the schema committed,
  closes the connection and fails the open.

**Not covered.** The first 5xvn packaged proof ran under packaging load. Its log shows the
1546 at the smoke's first host start, right after the contrast pass at 339.2 s, with no host
killed before it. The only earlier opener was the desktop's smoke snapshot, which opens and
closes the run store in Electron main. Eight hosts exited 1 in a row, two of them printing
the 1546 at `openStore`'s `PRAGMA journal_mode = WAL`, until the smoke's 10 s wait for a
host message timed out and it failed at 365.3 s, 26 s after the first failure. That
mapping outlasted the measured window by far, and what held it is unknown. It never
happened again on an idle machine. If it recurs, each start retries for 2000 ms and
rethrows, so the smoke still fails through its host-message timeout, with the SQLite error
on stderr. The next step then is to list the handles open on `-shm` while it fails.