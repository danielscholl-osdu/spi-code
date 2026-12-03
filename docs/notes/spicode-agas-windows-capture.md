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
cold run, and it stays bounded. `QUIT_BUDGET_MS` grows by the same 2000 ms, to 6500. The built
`captureDescendants` took 667 to 1058 ms on a live tree.

The packaged proof gave the host a child and a grandchild whose recorded parent was the host
(`PROC_THREAD_ATTRIBUTE_PARENT_PROCESS`), then called `app.quit()` over the inspector:
- **On main:** "Host descendants not captured", with the query killed by SIGTERM at 1000 ms.
  Both descendants survived.
- **On the fix:** three runs out of three reaped both descendants and logged nothing about them.
  The app exited in 2.3, 3.1 and 5.6 s.
