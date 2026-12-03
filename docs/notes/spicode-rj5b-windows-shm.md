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

**Fix.** Both callers retry only 1546, every 25 ms, for up to 2000 ms (about 5.5 times the
slowest measured window). Then they rethrow it.
- **Quit:** the lease release waits asynchronously, for `LEASE_RELEASE_WAIT_MS` in
  `apps/desktop/src/lifecycle.ts`. Quit still keeps a host's leases rather than clearing
  them while the host's mapping is present. Quit's bound is `QUIT_BUDGET_MS` plus this wait,
  so 9500 ms. The wait lives in the desktop so that quit doesn't load the host package into
  Electron's main process.
- **Host start:** `openStore` waits synchronously, for `SHM_RELEASE_WAIT_MS` in
  `packages/host/src/store/shm.ts`, before the host serves anything.

**Not covered.** The first 5xvn packaged proof ran under packaging load. After the smoke's
supervision killed host 1, every restart hit 1546 at `openStore` for about 35 s: seven
attempts with 500 ms to 10 s of backoff, until the smoke's 10 s wait for the host timed out.
A mapping that lasts 35 s is 100 times the slowest window measured here, and it never
happened again on an idle machine. Waiting that long at every open would also delay a real
failure past the smoke's own wait. So the fix covers the measured window and not that
instance. If it happens again, the next step is to list the handles open on `-shm` while it
fails.
