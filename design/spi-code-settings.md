# Settings

The Settings dialog has two tabs, General and Models. What the host sends (setup state, update status) is defined in the [PRD](spi-code-prd.md). The sweep lives in the sidebar footer and on the Evidence sweep page, not here.

The rule for every part: a dot and a word when a thing is fine, and one line when it is not. No paragraph explains the app, no state is said twice, and a fact that only matters when asked (a commit, a read time, a host reason in full) sits in the hover and in the accessible name.

## The shell

- The dialog is 760 by 680, smaller only when the window is. The header holds "Settings", the two tabs, the chip, and Close. There is no sidebar and no section picker.
- The chip sits at the top right, left of Close. It reads "N tools need you" ("1 tool needs you"), amber, and red once a tool has failed. It is absent when nothing needs the operator. On Models it is a button that opens General.
- The chip counts amber and red rows only. Ready, installing and waiting rows are not counted. The chip, the rows and the sidebar's Settings dot read one rule, so a row is counted exactly when its dot is amber or red.
- On first launch, once git and gh are ready, a green chip reads "Watch is ready" with Go to Today. While rows still need the operator, a second chip beside it reads "N tools still need you", red if one failed. The green chip stays until Settings closes; closing it then lands on Today. After that, an all-ready General has no chip.
- Cmd-comma and the footer row reopen the tab Settings last showed, General the first time. A link to a tool or to About, and the first not-ready state, open General. The model picker's Choose models… opens Models.
- Below an 808 px window, the green chip keeps its dot and Go to Today and drops the words "Watch is ready", so both chips, the tabs and Close stay on one row. A screen reader still hears the words.

## General

General holds Tools, then Appearance, then About. In every state it fits the dialog with no scroll, except while a gh device code shows, which scrolls about 40 px.

### Tools

One card titled Tools, with Check all at the heading's end. Check all's hover reads "Last manual check: 11:08" once a forced check has run. While it runs the button reads "Checking". A request that did not send reads "Check didn't send" beside it.

Every launch waits for git and gh, including a fresh check of repository access. Before the first answer, gh reads Checking. The first setup state already includes the result, so a refusal opens General. With a saved snapshot for this fleet, Watch can start while glab and the Copilot seat are still answering. Without a snapshot, the first sweep also waits for both answers. Only git and gh gate Watch. When the operator fixes the blocker, Watch starts once and the green chip offers Go to Today.

After sign-in and scope checks, gh reads the stack and template repositories in parallel, with ten seconds for the pair. A 401 means Signed out. For a 403 or 404, the host looks for GitHub's request ID and checks for a rate limit before interpreting any SSO header. A 403 with SSO requires authorization. Other access refusals (403 or 404) name the repository.

A timeout, network error, server error, rate limit or 403 or 404 without GitHub's request ID leaves access unchecked. Without a snapshot, Watch waits. With one, gh stays ready. A previous refusal for the same credential stays visible and keeps Watch off through an inconclusive retry. The host retries unchecked and refused reads on each refresh until both repositories answer 200. Check all retries immediately.

The host remembers success for the active account and token fingerprint during this launch. It uses whichever part is available, or one shared entry if neither is known. Check all and a completed gh sign-in force a fresh check. Changing account or token also checks access again.

Each tool is one 52 px row: its icon, its name, its version in mono, and under the name a dot and a word. A row's hover carries the host's reason as it was sent. Only one button sits at the row's right.

| Dot | Meaning | Examples |
|---|---|---|
| Green | Ready | Ready |
| Amber | Something to do, with the fix as the row's button | Not installed · Install; Needs update · Update; Signed out · GitHub not read · Sign in |
| Red | Failed: the host's reason on one line, clipped, the whole of it in the hover | Failed · gh auth status did not answer within 30 seconds… · Try again |
| Grey | Waiting on another row | Waits on gh; Waits for the gh sign-in below |
| Spinner | The host is working | Installing; Starting sign-in; Checking the token |

| State | Line | Action |
|---|---|---|
| Missing | Not installed | Install |
| Installing | Installing, with a spinner (the host sends no percent) | none |
| Needs update | Needs update | Update |
| Failed | Failed · the host's reason | Try again, which repeats the row's own action |
| Signed out (gh, Copilot) | Signed out · GitHub not read (gh); Signed out · threads can't start (Copilot) | Sign in |
| Scope missing (gh) | Needs workflow scope; Needs repo and workflow scopes when both are missing | Sign in again |
| Access unchecked on first run (gh) | Could not check whether gh can read the program. Trying again. | Check again |
| SSO required (gh) | Azure's SSO has not authorized this gh sign-in | Authorize opens GitHub's link, or the repository owner's GitHub SSO page when the header only lists organizations. The row names that owner. It keeps Authorize after a failed gh sign-in. |
| No access (gh) | This account cannot read Azure/osdu-spi-stack (names the repository that refused the read) | Sign in again |
| Starting sign-in | Starting sign-in | the button, disabled |
| Browser sign-in | Enter this code at github.com | under it: the code on an amber chip, Copy code, Open github.com ↗, and Cancel as a ghost button |
| Waiting on the browser | Waiting for you to finish in the browser | Cancel |
| Sign-in failed | the host's reason, such as "gh sign-in did not complete." | Try again |
| Another row's sign-in is running | Waits for the gh sign-in below (Copilot); Waits for the Copilot sign-in above (gh) | none |
| No Copilot seat | No Copilot seat on this account | Check again |
| Classic token (gh) | Classic ghp_ token · remove it, then sign in to gh in your browser | Check again |

GitHub's authorization link can fail, so the SSO row has a second way in. Under its line, at 12 px: "Link didn't work? Open Azure SSO ↗, then sign in again. Use gh's GitHub account." The first link opens the owner's GitHub SSO page, which starts a browser session and needs no request from the header. The second runs the gh sign-in: GitHub gives a token access to an SSO organization when that session is active. The line goes away while a gh sign-in runs. It does not say which account gh uses, because no row shows an account.

Copilot is never installed from Settings. It signs in through gh, so while gh is missing, installing, failed or holds a classic token, Copilot reads grey "Waits on gh" with no action. While gh is only signed out, Copilot keeps its own Signed out line and Sign in, which runs the gh sign-in.

glab signs in with a token, inline at the right of its row: the line "Signed out · Sign in to check where you can push", a 160 px password field labelled "GitLab token" with the placeholder "Paste a token", and Sign in, which is disabled while the field is empty. Under them, at 12 px: "Needs api or read_api · Create token ↗", which opens community.opengroup.org's token page. A refused token clears the field: a red border, aria-invalid, the placeholder "Paste a new token", and the red line "GitLab didn't accept that token" in place of the hint. The row and the chip stay amber.

### Appearance

One card with two rows, each a label, one short line, and native radios drawn as small previews.

- Theme: "Light, dark, or follow your system." System is a mini window split light and dark across its diagonal, then Light and Dark, each drawn in the selected palette.
- Palette: "Warm paper tones or plain greys." Warm and Neutral, each a three-tone swatch.

Focus and selection read apart.

### About

One card: the app mark, "SPI Code", and under it the version in mono, then one status line. The version is a button that copies the version and commit. A faint copy icon always shows beside it, so copying shifts nothing, and the commit is only in its hover. A small third line holds "Third-party notices ↗". Check for updates sits on the card's right, with the last check time in its hover. It is not drawn while an update is on its way or ready.

| State | Status line | Right |
|---|---|---|
| Not checked | Not checked yet | Check for updates |
| Up to date | ● Up to date | Check for updates |
| Checking | the last answer stays | Checking, disabled |
| Downloading | Downloading 0.25.0, a bar and 42% | none |
| Downloaded | ● 0.25.0 is ready · Release notes ↗ | Restart to update, 136 px |
| Restart with turns running | ● Restarting stops 2 turns, amber, the full sentence ("2 turns in progress will be stopped") in its hover; "Restarting may stop turns" when the count is unknown | Restart now in amber, then Not yet, 136 px, where Restart to update was |
| Restart refused | Didn't restart · 0.25.0 is still ready | Restart to update |
| Install failed | 0.25.0 couldn't install · Release page ↗ | Check for updates |
| Download failed | Couldn't download the update | Check for updates |
| Check failed | Couldn't check · the reason | Check for updates |
| Off | Updates off · SPI_CODE_DISABLE_AUTO_UPDATE is set, or Updates off · and why, such as "this is a development build" | Check for updates, disabled |

Release notes appear only when an update is offered.

## Models

Settings decides which of Copilot's models a thread's [model picker](spi-code-threads.md#the-model-picker) lists. A star or a switch here changes the picker, and a star there changes this list.

- "New threads start on" is a 240 px select at the top, with "A thread can change its model at any time." It lists Copilot Fusion and the models switched on. Long names clip with an ellipsis. Its default is Copilot Fusion High, including a saved Auto choice. A named model starts at its own default reasoning level. If the account can no longer use a chosen named model, or it is switched off, new threads start on Copilot Fusion.
- "Copilot's models" follows: "Switched-off models stay out of the model picker. Starred ones go first." One card per maker (Anthropic, OpenAI, Microsoft and so on), each model with a teal star and a switch. Makers keep the order Copilot first lists them, and each maker's families and versions run newest first. There is no Hidden section and there are no counts.
- The list is settled when Settings opens. It holds the models shown when it opened, any switched on during the visit, and every hidden model while Show hidden is ticked. Switching a model off dims it in place, and it leaves on the next opening. "Show hidden" is a native checkbox, shown only when a model was hidden when Settings opened, and unticked on each opening. When every model is hidden: "Every model is hidden. Tick Show hidden to bring one back."
- Hiding a model takes its star. Switching it back on in the same visit returns the star to its place, unless the operator starred or unstarred it since. Starring a hidden model shows it. Each star is a button labelled "Star", "Unstar" or "Star and show", with the model's name. A new model shows until it is hidden. A thread already using a hidden model keeps it.
- A footnote names models the account cannot use: "Gemini 4 Neon and Grok 5 aren't enabled for this account · GitHub settings ↗". A model Copilot sends no policy for is enabled. A policy the app does not recognise gets its own footnote: "Whether X is enabled for this account isn't known · GitHub settings ↗".
- Opening Models reads the list again. A read that fails while an earlier list is shown puts an amber notice above the list, "Couldn't refresh Copilot's models. Showing the list from today, 08:12.", with the host's reason in its hover and Try again; the list stays. With no list at all the select is disabled but keeps the saved model, and a dashed card reads "Couldn't read Copilot's models" with an amber dot, "Copilot didn't answer. Your favourites, hidden models and start-on model are kept.", and Try again. Before Copilot is set up the select is disabled and reads "Set up Copilot first", and the dashed card reads "Copilot isn't set up yet", "Its models appear here once Copilot is signed in.", with "Set up Copilot in General".

The choices are kept on this machine, by model id.

## Colour

Light and dark themes, in both palettes. Words in a tone sit on that tone's gated surface: an amber row's words on an amber tint, a red row's on a red tint, the chip's on its own tint. Host reasons are shown as the host sent them, except where the window already keeps its own words for one.
