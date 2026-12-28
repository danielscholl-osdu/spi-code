# Threads: Copilot in SPI Code

The threads design, settled on 2026-11-19. The thread view was redrawn on 2026-12-23 in [the chat canvas](https://claude.ai/artifact/6X9KF7KhYKr8SbFLHEEBrC), which is its mock: the conversation, the composer, the bars above it, the thread card, the side panel and the sidebar's thread rows. `spi-code-threads.html` beside this page is the older mock, and stands for what the canvas does not draw. This page wins over both, and for threads over the today-and-places page, the service page, the service home, the window layout, the window design and the visual design: the thread view with its card and side panel, how a thread starts, scopes, Lands in, the owner warning, what Copilot is told, and what Copilot may do and where. It replaces the PRD's anchors and thread kinds, the composer on every place, and the rule that Copilot has no shell or file tools. Appendix A lists the PRD rows it changes.

The maintainer chose SPI Code's own engine on 2026-11-19, after two throwaway prototypes (spicode-2b7 embedded T3 Code's server; spicode-74h built the own engine) and four reviews, and answered the design's open decisions the same day (spicode-xia.1). The mock still lists those decisions as open; the rulings below are the answers. The mock's prototype results, sandbox checks and alternatives not chosen are the record of how the design was reached, and rule nothing.

## What a thread is

A thread is a conversation with Copilot that takes the centre, as a place does. The sidebar, top row and palette stay SPI Code's. Threads run in SPI Code's host on the Copilot SDK session the host already starts.

The engine is its own package, `@spi-code/threads`, which imports nothing from SPI Code. The host hands it four things: where a thread works, which tools are offered, the instructions and context, and the channel its events travel on. Another app can supply its own four and use the same engine and view.

T3 Code supplies the behaviour and the look, re-made in SPI Code's kit, and none of the code.

| T3 Code has | In SPI Code | |
|---|---|---|
| Event log, thread statuses, turns, stop, queued messages | The engine's journal and timeline. On restart, work in flight is marked cancelled and Copilot is told on the next turn (RN-06) | re-made |
| Timeline, grouped work log, composer, approval and question rows | The thread view, in SPI Code's tokens. An edit's approval shows the diff | re-made |
| Worktrees, setup progress, commit, push, create PR | The engine's worktrees and the host's own git, gh and glab, as one button on the changes bar | re-made |
| Projects and the add, clone and scratch project flows | Scopes from the fleet. Nothing creates one | replaced |
| Branch toolbar: environment mode and base branch | Lands in | replaced |
| Sidebar and command palette | SPI Code's own, listing the engine's threads; ⌘K gains thread results and ask | replaced |
| Context on a message: files, mentions | The packed place or row; @ completes places | replaced |
| Model and effort picker | Copilot's models only, no provider rail (CP-09) | narrowed |
| Access modes | Auto-accept edits on a branch; Supervised from the + menu | narrowed |
| Plan mode, terminal drawer, Open in editor, file and image attachments, @ for files, $ and / | After the threads epic | later |
| Other providers, remote machines, mobile, guest sharing, side chat, preview and device panels, Linear | Not carried | left out |

## Scopes

A thread has one scope, picked from a fixed list SPI Code seeds from the fleet it already reads: the program, the 13 services, the template and the environment. That is 16 scopes. The engine sees each as a project whose folder, when it has one, SPI Code owns under app data; Program has none. The operator never sees the word project, a folder picker or a clone dialog, and cannot add a repository as a scope.

| Scope | Folder the engine works in | Remotes |
|---|---|---|
| Program | None. It clones nothing, reads through SPI tools and writes only through the cards it raises | none |
| A service (one of 13) | `repos/<service>`, one clone; a worktree per thread that changes code | origin, the fork on GitHub (`Azure/osdu-spi-partition`); upstream, the project on GitLab (`osdu/platform/system/partition`) |
| Template | `repos/osdu-spi` | origin, `Azure/osdu-spi` |
| Environment | `repos/osdu-spi-stack` | origin, `Azure/osdu-spi-stack` |

- The scope comes from where the thread starts (Starting a thread has the table). ⌘N and the compose icon ask for it in the scope picker; the other ways in name it.
- Before the first message the draft's heading changes the scope, through the same picker, and keeps the typed text. After that it is fixed, because the worktree and history belong to one folder.
- A fork and its upstream share history through the fork's upstream branch, so one clone holds both.
- A scope's repositories are cloned on first use, and the clone is the first row of the timeline. Nothing is cloned for a scope the operator never opens a thread in.
- A program thread reads across everything and changes no code (ruling T3); it writes only through the cards the operator approves ([Cards a thread raises](#cards-a-thread-raises)). It has no folder, so Copilot has no file, write or shell tools in it; its timeline says so on each turn, where another scope's would report its sandbox.
- In the window the Program scope is called **All services**: its picker row, its draft's heading, its threads' header and the tab row's control read so.

## Lands in

Lands in replaces T3 Code's branch toolbar. Its options are the only destinations a change in that scope can have.

| Lands in | The thread's branch starts from | A push goes to | It opens |
|---|---|---|---|
| Asking | the shared clone, read only; no branch, no worktree | nothing is pushed | nothing |
| Fork · main | `origin/main` | the fork on GitHub, a `spi/` branch | a pull request into main |
| Fork · fork_integration | `origin/fork_integration` | the fork on GitHub, a `spi/` branch | a pull request into fork_integration |
| Upstream | upstream's default branch | GitLab, where the operator can push | a merge request into upstream |

- A service offers all four. Template and Environment offer Asking and their repository's main. Program offers Asking only.
- A thread starts on Asking unless where it starts names a branch. A thread started from an existing pull request or merge request works on that request's own branch and opens no new request.
- It is a chip in the composer. Before a branch exists it reads "Lands in Asking ▾" and offers the scope's choices. A Program thread's chip has no ▾. The draft carries the choice, and its first message starts in it. When that place cannot start, the thread opens on Asking with the message unsent in the composer and says why.
- An Asking thread moves into a worktree later through the same chip, with its history kept, so the operator need not decide before the question is answered.
- When the operator asks an Asking thread for a change, Copilot starts the branch itself, on Fork · main in a service and on main in Template and Environment. Asking for a change is the consent. No second question is put, and the turn goes on in the worktree.
- Once the branch exists the chip names its destination and is fixed. Its tooltip says the destination was set when the branch started, and that another destination is a new thread.
- The branch is `spi/` and a few words of the thread's title or the ones Copilot gives it, with a number when that name is taken.
- Discard removes the worktree and the branch, only while nothing was pushed from it, and puts the thread back on Asking with its history. Another branch can then start. The host reads the remote first, and refuses to discard when the branch is there or could not be read.
- One thread holds a branch at a time (CT-03).
- A request opens as a draft.
- A maintainer of the upstream project pushes a branch to it. Anyone else pushes to their own fork of it on GitLab, which the clone holds as a third remote, and the merge request goes from that fork into upstream. SPI Code reads which applies with glab when the thread first lands in Upstream and names the remote on the thread card. It creates no fork: when the operator has neither, the card's Push remote reads None in amber, with Open upstream ↗ and Check again, and Create draft MR… is disabled.

## The owner warning

Changes says of each file whether the fork or upstream owns it. When a changed file's owner does not match where the thread lands, an amber strip above the changes bar says so: "Upstream owns <file> · the next sync overwrites a change made here", with Redo upstream, or "The fork owns <file> · <folder> is SPI's own code", with Redo on Fork · main. The branch on the thread card turns amber with it, and the file's own line in Changes carries the words. Redo opens a draft in the same scope with the other destination, whose text names the file. The change itself stays in this thread, and the operator redoes it in the new one; carrying the file's diff across is later work (spicode-1rj7). The same rule goes to Copilot in its scope instructions, so it proposes the split itself.

It is a warning and blocks nothing: some fork changes touch an upstream-owned file on purpose, in a sync conflict for one. It comes from core's split of SPI code and upstream code, exposed per path. Until core can classify a path, the file carries no owner and no warning, never a guess.

## What Copilot is told

| Layer | What it carries | When | How it travels |
|---|---|---|---|
| Scope instructions | The scope's repositories and remotes, the branch model (upstream, sync, integration, main), which paths the fork owns, where each kind of change lands, and that SPI tools answer program questions faster than re-reading GitHub | Every thread | The session's instructions, resent only when they change |
| What the operator was looking at | The place, opened row or popover the thread started from, packed as PS-14's context chip. Never a raw log, diff or issue body | On the first message, and whenever the operator adds one with @ | A draft chip in the composer that can be removed; snapshotted onto the message when sent |
| SPI tools | Reads over the last sweep: Today, a service's home, Upstream, Template, Environment, Releases, Security, one item by id, and the evidence behind a value | When Copilot asks | Tools the host registers on the session. No server is involved |
| A failed run's log | The failed step's output, for a run the last sweep holds as failed: [A failed run's log](#a-failed-runs-log) | When Copilot asks, in a service or All services thread | `read_run_log`, which the host answers from GitHub |
| Program rules | Standing rules learned running the program: the names for the Sync to Main PR and a release, what a release waits for, how the shared backing environment is judged and paced, whose failure an Environment annotation is, and what may be written into a public repository. A service, Template or Environment thread adds the rules for its own repository | Every thread | With the scope instructions |
| Guides | The steps for work that recurs: a cascade that stopped, a filter change, release readiness, a fleet rollout, a library line and an environment that refuses lanes. The instructions name each guide for the scope and when to use it, never its steps. Each guide says what it was checked against and when | When Copilot asks | `spi_guide`, an SPI tool that reads no sweep |

The packed chip is what the host's inspect already returns for a row or popover. The SPI tools say when the snapshot was read. `spi_inspect` takes an item's id, a pull request as `pr:<owner>/<repo>#<number>`, or the GitHub URL of a pull request or run, and answers with the item that holds it. A template sync pull request in the rollout answers with the rollout and that pull request's state. An id the sweep does not have answers with ids the thread's scope does have. For anything deeper, Copilot reads the code in the thread's folder with its file tools, and the work log shows each call; running git there waits for commands (spicode-7ay). A fresher read of GitHub or GitLab is an SPI tool the host answers (ruling T1).

A message carries up to eight chips. Each is at most 6,000 UTF-8 bytes, about 2,000 tokens on the measured chips. A trimmed chip keeps its identity, what the sweep could say, and the evidence references that fit. It counts any references left out and names the SPI tool for the rest.

Rules and guides hold what stays true between sweeps. A failure's signature is not one of them: a failure is classified where it is raised, and the sweep carries the result. Neither names a person, a tenant or a subscription.

### A failed run's log

The sweep says that a run failed, and often only that. "Generated upstream tree failed to build" is a status text, not a cause, and Copilot has no command tool, so it could only ask the operator to run gh and paste the log. `read_run_log` lets it read the log itself (spicode-w9ou, 2026-12-24).

| | |
|---|---|
| Offered in | Service and All services threads. A rollout's thread keeps [its own reader](spi-code-rollout-phases.md), which takes no run and reads the current stops. Template and Environment threads have none |
| Takes | A run's number, and nothing else. The saved sweep must hold that run as failed: in the service's own fork, or for All services in any fork, the template or the stack. A failed check does not make a run failed when the sweep holds that run as passed or cancelled. Any other number is refused with the reason, before GitHub is asked |
| Reads | The run's current attempt, when it failed or is still running: its failed jobs, up to five, and in each the failed step's own log. When GitHub has no log for that step, it reads the job's log instead. Validation Summary counts only when it is known to be the only job that failed in that run. A job GitHub lists under another attempt is not read |
| Returns | The repository, the attempt, each failed job and step, and the failed step's output. When it had to read the job's log and the job's times cannot separate that step, it returns the end of that log, stopped at the error line the runner wrote within the step's own time, and says that the failure can be earlier. The whole answer holds at most 200 log lines and 12,000 bytes after redaction, and a cut is marked |
| When it differs from the sweep | It says which attempt and jobs the sweep holds as failed and which it read, or that the sweep does not say which attempt it holds. It also says when GitHub did not list every job |
| When there is no log | A plain answer: the log has expired, GitHub has no log for the job, the attempt is still running and nothing in it has failed, the current attempt passed or was cancelled, or GitHub did not answer or answered with a job list that cannot be read |

- The host reads with the operator's sign-in, outside the sandbox (ruling T1). It only reads, and only in the repository where the sweep holds the run.
- A log can hold text a contributor wrote. The answer is labelled as evidence, not instructions, and the instructions say the same. It can raise no card and start nothing.
- Each whole log is redacted before the excerpt is cut, so a cut cannot split a secret past the rules (ruling T6). Colour codes and other controls go first, since one can split a secret too. Logs get stricter rules than other tool results: any labelled password, secret key or token goes, including those in Maven settings, AWS profiles, command flags and URLs. This is best effort, on top of the masking GitHub does for the secrets a repository registers: a secret with no label and no known shape cannot be recognised.
- Copilot reads the log before it names a failed run's cause, and does not ask the operator to run gh or paste a log for it.

SPI tools only read. A program operation that writes is a typed tool that raises a card, and [Cards a thread raises](#cards-a-thread-raises) lists the ones a thread is offered. A Program thread's instructions say it changes no code and writes only through the cards offered.

## Starting a thread

A thread starts as a draft in the centre, and nothing is sent until the operator sends it. No place carries a standing composer (ruling T2). Every way in lands in that same draft.

| From | How | Scope | Context chip |
|---|---|---|---|
| Anywhere | ⌘N, or the compose icon beside Find or ask at the head of the sidebar | Picked in the scope picker, which opens over the page with nothing preselected: All services first, which starts a Program thread with no service picked, then Environment and Template, then the pinned services, then the others, in sidebar order | None |
| A view with a tab row | The Copilot icon alone at the end of the tab row; its words, "New thread in <scope>" or "New All services thread", are its tooltip and accessible name; see [Today's tabs](spi-code-today-tabs.md#starting-a-thread) | The scope the open tab follows | None |
| An opened row or a popover | Ask about this, one control at the end of the source pills that reads Ask after the Copilot mark | The row's fork when it has one; otherwise Program | That row or popover's subject |
| Find or ask | A sentence typed into ⌘K, then ↵ on Ask Copilot | The open service, Template or Environment; otherwise Program | The open row or popover if one is open; the sentence becomes the draft's text |
| A program thread's answer | Continue in, on the scopes the answer names, or Another scope… | The scope chosen | The answer, as a finding; the new thread shows it as lineage |

The draft is one centred block. Its title bar is a muted link back to where it was opened. Its heading asks "What do you want to do in <scope ▾>", which is the only place the scope shows, and its control opens the picker. The composer holds the Lands in chip. Under it, once a scope is set, sit up to three suggestions: one click puts its words in the composer and sends nothing. The composer's + lists the scope's page and its rows that need the operator, and a row a thread already owns opens that thread instead. A draft has no header buttons, no thread card and no side panel until its first message is sent. A draft with a chip and no text sends the chip with a fixed sentence, which the empty composer shows as its placeholder. ⌘N inside a draft moves it to another scope and keeps its text, and Back after a send returns to the page the draft came from.

Ask about this is the only Copilot control on a row or popover, and it sends nothing. On a service page only the rows core has an item for carry it ([the service page](spi-code-service-views.md#opened-rows)). It answers what ruling Z7 on Today and places left open: the removed buttons promised an outcome ("Ask Copilot why", "Port !968"), while this one promises only a thread about this row, and the request stays in the operator's words. Its button reads Ask after the Copilot mark, and its hover title reads "Ask Copilot about this"; these pages still call it Ask about this. When a thread already owns the row, the control reads that thread's title and status and opens it (TH-05).

## Threads in the sidebar and on a service

- A thread's status is Waiting on you, Working, Open (its turn ended and it is not settled) or Settled. Settled is stored in the thread's journal, not derived. A sent message reopens a thread, and one idle for 7 days settles on its own unless the operator reopened it by hand.
- In the sidebar, a service's threads nest under its row, those started on Upstream under Upstream, and those of the program, the template and the environment under Today. Compose sits beside Find or ask.
- A row's end shows one mark, the first that applies: an alert when it waits on you, a failure when its last turn failed, a spinner while it works, a dot when it finished since you last opened it, otherwise its age. A second line says where it stands: "Needs approval", "PR #127 · Draft", "MR !412 · Draft", "PR #121 · Open", "2 files changed", "Sweep only" when its code could not be copied, or nothing. A file count shows once the worktree was read since the app started.
- Pointing at a row turns its mark into a check that settles it. A thread is also settled from its row's right-click menu, its title menu in the header, or ⌘⇧S, which toggles; on a settled thread each reads Reopen. Settling one by hand offers Undo in the sidebar, and settling the open thread moves to the next one that is not, or to Today.
- "Settled", with its count and › at the right edge, sits at the sidebar's foot, above the gear, and opens the settled threads below it, each with Reopen.
- A settled thread's right-click menu ends with Delete, which asks first, naming the thread and any branch it keeps, and has no Undo. Delete removes the thread's messages and session link at once and for good. Its scratch folder and Copilot session stay on the computer for now, recorded for removal. The thread leaves every list. Its branch, worktree and request stay unchanged; a coding agent's own `~/.copilot` is never touched. Deleting the open thread moves to the next one that is not settled, or to Today. A refused delete keeps the row and says why at the window's bottom left.
- A thread whose journal cannot be read stays listed as a muted "Can't be read" row. It opens nothing, and its tooltip names the thread id.
- A service page's Threads tab, after Security, lists every thread scoped to that service, settled ones under a fold. [The service page](spi-code-service-views.md#threads) owns its sections and count.
- Template and Environment list their threads under their reading.

## The thread view

**Header.** It reads `scope / title ▾`. The title is a menu: Rename, and Settle or Reopen with ⌘⇧S. There is no Settle button. Two buttons sit at its right end: Thread details (⌥⌘I), which shows and hides the thread card, and the side panel (⌥⌘B), whose tooltip names what it opens. Thread details carries a dot while the card is closed and the thread has changes or agents.

**Layout.** The conversation is one centred column, 736 px at most. A wide table scrolls inside itself.

### In the conversation

- **Your message.** One sent while a turn runs reads "Copilot reads this at its next step", with Edit and Cancel until Copilot reads it. Edit takes it back into the composer. One held for the next turn says so.
- **Live line.** "Working for 8s · Checking storage's release": the turn's clock and its open step in plain words, with a spinner.
- **Work.** A turn's steps are lines in plain words, and Copilot's notes between them are quieter than its answer. When the turn ends the work folds to "Worked for 31s · 1 file changed ›". A step that failed stays outside the fold when the answer went on without it. So does a step the sandbox refused: one quiet line titled by what Copilot tried to read, such as "Read Copilot's session folder", with "Blocked by sandbox" where a failed step says Failed. It never names a session id: a refused command reads "Ran a command", and its text, like the runtime's, is behind Raw result only. A step opens to its arguments and result.
- **Answer.** Markdown, with a link on every PR and MR it names, Copy on the answer and on each code block. A turn that read the sweep ends with "From the sweep 12 min ago", amber when the sweep was stale or a part it needed was not read; it opens Sources. It names what was not read, "not read: merge request diffs (1 fork) and sync range (1 fork)", three at most and then how many more, with the whole list on hover. A lookup that found nothing is not a part left unread. A run's log GitHub did not give reads "Asked for run 7's log", never Read, and is not among the sources. An answer never claims a fix nothing built.
- **Notice.** One row for every degraded state: signed out, the code not copied, a failed turn, no connection. It says what happened and what still works, and carries the fix (Sign in, Open Readiness) beside Try again.
- **Receipt.** One line for each approval, decline, push and discard, with who acted, what it did and when: "You approved merging partition PR #273 ↗ · Merged 09:42", "You pushed spi/query-fixes to PR #121 · Open · 10:14". An approved write whose result is not confirmed says so. Retry never repeats a write.

### Above the composer

One thing at a time asks for the operator's decision, in this order.

- **Approval.** It names the act as a question with its target linked ("Merge PR #273 ↗ into partition's main?"), the facts the host bound, Decline and a button that names the act. The host checks the facts again on approval. Enter alone never approves. A message typed while one waits declines it and redirects Copilot, and the composer says so. A rollout's cards are the exception ([rollout phases](spi-code-rollout-phases.md)).
- **The owner warning**, above the changes bar ([The owner warning](#the-owner-warning)).
- **Changes bar**, while no turn runs. "1 file changed +6 −1" opens the diff in the side panel. Beside it are the forge's mark and where the branch goes in short words: "PR → main", "MR → master", "Updates PR #121", "No push remote", "Pushed · up to date". Then Discard, which asks inline and names the branch and its files, Review, and the one step that sends the branch on: Create draft PR…, Create draft MR…, or Push to PR #121. Once a request is open and everything is pushed, its pill takes that place. The host reads the forge's sign-in before it commits or pushes. When it cannot, a strip above the bar says "Not pushed · The GitHub sign-in was not read. <why> Nothing was pushed.", or the same with GitLab. When everything was pushed before and only the request is missing, the strip says "PR not confirmed · The GitHub sign-in was not read. <why>", or MR and GitLab, and nothing of the push. When the step that sends the branch on is off and the bar does not say why, a strip above it gives the reason, with Check again. A strip about a push goes once a later read finds the branch on its remote. What is still not known of the request keeps its own strip.
- **Confirmation.** Create draft PR… and Create draft MR… open one: a line saying what will happen, the repository, where it pushes, a title that starts as the thread's, Cancel and "Push and open draft PR". It commits what is uncommitted with that title, pushes, and opens the draft. The base is not chosen here, because Lands in chose it. A thread on a request pushes to that request's branch and opens nothing.
- **Guarded push.** A push whose range changes a file under `.github/` asks for a value typed beside the button: the target branch's name for a new request, or the request's number for one that is open. It says which and why.
- **Remote moved.** When the remote moved since the thread read it, the push is refused and Update reads the remote again.

### The composer

It holds any context chips, the text, + for context, the Lands in chip, the [model picker](#the-model-picker) (CP-09), and send. @ completes places, and + lists the scope's page and its rows that need the operator. One message takes one page or row this way.

The composer names no access mode. Edits on a started branch pass without asking (ruling T5). Supervised is the last row of the + menu, on or off, with what it does: "Off · edits on the branch don't ask", "On · Copilot asks before each edit". It belongs to the thread and holds in a running turn too. An edit the sandbox has not yet confirmed asks, and an edit already waiting still waits. Tab moves through the menu; Enter or a click turns the row on or off. Turning it on or off leaves one line in the timeline. An All services thread has no branch, so its menu has no such row.

While a turn runs, Stop sits beside send. ↵ steers the turn: Copilot reads the message at its next step. ⌥↵ holds it for the next turn, and ⇧↵ is a new line. A message Copilot had not read when the turn ended starts the next one. Stop keeps the answer so far, marks the turn Stopped, puts unread messages back in the composer, and never cancels a GitHub write already approved.

### The thread card

A card at the top right of the conversation, 320 px wide, draws where the thread works. It docks, and the conversation makes room for it, when at least 600 px of conversation is left beside it; docked, it is open until the operator closes it. Narrower, it floats over the conversation from the same button, and closes on a click outside, × or Escape, or when the side panel opens. Open or closed is kept per thread.

- Its head is the scope, which opens the scope's page. Under it are the thread this one came from and the ones it continued in.
- The rail below is a line of stations from the code the thread reads to the request it opens. Each has a label, a linked value and what is known of it, and the line between two says what joins them. The line is dashed where the thread has not reached. A ring and a word mark where Copilot is: Reading, Editing, Here, or Waiting for you.
- A fact shows only once it was read. The fork is "0 behind at the 09:27 sweep", never up to date. A request the app opened is blue and "pending until the next sweep reads it", never green.

| The thread | Its stations |
|---|---|
| Asking | Upstream, read only · Fork, the shared copy · Branch, none yet |
| Lands on a fork branch | Upstream · Fork, with its base · Branch, with its changes · Pull request |
| Lands in Upstream | Upstream · Branch · Push remote: upstream, the operator's GitLab fork, or None · Merge request |
| Started from a request | Upstream · Fork · the existing request · Branch |
| All services | Every fork, with no local code · one station for each write asked for |
| Template or Environment | As a service's, without Upstream |
| Its code could not be copied | Fork · Local copy, not copied, in amber, with Open Readiness |

**Agents** follows the rail when the thread has any: its count running, up to three rows with failed and waiting ones first, then one row for the rest, which swaps the card's body for the whole list. The SDK runs no agents for SPI Code yet, so no thread shows it.

### The side panel

The side panel is a full-height column beside the conversation, 400 px wide, and exists only in a thread (PS-11). Its left edge drags, and Widen takes it as wide as the window allows while the conversation keeps 480 px. Each tab closes with ×.

- **Changes** lists files against the branch's base, with added and removed counts, the owner and a unified diff per file.
- **Sources** lists what the thread read, then the sweep evidence behind the page or row it started from.
- **Agents**, and one read-only tab for each agent opened. The operator steers an agent from the thread.

### A request between sweeps

The host stores the request's URL when it opens it, and the request is pending until a PR or MR row of a sweep holds it. The window reduces that URL and the URL of every PR and MR row the sweep draws to one key (forge host, repository and number), so either spelling of a GitLab URL matches, and one matching row clears the request on every surface. A sweep that only counts the request does not: every request a thread opens is a draft, and Open upstream lists only non-draft MRs that moved within 30 days, so a GitLab draft MR stays pending while no row draws it. Until a row holds it, Today, the service page and the Forks sheet draw it as a dashed row marked "pending · not yet in a sweep" outside their sections, so it never counts as a Today member; a Template or Environment request shows on Today only. A settled thread draws [no dashed row](spi-code-service-views.md#pending-requests). Once a sweep row holds it, that row carries the thread's marker. [The service page](spi-code-service-views.md#pending-requests) places its rows, and the [service home](spi-code-service-home.md#today) Today's.

### Continue in

A program thread changes no code. Its answer offers Continue in on the scopes it names and Another scope…; choosing one starts a child thread there carrying the finding.

Not built yet, each its own work: plan mode, the terminal drawer, Open in editor, file and image attachments, @ for files, $ for playbooks and / for thread commands.

### The model picker

The composer's model control names the thread's model and level, "Claude Opus 5.6 High ▾". It opens the picker above or below, whichever has more room. The picker has two columns, Search models… with the list, and Reasoning.

- **Auto is first**, then the starred models in the order they were starred, then a rule and the rest in [Settings' order](spi-code-settings.md#models). Every model but Auto has a star that can be pressed here. A model hidden in Settings is not listed, unless the thread is on it.
- **⌘1 to ⌘9** (Ctrl on Windows) choose Auto and the starred models. The numbers follow what the list shows, so a search renumbers them, and they work only while the picker is open.
- **A row's premium multiplier** ("3×") shows when Copilot reports `billing.multiplier`. An account billed by token gets none, and the row then shows nothing.
- **Models the account can't use** come last, greyed, with "not enabled for this account" and one GitHub settings ↗ link. A model with no policy is enabled.
- **Reasoning** lists the chosen model's own levels and marks its default. Auto reads "Copilot picks the model and its reasoning." A model without levels reads "Copilot lists no levels for this model."
- Choosing a model starts it on its default level and leaves the picker open for another. Choosing a level, a model without levels or Auto, or using a shortcut, closes it. Escape and a click outside close it too, and focus returns to the control.
- A search that finds nothing reads "No model matches. Hidden models are in Settings."
- The foot holds Choose models…, which opens [Settings on Models](spi-code-settings.md#models), and "10% of premium requests used", or "Usage unavailable" when Copilot reports no quota. The Copilot account is in its hover. Opening the picker reads the models again, so there is no refresh button.

The choice belongs to the thread. A new thread starts on Settings' New threads start on.

## Authority

Copilot has its own file tools in a thread, and every one of them runs inside the Copilot SDK's sandbox, set through the session's `permissions.sandbox`: view, glob and grep once the thread has a clone, and create, edit and apply_patch once it has a worktree, each offered only after the host's sandbox preflight passes. The SDK's shell runs that preflight and is never offered to Copilot. The engine sets the policy. An edit in the worktree then passes, or waits for the operator with Supervised on.

Commands are not offered until they run as a host-run tool (spicode-7ay).

| Inside the sandbox | Policy |
|---|---|
| Files written | The thread's worktree and a temp folder. An Asking thread writes nothing in the clone |
| Files read | The worktree, the clone and the toolchain folders. The home folder, `~/.ssh` and the gh config are unreadable. So is Copilot's own session folder, which the runtime names to it; the thread's instructions say it is closed and not to list it |
| The clone's git folder | Writable when the thread has a worktree, with its hooks and config read only (CT-08) |
| Network | The hosts Settings lists: GitHub, the OSDU GitLab, Maven Central and the OSDU package registry (ruling T4) |
| Environment | An allow-list with no token variables (CT-09); the runtime is started with a cleaned environment, because the sandbox does not filter it |
| Sign-in | None. gh and glab have no sign-in inside the sandbox (ruling T1) |
| Leaving the sandbox | Not offered. A request to leave it is denied |

- The engine supplies the policy on every create and every resume, because a session resumed without it runs unconfined and says nothing.
- On macOS the host reads the live policy before and after one shell preflight with successful controls beside denied writes, reads and a loopback connection. It reads the policy again after publishing the file tools, before each turn and before passing a native approval to Copilot. An agreeing sandbox event leaves pending approvals open. An approval passes only after a successful read started after the decision and the latest event. A contradictory event or failed read voids the proof, withdraws the file tools and refuses pending and new native approvals. A thread whose sandbox is unproven offers SPI tools and says why. If the host support check, a sandbox read, an options update, the preflight run or validation fails or times out, the next send waits for a fresh proof. If an update may still change which tools are offered, Copilot closes the session before sending anything and checks again on the next send. If the host says it does not support the sandbox, the thread offers SPI tools and says so. On macOS, the opening check and its first retry share 15 seconds of sandbox checks; on Windows, the opening check and each retry have 32 seconds. After three failed retries in a row, leave and reopen the thread to check again. Reopen sooner if the sandbox contradicts the proof, the preflight shows the sandbox let something through, or the host cannot classify the failure. The thread says which step comes next.
- An approval is never granted by its kind alone, because a request to leave the sandbox arrives as an ordinary write request with a flag.

| Action | Who does it | Control |
|---|---|---|
| Read files, search code | Copilot, in the worktree or the shared clone | The sandbox's read paths. No prompt |
| Edit a file | Copilot, once the thread has a branch | No prompt on the branch: the thread works in Auto-accept edits, and the changes bar and the side panel show what changed. With Supervised on, an approval row with the diff. Asking, a path outside the worktree and the git folder are refused in both |
| Run a command (build, test, git) | Copilot, in the sandbox, with no sign-in | Not offered in the threads epic (spicode-7ay). When it returns, an approval row with the command, in every access mode |
| Read GitHub or GitLab | The host, through SPI tools | Typed read tools. A run's log only through `read_run_log` |
| Start the thread's branch | Copilot, once the operator asked for a change, or the operator | A local tool offered only while the thread is on Asking and its scope has a clone; it makes a worktree on Fork · main and sends nothing. The operator uses the Lands in chip |
| Commit, push, open a pull request or merge request | The host's own git, gh and glab. Staging and commit run confined under `@microsoft/mxc-sdk` (ruling T9); push and the requests run outside the sandbox under the operator's sign-in (CT-11) | The changes bar, which the operator presses |
| A program operation (dispatch, re-run, merge) | The host | A typed SPI tool that raises a card, M4, unchanged |

Copilot has no commit, push or request tool, and no command tool in the threads epic. When commands arrive (spicode-7ay), a git command it runs is a command like any other, approved row by row: it can commit in the worktree, and it cannot push or open a request, because it has no sign-in inside the sandbox. The changes bar is the only way a change leaves the machine.

A command the host spawns itself, such as its own `git add` and `git commit` (ruling T9) or a fork's build or verify script (CT-16), is not a Copilot tool and the SDK's sandbox does not cover it. Those run under `@microsoft/mxc-sdk` with the same policy. The Copilot runtime's sandbox is that same library, so one policy format serves both. It takes the place of the hand-written Seatbelt profile and Windows restricted token the PRD once named. On Windows it needs Windows 11, and SPI Code accepts MXC's required Windows telemetry.

The sandbox has been observed on macOS only. The Windows checks (spicode-xia.17) ran on Windows Server 2025 in CI: MXC loaded, but the host offered no ProcessContainer, so nothing ran confined, and a Windows 11 client was not observed. A Windows thread therefore asks and reads and offers no shell or file tools, and a push that needs a commit says confined Git is not available on this platform.

## Cards a thread raises

A write to GitHub is a typed tool Copilot calls. The tool raises a card in the thread. The operator decides it above the composer or on its row in the rollout board (AU-10). Which tools a thread is offered depends on its scope (decided 2026-12-18 on spicode-svy.12, S1 and S5):

| Scope | Tools that raise a card |
|---|---|
| All services (Program) | `merge_pr` for a named fork's template PR; `roll_out`, a wave of approved template PRs; `sync_template` for a named fork; `sync_all_forks` |
| A service | `sync_template` and `merge_pr`, for its own fork and its own fork's template PR |
| Template | `merge_pr` and `sync_template`, for a named fork |
| Environment | None |

- The host resolves a named fork against the fleet's forks by service id or repository. An unknown or ambiguous name raises no card, and the tool says which names it knows.
- A thread started on Upstream, or landing in an upstream or GitLab request, is offered none of them.
- One offer decision per turn sets the tool lines in Copilot's instructions, the permission offer and the handlers, in both access modes, and may offer several tools.
- What each tool binds and how its outcome is looked up after an interruption are in the PRD's appendix A. A merge is never sent twice: its outcome comes from the lookup.
- A card for several forks is one Consequential card per wave, confirmed by typing its name. Merges come first, then syncs. [Template](spi-code-template.md#cards-from-a-thread) owns how a wave card and its ledger read.
- The single-fork cards come first; `roll_out` and `sync_all_forks` follow them in build order, and their design stands (S16).
- On 2026-12-20 [rollout phases](spi-code-rollout-phases.md) superseded the two bullets above for the template rollout (spicode-svy.49, P16). With its flag on, the rollout's thread is offered `rollout_status`, `read_run_log`, `start_delivery`, `start_merge` and `pause_rollout`, besides the single-fork `sync_template` and `merge_pr`. A phase is started by one Start delivery or Start merging card the host raises, and no template wave card is raised. That page owns the four cards and what Copilot may do there.

## The rollout board

A rollout is drawn as the Template tab's Next move table (Template T22, T23), by the same renderer. Each surface keeps its own rows: the Template tab draws Next move's own, read-only. The rollout's thread draws one row for each of the rollout's forks, with an Action column and each fork's evidence. A Template chat that is not the rollout's thread draws a short card. The host rebuilds the rollout from the saved sweep and the cards across threads after restart. Settled 2026-12-20 in [the rollout table canvas](https://claude.ai/artifact/YL8DxJrbgn2vBbr3VwWXrs) (spicode-cews).

With rollout phases on, [rollout phases](spi-code-rollout-phases.md#where-each-fact-lives) wins over this section for the rollout's thread. The header's chip is the phase word (Not started, Delivering, Reviews, Merging, Paused, Held, Done, Ended, Superseded), and its count is forks green on the commit. A status line above the composer says whose move it is, with Start delivery…, Review next ›, Start merging…, Pause, Resume and End rollout. The title menu's Settle is disabled while the rollout is open, and says why. The table, its columns, order, folds and evidence below stay as they are.

**Header.** `Rollout 77e1a05`, then one state chip:
- Rolling out, in amber.
- Current, in green, only when every fork is Done and the rollout was read.
- Not read, dashed, when the rollout itself was not read.

Then `osdu-spi → 17 forks · 2 of 17 on 77e1a05`, counting confirmed merges and forks already there. Then the Template change link and the read time. Lane room shows only when some fork waits on lane order. There is no progress strip and there are no count pills.

**Columns.** To do, Version, Link, Status with the PR's age, and Action. The move leads To do in Next move's amber chip: Approve, Merge, Review or Sync. Status uses Next move's words and tone, and only `approved` is green. Blue marks merged forks only. The app's own work in flight, a sync running or a merge being sent, takes the plain running mark.

**Order.** There are no group headings. The order is:
1. Stopped and failed.
2. Not read.
3. Waiting for you.
4. Merge, then Review, then the rest: held, then not started.
5. Running.
6. Merged and verifying.

A fork leaves the table once its main run is proved: CI passed, or no CI run once the path-filter grace has passed. There are no Done rows.

**States.**
- A card waiting on another fork to settle is held, with Decline.
- An unknown outcome is Not read (`outcome not known`), and so is a merge sent but not yet confirmed on GitHub. Neither reads as merged or Ready, and neither counts.
- A PR whose required checks are pending is a Review row (`checks running`) while review is required. Once approved, it is running (`approved · checks running`).
- Merged and verifying says what main did, in T22's words: `CI running`, `CI not started`, or `no CI run` within the grace. `can't read CI` is Not read and never Done.
- A stop rides on every row of its fork, recovery rows included, as a red `stop:` line beside the row's action. A stop pauses the rollout and names its fork; a failed row is red on one fork only.

**Folds.** Review rows that share their checks word fold into one row (T23). A hold only some members have is written on that member's line. Every name, fold members included, opens its evidence: the card's binding and result, the receipt (by a card in this app, or on GitHub outside the app), the PR's checks, what main did, lane order and the run links.

**Actions.**
- **Review** opens the PR's files on GitHub.
- **Merge** asks Copilot in this thread to raise the merge card.
- **Sync** asks Copilot for a new Sync Template card.
- Each request appears only where that tool is offered, and each button is named for its fork.
- **Approve** and **Decline** decide the card in the thread that raised it, from whichever board shows it. The host rechecks its bindings on approval before sending anything to GitHub.

**Short card.** In a Template chat, the card keeps a row whenever it has any of these, whatever its group:
- a stop or a failure;
- unread evidence;
- an offered move: a Merge or Sync request, a card waiting on the operator, or Review.

Open rollout › leads to the rollout's thread. When every fork is Done, the card is one line: `Current · All 17 forks are on 77e1a05.`

**Narrow.** Under 640 px the header wraps, and each row stacks: the move and fork, then version, link, status and action. The words and button names are the same as at full width.

## Rulings

| # | Ruling |
|---|---|
| T1 | gh and glab get no sign-in inside the sandbox. Copilot reads the forges through SPI tools, and the host sends. |
| T2 | The composer on every place is retired. A thread starts as a draft in the centre. |
| T3 | Program threads are Asking only and change no code; they write only through the cards the operator approves. A code change continues in a child thread in a service, the template or the environment. Narrowed from "changes nothing" on 2026-12-18 (spicode-svy.12, S1). |
| T4 | The hosts a build may reach from the sandbox are GitHub, the OSDU GitLab, Maven Central and the OSDU package registry, listed in Settings. |
| T5 | Once a branch is started, Copilot edits files on it without asking for each edit. A thread in a worktree starts in Auto-accept edits, and Supervised stays reachable from the + menu. A command always asks, and so does every GitHub and GitLab write: a push, opening a request, a merge. No message, resend, steer or reopened thread changes that. An older thread on a branch where the operator chose nothing gets the same default. T3 Code's Auto and Full access are not offered. Decided 2026-12-23 (spicode-cnql), in place of an approval for each edit. |
| T6 | The journal redacts results before writing them. SPI results, errors and chips go through those same rules before Copilot sees them. A horizon card keeps its theme name after the text is checked for credentials. The sandbox is the control for built-in tools. They read a fresh clone and have no sign-in, token variable, credential store or access to Azure hosts. The host masks GitHub and GitLab token prefixes, PEM blocks and known credential values on success. A failed built-in result reaches Copilot as the runtime produced it. |
| T7 | The threads epic (spicode-xia) carries what the PRD split between M3 threads and M5 code threads. M3's Diagnose, Lane watch and campaigns stay in their epic (spicode-cp0) and build on it. |
| T8 | `@microsoft/mxc-sdk` is a direct dependency for commands the host spawns itself, with Windows 11 as the minimum and its required Windows telemetry accepted. |
| T9 | SPI Code's own `git add` and `git commit` run inside an `@microsoft/mxc-sdk` sandbox, so a program a nested repository's config names, such as `core.fsmonitor` or a filter driver, runs confined. `git add` and `git commit` have no switch to ignore a nested repository, so the host confines them instead of refusing commands one at a time. Status, diff and push stay outside the sandbox (CT-11). Decided 2026-11-19 on spicode-xia.13; built by spicode-xia.24. |
| T10 | Asking for a change is consent to a local branch. Copilot starts it on Fork · main without a second question; nothing leaves the machine until the operator presses the changes bar. Decided 2026-12-23 with the chat canvas (spicode-kiqu). |
| T11 | ↵ steers a running turn and ⌥↵ waits for the next one. A message typed while an approval waits declines it, except on a rollout's cards. Decided 2026-12-23 (spicode-kiqu). |
| T12 | The thread card and a side panel replace the right panel's Thread, Changes, Reading and Evidence tabs. The card says where the thread works, and the scope's page is one click away on it. Decided 2026-12-23 (spicode-kiqu). |
| T13 | Copilot may read the log of a run the saved sweep holds as failed in its thread's scope, through the host. It names no repository, job or path, only the run. Decided 2026-12-24 (spicode-w9ou). |

## Build order

| Slice | The operator can |
|---|---|
| 1 · Ask in a service | Start a thread from a row, ⌘N or a service, on Asking; stop it; quit and continue |
| 2 · Change code | Pick Lands in, approve edits, see changed files |
| 3 · Send it | Push and open a pull request or a merge request; see the owner warning |
| 4 · Everywhere | Ask across the program, in Template and in Environment; ask from ⌘K; see a service's Threads tab |
| 5 · Windows | Do the same on Windows |

## Appendix A: what this changes elsewhere

| Where | What it says now |
|---|---|
| TH-01 | A thread has one scope of four kinds (Program, a service, Template, Environment). The item it started from is context, not identity. |
| TH-03, PS-05 | No standing composer. Every way in leads to one draft. A service lists its threads on a Threads tab. |
| TH-04 | No kind. Lands in decides whether there is a worktree, and can change from Asking later. |
| TH-08 | Two access modes are carried: Auto-accept edits, where every thread with a branch starts, and Supervised, a row of the + menu. The composer has no access-mode chip. Plan mode, the terminal drawer, Open in editor, attachments, @ files, $ and / come later. |
| CP-04, CP-05, NF-01 | The built-in file tools are on, inside the sandbox, once its preflight passes. An edit on the thread's branch passes, and asks with Supervised on. The shell runs only that preflight; commands wait for spicode-7ay. URL fetch, memory and subagent tools stay off. |
| EV-05 | Ruling T6. |
| CT-07 | The SDK's `permissions.sandbox` for Copilot's tools and `@microsoft/mxc-sdk` for host-run commands, in place of a hand-written Seatbelt profile and Windows restricted token. |
| CT-04 | A push that changes `.github/` needs the request's number typed, or the target branch's name for a new request. |
| CT-10, CT-13, CT-14 | Copilot runs no commands until spicode-7ay; then a command is an approval row. There is no Commit button: Create draft PR…, Create draft MR… and Push commit what is uncommitted, push it, and open the draft when there is none. A changed file's diff is in the side panel. The Thread tab is gone; the thread card holds what it held. |
| TH-09 | Lineage is on the thread card, under its scope. |
| AU-05 | The operator's own write in a thread is the changes bar's button. |
| CT-11 | Ruling T9. The host's own `git add` and `git commit` run confined under `@microsoft/mxc-sdk`. Status, diff and push run outside the sandbox. All of them run with hooks off, name the clone's git folder directly, never follow the worktree's `.git` file and check the repository config; status and diff pass `--ignore-submodules=all`. |
| Milestones | A Threads row carries both, in the build order above. |
| Open questions | The `permissions.sandbox` question is settled; the Windows question is whether the SDK's sandbox engages there. |
| Today and places, Z7 | Ask about this is the one Copilot control on a row or popover. |
| Service page | Threads nest under their service's pinned sidebar row. The service page gains a Threads tab and an Ask icon after the pin, rows core has an item for gain Ask about this, and a request a thread opened shows pending until a sweep reads it. |

Unchanged: the host drives Copilot through the SDK (CP-01 to CP-03), one runtime and no MCP server, the home and environment rules (CT-09), one side panel that exists only in a thread (PS-11), threads by status (PS-08, TH-07), now nested under their service with Settled at the sidebar's foot, the thread marker on an owned row (TH-05, PS-15), the model picker (CP-09), and M4's cards for program operations.
