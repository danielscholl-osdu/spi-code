# Place popovers

Releases, the service pages and the Template open what is clicked in the shared Popover through `usePlaceOpening` in `components/place/opening.tsx`. Spread `opener(selection)` on a control to make it open and close that selection; a Place item reports its id to `openItem`. The anchor is the clicked control, else the place item, else the first `[data-opens]` on the page and then in the document, because a place's head actions draw in the shell's title row outside the page.

`itemContent` tells an item's body: a Today member's reading when the item is on a line, else the item's own, else its repository row. `timed` reads the instants core writes in the body's words as local times.

A service station that is a Line column opens that Line cell with `cellOpening`; the release review, which has no column, opens its own body.

The Template's Details repository lines are static. A saved `rline` selection (a line of the retired Repositories table, `<repository>|<line id>`) is moved by `views/template/rline.ts` to the fork's Forks row when Forks draws that PR, else to the service page's PRs and issues row; osdu-spi's line opens the Template tab at the row that draws it, opened and focused, or at the top when none does; osdu-spi-stack's opens the Stack tab and keeps the selection.

The palette (`store/watch.ts`) and the tray or notification route (`app/destination.ts`) still select into the Detail panel; they are not views.
