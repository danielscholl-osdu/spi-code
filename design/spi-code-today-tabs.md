# Today's tabs and the sidebar

The plan the maintainer approved on 2026-12-08: Today's six tabs, the places that move into them, a sidebar of services that hold their threads, the new-thread control, the words a thread's state uses, and, since 2026-12-09, the repository menu. Its boards are on the [canvas](https://claude.ai/artifact/VVSPxc2dF4iWtCiGw39sDe). Where the canvas and this page differ, this page wins.

For Today's tabs, the sidebar, the new-thread control and the thread state words, this page wins over [Today](spi-code-today.md), [threads](spi-code-threads.md), and the sidebar rows and pins of [the service page](spi-code-service-views.md) and [Upstream](spi-code-upstream.md). For where the Template, Environment, Releases and Security pages live, it wins over [Environment](spi-code-environment.md), [Security](spi-code-security.md) and [today and places](spi-code-today-and-places.md). What a moved page shows stays with its own page: Environment's with spi-code-environment.md, Security's with spi-code-security.md, and Releases' with [spi-code-releases.md](spi-code-releases.md).

The decisions keep their numbers so beads can cite them.

## Why

The program's two own repositories, osdu-spi (the template) and osdu-spi-stack (the environment), have no page that shows their pull requests, issues and runs the way a service page does. Today mentions osdu-spi-stack's Dependabot PRs only as "and N on osdu-spi-stack" on a row about the forks. The Template and Environment places each hold half of what a home for those repositories needs, and the sidebar mixes places, pinned services and unscoped threads in a way that gets in the way of working with threads.

## A page moves whole

Where a place becomes a tab, the design page that owns the place keeps owning its content, including its not-read, before-first-sweep and title-row states. The tab carries it unchanged unless a decision below says otherwise. A title-row state, such as "Security not read.", becomes the first line under the tab row.

Four rules hold for everything built from this page:

- Core computes every number and word; the window prints them.
- A count is a number with an at-least flag.
- Something not read says the quieter state: not read, never 0.
- New contract fields are optional, and an old snapshot still loads.

## Today's tabs

1. Today's tabs are **Overview · Forks · Template · Stack · Releases · Security**.
2. **Overview** is the tab [Today](spi-code-today.md) calls Yours, renamed: it covers the whole program, and the name matches the service page's first tab. Its sections keep Today's order: Blocked, To do, pending, Automation, Backlog, Activity.
3. **Forks** keeps its sheet, its stopped-fork chip and its fold rule: only release-only forks fold, and a fork holding any To do work, a dispatch included, never folds. It gains an **Issues** column, human · other, carried over from the Template place's Repositories table, which retires. A human-required issue counts as holding something, for ordering and for the fold; other issues don't.
4. **Template** is the home of osdu-spi. [Template](spi-code-template.md) owns what it shows, from 2026-12-10: where the rollout stands by stage, its one next move, what the forks take, the forks by stage, and osdu-spi's own pull requests, issues, runs and alerts. Template draws no thread list.
5. **Stack** is the home of osdu-spi-stack and carries [Environment](spi-code-environment.md)'s page whole: its status, who borrowed the environment and for how long, the maintenance and usage-unknown states, the Activity row with its borrow and maintenance bands, the per-fork rows, the timeline and its lanes, and the stack pill's popover content, which decision 30 makes the repository menu's facts. It adds two things. The Upgrade lane names the next version and the PR it waits on, a version bump PR or a release PR, as [Environment](spi-code-environment.md#stack-lanes) rules. And osdu-spi-stack's own pull requests and issues follow the page. The environment's own items and the stack repository's rows share one table in Overview's form, so the tab has one list of what needs you; [Environment](spi-code-environment.md#the-table) owns that table. A list not read says not read, never 0. Stack draws no thread list.

    The maintainer took the thread lists off Template and Stack on 2026-12-10: Template and Stack threads nest under Today in the sidebar, and a request one opened shows on its row (decision 14), so the list only repeated them.
6. **Releases** carries the Releases place whole: forming releases with their changelog entries, release months with their notes state, and shared components. A release month opens its full view inside the tab (figures, key changes, the notes document), with a way back to the tab. [spi-code-releases.md](spi-code-releases.md) owns what it shows.
7. **Security** carries [Security](spi-code-security.md)'s page whole, including its Evidence links and its scanner-specific lower bounds. It borrows the service page's styling only. Its R8 changes: a program repository's name opens that repository's Today tab, not GitHub.
8. osdu-spi's and osdu-spi-stack's pull requests get their own rows on Overview, with the teal new dot when new. Their release PRs get the dot too; the forks' release row stays as it is, without one. The fork rows' "and N on osdu-spi-stack" detail goes, and the flow's Release, Dependabot and Other PRs counts and their tile dots count forks only.
9. **Core classifies each program-repository PR once**, into Blocked, To do, pending or Backlog, by its actual gate. The gates are the ones a fork's PR goes through, with no release-specific exception. Template and Stack draw the same four sections Overview does, so every classification has a home on both, and Overview counts each PR once.
10. **Tab chips.** Overview's chip is the one Yours carries now. Forks keeps its stopped chip. Each other tab's chip counts the Blocked and To do members core homes on that tab (PS-05), by the same Status sum, in the service page's words: "n blocked", "n to do". In the canvas's sample Template shows "13 to do", and Stack, Releases and Security show none. A partial read adds "+". A source not read, with no count, shows the not-read triangle in place of the count.
11. **Flow clicks.** The Template and Environment cells always open their tabs, Template and Stack, and the Upstream cell always opens Upstream at Queued, whatever their colour. Every other red or amber cell switches to Overview and filters it, from any tab, a failing Main included.
12. **Old routes resolve to the tab and keep their target:** an Environment range, a Template or Releases section anchor, a release month (which opens that month on Releases) and a Security selection, including those inside Evidence return links. Focus returns to the target. A Repositories-table selection (`rline`) maps to its exact item: the fork's Forks row when Forks draws that PR, else the service page's PRs and issues row. A program repository's line maps to the same row on Template or Stack.
13. **Narrow window.** The tab row behaves as the service page's does at the same width ([narrowest centre](spi-code-service-views.md#narrowest-centre)): the grey counts drop, the row scrolls with a faded edge, and the selected tab stays in view.
14. **Pending requests** a thread opened on osdu-spi or osdu-spi-stack draw dashed on Overview's pending and on their own tab. The PR row that later holds one carries the thread's marker there.
15. **Before the first sweep**, each new tab shows its page's own unread state. Today's "⚠ n not read" pill counts the tabs' unread sources too. Find (PS-12) lists each tab as a Today result, with no pin control; Upstream's result has none either.

## Places

16. The Template, Environment, Releases and Security places become Today tabs. **Upstream** stays a place beside Today, fixed in the sidebar and not pinnable.

## The sidebar

The sidebar is modelled on T3 Code's.

17. At the top sit **Today** and **Upstream**, then a thin rule with no "Services" label, then services. Today is not boxed. Neither has a pin. The default set of pins is empty: services appear by pin or by thread.
18. **Pin means the service always stays.** A service you haven't pinned appears with its first thread and leaves when it has no unsettled thread. It shows a dashed icon and ", not pinned" in its accessible name. There is one list: pinned services first, in your order, then unpinned ones by latest activity (a thread created, a message you sent, a turn that ended). A service whose page is open in the centre has a row while it is open, a temporary one if it had none. A thread keeps its service row until a sweep has actually dropped that service; before the first sweep nothing moves. Unpinning moves the row to the unpinned part and focus follows it; if the row leaves, focus goes to the next row, else to Today. When an unpinned row moves because a turn ended, keyboard focus stays on it.
19. Pin from the pin button on the service page, or from the row's right-click menu, which also opens with Shift+F10 or the context-menu key: New thread in X, Open X, Pin or Unpin. Today's menu holds New All services thread and Open. Upstream's holds New thread on Upstream (a Program thread, started on Upstream) and Open. Thread rows open their menus the same ways. There is no Pin pill and no hover button on a service row.
20. Pinned services reorder by drag, or by ⌥⇧↑ and ⌥⇧↓ (Alt+Shift+Up and Down on Windows) on a focused row; the row's accessible description names the keys. There are no Move up or Move down menu items. Unpinned services can't be dragged.
21. **Keyboard.** The sidebar is a tree. Enter or a click opens the row's page; → unfolds and ← folds. Folded rows are reached by unfolding.
22. Rows keep the app's monochrome Lucide icons. The mark on a service's icon keeps [the service page](spi-code-service-views.md#sidebar-and-find)'s precedence: the red blocked count, else the amber to-do count, else the not-read triangle, else running, else the check. Today's mark is its count, else the amber not-read triangle on a partial read, else the check, exactly when its page says "No action needed". Upstream's mark is [Queued's](spi-code-upstream.md#queued) blocked count in red, else its to-do count in amber, else the near-sync clock, otherwise none. Maintenance and a lifecycle run show on the Environment flow cell and on Stack, not in the sidebar. The mark sits on the icon's top right and is the only number on a row; a group row's right edge holds nothing.
23. Only the item open in the centre gets the white raised row.
24. **Where a thread nests is a display rule; it never changes the thread's scope or what it may land.** A service-scoped thread nests under its service, even when it began on Upstream. A Program, Template or Environment thread nests under Today, unless it began on the Upstream place. A new persisted field records that: `startedOn: "upstream"`, set when the thread is created and never used for request ownership. A thread whose scope is not known (Can't be read), or whose service the sweep no longer lists, nests under an **Other threads** group at the foot of the list, shown only while it holds one. The scopes stay the 16 in [threads](spi-code-threads.md#scopes); in the window the Environment scope is called **Stack**.
25. A thread row's sub-line says where the thread stands, as [threads](spi-code-threads.md#threads-in-the-sidebar-and-on-a-service) lists it, and there is none when it has nothing to say. A Template or Stack thread under Today, and any thread under Upstream, starts it with its scope. A thread row's right-click menu holds Open and Settle (⌘⇧S), with Settle not offered while the thread is Working or Waiting. A settled thread's menu holds Reopen (⌘⇧S toggles) and Delete; a Can't-be-read thread's holds Delete. Delete asks first, as it does now.

### Folding a group

Today, Upstream, each service and Other threads are groups. Clicking a group's row opens its page and unfolds it; clicking the open group's row again folds it. There is no chevron to hit. On the keyboard, → and ← unfold and fold.

Folded, a group still shows each thread that is Waiting, Working, Failed or Can't be read, Stopped or Done while unread, and the thread open in the centre or focused by the keyboard. It hides read Done threads, read Stopped threads and new threads with no turn yet.

## Starting a thread

26. Every new-thread control is the GitHub Copilot Octicon: beside Find or ask, at the right end of a view's tab row, and in the right-click menus. The title row at the top of a view holds none, and neither does a service's Threads tab, which keeps its heading and rows. A sidebar row has no new-thread button of its own. The maintainer moved the control from the title row to the tab row on 2026-12-09: in the corner it read as the window's, not the tab's it follows. On 2026-12-18 the maintainer ruled that the tab row's control is the icon alone, its words in its tooltip and accessible name.
27. **Three controls, two meanings.** The sidebar's compose button and ⌘N open the scope picker, as [threads](spi-code-threads.md#starting-a-thread) has it; its first row, All services, starts a Program thread with no service picked. The tab row's button and Find or ask's Ask follow the open tab: a Template thread on Template, a Stack thread on Stack, a Program thread on Overview, Forks, Releases and Security. A service page's tab row starts a thread in that service on every tab, and Upstream's (By fork, By change) a Program thread with `startedOn: "upstream"`, named "New thread on Upstream". The button shows the Octicon alone at every width. Its scope's name in words is its tooltip and accessible name: "New thread in Stack", or "New All services thread" for a Program thread on Overview, Forks, Releases and Security. The tab row stays at the top of the pane while the tab's page scrolls under it, so the button stays in reach. Where a view draws no tab row, as Upstream before its first sweep, Find or ask's Ask is the way in.

## Thread states and words

28. The words follow T3 Code. The thread summary gains the last turn's outcome, `lastOutcome`: completed, stopped, cancelled, failed or none. Its `done` flag becomes `unread`, true for a finished turn of any outcome you haven't seen. A thread with no record of being seen counts as seen when it was created. A summary from before `lastOutcome`, with `done: true`, reads as Done and unread. A sidebar thread row draws one mark at its right end, whose hover title says what it means, and a Can't be read row shows those words as its title. The marks were redrawn on 2026-12-23 with the [chat canvas](spi-code-threads.md#threads-in-the-sidebar-and-on-a-service): the words below are the state's, on a service's Threads tab and on a row a thread owns, and a sidebar row draws the first mark that applies.

    | Word | Code | Mark on the row | In a folded group |
    |---|---|---|---|
    | Waiting | Waiting on you | amber ! | stays |
    | Failed | Open, last outcome failed | red ✕ | stays |
    | Working | Working | spinner | stays |
    | Done | Open, last outcome completed | dot until read, then its age | folds once read |
    | Stopped | Open, last outcome stopped or cancelled | dot until read, then its age | stays until read |
    | None | Open, no turn yet | its age | folds |
    | Can't be read | Can't be read | none | stays, under Other threads |
    | Settled, in the foot list | Settled | none | leaves the group |

    A reopened thread shows its last outcome. Inactivity settles any idle thread after 7 days, unless you reopened it by hand, and Settled keeps who settled it. The word is "thread", never "chat".
29. The thread open in the centre or focused by the keyboard stays visible under a fold while it is, so it can't vanish when its turn finishes.

## The repository menu

The maintainer ruled on 2026-12-09 that the service header's "GitHub ↗" pill goes.

30. **Wherever a page is the home of one repository, that repository's name opens its menu.** On a service page the name is the title, the fork's name with a chevron. On Template and Stack the title stays "Today", because Today is not one repository, so the name starts the first line under the tab row: osdu-spi on Template, osdu-spi-stack on Stack. Stack's osdu-spi-stack pill and its popover become this one control, and its tone dot stays, shown only when the repository is warn or bad.

    The menu's header is the repository as core read it, owner/name. Then come GitHub's Code, Pull requests, Issues, Actions and Security; then, on a service only, its upstream project on GitLab when core read that URL; then Copy clone URL, which copies `https://github.com/<owner>/<name>.git`. Template and Stack have no GitLab item. The links come first on all three pages, so a long read never pushes them below the window. On Stack the repository's facts follow Copy clone URL under a divider: its line, its sections and their lines, and its note. A line still opens its own popover in place of the menu. Stack draws no figures line of the repository's counts, so the menu stays the stack repository's one control.

    The menu has no counts; the tab chips carry them. It has no local items such as Open folder or Open in editor, because the app's clones under `repos/` are the threads' working copies, not yours. Every link goes through the app's link opener and its allowlist. Until core reads which repository it is, as before the first sweep, the name is plain text with no menu and no link; before the first sweep Template and Stack still start with their name, beside the waiting line.

    The menu works from the keyboard and a screen reader. The name says it opens a menu and whether the menu is open. The arrow keys move between items, Enter opens one, and Escape closes the menu and returns focus to the name.
31. **The same links without the page.** A service row's right-click menu adds Open on GitHub, the repository's Code page, below decision 19's items, and Open upstream on GitLab when core read that URL. Today's menu adds Open osdu-spi on GitHub and Open osdu-spi-stack on GitHub, because their tabs live under Today. ⌘⇧G (Ctrl+Shift+G on Windows) opens Code for the repository the open page is home to: a service page, Template or Stack. On Overview, Forks, Releases and Security it does nothing, and on Upstream it opens the upstream group on GitLab when core read that URL. Find lists a repository's links as results for anyone who types its name, such as Open osdu-spi-stack on GitHub and osdu-spi-stack pull requests, without a count. Each result and menu item opens what the same item in decision 30's menu opens.

## The canvas

The boards show the decisions; they don't add to them.

- Overview, Forks and Stack are a snapshot from earlier on 8 Dec: 13 forks, stack PR #529 open. The Releases board is the live read later that day: 17 forks, #529 merged. The Template board is an illustrative mid-rollout. Most Forks behind counts are placeholders.
- Overview shows no Blocked or pending rows only because its sample has none. The board named `Today-Yours.dc.html` is the Overview tab.
- The Forks board lacks the Issues column. Security has no board, because its page moves whole.
- The sidebar boards draw chevrons on groups, and none draws the calm check on a quiet service. Groups fold as [Folding a group](#folding-a-group) says.
- The mock HTML's visual polish is not ruled.

## What this changes elsewhere

These pages and code still say what was true before this plan. Until each is rewritten, this page wins where they differ.

| Where | What changes |
|---|---|
| `spi-code-prd.md` | PS-05, PS-08, PS-09; PS-10 (the Issues column); PS-12 (Find results for the tabs, no pin on Upstream, Today items open Overview); PS-15 (status words); PS-17 (pinnable places, the seed, Alt+Up and Down, the Move up and down menu); decision 31's repository items in Find and the row menus, and ⌘⇧G; and their named checks: the menu and keyboard-move tests in `ProgramSidebar.test.tsx`, and `views/template/template.test.tsx` |
| `AGENTS.md` | The authority lines for the Environment and Security places, and the line for spi-code-releases.md |
| `spi-code-today.md` | Tabs and their chips, Yours renamed Overview, the flow's destinations, the fork rows' "and N on osdu-spi-stack" detail, the Forks fold, the sidebar marks, the narrow layout |
| `spi-code-threads.md` | Starting a thread, sidebar nesting and the Done list, the rule that a Template or Environment request shows on Today only |
| `spi-code-upstream.md` | The header pin, the stage the pinned row opens, the pinned row's mark |
| `spi-code-service-views.md` | The header's pin and Ask, the flow's Environment link, the pending rule, the Threads tab's Open and Done wording, the sidebar mark |
| `spi-code-environment.md` | Its place, and "the sidebar does not change" |
| `spi-code-service-views.html`, `spi-code-environment.html` | The header's GitHub and GitLab pill, and the stack pill with its popover, which decision 30 makes the repository menu |
| `spi-code-security.md` | Place to tab, R8, R12 |
| `spi-code-today-and-places.md`, `spi-code-window-layout.html`, `spi-code-window-design.html`, `spi-code-visual-design.html` | The places that became tabs, the maintenance-morning sidebar, and the seeded Pinned list |
| Code | The thread summary contract (`lastOutcome`, `done` renamed `unread` and widened) and `startedOn` on the thread definition; persisted `place:*` pins; `scopeOfRoute()` in `apps/window/src/threads/scopes.ts`; the route parser in `apps/window/src/app/navigation.tsx` |
