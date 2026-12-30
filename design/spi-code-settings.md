# Settings

The Settings dialog holds Readiness, Models, Sweep, Appearance and About. What the host sends (setup state, sweep status, update status) is defined in the [PRD](spi-code-prd.md).

The rule for every section: a word when a thing is fine and one line when it is not. No paragraph explains the app, no state is said twice, and a fact that only matters when asked (a read time, a duration, a host reason) sits in the hover and in the accessible name.

## The shell

- The nav starts with the title "Settings", then one item per section with its icon: Readiness, Models, Sweep, Appearance, About. There are no group labels and no version in the nav.
- The Readiness item carries a count pill, an alert icon and the number of tools that need the operator. It is amber, and red when one has failed. It shows whichever section is open, so a problem is never hidden behind another section. Ready and checking rows are not counted.
- The header holds the section's name as its heading and Close. Models adds its counts before Close. Each section's own action sits in the section (Check all, Sweep now, Check for updates), never in the header.
- In a narrow window the nav becomes the labelled select picker ("Readiness ▾"). While another section is chosen, the Readiness count shows beside the picker as a button, "Readiness ⚠ 2", that opens Readiness.

## Readiness

One card titled Tools, with Check all at the heading's end. Check all's hover reads "Last manual check: 11:08" once a forced check has run. While it runs the button reads "Checking"; a request that did not send reads "Check didn't send" beside it.

Each tool is one row with its name, its version and a check when it is ready. A ready row has no second line. A row's hover carries the host's reason as it was sent.

A row that is not ready has one line in amber, or red when it failed, and one action:

| State | Line | Action |
|---|---|---|
| Checking, before the first answer | Checking | none |
| Missing | Not installed | Install |
| Installing | Installing, over an indeterminate bar (the host sends no percent) | none |
| Needs update | Needs update | Update |
| Failed | Failed · the host's reason | Try again, which repeats the row's own action |
| Signed out (gh, Copilot) | Signed out · GitHub not read (gh); Signed out · threads can't start (Copilot) | Sign in |
| Scope missing (gh) | Needs workflow scope; Needs repo and workflow scopes when both are missing | Sign in again |
| Starting sign-in | Starting sign-in | the button, disabled |
| Browser sign-in | Enter this code at github.com, the code | Copy code, Open github.com ↗, Cancel |
| Sign-in failed | the host's reason, such as "gh sign-in did not complete." | Try again |
| Another row's sign-in is running | Waits for the gh sign-in below (Copilot); Waits for the Copilot sign-in above (gh) | none |
| No Copilot seat | No Copilot seat on this account | Check again |
| Classic token (gh) | Classic ghp_ token · remove it, then sign in to gh in your browser | Check again |
| Copilot while gh holds a classic token | Waits on gh | none |

glab signs in with a token, inline under its row: the line "Signed out · Upstream GitLab and radar not read", a password field labelled "GitLab token" with no placeholder, Sign in, then "Needs api or read_api scope" and Create token ↗, which opens community.opengroup.org's token page. A rejected token shows the host's reason under the field ("GitLab did not accept that token.").

A banner shows only while Watch is not ready. It names what Watch still needs in the host's words ("Watch needs gh"), or the host's `disabledReason` when no row holds the reason. On first launch, once Watch turns ready, the banner turns green: "Watch is ready" with Go to Today. Readiness does not link to the GitHub budget; the budget is in Sweep.

## Models

Settings decides which of Copilot's models a thread's [model picker](spi-code-threads.md#the-model-picker) lists. A star or a switch here changes the picker, and a star there changes this list.

- The counts in the header read "12 shown · 10 hidden". They count only models the account can use, and are absent until the list is read.
- New threads start on lists Copilot Fusion and the shown models. Its default is Copilot Fusion High, including a saved Auto choice. A named model starts at its own default reasoning level. If the account can no longer use a chosen named model, new threads start on Copilot Fusion. The [model picker](spi-code-threads.md#the-model-picker) shows the Fusion levels available to the account.
- Shown models come first, each with its star, its name and a switch that is on. Makers keep the order Copilot first lists them, and each maker's families and versions run newest first.
- Hidden follows, muted, each with a switch that is off and no star. Hiding a model takes its star, and moves New threads start on to Copilot Fusion if it was that model. A new model shows until it is hidden. A thread already using a hidden model keeps it.
- Not enabled for this account is kept apart from Hidden: the operator did not hide these and cannot switch them on here. It has no switch and no star, and one link, GitHub settings ↗. A model Copilot sends no policy for is enabled. A policy the app does not recognise puts the model under Not known whether enabled.
- Opening the section reads the list again. Before a first read it says "Copilot's models are not read yet". A read that fails says "Couldn't read Copilot's models" with Try again and the host's reason on hover; when an earlier list is still shown it says "Couldn't read Copilot's models again".

The choices are kept on this machine, by model id.

## Sweep

A Schedule heading with the section's action at its end, three tiles, and Sources.

- Last sweep is this session's last sweep time, "—" before one ends. Its second line shows only a problem: "1 source failed", "Stopped" for a cancelled or failed sweep, "Not saved" when it failed while saving. Its hover gives the duration.
- Next sweep is drawn only while Watch is ready, no sweep runs and `nextSweepAt` is still ahead. Its hover reads "Also after wake if due".
- GitHub budget is the points left with "points · resets 11:18". Below the floor it turns amber: "below 100 · reads wait until 11:18". It reads "—" when the host has not reported a budget, and never shows an expired reset time.

| State | Drawn |
|---|---|
| Idle | Sweep now |
| A source failed, or the sweep stopped or was not saved | Read again (primary), which sends `sweep.request` without `now`; "View sweep →" beside it for a stopped or unsaved sweep |
| A source failed because a tool is signed out, or Watch is not ready | Open Readiness → beside Sweep now |
| Running | "Sweeping", or "First sweep" before any snapshot, disabled, with View live sweep →; never a count of sources |
| Just swept, within the force cooldown | "Sweep again at 11:16", disabled |
| Host disconnected | "Reconnecting to the host" beside Sweep now, disabled |
| The request did not send | "Sweep didn't send" beside Sweep now |
| Requesting, or waiting for the saved sweep | the button, disabled, with no words |

A sweep cut only by the budget limit keeps Sweep now.

One row per cadence, from `schedule`: "Every 5 min", "Every 30 min", "Every hour". Cadences of equal length share a row. The sources follow as plain text joined by " · ". A healthy source's read time ("Read 11:15") is its hover and focus text. A source that is not fine says so inline after its name, in its tone, with the host's reason on hover and focus:

- not read yet
- read in part
- failed · showing 10:20
- failed · nothing kept
- last read 09:50 (older than twice its interval)
- waits for budget
- waits for next sweep
- glab signed out

A source with no read says "not read yet", never zero.

## Appearance

Two groups of cards, with no helper text.

- Theme: System, Light and Dark, each previewed in the selected palette.
- Palette: Warm and Neutral, each previewed light and dark.

Each card is a native radio. Focus and selection read apart.

## About

A card with the app icon, "SPI Code", the version and commit ("0.2.0 · a14632a") as a button that copies them and reads "Copied", and Check for updates, which is not drawn while an update is downloading or ready. Under it, one status bar:

| State | Bar |
|---|---|
| Not checked | Not checked yet |
| Up to date | ✓ Up to date · checked 10:24 |
| Checking | the button reads Checking; the last answer stays |
| Downloading | Downloading 0.2.1, a bar and 42% |
| Downloaded | 0.2.1 is ready, Restart to update |
| Restart with turns running | "2 turns in progress will be stopped", or "Turns in progress may be stopped" when the count is unknown; Restart now and Not yet |
| Restart refused | Didn't restart · 0.2.1 is still ready, Restart to update |
| Install failed | 0.2.1 couldn't install, Release page ↗ |
| Download failed | Couldn't download the update |
| Check failed | Couldn't check · the reason |
| Off | Updates off · SPI_CODE_DISABLE_AUTO_UPDATE is set, or Updates off · and why, such as "this is a development build" |

Below the card, two link rows: Release notes ↗ (absent in a dev build) and Third-party notices ↗.
