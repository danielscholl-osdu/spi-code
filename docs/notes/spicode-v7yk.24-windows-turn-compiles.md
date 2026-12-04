# The compiles a confined Windows session writes after its proof (spicode-v7yk.24)

Observed on Windows 11 build 26300.10167 with `@microsoft/copilot-sdk` 2.0.2, its `copilot-sdk-win32-x64` 2.0.2 runtime and `@microsoft/mxc-sdk` 1.1.0. All of it applies only with `SPI_CODE_WINDOWS_CONFINEMENT=1`; with the switch unset nothing here runs and macOS is unchanged.

## Which compile each Copilot tool runs under

The runtime writes a compile into `<session>\policies\<hash>.json` the first time it needs a distinct policy, and never rewrites one: a later assistant turn under the same policy reused the file with its time unchanged. One fresh confined session per tool, on a worktree thread, gave:

| Tool | Compile it adds | Written |
|---|---|---|
| (none, a turn that calls no tool) | the turn compile | 5 to 15 ms before `assistant.turn_start` |
| `view` | none of its own | |
| `create`, `edit`, `apply_patch` | none of its own | |
| `glob`, `grep` (the runtime's `rg`) | the search compile | about 20 ms after the tool starts |

- The probe's compile, from the preflight: the session's grants plus `events.jsonl` read-only and the `files` folder read-write, `captureDenials` in `block` mode, and both named deviations.
- The turn compile: the probe's grants exactly, `ui.allowWindows`, no `captureDenials` and no `processContainer`.
- The search compile: the probe's grants without `events.jsonl` and `files`, the `C:\` enumerate grant and `ui.allowWindows`, no `captureDenials`.

`view`, `create`, `edit` and `apply_patch` run in the runtime's own process and add nothing to the folder; the only compile written during their turns is the turn compile. That they are checked against it is inferred from that, not traced. GPT models used `apply_patch` when asked to create or edit; `claude-sonnet-5.5` used `create` and `edit`. Logs: `%TEMP%\v7yk24\census-run1.log` (every tool, the auto model), `census-run4.log` (`create` and `edit`), and `census-run3.log` (`view`).

With the switch unset the runtime still compiles the policy SPI passes at session creation on each turn (one compile after the first turn, `%TEMP%\v7yk24\live-run2-off.log`); nothing reads it, and the thread stays `unsupported-platform`.

## The check

After the proof the host keeps the probe's compile and the name, size and change time of every `.json` in the folder. Each later check reads only a file that is new or whose size or time changed, and every such file must grant no more than the probe's compile:

- keys only from `version`, `network`, `filesystem`, `captureDenials`, `processContainer` and `ui`, and filesystem keys only from the three path lists and `clearPolicyOnExit`;
- the same `version`, `network` and `clearPolicyOnExit`;
- `captureDenials` absent or the probe's; `processContainer` and `ui` absent or exactly the named deviation;
- each write path one the probe may write, each read path one it may read or write, and every denial the probe has.

It runs when the session goes idle after a turn, and before a native approval passes, after the state read that approval waits for. A file that grants more, a key or version it does not know, or a file that cannot be read voids the proof as `sandbox-not-attested` with the next send's recovery: the file tools are withdrawn, pending approvals are refused, and the next send proves again. The search compile appears about 20 ms after `glob` or `rg` starts, and the tool asks its read approval after it starts. When the compile is on disk by the time that approval is checked, a wider one refuses it before the tool reads anything; otherwise the check at the turn's end voids the proof. Which comes first was not timed.

Reads take an abort signal at the proof's or the check's deadline, and no read starts after it. A file that cannot be read or parsed is read once more after up to 50 ms, then refuses; a second read the deadline cuts short counts as out of time.

## A live run on the Surface

On 2026-12-04 a worktree thread opened through the built host package confined in 7.8 s. A turn that ran `glob` and `grep` left three compiles and stayed confined; both read approvals passed. A compile like the turn's with `C:\Users` added read-write, written into the folder by the host, voided the proof when the next turn ended: `A compiled sandbox policy grants more than the proven one: it grants another write.`, recovery `next-send`. The send after that proved again in 6.5 s and `view` ran under the new proof. Log: `%TEMP%\v7yk24\live-run1.log`.

## Break and restore

Each caught by the tests named in `sandbox-windows.test.ts` (`%TEMP%\v7yk24\mutations.log` and `mutations-2.log`):

1. No check when the session goes idle (`thread-session.ts`): the three "voids the proof after a turn whose compile has …".
2. No check before an approval passes: "refuses a native approval while a turn's compile is wider than the proof's".
3. A wider compile needs a reopen instead of the next send: the three "voids the proof after a turn …" and the approval test.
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
