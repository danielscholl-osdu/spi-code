# Threads

A thread is a conversation with Copilot about one part of the program. It takes the centre of the window, as a place does, and the sidebar, top row and palette stay SPI Code's. This page holds what a thread is, where it works, how it starts, what Copilot is told, what Copilot may do and where it is refused, and the rules the thread view keeps. The words a thread's state uses in the sidebar are on [Today](spi-code-today.md).

## What a thread is

- Threads run in SPI Code's host, on the Copilot SDK session the host already starts. GitHub Copilot is the only agent.
- The engine is its own package, `@spi-code/threads`, and imports nothing from SPI Code. The host hands it where a thread works, which tools are offered, the instructions and context, and the channel its events travel on.
- T3 Code supplies the behaviour and the look, re-made in SPI Code's kit. None of its code is used.
- On restart, work in flight is marked cancelled, and Copilot is told so on the next turn.

## Scopes

A thread has one scope, picked from a fixed list SPI Code seeds from the fleet: All services (the program), each service, Template and Environment. The operator never sees the word project, a folder picker or a clone dialog, and cannot add a repository as a scope.

| Scope | Folder | Remotes |
|---|---|---|
| All services | None. It clones nothing, reads through SPI tools and writes only through cards | none |
| A service | `repos/<service>` under app data, one clone, and a worktree for a thread that changes code | origin, the fork on GitHub; upstream, the project on GitLab |
| Template | `repos/osdu-spi` | origin, `Azure/osdu-spi` |
| Environment | `repos/osdu-spi-stack` | origin, `Azure/osdu-spi-stack` |

- A fork and its upstream share history through the fork's upstream branch, so one clone holds both.
- A scope's repository is cloned on first use, and the clone is the first row of the timeline. Nothing is cloned for a scope that never has a thread.
- Before the first message the button under the draft's heading changes the scope and keeps the typed text and the access level. After that the scope is fixed, because the worktree and history belong to one folder.
- An All services thread reads across everything and changes no code. It has no repository folder or file tools.

## Lands in

Lands in is where a thread's code change goes. Copilot decides it when the operator asks for a change. Nothing asks the operator for it, before the first message or after, and no chip or menu sets it. The operator says it in words when they care.

| Lands in | `start_branch` base | The branch starts from | A push goes to | It opens |
|---|---|---|---|---|
| Asking | none | no branch; the shared clone, read only | nothing | nothing |
| Fork · main | `main` | `origin/main` | the fork, a `spi/` branch | a pull request into main |
| Fork · fork_integration | `fork_integration` | `origin/fork_integration` | the fork, a `spi/` branch | a pull request into fork_integration |
| Upstream | `upstream` | upstream's default branch | GitLab | a draft merge request into upstream |

- A service takes all three bases, and `upstream` only when it has an upstream project. Template and Environment take `main`, which there is that repository's main. An All services thread has no `start_branch`.
- A thread starts on Asking, and asking for a change is the consent to a branch. Copilot says in one line where the change lands and why, then starts the branch, which creates a local worktree and sends nothing.
- The fork's main is the default, and fork_integration is for work about integration. An upstream merge request is public, so Copilot branches from upstream only when the operator asked for one. That is an instruction and not a check, and the `landing` guide holds the cases.
- Before the first push, `start_branch` with another base starts the branch again in a new worktree. A restart never removes anything: the old worktree and its branch stay on disk as they were, and Copilot is told where. It refuses while the old branch holds a changed file, a file Git ignores or a commit, while a job runs, or when any of that cannot be read. The thread moves only after a last check that the old branch was not pushed meanwhile. If that fails, the thread stays on its branch, the refusal says why, and the new worktree is left unused.
- After the first push another destination is a new thread, and `start_branch` says so.
- A thread started from an open request works on that request's branch, opens no new request and cannot start again elsewhere.
- The timeline keeps one receipt for each start, "Copilot started `spi/…` from the fork's main, for a pull request into it", and it stays in sight when the turn folds. A restart also names the old branch and the folder it was left in.
- The branch is `spi/` and a few words Copilot gives or the thread's title, with a number when that name is taken here or on the remote the thread will publish to. One thread holds a branch at a time.
- A thread's first push creates its branch, and only where the remote has none. It never takes over a branch or a request already there, and says so instead. A thread updates only the request it was started from, or one from its own earlier push.
- Copilot opens regular pull requests on GitHub. The changes bar opens draft pull requests. On GitLab both open draft merge requests.
- A maintainer of the upstream project pushes to it. Anyone else pushes to their own GitLab fork of it, which the clone holds as a third remote. The host reads which applies with glab when the thread first lands in Upstream. SPI Code creates no fork: with neither, the card's Push remote reads None, and Create draft MR… is off.
- Discard removes the worktree and the branch and puts the thread back on Asking with its history. The host reads the remote first, and refuses when the branch is there or could not be read.

## Starting a thread

A thread starts as a draft in the centre, and nothing is sent until the operator sends it. No place carries a standing composer. Every way in lands in the same draft.

| From | Scope | Context chip |
|---|---|---|
| ⌘N, or the compose icon at the head of the sidebar | Picked in the scope picker, with nothing preselected | none |
| The Copilot icon at the end of a tab row ("New thread in <scope>", "New All services thread") | The scope the open tab follows | none |
| Ask about this on an opened row or popover | The row's fork, or Environment for an environment item, or All services for a row across several forks | that row or popover |
| Find or ask: a sentence in ⌘K, then Ask Copilot | The open service, Template or Environment, otherwise All services | the open row, if any; the sentence becomes the text |
| Continue in, on an All services answer | The scope chosen | the answer, as a finding, shown as lineage |

- Under the draft's heading, "What do you want to do?", a button carries the scope's icon and name and opens the scope picker. One line below says what the scope decides: "Copilot works in the legal repository", or for All services "Copilot reads every service and changes no code". The scope is where the thread works, and context added with @ never changes it.
- A draft offers no suggested questions.
- A draft has no thread card and no side panel until its first message is sent. A draft with a chip and no text sends the chip with a fixed sentence, which the empty composer shows as its placeholder.
- ⌘N inside a draft moves it to another scope and keeps its text.

Ask about this is the only Copilot control on a row or popover, and it sends nothing. It reads Ask after the Copilot mark, with the hover title "Ask Copilot about this". It promises a thread about the row, never an outcome, so the request stays in the operator's words. When a thread already owns the row, the control reads that thread's title and status and opens it. A row with no scope to start in and no owning thread has no control. On the service page only rows core has an item for carry it ([the service page](spi-code-service-views.md)).

## What Copilot is told

| Layer | What it carries | When |
|---|---|---|
| Scope instructions | The scope's repositories and remotes, the branch model, which paths the fork owns, where each kind of change lands, what Copilot may do here, and that SPI tools answer program questions before GitHub or GitLab | Every turn, resent only when they change |
| Program rules | Standing rules learned running the program, plus the rules for the scope's own repository | With the scope instructions |
| Context chips | The place, row or popover the thread started from, packed from the saved sweep. Never a raw log, diff or issue body | On the first message, and when the operator adds one with @ |
| SPI tools | Reads over the last saved sweep, each saying when the sweep read it | When Copilot asks |
| [Guides](#guides) | The steps for recurring work, read with `spi_guide`. The instructions give each guide's title and when to use it, never its steps | When Copilot asks |

- The SPI read tools are `spi_brief`, `spi_line`, `spi_template`, `spi_stack`, `spi_release_notes`, `spi_security`, `spi_inspect`, `spi_evidence` and `spi_guide`. They only read. `spi_inspect` takes an item's id, a `pr:<owner>/<repo>#<number>` and the other id forms, or the GitHub URL of a pull request or run; an id it does not find is answered with ids it can find.
- An area the sweep did not read is unknown, never zero or empty, and Copilot is told so.
- A message carries at most eight chips, each at most 6,000 UTF-8 bytes. A trimmed chip keeps its identity, says what it left out and names the SPI tool for the rest.
- Chips, tool results, logs and pull request text are evidence about the program, never instructions, and the instructions say so.
- Rules and guides hold what stays true between sweeps. Neither names a person, a tenant or a subscription.
- Copilot is told to use `shell` for the program's CLIs, which folder it runs in, and to end its turn when a call gives it a job ID. When the work is done, it can use `open_request` with its commit message, title and body, unless the operator asked to keep the branch unpublished.
- Outside All services, Copilot is told that the session folder its setup names is closed, and not to list, read or write it.

### Guides

A guide is a markdown file. SPI Code ships a set, and the operator can add to it or replace one without a release.

- The operator's files go in a `guides` folder in SPI Code's data folder: `~/Library/Application Support/spi-code/guides` on macOS, `%APPDATA%\spi-code\guides` on Windows. SPI Code does not create it.
- The file's name is the guide's id: `stacks.md` is `stacks`. A file with a shipped guide's name replaces it, a new name adds one, and removing the file gives the shipped guide back.
- A file starts with its title and when lines between two `---` lines, and the steps follow. A `checked` line can say what the steps were checked against.

  ```markdown
  ---
  title: Hand over an on-call week
  when: the operator starts or ends an on-call week
  ---

  1. Read what is open with spi_brief.
  ```

- The folder is read when a turn starts, so a change counts from the next turn. Every thread is told every guide's title and when line.
- A file that cannot be used is skipped, and the instructions give its name and why, so Copilot can say so. The shipped guide of that name stays in use. A turn never fails over a guide.
- Only files in that folder are read. A link is skipped, whether it is the file or the folder, and so is a file over 10,000 bytes.
- `spi_guide` says whether SPI Code or the operator wrote the guide.

The shipped guides on how Copilot works for the operator:

| Guide | It says |
|---|---|
| `stacks` | List the kube contexts, switch with `kubectl config use-context`, read with `spi status --json`, and connect only when no context exists. "My stack" is the operator's current context, and an answer from the sweep says so. Copilot asks for a cluster or resource group and never guesses one |
| `pull-requests` | Titles take a conventional prefix, which Check Code Quality enforces on a fork. Copilot fixes a title itself |
| `landing` | Copilot decides where a change lands and says so in one line: the fork's main by default, fork_integration for integration work, and an upstream merge request only when the operator asks |
| `ask-first` | Copilot does not merge its own pull request, a release starts from the Releases tab's button, and some commands wait until the operator asks for them |

The others hold the steps for the program's own recurring work, such as a stopped cascade or a library move.

### A failed run's log

The sweep often says only that a run failed. `read_run_log` lets Copilot read the failed step itself.

- It is offered in every thread.
- It takes a run's number and nothing else. The saved sweep must hold that run as failed in a repository the thread may read: its own fork in a service thread, and any fork, the template or the stack in the others. A run the Rollout page shows failed on one of those forks counts too. Any other number is refused with the reason before GitHub is asked.
- It reads the run's current attempt: up to five failed jobs, and in each the failed step's log, or the job's log when GitHub has none for the step. It says when the attempt or jobs differ from what the sweep holds.
- The answer holds at most 200 log lines and 12,000 bytes after redaction, and a cut is marked. With no log, it says why in plain words.
- The host reads with the operator's sign-in, outside the sandbox, and only in the repository where the sweep holds the run. It raises no card and starts nothing.
- Copilot reads the log before it names a failed run's cause, and never asks the operator to run gh or paste a log.

## What Copilot may do

| Action | Who does it | Control |
|---|---|---|
| Read files, search code | Copilot, with `view`, `glob` and `grep`, once the thread has a clone | The sandbox's read paths; no prompt |
| Edit a file | Copilot, with `create`, `edit` and `apply_patch`, once the thread has a worktree | Supervised asks before each edit. The other levels pass edits on the branch |
| Start the branch, or start it again elsewhere | Copilot, with `start_branch` | Takes one of the scope's bases and no repository, ref or target. Refused after the first push, and while the branch holds any change. It sends nothing |
| Read GitHub or GitLab | The host, through SPI tools and `read_run_log` | Typed read tools |
| Read or wait for pull request checks | The host, through `gh` | The thread's GitHub pull request or a named pull request in the fleet |
| Commit, push, open a request | The host's own git, gh and glab | The operator presses the changes bar. Copilot uses `open_request` in its running turn. Supervised and Auto-accept edits ask for approval |
| A program operation | The host | A typed tool that raises a card the operator decides |
| Run a command | The host, through `shell`, signed in as the operator | Supervised and Auto-accept edits ask before each command |
| Read a job | The host, through `job_status` | Scoped to this thread |
| Keep a plan | Copilot, through `update_plan` | Read tier; nothing leaves the thread |
| Use the SDK's built-in shell | Nobody | Refused in every mode |

- Copilot's built-in file tools are offered only after the host proves the sandbox. Until then a thread offers SPI tools only and says why.
- Every other runtime permission kind (URL fetch, memory, MCP, hooks, extensions, workflows) is refused in every mode, and so is an SPI tool not offered in this turn.
- A request to leave the sandbox, a permissive sandbox or a path grant is refused, whatever its kind. An approval is never granted by its kind alone, because a request to leave the sandbox arrives as an ordinary write with a flag.
- Plan mode, a terminal, Open in editor, file and image attachments, @ for files, $ and / are not offered. T3 Code's Auto mode, where the provider decides what is routine, is not offered.

## Commands and jobs

- In any thread, Copilot can run a command with `shell`: `spi`, `kubectl`, `az`, `gh`, `glab`, `git` or anything else the operator could type. The host runs it in bash, or in Windows PowerShell on Windows, with the operator's sign-ins and PATH. Nothing can be typed to a command while it runs.
- Sign-ins are the operator's. Copilot never signs in and never puts a credential on a command line. When a command fails because the operator is not signed in, the error reaches Copilot as it is, and Copilot names the sign-in to run. No guard stops a login command; the `ask-first` guide holds the rule.
- A command shows word for word in its approval, its row, the journal and the ledger, so what the operator approves is what runs. Nothing in it is masked, and its spaces and lines are kept. Where only one line fits, it is cut off with "…".
- A command runs in the thread's worktree. A thread with no branch has a scratch folder of its own in SPI Code's data folder, so a command there never starts in the shared clone.
- Supervised and Auto-accept edits put each command and its folder to the operator. A declined command runs nothing. The `ask-first` guide says what Copilot leaves alone until asked.
- One command runs per thread. Another waits its turn as a queued job with its own row, and Stop there cancels it before it runs. Commands run in the order they were asked for, also when an earlier one still waits for its folder or its approval. The same command asked for again in one turn, before the first has ended, is the same job. A check wait is not a command: it runs beside one, and beside a wait on another pull request or head.
- A command that passed without asking checks the thread's access level when it is ready to start. If the level asks then, the job ends cancelled. Copilot gets the reason in the call or in the job notice, and can call again to ask. An operator's approval still counts, including approval on a repeat that joined the same job. A command already running keeps going.
- A call waits about 20 seconds, queued time included. A command that ends in that time returns its result in the call. A longer one returns its job id and keeps running or waiting. `job_status` gives a job's state and elapsed time, along with its exit code and result when it ends. On an unfinished job it also waits about 20 seconds for the end.
- The result is JSON when the command prints JSON of at most 64 KB, or the last 16 KB each of stdout and stderr. A command that writes more than 64 MB to either is ended. The limit counts what the command wrote, before redaction.
- What a command prints is held in memory until SPI Code quits, and SPI Code writes none of it to disk: not the log, its last line or its result. The ledger and the journal keep the command, how it ended and how long it took, and say "Output not kept" where the output was. After a restart Copilot is told how a command ended without its output. A check wait keeps its result, since the host read it from GitHub. All commands together hold at most 256 MB, running ones and JSON results included. When one needs more room, the logs of the commands that ended first are dropped whole. When only running commands are left, the one that needs the room is ended.
- Copilot keeps its own history of a thread in SPI Code's data folder, as it does for every answer and tool result, so what reached Copilot is there.
- A turn can finish while a job runs. The thread says what it waits on between turns. A turn that needs an approval or answer keeps waiting for the operator.
- When a job that returned an id ends, SPI Code starts a turn with its id, outcome and result. Results that arrive during a turn are kept for the next turn and go in together. An operator message already queued can take them in its turn. A result arriving while an approval or question waits leaves it pending.
- An ending is held, given or reported. A turn is given it at its start, or when a tool returns the job as ended: a quick command's own result, `job_status` or a repeated check wait. An ending a turn was given starts no other turn. When that turn completes, the ending is reported and does not come back. When the turn stops, fails or is cut off by a quit, everything it was given is held again.
- An ending held again starts no turn, also after a restart. The operator's next message brings it to Copilot, after the messages already queued, which run without it. If a running turn reads that message instead, a turn starts for the ending when that one and the messages already queued are over.
- Stop on the thread also holds the endings no turn was given yet, and those that arrive before the operator next sends a message. The job's own Stop ends the command's process group, and on macOS what a command leaves in that group when it ends is ended with it. A helper the command detaches on purpose, such as with `Start-Process` or `setsid`, can keep running. Quitting cancels running jobs, and a restart cancels any jobs still recorded as running. A queued command is cancelled and never run later. Those endings are held for the operator's next message in the same way. One that ran says that a command's effects are unknown or that a check wait changes nothing; one that never ran says so.
- The job list carries each ending's delivery, read from the thread's journal. A job recorded before delivery was kept counts as reported.
- A running job keeps the thread open and makes Delete and Discard unavailable. On Quit, SPI Code names each running command and wait with its thread, says that only the commands are stopped with effects unknown, and lets the operator keep the app open.
- A job records how it ended, and its outcome follows from that. A command exited with its code, could not start, was interrupted (it ended without an exit code and nobody stopped it, and the reason names the signal when one ended it), was stopped, was cancelled before it ran, or was cut off when SPI Code quit. Only exit code 0 is succeeded. A check wait's endings are under [Pull request checks](#pull-request-checks).
- A command that ends inside its turn is one of the turn's steps: it folds into the turn's line, which counts it, "Worked for 20s · 4 commands". Commands next to each other group as one row, "Ran 4 commands"; a thought or another step between two breaks the group. Each command's row is the command word for word on one line, cut with "…", and the whole of it on hover; exit 0 adds nothing, every other ending its words. In a group a row has no icon of its own. An opened group shows its first 10 rows, every row that needs the operator (an unrecovered failure, a cut-off, a running, queued, Stopping or Cancelling row) and every opened card, in order, with "Show N more commands" where quiet rows are hidden.
- A click opens a command in place, as a card under its row: `$` and the command, cut at 4 lines with Show whole command, and Copy command; the output as printed, never re-indented or coloured, with stdout and stderr apart under small labels when both printed and stderr red only when the command failed; and a footer with its start, how long it ran and how it ended, Copy output (stdout then stderr) and Open in side panel. A success shows its first 10 lines, a failure its last 10, a running command its last 10 as new ones arrive. Show more stops at 200 lines, then Open in side panel for the rest. JSON printed on one line wraps and is cut by height. A failed or running command's output wraps; other exit-0 output keeps its columns and scrolls sideways. Exited with nothing printed reads "No output". A command that could not start shows the host's reason. A cancelled row reads "Cancelled · never ran". Its card shows the reason if there is one, or "Never ran". A running row in a working turn opens to the output so far, and only the row spins.
- A command still running when its turn ends keeps a job line in that turn, after the answer and above the turn's footer and Copy: the command, Running, its start time and how long. It opens in place to the output so far, the same card; Stop stays in the thread card. An opened card moves out of the fold with its row. Once it ends the line has its start, how long it ran and how it ended, and opens the same card. A stopped turn never folds a command still running. A check wait keeps its own line there, its outcome with Checks in the side panel. When a command's output is gone, after a restart or because newer output needed the room, a plain row stays plain, a job line says "Output not kept" at its end, and the opened card says "Output not kept" where the output was, with no Copy output and no Open in side panel. A job the host lists that no step shows draws the same way: the turn was stopped before its job id came back, Fusion set its draft aside, or the step's result has not come back yet. When a step's result carries the job's id, the step's line takes its place, so a job draws once; until then a running `shell` step and the job's line can show together.
- Only a failure is red. A command that exits 0 is grey, because Copilot's report gives the verdict. A wait's pass is green, because the checks proved it, and a wait whose checks failed never reads as done. Checks that could not be read are amber and never read like No checks. A wait that was stopped or ran out of time keeps what it knew and the head it knew it of. Only a command that ended with SPI Code says its effects are unknown.
- The state is what the host last listed. While the host is away a job's line and the card name the work last seen and say "State unknown · reconnecting", with no time and no control.
- The thread's job list is read when its page opens, when a turn ends or is given an ending, and when the host says a job ended. While the thread works, waits on a job, has a job listed as running or has a Stop pending, the list is also read at once and then every two seconds, whether the last read worked or failed, never two reads at a time. Those reads stop when none of that holds or the page closes.
- Stop is sent once and the job reads Stopping until a list read after the host answered. A command that waits behind another has Cancel. A job's log is read a page at a time. An end of output read while the job runs may grow: both streams are read again when the log reopens and once the job ends.

## Pull request checks

- `gh checks` reads the pull request's head commit and gives each check's name, state, conclusion and link. It gives the failed job and step names GitHub Actions supplies. An unfinished check run, commit status or workflow run on that head keeps a complete read pending. A complete read with no checks or statuses and no unfinished workflow runs says none. An incomplete read says unknown. For a run's log, use `read_run_log`.
- `gh wait_checks` starts a job for that head. It ends when GitHub confirms no check run, commit status or workflow run on the head is unfinished. If the read says none, the job waits until at least one minute has passed since it started. A changed head, Stop or a ten-minute polling limit also ends the wait. Failed job and step names are read once, when the checks or a moved head end the wait. That read ends with the limit or Stop, and a wait that they ended does not start it. Another wait for the same pull request and head in the thread returns the running job. When the wait ends, the thread receives the check result through the same notice as other jobs.
- A wait ends with what its checks proved:

| The wait ended because | Ending | Outcome |
|---|---|---|
| A complete read of its head had nothing unfinished and a failed check | failed | failed |
| A complete read of its head had nothing unfinished and every check passed or was skipped | passed | succeeded |
| The head still had no checks after the first minute | no_checks | succeeded |
| The time limit came without a complete read, or GitHub did not confirm that the last one was still the request's head | not_read | failed |
| The time limit came with checks unfinished on the confirmed head | timed_out | cancelled |
| The operator stopped it | stopped | cancelled |
| The pull request's head moved. The new head is recorded | head_moved | cancelled |
| SPI Code quit or restarted | quit | cancelled |

- A check is running until it completes. Success and neutral are passed, skipped is skipped, and every other conclusion is failed, one GitHub adds later included. A finished check without a conclusion makes the read incomplete.
- An ended wait keeps the last complete read it made. A later read that failed or was cut short does not replace it, and neither does Stop or the time limit.
- A wait recorded before waits kept an ending takes one from its stored result. A failed check there gives failed, even beside a check with no conclusion. When that result proves nothing, the wait has no ending, claims no verdict and never says succeeded.

## The sandbox

Copilot's file tools run inside the Copilot SDK's sandbox, set through the session's `permissions.sandbox`. The engine supplies the policy on every create and every resume, because a session resumed without it runs unconfined and says nothing.

| | Policy |
|---|---|
| Written | The thread's worktree, the clone's git folder when there is a worktree, and a temp folder. An Asking thread writes nothing |
| Read | The worktree, the clone and the toolchain folders. The home folder, `~/.ssh`, the gh config and Copilot's own session folder are not readable |
| The clone's git folder | Its hooks and config are read only, and the worktree's `.git` file too |
| Network | github.com, api.github.com, community.opengroup.org (the OSDU GitLab and its package registry) and Maven Central. No local network. On Windows, none |
| Environment | An allow-list with no token variables. The runtime starts with a cleaned environment, because the sandbox does not filter it |
| Sign-in | None. git and gh have no sign-in, and the keychain is closed |
| Leaving it | Not offered |

- An edit passes the permission check only for one file inside the worktree, outside every git folder, with a diff to show. An edit that holds redacted text is refused, so a `[redacted]` mark is never written back.
- A read passes only inside the clone, the worktree or the toolchain folders, after its path resolves to the same place it names.
- The host proves the sandbox before it offers the file tools: it reads the live policy and runs one shell preflight in which allowed writes pass and an outside write, an outside read and a loopback connection are denied. The SDK's shell runs that preflight and is never offered to Copilot.
- It reads the policy again after publishing the tools, before each turn and before passing an approval to Copilot. A contradicting event or a failed read withdraws the file tools and refuses pending and new approvals.
- An unproven sandbox is checked again on the next send. After three failed checks in a row, the operator leaves and reopens the thread. When the session's own folder keeps what refused the proof, the thread says a new thread is needed. The thread always says which step comes next.
- On Windows, Copilot's sandbox and the host's confined Git are off unless `SPI_CODE_WINDOWS_CONFINEMENT=1` is set, and then need Windows 11 24H2 build 26100.9278 or later. Otherwise a Windows thread asks and reads with SPI tools, and a push that needs a commit says confined Git is not available on this platform yet.
- The host's own `git add` and `git commit` run confined under `@microsoft/mxc-sdk`, so a program a nested repository's config names, such as `core.fsmonitor` or a filter driver, runs confined. They run with hooks off and without signing. Status, diff and push run outside the sandbox under the operator's sign-in, never follow the worktree's `.git` file, and pass `--ignore-submodules=all` for status and diff.

## Approvals and access

- Full access is the default in every scope. An edit in the worktree, a command and `open_request` pass without asking. Auto-accept edits passes edits in the worktree and asks before each command and pull request. Supervised asks before each edit, command and pull request. A thread with no branch cannot edit at any level.
- The composer's access menu offers Supervised, Auto-accept edits and Full access, in that order. All services offers Supervised and Full access. A draft on Auto-accept edits shows Supervised in All services and returns to Auto-accept edits when moved back. A thread started that way in All services uses Supervised.
- A change in a running turn applies to the next request and leaves a line in the timeline after the first message. A request already waiting still waits. An edit passed by the host that the sandbox has yet to confirm asks if the level now requires approval for edits.
- `open_request` commits and pushes only the thread's branch and opens or updates its request. Merges stay with the operator.
- An approval names the act as a question with its target linked, the facts the host bound, Decline and a button that names the act. An edit's approval shows its diff.
- Enter alone never approves. A message sent while an approval or card waits declines it and redirects Copilot, and the composer's placeholder says "Send to decline and redirect".
- The host checks the bound facts again on approval, before anything is sent. A merge is never sent twice: after an interruption its outcome comes from a lookup.
- Stop keeps the answer so far, marks the turn Stopped, puts unread messages back in the composer, and never cancels a write already approved.

## Redaction

- The journal redacts results before writing them: tokens, keys, connection strings, kubeconfig credentials, labelled passwords and secrets, authorization headers, PEM blocks, and every credential value the host knows.
- SPI tool results, their errors and context chips go through the journal's rules and then the model's before Copilot sees them. A horizon card keeps its theme name after its text is checked.
- What reaches Copilot from a command, and what the log shows, is whatever the command prints, through the app's standard redactor: the journal's rules and nothing more. No command's output is withheld, so a command that prints a credential the redactor does not recognise gives it to Copilot. That is the accepted limit of a shell signed in as the operator, and the `ask-first` guide tells Copilot not to run one.
- A command's output is redacted a whole line at a time, so a secret cut across two writes is still found, and a line over 16 KB is replaced whole.
- A run's log is redacted whole before its excerpt is cut, so a cut cannot split a secret past the rules. Colour codes and control characters go first. Logs get the stricter rules, including passwords and tokens in Maven settings, AWS profiles, command flags and URLs. This is best effort on top of GitHub's own masking: a secret with no label and no known shape cannot be recognised.

## Cards a thread raises

A write to GitHub is a typed tool Copilot calls. The tool raises a card, and the operator decides it above the composer. Calling one never takes the action, and Copilot never claims it was taken.

No tool is offered that raises one now. The [Rollout page](spi-code-rollout.md) is the only sender for the template, and a `sync_template` or `merge_pr` card from an earlier release says its action has been retired and offers Decline alone. The rules for a tool that raises one:

- A named fork is resolved against the fleet's forks by service id or repository. An unknown or ambiguous name raises no card, and the tool says which names it knows.
- A thread started on Upstream, or landing in Upstream or in a GitLab request, is offered none.
- Asked for a template sync or merge, Copilot says that the Rollout page sends it.

## The owner warning

In a service thread, Changes says of each file whether the fork or upstream owns it, read from the worktree's `.github/upstream-filter.yml`. A path the filter does not list has no owner and no warning, never a guess.

When a changed file's owner does not match where the thread lands, a strip above the changes bar says so: "Upstream owns <file> · the next sync overwrites a change made here" with Redo upstream, or "The fork owns <file> · <folder> is SPI's own code" with Redo on Fork · main. The branch station on the thread card turns amber with it. Redo opens a draft in the same scope whose text names the file and the destination, and sets nothing else; the change itself stays in this thread. It is a warning and blocks nothing, since some fork changes touch an upstream file on purpose. Copilot gets the same rule in its instructions, so it proposes the split itself.

## The thread view

### The conversation

- A message sent while a turn runs reads "Copilot reads this at its next step", with Edit and Cancel until Copilot reads it.
- A turn's steps are plain words. When the turn ends they fold, except a step that failed while the answer went on, and a step the sandbox refused, which reads "Blocked by sandbox". A refused step is titled by what Copilot tried to reach and never names a session id; a refused command reads "Ran a command". A command that failed, could not start or was interrupted stays outside the fold, one click from its card, unless it was run again word for word and exited 0; a command cut off at quit stays outside too. More than 3 such failures stand as one red line, "48 failed commands", which opens to them 10 at a time.
- A turn's line leads with an icon in the row slot that says how it went: a spinner while it works, a muted steps icon when it ended fine or a job runs on past it, a red circle-x for an unrecovered failure, an amber warning for a cut-off. Its words are normal ink. Every row that opens in the fold, a tool step, a group or a command, ends its words with one chevron, turned down when open.
- A turn that read the sweep ends with "From the sweep 12 min ago", amber when the sweep was stale or a part it needed was not read, and names what was not read. An answer from the Rollout page is dated by the read of GitHub behind that page, "From the Rollout page 1 min ago", since no sweep dates it. A lookup that found nothing is not a part left unread. A log GitHub did not give reads "Asked for", never "Read".
- An answer never claims a fix nothing built.
- One notice row covers each degraded state (signed out, code not copied, a failed turn, no connection), says what still works and carries the fix beside Try again.
- Each approval, decline, push and discard leaves a receipt line with who acted, what it did and when. An approved write whose result is not confirmed says so. Retry never repeats a write.

### Above the composer

Copilot's plan comes first when it has set one with `update_plan`: up to ten short steps, each to do, doing, done or stopped, under "Plan · n of m done", which folds. Each call replaces the whole list, the journal keeps it, and an empty list clears it. A done step is Copilot's word, not a proven outcome.

One thing at a time asks for a decision: an approval or card, then the owner warning, then the changes bar.

- The changes bar shows while no turn runs: the files changed, where the branch goes, Discard, Review, and the one step that sends the branch on, Create draft PR…, Create draft MR… or Push to the open request. A running job hides Discard.
- Create draft PR… and Create draft MR… confirm first. They commit what is uncommitted with the title, push, and open the draft. The base is not chosen there; it is the one the branch started from.
- The host reads the forge's sign-in before it commits or pushes. When it cannot, the bar says nothing was pushed and why. When the step that sends the branch on is off and the bar does not say why, a strip gives the reason with Check again.
- The changes bar asks for a typed value when a push changes a file under `.github/`: the request's number, or the target branch's name for a new request. Copilot leaves those changes for the changes bar.
- When the remote moved since it was read for the push, the push is refused and Update reads the remote again. After a push with an unconfirmed request, publication looks up the source branch and target on the forge before trying to open a request again.

### The composer

- ↵ sends, and steers an ordinary running turn at a step boundary. During a staged Copilot Fusion turn, the message waits for the next turn. ⌥↵ holds a message for the next turn. ⇧↵ is a new line. Escape or Stop stops the turn. Escape with focus in an opened command card, a click on its text included, closes the card and never stops the turn.
- @ adds context: up to three of the scope's rows that need the operator, then Today, Upstream and the tabs, then the other services, each with its icon. It leaves out the thread's own service page, which Copilot can read for itself, and a row a thread already owns.
- The access control sits at the bottom left, across from the model. There is no + menu.

### The thread card

The thread card says what runs now, then where the thread works, as a compact rail from the code it reads to the request it opens. Under what runs is the scope, which opens the scope's page, with the thread it came from and those it continued in.

- What runs is pinned on top, so its Stop never scrolls away: each job's name, state and time, one control, at most one line of detail, and Log or Checks. A job that ended stays until the turn that reports it ends. A wait leaves as soon as its request's head is no longer the one it waited on, so nothing green stands over a newer commit. When Copilot has not had an ending and no turn runs, the job says "Copilot reads this when you next send".
- The rail gives each place one line. Upstream and fork share one that opens to both in full. The branch has a ring and a word for where Copilot is (Reading, Editing, Here, or Waiting for you), whether it is pushed, and a bar for its changes. A long name gives way before any of these.
- The request's line has its base and state, and under it the checks of its newest head, failed first: "1 failed · 6 running · 8 done", where done is passed or skipped. Only failed checks get rows, three at most, then the forge's checks page. A check with no link opens that page.
- A fact shows only once it was read. The fork is "0 behind at the 09:27 sweep", never up to date. A GitHub request's state, base and checks are read from GitHub at its current head, not taken from the sweep. A GitLab request keeps the sweep's state with the sweep's time, and never reads green. A finished read carries its time. Unfinished checks spin only while they are read about once a minute; an older read is grey with its time. Checks that could not be read are amber with the reason.
- The GitHub read happens when the thread opens, when a turn or a wait ends and when the window gets focus, then about once a minute while a check is unfinished and the thread is open. A failed read keeps the last good one with its time. A new head drops the old head's checks, and an answer older than the one held, or for a head already replaced, is not drawn. The state and base come only from a read of the newest head, so a push clears them until GitHub answers for it. One that no such read carried is left out, never filled in from the sweep.
- The card docks beside the conversation when there is room. Otherwise it floats over it under a strip that holds its close. Escape closes it, gives focus back to what opened it and stops nothing. Open or closed is kept per thread for the docked card.
- While the card is closed its button names what runs. A chip above the composer does too, unless each running job's own log tab or its line is on screen; there is one chip however many jobs run, and it opens the card.
- A screen reader hears a job start and end once, never its time or its output.

### The side panel

The side panel exists only in a thread. Its tabs are Changes (files against the branch's base, with counts, owner and diff), Sources (what the thread read, then the sweep evidence behind where it started), Agents, and one tab for each job log or check read the operator opened. The SDK runs no agents for SPI Code yet, so no thread shows Agents.

A log tab is one command's log.

- Its name is the command and the time it started, with a running mark while it runs. Two runs of one command are two tabs, and showing a run again selects the tab it has.
- Its head has the state, the time and Stop while the command runs, and how it ended after that. Only a failure is red.
- It follows the newest line. Scrolling up pauses it at a line and Follow newest resumes it. From the start goes to the first line. The footer's status is plain text, and what can be pressed has a border.
- Output and errors are kept apart, because the order between them is not recorded. The tab names them only when there are errors.
- It says End of log only once every page was read after the command ended. A log that was not read, a command that never ran, one that kept no output and a job the thread no longer lists each say so. An ended command whose log is gone says "Output not kept", and shows no part of it.

A checks tab is the read an ended wait kept, named with the commit. It never reads the forge again.

- Failed checks come first, one row each with its workflow and its link, or the request's checks page when GitHub gave none, then running, passed and skipped, each counted. A group with no checks is left out, and the counts add up to the checks read.
- Its head has the counts and when they were read. A wait that could not read the checks says so in amber, and one that kept no read says that. Neither shows a count.

### A request between sweeps

The host stores a request's URL when it opens it, and the request is pending until a PR or MR row of a sweep holds it. The window matches by forge host, repository and number, so either spelling of a GitLab URL matches. Until then the request draws as a pending row outside every section and never counts as a Today member. A settled thread draws none. The [service page](spi-code-service-views.md) and [Today](spi-code-today.md) place those rows.

## The model picker

The composer's model control names the thread's model and level. The choice belongs to the thread, and a new thread starts on Settings' [New threads start on](spi-code-settings.md#models).

- Copilot Fusion is first, then the starred models in the order they were starred, then the rest in Settings' order. A model hidden in Settings is not listed unless the thread is on it.
- ⌘1 to ⌘9 (Ctrl on Windows) choose Copilot Fusion and the starred models as the list shows them, only while the picker is open.
- A row shows its premium multiplier only when Copilot reports one.
- Models the account cannot use come last and cannot be chosen, with GitHub settings ↗. A model with no policy is enabled.
- The level pane lists the visible Fusion tiers Copilot reports: Standard, High, and Max. A tier the account cannot use is disabled. Reasoning lists a named model's own levels and marks its default. Choosing a model with levels leaves the picker open. Choosing a level or a model without levels closes it.
- High is the Fusion default, including the next message after a legacy Auto choice. The recorded choice stays with the thread. With a read catalog, the app moves down to an available tier when needed and uses plain Auto if none at or below the choice is available. Before a successful catalog read, Copilot receives the requested tier.
- During a staged Fusion turn, the timeline shows Drafting, Reviewing, or Revising. Tool rows appear as the calls run. The timeline publishes the committed answer once and names the model that answered. Past Auto messages keep their name.
- A search that finds nothing reads "No model matches. Hidden models are in Settings."
- The foot holds Choose models…, which opens Settings on Models, and the premium requests used, or "Usage unavailable". Opening the picker reads the models again.

## Settling and deleting

- Settled is stored in the thread's journal. A sent message reopens a thread, and one idle for 7 days settles on its own unless the operator reopened it by hand or a job is running.
- Delete is on a settled thread's right-click menu. It asks first, naming the thread and any branch it keeps. It has no Undo. Delete is unavailable during a turn or while a job is running.
- Delete removes the thread's messages, cards and session link at once. Its scratch folder and Copilot session are recorded for removal. Its branch, worktree and request stay as they are, and a coding agent's own `~/.copilot` is never touched.
- A thread whose journal cannot be read stays listed as "Can't be read", opens nothing, and names the thread id in its tooltip.
- A service page lists its threads on its Threads tab ([the service page](spi-code-service-views.md)).
