# The window

These rules hold in every place: the top row, the sidebar's frame, the panes and how they share the width, where a row's detail opens, the Evidence page, how the window narrows, the words it uses and what each colour role means. What one place shows is on that place's page.

## The parts

- The window is the sidebar and the centre. A thread adds its side panel on the right. Nothing else opens a side panel, and outside a thread there is no panel, no panel toggle, and the panel's shortcut does nothing.
- The centre holds one thing: Today, a place, the [Rollout page](spi-code-rollout.md), Evidence or a thread.
- Panes are flush. Each is a full-height column that meets its neighbour at a 1 px line. A place never sits inside a card; only a separate object, such as a tile, a chip or a card, has its own border. The Rollout page is one such card with its activity below it.
- Find or ask (⌘K), the scope picker and [Settings](spi-code-settings.md) (⌘,) open as dialogs over the current place and close without changing it.
- Page content is padded and at most 960 px wide, left-aligned. Today's Forks tab and a thread take the full centre width.

## The top row

- One row, 44 px tall. Each pane draws its own part of it from the window's top, and the parts share one rule under them. The row never grows a second line, so a refresh never changes its height.
- The empty space in every part drags the window. At 740 px at least 48 px of it stays free, and the end controls never wrap.
- The sidebar's part holds the macOS window controls, SPI Code in muted ink, and the sidebar toggle (⌘B) at its right end. While the sidebar is hidden or off-canvas the toggle moves to the start of the centre's part, after the window controls.
- The centre's part holds the view's title, then what the view puts at its end. Today and Upstream follow their title with the sweep's date, and Today keeps its title on every tab. A service's title is the fork's name, which opens its repository menu.
- The end holds the amber "n not read" pill when the view has something not read; it opens Evidence. On a service the pin control comes last. Today, its tabs, Upstream and Rollout have no pin control. On Rollout the end holds the Auto switch. In a thread the end holds the thread's card and side panel buttons ([threads](spi-code-threads.md)).
- Below 800 px of centre, what follows the title hides and the title ends in an ellipsis. The pill and the pin control stay.
- On Windows there are no controls on the left, so SPI Code starts the row. The caption buttons sit over the right of whichever part ends the row, the centre's or an inline side panel's, and that part pads clear of them.
- While a sweep runs, a 2 px line runs under the whole row, with the sidebar shown or not, filled by the share of sources settled. With no progress read there is no line. Nothing else sits under the row.

## The repository menu

- A page that is home to one repository names it once, and the name opens its menu. On a service the name is the title; on Today's Template and Stack tabs it starts the first line under the tab row.
- The menu holds owner/name as core read it, GitHub's Code, Pull requests, Issues, Actions and Security, the upstream project on GitLab when core read it, then Copy clone URL. It has no counts and no local items.
- Until core reads which repository it is, the name is plain text with no menu.
- ⌘⇧G (Ctrl+Shift+G) opens Code for the repository the open page is home to.

## The tab row

- Today, a service and Upstream draw a tab row under their head. It ends in New thread: the Copilot mark alone, with the scope it starts in, in words, as its tooltip and accessible name. The words are in [threads](spi-code-threads.md).
- The row stays at the top of the pane while the tab's page scrolls under it.
- When the tabs do not fit, the row scrolls, fades at the edge with more past it, and keeps the open tab in view.

## The sidebar's frame

Top to bottom: its part of the top row; Find or ask (⌘K) with the New thread button beside it (⌘N), which opens the scope picker; Today, Rollout while there is one, and Upstream; a thin rule with no label; the services; Other threads while it holds one; the Settled list; the notice slot; the footer. The rows, their marks, pins and folds are on [Today](spi-code-today.md).

- The footer is 44 px tall: the gear at its start and the sweep at its end. The gear opens Settings, and carries a dot only when a tool in Settings is known to need the operator: amber, or red when a tool failed. It reads the same rule as the Settings chip.
- The notice slot above the footer holds one band. A pin's "Unpinned partition · Undo" keeps the slot for its 8 s; a ready update's band waits until Undo clears, and is neither lost nor stacked beside it. While the sidebar is out of sight the Undo notice shows at the window's bottom left instead.
- While the sidebar is hidden or off-canvas its toggle carries one dot: error when an Interrupt is open, a sidebar mark is error or the sweep failed; otherwise warning when a mark or the sweep is warning; otherwise work while a thread's job runs. Error wins, then warning. While jobs run the toggle's name counts them, so the dot is never the only sign. An unread sweep adds nothing. The dot reads only what the sidebar itself would show.

## The footer sweep

- A plain button: a toned icon, and words only when something is wrong. A fine sweep is a muted refresh icon alone. A failed source wins over one put off, which wins over one incomplete, cut or stale, which wins over fine: red alert with "1 failed", or amber alert with "1 put off", "1 incomplete" or "1 stale". A running sweep shows a spinner and how many sources are done; before any snapshot it reads "First sweep", and "First sweep stopped" when that sweep stops.
- Its full sentence ("Last read 08:58 · 1 failed · next 09:03") is its tooltip and its accessible name.
- It opens a popover upward: the sweep time and next sweep, the sources that are not fine with their state, then Sweep now and Evidence. While a sweep runs it shows the sources settled so far in place of the list.
- Evidence in that popover opens Evidence for what is open, or for the whole sweep with nothing open. Before the first snapshot it scrolls Today's first-sweep list into view.

## Panes and width

The centre keeps at least 520 px, and a thread's conversation keeps at least 480 px beside its side panel. The window is never narrower than 740 px.

The window opens at 1240 by 840 px, held inside the screen's work area: the narrowest width where Today's flow and tab row each sit on one line beside the sidebar at its default width. Narrower, the flow folds Main and Environment under its lanes and the tab row scrolls.

| Pane | Default | Least | Most | Double-click |
|---|---|---|---|---|
| Sidebar | 232 px | 200 px | 320 px | Back to 232 px |
| A thread's side panel | 400 px | 280 px | 55% of the window | Back to 400 px |

- A pane's edge is an 8 px target over its 1 px line. On hover, focus or drag the line turns accent and the cursor becomes a column resize.
- Each edge is a focusable separator that announces its width, least and most. Arrow keys move it 16 px, Shift with an arrow 64 px. A drag stops where the centre would fall below its least width.
- The width a drag ends on is the pane's preferred width, kept on this machine with whether the sidebar is open. The displayed width can be narrower than preferred without changing what is kept.

The budget folds panes by the width left for the centre, not by one window breakpoint. It is decided again on window resize, on opening or closing a pane, and when a drag or arrow step ends.

1. In a thread, the side panel narrows toward 280 px so the conversation keeps 480 px.
2. When the window less the sidebar cannot hold 480 px and 280 px, the side panel opens as a sheet over the window's right edge, below the top row, at its preferred width and at most the window less 48 px. A sheet closes with Escape or its close button and returns focus to what opened it.
3. When the window less the sidebar is under 520 px, the sidebar goes off-canvas behind ⌘B and its toggle. Outside a thread, at the default width, that is below 752 px.

The side panel's tabs share its part of the top row.

- Only the tab in view has a close. It sits apart from the panel's own controls, which a line separates at the end of the row.
- A tab too long for the row shortens its name, never its time, its commit or its running mark. After that the tabs scroll sideways, and the one in view stays in sight.
- The arrow keys move between tabs. Closing one moves focus to the tab that takes its place, and closing the last closes the panel.
- Escape closes the panel and returns focus to what opened it. It never stops a job.

## Where a row's detail opens

Outside a thread nothing opens to the side. A row's detail opens in one of four ways, and each place's page says which of its rows use which.

- A card: a row's headline, pill or cell shows a card on hover, keyboard focus or a click, which pins it. It stays while the pointer or focus is inside it. Escape or a press outside closes every open card, and Escape returns focus to the trigger. A card is at most 600 px wide, stays inside its pane, opens above its trigger for a row low on the page, and fits again when the window or pane resizes.
- In place: a row opens under itself, in the same column grid, so the table keeps its alignment. Clicking it again, Escape or a click elsewhere closes it. A command opened in a thread's conversation is the exception: its card stays open until its row is clicked again or Escape is pressed with focus in it, and several can be open at once.
- A popover: a mark on a place opens the one shared popover shell: 420 px wide, or the window less 24 px. It hangs 6 px under what was clicked, flips above when only that side fits, and otherwise takes the roomier side with its own scroll. It stays 12 px inside the window and, when its anchor scrolls out of view, waits at the nearest edge rather than closing. Focus moves in and returns to the opener. Escape, its close button or a click outside closes it, except a click on a control that acts on what is open, such as the footer sweep or Ask about this.
- A page: Evidence opens in the centre.

An opened row, a card and a popover say only what the row does not: the next step, the cause, the steps in order when there are two, and the source pills. A popover adds a title, because its subject is not otherwise on screen. None has tabs or labels above values, except an opened command card, which shows its command and, when both printed, labels its stdout and stderr. A bar on the Rollout page opens none of these: its facts, each with its label, take a strip inside the card.

## Evidence

Evidence is a page in the centre that says how SPI Code knows what it shows.

- It opens from a "n not read" pill or mark, from ⌀ on a place, or from the footer sweep. The pill in the top row opens what the whole view did not read.
- For a selection it lists what was not read first, then the reads behind it with their times, then the areas core attributes, and offers "Whole sweep ›". With nothing selected it shows the whole sweep: each source's mark, name and one phrase, with a muted cause line under a partial or failed one.
- "‹ Today", or the place it came from, returns to that page with the same row, card or popover open.
- Every read a sweep makes falls under a source, so the sources' times add up to the sweep's. Run history, Rollout page, Release lines and Older syncs follow the areas; one with nothing to read says why. A source that failed or was put off after reading for a second or more says how long it took.
- A source that took reads from an earlier sweep says how many of its reads were cached, out of how many, and never the oldest one's age as its own. A read made earlier in the same sweep is not cached.
- A failure is said once, in one tone. A source with no read says "not read yet", never zero.
- After a failed or partial read its button reads Read again, a normal sweep that reads every due source, failed ones included.

## Words

- No word that does not do work. A mark's sentence is its hover and its accessible name, so no icon or colour is the only thing said.
- Nothing to say when fine, and a count of what is not. A summary never says more than its source. A turn's line counts the commands folded into it even when all went well, since a command run on the operator's sign-in is an action; a group says "Ran" only when every command in it started.
- Core's verb names, error codes and internal names never reach the operator.
- A feature that is not there takes no space: no "not available yet" sections. [Cut a release](spi-code-releases.md#cut-a-release) is the one exception.
- Times are local 24-hour clock times, with a relative hint for times ahead. An expired time is never shown as a promise.
- A link pill opens its source in the browser and does nothing else. ⌘↵ in an opened body opens its first pill. Only HTTPS GitHub and community.opengroup.org links open.

## Colour roles

Two palettes, Neutral (the default) and Warm, each in light and dark. The theme follows the system unless Settings pins one, so the window has four looks, and every role is defined in all four. A component names a role and never a colour of its own.

| Role | Means | Used for |
|---|---|---|
| surface | The centre | The centre and its part of the top row, cards, rows, popovers, Find |
| sidebar | The sidebar | The sidebar and its part of the top row |
| chrome | Around the work | A thread's side panel, tiles, a popover's foot |
| surfaceRaised | Chosen | The open row, the operator's own messages |
| border, borderSoft | Edges | Pane lines, the top row's rule, card outlines, table rules |
| text, textStrong | Reading | Body text and titles |
| textMuted | Secondary | Reasons, the idle sweep, every sidebar icon, toggle and pin control |
| placeholder | Labels | Group labels, stamps, counts |
| accent | Selected or primary | Selection, the primary action, focus rings, the progress line, the sweep's spinner |
| error | Stopped | Blocked, a stopped sweep or read, a failed read, a red count, the error dot; a command the operator stopped is grey |
| warning | Needs you or not whole | To do, stale, cut or not read, an amber count, the warning dot |
| success | Proven good | A check that is earned, applied, merged |
| work | Under way, needs nothing | Running marks and refresh while work runs |
| agent | Copilot | Copilot's marks, messages and proposals |
| upstream | From upstream GitLab | A GitLab MR pill, Upstream's near-sync clock, a thread's upstream station; never an item in the SPI system |
| lane-spi, lane-upstream, lane-tests | Security's three lanes | Fills for Shipped SPI code, Shipped upstream code and Tests, tooling and settings; never text |
| onFill | Text on a fill | Text on a filled accent, error or warning |

- Every text role meets 4.5:1 as small text on every surface and on its own tint. A tone that falls short takes a darker text variant. A test checks every pair in all four looks.
- upstream stays apart from agent and every other role under protan and deutan simulation, because the two share a family.
- Icons are one small set of line drawings after Lucide, plus a few Primer Octicons, inlined as SVG in the current colour. No icon package is bundled.
