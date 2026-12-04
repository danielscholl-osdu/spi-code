# The compiles a confined Windows session writes after its proof (spicode-v7yk.24)

Observed on Windows 11 build 26300.10167 with `@microsoft/copilot-sdk` 2.0.2, its `copilot-sdk-win32-x64` 2.0.2 runtime and `@microsoft/mxc-sdk` 1.1.0. All of it applies only with `SPI_CODE_WINDOWS_CONFINEMENT=1`; with the switch unset nothing here runs and macOS is unchanged.

## Which compile each Copilot tool runs under

The runtime writes a compile into `<session>\policies\<hash>.json` the first time it needs a distinct policy, and never rewrites one: a later assistant turn under the same policy reused the file with its time unchanged. One fresh confined session per tool, on a worktree thread, gave:

| Tool | Compile it adds | Written |
|---|---|---|
| (none, a turn that calls no tool) | the turn compile | 5 to 15 ms before `assistant.turn_start` |
| `view` | none of its own | |
| `create`, `edit`, `apply_patch` | none of its own | |
| `glob`, `grep` (the runtime's `rg`) | the search compile | 20 to 75 ms after the tool starts |

- The probe's compile, from the preflight: the session's grants plus `events.jsonl` read-only and the `files` folder read-write, `captureDenials` in `block` mode, and both named deviations.
- The turn compile: the probe's grants exactly, `ui.allowWindows`, no `captureDenials` and no `processContainer`.
- The search compile: the probe's grants without `events.jsonl` and `files`, the `C:\` enumerate grant and `ui.allowWindows`, no `captureDenials`.

`view`, `create`, `edit` and `apply_patch` run in the runtime's own process and add nothing to the folder; the only compile written during their turns is the turn compile. That they are checked against it is inferred from that, not traced. GPT models used `apply_patch` when asked to create or edit; `claude-sonnet-5.5` used `create` and `edit`. Logs: `%TEMP%\v7yk24\census-run1.log` (every tool, the auto model), `census-run4.log` (`create` and `edit`), and `census-run3.log` (`view`).

With the switch unset the runtime still compiles the policy SPI passes at session creation on each turn (one compile after the first turn, `%TEMP%\v7yk24\live-run2-off.log`); nothing reads it, and the thread stays `unsupported-platform`.

## The check

After the proof the host keeps the probe's compile and, for every `.json` in the folder, its name and a SHA-256 digest of its bytes. Each later check reads every file again. A file whose bytes match the digest kept for its name has passed before; any other file must grant no more than the probe's compile, and once it does its digest is kept. A file's size and change time decide nothing, so a rewrite that keeps both is still checked:

- keys only from `version`, `network`, `filesystem`, `captureDenials`, `processContainer` and `ui`, and filesystem keys only from the three path lists and `clearPolicyOnExit`;
- the same `version`, `network` and `clearPolicyOnExit`;
- `captureDenials` absent or the probe's; `processContainer` and `ui` absent or exactly the named deviation;
- each write path one the probe may write, each read path one it may read or write, and every denial the probe has.

It runs when the session goes idle after a turn, and before a native approval passes, after the state read that approval waits for. A file that grants more, or a key or version it does not know, is the sandbox contradicting the proof. It voids the proof as `sandbox-not-attested` with the reopen recovery, as a contradicting event does: the file tools are withdrawn, pending approvals are refused, the next send stays unconfined without a new probe, and only a reopen proves again. That reopen's proof finds the file still in the folder and asks for a new thread (below). A file that cannot be read, or a check out of time, is a failed check, not a contradiction, and keeps the next send's recovery.

A contradiction outranks a failed check. A check reads every file in the folder, past one it cannot read, and reports the wider file if there is one. When a failed check has already set the next send's recovery, a later check that finds a wider file turns it into a reopen, so the next send stays unconfined and runs no probe.

A send does not go out while a check from a turn's end is still running. Each of its waits lasts until no check is running, including checks that start during the wait; a check that fails or voids the proof does not end it while another check is still running. The send first waits that way. Then it decides as before: it proves again if the recovery is the next send's, or else asks for the enforcement status and reads the sandbox state. So when one check cannot read a compile while a later check from the same proof is still running, the send does not prove again until that later check ends; if it finds a wider compile, the recovery is the reopen and the send runs no probe. After that the send waits the same way again, for checks that started during those reads too, and for the withdrawal of the file tools if a check voided the proof, and dispatches only when no check is running, with nothing awaited between that last look and the dispatch. A check that fails or contradicts the proof during that last wait voids it, and the send still waits for the other checks before it goes out unconfined, under the recovery they leave: a contradiction's reopen, or else a failed check's next send recovery for the send after it, as a failed enforcement read does. One deadline, the sandbox timeout from the start of the send, bounds both waits, and a check still running at the deadline counts as a failed check: in the first wait, the send then proves again; in the last, it goes out unconfined. A send waiting on a check or on the withdrawal of the file tools ends as soon as the session closes. One waiting on another read, such as the enforcement status, the sandbox state or a new proof, ends when that read settles or reaches its deadline.

A check lists the folder once and reads what it listed. A compile the runtime finalizes after that listing is read by the next check. A check starts each time the session goes idle while it is confined, and a send waits for it as above. The runtime emits `session.idle` when a turn ends, aborted or not, but only once no background agent or attached shell command is still running, so a turn whose background work outlives it has no check until that work ends.

The search compile lands after `glob`'s and `grep`'s read approvals are checked, so a wider search compile is caught when the turn ends, not before the tool reads. In the live run below, both tools started at 18920 ms and asked their read approvals at 18935 ms. The host's checks for those approvals listed the folder and read the turn compile between 18939 and 18947 ms. The search compile's temporary file appeared at 18982 ms and its final name at 18995 ms, about 40 ms after the checks and 75 ms after the tools started. The check when the session went idle, at 20775 ms, read it.

Reads take an abort signal at the proof's or the check's deadline, and no read starts after it. Nothing is awaited between working out what is left before the deadline and starting the read. A file that cannot be read or parsed is read once more after up to 50 ms, then refuses; a second read the deadline cuts short counts as out of time.

## The compiles already in the folder when a proof runs

The runtime never deletes a compile, and a session keeps its folder across reopens, so a compile from earlier in the session may still apply to later turns. At every proof (at open and at each re-prove), every compile in the folder other than the probe's must pass the same check against the new probe's compile.

There is one exception. Each proof grants its own canary, `shell-<6 letters or digits>\granted.txt`, in the same folder as the others, and every compile written under that proof names it as a read; in the fixture the probe, turn and search compiles all do. A read-only path of that shape, in the new canary's folder, is read as the new canary. Such a path is still refused as a write, and so is one in another folder, with another name or in a folder of another shape. Without the exception, every reopen of a session that had been confined would refuse.

If an earlier compile grants more, or has a key or version the check does not know, the proof refuses as `sandbox-not-attested` with the recovery `new-thread`. The folder keeps the file, so a reopen of the same session would refuse the same way. The notice says so and asks for a new thread: `… This Copilot session keeps that policy, so reopening this thread would fail the same way. Start a new thread to work confined.`

`new-thread` behaves as `reopen` does after that. Later sends on the thread go out unconfined without a probe, and a later contradiction does not change the step. A reopen proves again and refuses again. A compile that cannot be read during the proof refuses as before, with `reopen`.

Two consequences follow that were not exercised live:

- A session whose compiles name a grant the current build no longer asks for, such as an SDK folder an update moved, will ask for a new thread.
- A session first used with the switch unset holds compiles of the policy SPI passed then. If they grant more than the confined probe, turning the switch on also asks for a new thread.

## A live run on the Surface

On 2026-12-04 a worktree thread opened through the built host package confined in 7.8 s. A turn that ran `glob` and `grep` left three compiles and stayed confined; both read approvals passed. A compile like the turn's with `C:\Users` added read-write, written into the folder by the host, voided the proof when the next turn ended: `A compiled sandbox policy grants more than the proven one: it grants another write.`. That run used the next send's recovery, which this bead has since replaced (`%TEMP%\v7yk24\live-run1.log`).

The run was repeated after the switch to reopen, with the host's reads of the policies folder timed (`%TEMP%\v7yk24\live-run3.log`, harness `live2.mjs` beside it). The thread confined 16.2 s after the harness started, a time that here includes capturing the login shell's path. The turn running `glob` and `grep` left three compiles, and both read approvals passed. After the same injection the next turn's end read `not-confined`, `sandbox-not-attested`, with the same cause and recovery `reopen`. The next send went out unconfined with no new probe. The model returned no response and called no tool, so the withdrawn tools were not exercised live; the thread tests pin that. A reopen of the same session confined again in 10.8 s, and `view` ran under the new proof. The reopen's proof read the injected compile and kept it as seen, because it was already in the folder when the proof ran. That build checked only compiles written after the proof; the check at every proof, above, closes this. The build in that run sent every void from the check to reopen; the build committed after it keeps an unreadable compile on the next send, which does not change the path the run took.

The run was repeated with the check at every proof (`%TEMP%\v7yk24\live-run4.log`, harness `live4.mjs` beside it). The profile was under `%APPDATA%\v7yk24-app` and was removed afterwards, its Packages junction first. The notices in the log are the adapter's text for each open's state, built in the harness with the same two functions the adapter uses.

1. A new worktree thread confined at 14.3 s. A turn running `glob` and `grep` left the probe, turn and search compiles, all naming canary `shell-NEJOuh`, and both read approvals passed.
2. A clean reopen of that session confined at 32.4 s beside those three compiles, under a new canary, `shell-G89XEc`, and `view` passed. This is the canary exception, live.
3. The harness wrote a compile like the turn's into the folder, with `C:\Users` added read-write. The next turn's end read `sandbox-not-attested`, `it grants another write`, recovery `reopen`.
4. A reopen ran the probe (canary `shell-TIx1A9`) and read `not-confined`, `sandbox-not-attested`, `it grants another write`, recovery `new-thread`. The notice read `Copilot is unconfined. A compiled sandbox policy grants more than the proven one: it grants another write. This Copilot session keeps that policy, so reopening this thread would fail the same way. Start a new thread to work confined.` The send went out unconfined, and the model returned no response, as in the earlier run.
5. A second reopen (canary `shell-5n24gj`) read the same state, recovery and notice.
6. A new thread, in a new session, confined at 80.2 s, and `view` passed.

## Break and restore

Each caught by the tests named in `sandbox-windows.test.ts` (`%TEMP%\v7yk24\mutations.log` and `mutations-2.log`):

1. No check when the session goes idle (`thread-session.ts`): the three "voids the proof after a turn whose compile has …".
2. No check before an approval passes: "refuses a native approval while a turn's compile is wider than the proof's".
3. A wider compile recovers on the next send instead of a reopen: the three "voids the proof after a turn …, and proves again only on reopen" and the approval test. An unreadable compile needs a reopen instead of the next send: "voids the proof after a turn whose compile cannot be read, and proves again on the next send" (both in `%TEMP%\v7yk24\mutation-reopen.log`).
4. Allow an unknown key: "refuses a turn compile with an unknown key" and its thread case.
5. Allow another version: "another version", "no version", "checks only what the runtime wrote or rewrote since the proof" and the thread case.
6. Allow another network: "egress allowed".
7. Allow another denial capture: "denials only audited".
8. Allow a deviation key at another value: "a second enumerated drive", "a wider UI grant".
9. Allow an unknown filesystem key: "an unknown filesystem key".
10. Allow another `clearPolicyOnExit`: "a policy kept after exit", "no clearPolicyOnExit".
11. Allow a grant that is not a list: "a grant that is not a list".
12. Allow another write: "an injected read-write grant", "a read-only grant made writable", "refuses a wider compile written after the proof" and both thread tests on a wider grant.
13. Allow another read: "an injected read-only grant".
14. Refuse a read inside a proven write: "accepts the turn and search compiles captured with the probe's on Windows".
15. Allow a dropped denial: "a dropped denial".
16. Allow a missing filesystem: "no filesystem".
17. Skip a known name whatever its size and time: "checks only what the runtime wrote or rewrote since the proof".
18. Check every compile in the folder: the same test and the two partial-read tests.
19. No second read: both "reads a partly written … once more" tests, "refuses a compile still unreadable after one more read" and "counts a second read the deadline cuts short as out of time".
20. Read until it parses: "refuses a compile still unreadable after one more read" and the three unreadable-probe cases.
21. Start a read after the deadline with a 1 ms signal: "starts no compile read after the deadline", "aborts a compile read at the deadline". Removing only the deadline guard is caught by nothing, because `AbortSignal.timeout` throws on a negative wait before the read starts.
22. No abort signal on the read: "aborts a compile read at the deadline", "counts a second read the deadline cuts short as out of time".
23. Count a second read the deadline cuts short as unreadable: "counts a second read the deadline cuts short as out of time".
24. Pass a folder that can no longer be listed: "refuses when the policies folder can no longer be listed".

These cover the check at every proof (`%TEMP%\v7yk24\mutations-3.log`, runner `mutate3.mjs`), each caught by the tests named in `sandbox-windows.test.ts` and `adapter.test.ts`:

25. No check of the compiles already in the folder (`sandbox.ts`): the two "refuses an earlier compile …", the four "refuses an earlier canary …" and the three "… and refuses a reopen of the session".
26. No earlier canary read as this proof's: "reads an earlier proof's canary as this proof's", "… proves on cold resume", and "keeps the proof through the turn and search compiles the runtime writes", whose reopen confines.
27. A canary in any folder read as this proof's: "refuses an earlier canary in another folder".
28. A wider earlier compile asks for a reopen: the three "… and refuses a reopen of the session".
29. The session treats `new-thread` as the next send's: the same three, since their reopen also sees a later contradiction. Before that step was added to the test, nothing caught this mutation.
30. The thread adapter treats `new-thread` as the next send's: "reports the first open's new-thread result …" and "reports the new-thread result of a reopened session …".
31. The notice names a reopen: the same two.

These cover the fixes after the round 3 review (`%TEMP%\v7yk24\mutations-4.log`, runner `mutate4.mjs`), each caught by the named tests and nothing else in `sandbox-windows.test.ts` and `adapter.test.ts`:

32. Skip a compile whose size and change time match the ones kept, as at 172a317c, with the read's budget taken after the look-up: "refuses a rewrite that keeps the size and change time of a compile it passed".
33. A look-up of the file between taking the budget and starting the read: "starts no compile read after the deadline when looking up the file is slow".
34. A send does not wait for the last turn's check: both "holds the next send until the last turn's compile check ends, …".
35. The adapter marks a reopen as needed only for `reopen` when confinement is lost: "asks for a new thread when a reconnect's re-proof finds a wider earlier compile".
36. The adapter reports a lost `new-thread` as a reopen: the same test.

These cover the fixes after the round 4 review (`%TEMP%\v7yk24\mutations-5.log`, runner `mutate5.mjs`), each caught by the named tests and nothing else in `sandbox-windows.test.ts` and `adapter.test.ts`:

37. A send waits once for the checks running when it starts, as at 5f128a3c: "holds the next send for each compile check a turn starts while the send waits on an earlier one", "holds the next send for a compile check a turn starts during the enforcement check" and "lets a held send go when the session closes".
38. A send goes out right after the enforcement status and state reads without waiting again: the first two of those.
39. A send waits once after those reads instead of until no check is running: "holds the next send for each compile check …".
40. The wait does not end when the session closes: "lets a held send go when the session closes".
41. A check's contradiction is dropped once a failed check set the next send's recovery: "reopens on a wider compile found after an unreadable one from the same proof, with no new probe".
42. A check stops at the first file it cannot read: "refuses a wider compile listed after one that cannot be read as wider".

These cover the fixes after the round 5 review (`%TEMP%\v7yk24\mutations-6.log`, runner `mutate6.py`), each caught by the named tests in the Windows proof tests of `sandbox-windows.test.ts`:

43. Both of a send's waits wait once for the checks running when they start, as at 848caafb: "proves no send again while a later compile check from the same proof is still running".
44. Only the first wait waits once: the same test.
45. The last wait waits once and ends as soon as the proof is void, as at 848caafb: "holds the next send for a later compile check when an earlier one cannot be read after the enforcement check".
46. The last wait's wait on the withdrawal of the file tools does not end when the session closes: "lets a send held on the tool withdrawal after the enforcement check go when the session closes".
47. The same before the send's new proof: "lets a send held on the tool withdrawal before its new proof go when the session closes".

"allows two Windows shell calls at the longest recorded duration" also failed under 44 in one run and under 47 in another. It never sends, so neither mutation reaches it; it puts 23.4 s of the 32 s proof budget on a fake clock on top of real time, and alone it passed five times on the fix and three times under 44.

Nothing tests the send's deadline itself: reaching it needs a check that outlasts the 15 s sandbox timeout. A check's own reads stop at its deadline, the same timeout from its start.
