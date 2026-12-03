# spicode-agas Windows descendant capture

Measured on 2026-12-02 on a Surface running Windows 11 build 26300 with Windows PowerShell
5.1.26100.8972. Each query ran as quit runs it: Node's `execFile` started
`powershell.exe -NoProfile -NonInteractive -Command`, and the root was a three-level Node tree.
"Cold" means the first query after six minutes without a WMI client of ours. Other clients on
the machine can keep WMI's provider host warm, so a cold run is not reproducible on demand.

| Query | Warm (5 rounds each) | Cold, first query |
| --- | --- | --- |
| One `Get-CimInstance Win32_Process` per process found, the old capture | 1079 to 1350 ms | 1225 ms |
| One `Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate`, walked in PowerShell | 561 to 1022 ms | 1780 and 1953 ms |
| `exit 0`, PowerShell alone | 239 to 351 ms | |

Inside a warm PowerShell, start-up took 290 to 460 ms, loading CimCmdlets about 100 ms, and each
`Win32_Process` query 165 to 260 ms. A filtered query costs as much as a full enumeration, so the
old script's cost grew with every descendant. With the host and two descendants, it overran the
1000 ms budget on every warm run.

`Get-WmiObject` took 954 to 1620 ms warm. It also converts `CreationDate` through local time, so
its identities don't match the CIM ones that `identifyProcesses` reads. Also ruled out:
- `wmic` is not on this build.
- PowerShell 7 is not on every machine.
- Loading `Microsoft.Management.Infrastructure` directly would save only the module import.

The capture now runs one enumeration with a 3000 ms budget. That is about 1.5 times the slowest
cold run, and it stays bounded. The built `captureDescendants` took 667 to 1058 ms on a live
tree.

A hard kill can leave the host exiting up to the end of its 1000 ms kill wait, so the reap after
it needs its own time. The identity query that verifies each descendant before `taskkill /F` took
600 to 1160 ms here, and one `taskkill /F` 170 to 280 ms. The reap gets 1200 ms for that query
and 300 ms for the kill, and the query's timeout leaves the kill its 300 ms. `QUIT_BUDGET_MS` is
the sum: capture 3000, grace 2000, kill wait 1000 and reap 1500, so 7500 ms.

The packaged proof gave the host a child and a grandchild whose recorded parent was the host
(`PROC_THREAD_ATTRIBUTE_PARENT_PROCESS`), then called `app.quit()` over the inspector:
- **On main:** "Host descendants not captured", with the query killed by SIGTERM at 1000 ms.
  Both descendants survived.
- **On the fix:** three runs out of three reaped both descendants and logged nothing about them.
  The app exited in 2.3, 3.1 and 5.6 s.

Electron can report a hard-killed host's exit seconds after its pid has gone. On Windows quit reads
the pid every 25 ms, and the part of the 1000 ms kill wait it doesn't use goes to the lease
release, which retries `SQLITE_BUSY` as well as 1546. The release still ends by the tree's start
plus `QUIT_BUDGET_MS` and its own 1000 ms, so quit's configured deadline stays 9000 ms: leave
500, capture 3000, grace 2000, kill wait 1000, reap 1500 and lease release 1000. The release can
end past that deadline by the overshoot measured below, up to 409 ms.

Quit holds the supervisor's restarts before it reads the host's pid, so a host that crashes during
the capture is never replaced, and its stop, kill and pid reads all go to that one host. No host
starts once a stop has begun, so a window that loads during the release's busy retry forks none.
A graceful stop that fails, such as `kill()` returning false for a host already gone, is left to
the pid reads, Electron's report of that host's exit and the hard kill, and the pid is read once
more when the kill wait ends. After that report the pid can belong to another process, so quit
never kills it then, and a hard kill's ESRCH is the exit whatever the next read finds. When a
failed release sends a Windows quit to its cleanup, that cleanup ends by the first stop's
deadline, and it skips the capture once the host's exit was confirmed. macOS still exits 2 s
after the failure.

What a hard kill leaves depends on whether the host was writing. On the Surface, 200 kills of a
utility process that wrote every 5 ms, with the machine idle:
- **With the carry:** 196 released and 4 kept with `SQLITE_BUSY`. One release took 1912 ms.
- **With a flat 1000 ms:** 194 released and 6 kept, two of them on stores that cleared 1107 and
  1127 ms after the pid had gone.

Under CPU load on every core and an fsync loop, the same kills kept the leases 124 times in 200
with the carry, and 27 times in 30 without it. Those stores cleared 10 to 17 s after the pid had
gone, when Windows finished tearing the process down, and no window inside the budget reaches
them. A host that wasn't writing released all 30 under the same load, within 356 ms of the kill.
That is the ruled outlier: a host killed mid-write under heavy load holds the store's lock for 10
to 17 s, so quit keeps its leases and exits 1.

SQLite's busy wait counts its sleeps, not the clock, and Windows rounds each short sleep up to its
15.6 ms tick: a 100 ms busy timeout took 167 to 190 ms, and a release given the whole wait as its
timeout ended 176 to 262 ms past it, idle. So on Windows each attempt's busy timeout is at most
100 ms and stops 100 ms before the deadline, and the 25 ms retry polls the rest. Such a release
ended 2 to 52 ms past the deadline, idle, up to 171 ms past it on a busy host, and up to 409 ms
past it with every core busy, where the event loop's own timers ran late.
