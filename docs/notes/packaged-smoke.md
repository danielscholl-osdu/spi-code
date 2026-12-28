# Packaging and the packaged smoke

How `package:mac` and `package:win` stage the app, what the smoke captures and measures, its time budgets, and the listener scan.

`package:mac` copies the workspace manifests and tested `pnpm-lock.yaml` into
staging and installs production dependencies with `--frozen-lockfile` before
adapting the manifests for electron-builder. A manifest/lockfile mismatch fails
packaging. Manifest discovery uses pnpm's workspace patterns and exclusions rather
than a separate directory list. Since pnpm 12 reads `nodeLinker` only from
`pnpm-workspace.yaml`, staging copies that file unchanged. The packaged smoke test runs the app extracted from
the generated ZIP, including the shipped runtime handshake, rather than the
builder's app directory.
Set `SPI_CODE_PACKAGE_TIME_SCALE` to a number from 1 through 10 on a slower
packaging machine. It multiplies the generated-watch, production install,
electron-builder, archive, sandbox-probe and packaged-smoke limits, including
the smoke's host-message wait. The default and CI value are 1, so their existing
limits do not change.
On Windows, packaging runs pnpm the way it was started: `npm_execpath` is a
JavaScript CLI that node runs, or a native `pnpm.exe` (the winget install) that
runs directly. Every Windows PowerShell it starts, including the sandbox probe's,
runs from `System32\WindowsPowerShell\v1.0` with `PSModulePath` set to that
folder's `Modules` and `Program Files\WindowsPowerShell\Modules`; under
PowerShell 7's path, 5.1 loads 7's `Microsoft.PowerShell.Archive` and
`Expand-Archive` fails (spicode-30wt).
The staging project receives only the target platform's checked-in ICNS or ICO.
Before the runtime smoke, packaging compares the extracted app's native icon
resource to that asset and records its frame sizes and hash; Windows checks both
the app executable and NSIS installer so a default Electron icon cannot silently
replace the production artwork. The optical SVG masters and reproducible export
commands are documented in `assets/icons/README.md`.
Before starting the host proof, it renders `fixtures/watch/snapshot-1106.json`
at 1440, 900 and 740 x 800 content bounds and pins the app's Appearance selector
to light and dark. `build/package-<mac|win>/views/` holds a PNG per shot, a side-by-side
`index.html` review report and a copy of the window layout design. `smoke.json.views`
lists every surface/viewport width/appearance combination, its image and DOM
qualifier evidence, and its measured geometry. Missing combinations fail.
Every surface also measures the viewport, document scroll size and visible pane
envelope. Its left, right and bottom edges must meet the window, and the page
must not scroll in either axis. The wide four-pane probe checks individual
adjacency and edges; each header spans its pane's interior width, excluding only
the divider border, never a scrollbar gutter.
Settings includes first-launch Readiness over the Watch gate, failed glab sign-in,
ready Readiness and Appearance. The smoke pins its renderer clock to Nov 6,
09:04 America/Chicago, including `checkedAt`, so the Checked time and reset hint
are the same on both platforms and in both test time zones.
Sign-in requests are intercepted in the smoke-only preload path: no live token,
sign-in or tool probe is used. Dedicated probes measure flush panes with 1 px dividers, and Settings' 820 x 560
maximum and 24 px edge margins. Today, Detail, the four panes, 20 services and the
sidebar open and hidden run the top-row rules at every width: every visible pane and its header
start at the window top, each header is 44 px across its pane's interior, and the
rules under them are 1 px on one line. Every top-row target sits on the row, outside
the drag shape and inside the titlebar area Windows reports beside its caption
buttons; there is exactly one sidebar toggle and one right-panel toggle (none while
Detail is a sheet), the centre keeps a contiguous 48 px drag span, and at every width the
capsule ends within 1 px of its end position: the row's 8 px gap before the right-panel
toggle in the centre, or before the centre's end padding when the toggle is not there. Only the
20-service probe, Upstream's states (`smoke-upstream.ts`) and storage's Security rows (`smoke-service-lists.ts`, since the Nov 6 sweep read no alerts) vary the projection; hand-made rect mutations exercise
each failure rule in unit tests. The existing smoke artifact uploads all evidence on
both platforms. Once per packaged run, in light, the renderer breaks three rules for
real (the Detail header 4 px low at 1440, the
centre's no-drag hole under the sidebar toggle removed at 740, and the centre's row given
back its two equal side columns, centring the capsule, with the sidebar hidden at 1440), records each expected
rejection in `rejectedGeometry`, then restores and re-measures before capturing.
Missing rejection evidence fails.
The fixture clock, pane preferences and sign-in interception
are removed before the host proof, so they cannot affect its persisted-snapshot
and supervision checks. The whole capture matrix runs inside `SMOKE_TIMEOUT_MS`.
Settings → Sweep adds idle, sweeping, saved-with-a-failure and Watch-not-ready
surfaces; Evidence adds idle and sweeping headers. Schema-valid status, progress
and snapshot fixtures pin future next-sweep and budget-reset times. A single
description of each sweep supplies its source outcomes, observations, retained
reads, area envelopes and supplemental provenance. A source not due is skipped
and keeps its earlier observation. Running captures retain the last committed
snapshot and completed source list separately from the live sweep's progress;
in-flight reads do not become saved observations before commit. The named
header, schedule and control must fit inside the panel and viewport. At 740 px,
the native picker selects Sweep and every cadence and labelled last-read cell
sits below its source. Consecutive Sweep states reuse the renderer with increasing
snapshot cursors rather than reloading it. Every new surface also checks its
interactive targets against Electron's drag shape. Settings requires its full
backdrop to be clear of drag rectangles; Evidence includes its backdrop when
presented as a sheet. The separate nine-overlay probe still loads once and
resizes each open overlay through minimum, launch and wide sizes.
Seven first-sweep surfaces add a running list with failed sign-in and budget deferral,
throttling, stops while reading and while saving, a place before its first snapshot,
the retained list in Evidence after hand-over, and a refresh over the older brief.
Each joins the same width/appearance matrix and runs the window edge, page scroll
and visible pane header rules. First-sweep state copy is recorded in the qualifiers;
Open Settings, resume and retry times, the cut count and the refresh count are required.
Evidence groups failed reads by window source and cause, naming the affected
fleet ids in the Sources list's two-column row form. Causes use window words;
core's diagnostic text is available on an aria-hidden mark's hover, never inline
or as the row's accessible name.
Repo-backed records without an area use the forge's window source.
Known recorded sources map explicitly to their window source: release collectors to
Release lines, sign-in tools to Sign-in, and local saves or discarded caches to
Local state or Saved reads without a service list. Unknown sources use Other reads.
Pin keys lose their version before naming a fleet id.
The retained Evidence capture scrolls Failed reads away from the panel's edge:
end alignment can round a quarter pixel outside the panel at CI's 1x display scale.
After paint it records and asserts both bounds and exact row wording under the
`failed-reads` geometry rule, independently of time formatting or the clock.
The screenshot phase precedes host startup, so these schema-valid `sweep.progress`
fixtures use the same smoke-only preload channel as `view.snapshot` and `setup.state`,
not the real host progress feed. The later persisted-snapshot and supervision proof
starts only after removing fixtures.
The launcher's child-process hard limit (`apps/desktop/src/smoke-launch.ts`) and
the in-app smoke watchdog (`apps/desktop/src/index.ts`) both use `SMOKE_TIMEOUT_MS`,
480,000 ms at package time scale 1 in `apps/desktop/src/smoke-report.ts`. Both limits must allow the capture
matrix, overlay checks and host/runtime proof to finish: raising only one leaves the
other able to terminate a healthy run. The launcher starts its deadline first, so it SIGKILLs a stuck app before the later-starting in-app watchdog can report.
The non-smoke proof watchdog stays at 120,000 ms. Per-DOM waits and all
geometry/image gates are unchanged.
Each section logs `Packaged smoke <section>: <s> s, <s> of 480.0 s since launch` (launch, each
capture group, the 1440 status, sweep and Find captures, Today mornings, the overlay drag probe,
rendered contrast and the host proof), and the launcher logs `Packaged smoke passed in <s> of
480.0 s`, or `failed after`, so any CI log shows the margin on both platforms.
The smoke window is hidden. On Windows it soon draws one frame a second, and each `rendered` wait
for two painted frames then costs two seconds; `setBackgroundThrottling(false)` does not change
that, while a running capture does. `captureSmokeViews` keeps a 64 px CDP screencast running for
its whole matrix and stops it before the contrast pass and host proof.
Today is also captured on the calm, busy and bad mornings (`snapshot-calm.json`,
`snapshot-busy.json`, `snapshot-bad.json`, each passed by its own
`--smoke-views-<morning>-fixture` flag) at 1440 and 740 px in both appearances, and
with Detail open at 1440 px. Each image holds Today's whole pane: the pane is captured
strip by strip as it scrolls and joined, and each shot records its blocks' positions
in the image, the decision.md sections it answers to, and, on the bad morning, the
not-read chip's title.
Missing shots, images smaller than 640 x 400 or 1024 PNG bytes, or images
with 99.5% of pixels in one 4-bit-per-channel RGB bucket fail the smoke.
Every shot must carry the top row's sweep line (first-sweep captures carry its
running or waiting form); Today, Upstream, the selected
Detail's place and the affected service must also carry their failed-read or
truncation qualifier. The sweep segment opens a popover, so probes reach the sweep's
Evidence through its Evidence button (`openSweepEvidence`); at 1440 px
`views/sweep-states-<appearance>.html` holds the segment idle, stale, failed, sweeping
and open. The report names the corresponding window-design section;
the reviewer records match or mismatch per surface on the bead, not the smoke.
The listener scan checks the main pid and every app descendant, including the
Copilot runtime before it stops. Each scan takes one socket snapshot (`lsof` on
macOS, `netstat -ano` on Windows), followed by one process-table snapshot (`ps`
or CIM). Start times exclude stale parent links and reused pids; exited
processes need no liveness probes. Both queries share an eight-second budget on
macOS and a 30-second budget on Windows. Windows CIM requests only process ids,
parent ids, command lines and creation times. Command failures (including timeout
SIGTERM) retry at most three times with a 250 ms backoff; each query gets at most
15 seconds within that shared deadline, allowing a cold runner more than the
former eight seconds. Invalid process rows, missing app processes and listeners
fail without retry. The runtime-report wait allows the scan budget plus seven
seconds; the host hello and whole-smoke deadlines are unchanged.
`smoke.json` records the runtime scan's `scannedPids` and `scanDurationMs` under
`runtime.listenerCheck`, alongside `processQueryAttempts`, the successful process
query's one-based attempt. Exhaustion reports the attempt count and command
failures. `scannedPids` lists only the pids the socket snapshot
sampled, never the scan's own `ps` or PowerShell, and the packaged gate fails
unless it holds the main, host, runtime and renderer pids and the duration is
under its platform's shared budget. The scan runs after the handshake, without extending
the host's hello deadline.
Runtime staging excludes compiled `*.test.*` files and `smoke-launch.*`, including
their declarations and maps, across the desktop and bundled workspace libraries.
The watch fixture builders compile from `packages/host/test` to `packages/host/build`,
which is never staged; staging also drops any `snapshot-fixture` or `detail-feed`
module an older build left in `packages/host/dist/watch`.
The in-app smoke modules remain bundled, and desktop main imports `smoke-run.ts` only
under `--smoke`; the launcher runs from the build checkout.
The renderer's turn spike is a headless test harness in `apps/window/src/index.tsx`,
enabled only by `window.spi.proof` for packaged smoke and live proof runs. No page
renders a turn panel or composer; the harness still pings the host and starts one
turn per renderer load when the model catalog arrives.
Today draws the verdict only when its band is empty, so the busy, bad and acknowledged
captures read no headline; they count the open Interrupts as the Needs you cards plus
the Stops the line block and hold that count equal to the sidebar's Today count.
None of the smoke mornings holds the environment, so no packaged capture draws the
block; feed the packaged app a morning whose Held lane names an Interrupt to see it.
The supervision step pins services under the legacy `spi-code.sidebar.pins` key after
start; the pins store reads that key live while `.v4`, `.v3` and `.v2` are absent and migrates
its services into `.v4` once, so it must never persist the seed on read, and every smoke step that
writes `.v4` restores it (removes it when it was absent).
After the captures, `smoke-contrast.ts` measures every visible text on Today (Nov 6, its Forks tab,
its sweep popover and the three mornings), Upstream, the Line sheet, both Detail forms and Settings' three sections at
1440 px, in Warm and Neutral, light and dark, at rest and with every `:hover` target in the style
sheets forced through CDP. It composites each text's ancestors and fails under AA, on unmeasured
text, and on a view that measured nothing of its own; the exclusions are listed in the file and
counted in `views/contrast.json`. Text drawn over a non-ancestor background is unmeasured: hit
testing skips `pointer-events: none` layers. aria-hidden is not an exclusion: only glyphs with no
letter or digit are. Before the views, controls drawn on a temporary node (a 16% success tint,
white-on-white text inside aria-hidden, generated words) must fail, or the rule throws.
Each view is mounted once and shaded in place; Settings is shaded through its own Appearance radios,
which checks the in-place shading writes the same root attributes. It runs after the
screencast stops, so its waits watch DOM mutations rather than animation frames.
Today runs with a stopped service (entitlements) pinned under the `.v4` key, and fails unless it
measures that pin's sidebar word at rest and hovered, and Upstream's hovered count. The key is restored after the rule, since supervision pins under the legacy key.
Find or ask is the last view: its service results carry `data-pin-state`, which the collector
names in selectors, and the rule requires Upstream (no pin state or control), a pinned and the
highlighted unpinned result.
`views/find-pins-<appearance>.html` captures the same at 1440 px.
`smoke-sidebar.ts` then pins four services under `.v4`, checks that only Today and Upstream sit
above the rule with no Pinned header, and holds the hover rule: hovering any row keeps every mark,
word and count in its box and adds none. Every service in the Nov 6 snapshot draws a mark, so the
step adds `smoke-unmarked` to the tree with no home to have a pinned row that draws none. CDP forces `:hover` on the
row and each ancestor, as a pointer would, since `.pin-item:hover` sits on the row's list item.
In light, the old hover hide injected as a style sheet must be rejected
(`views/sidebar-hover-light.json`). `views/sidebar-pins-<appearance>.html` captures the sidebar at
rest, with entitlements hovered, and with its menu open.
The top row's capsule holds only the sweep, so the program status is read from the status pins:
the 20-service probe reads `[data-sidebar-row=line]`'s `data-services`, the Line sheet opens from
that pin, and the status scenes wait on each pin's `data-status`, `data-classification` and title
before their `sidebar-status-<scene>` shots.

The acknowledged Nov 6 capture replays the same runs observation (14:02:14.914Z) after the 14:05
acknowledgement. Its shared `seenBriefing` path intentionally keeps the 24-hour fallback: equal
observation bounds cannot prove a last-look window; do not invent a later read to obtain a `seen` basis.
Today no longer draws since pips (spicode-eib R2); the capture cannot visually prove this contract field.

The service page draws no envelope qualifier, so its `service` and `service-calm` captures are not
`qualified`; the sweep line in the sidebar footer carries the read state. In the 6 Nov fixture no
fork reads a check: every read fork has a Waiting row, and the calm capture is crs-catalog, which is
partly not read. Contrast reaches the stopped station on entitlements, the clock station on storage
and the waiting station on partition, each with Main's green.

The history keys are sent with Electron's `webContents.sendInputEvent`, which reaches the hidden smoke window's `keydown` as trusted events through Chromium's input path. It is not a keystroke from the OS: it does not pass through the macOS menu or the Windows message loop, so the smoke proves the renderer acts on the keys, not that the OS delivers them. A synthetic `dispatchEvent` proves less still. The app sets no application menu, and Electron's default menu binds none of ⌘[, ⌘], Alt+← or Alt+→.

Today's flow draws its narrow rail, turn and arrows as real aria-hidden elements, not pseudo-elements, so the smoke's rail rule (`smoke-flow-rail.ts`) can measure them with getBoundingClientRect. A CSS-only arrow would be invisible to it.

At a fractional display scale (`--force-device-scale-factor=1.25` or 1.5, which proves a scale without changing Windows settings) a 1 px border reads back as 0.8 or 0.667 px, because Chromium draws it in whole device pixels; the header rule is checked as `rule * devicePixelRatio`. `innerWidth` is rounded while `visualViewport.width` is not (1441.6 at 125%), and DOMRect edges carry float32 noise, so geometry edges allow 0.02 px. Windows sizes the window in whole device pixels, so `innerWidth` reads up to 2 px off the size asked for (902 for 900 at 125%) and the resize waits use `viewportNear`; `setContentSize` throws "conversion failure" on a fractional size, so a flow-width correction goes through `flowViewport`; a pane's CSS bottom can round a device row past the capture, which `stitchPane` clamps; and at 125% a whole window size may never draw Today's 520 centre or Upstream's 840 flow exactly, so the window takes the first size not under it. `pnpm smoke -- --force-device-scale-factor=1.25` runs the whole smoke at 125% unpackaged.

The unbundled smoke (`pnpm --filter @spi-code/desktop smoke`) defaults `--smoke-report` to
`apps/desktop/build/smoke-local/smoke.json` (with `views/` beside it) inside the running worktree
so concurrent worktrees do not overwrite each other's captures; passing `--smoke-report` or setting
`SPI_CODE_SMOKE_REPORT` overrides that path.

Desktop proof records host messages the renderer echoes on `proof:message`, not what main's relay
(`trayChannel`) sees: after a reload the relay still passes replies to the old renderer's requests,
which the smoke's supervision replay (`assert.deepEqual(replayed, giveUp)`) must not see. In the
window, the proof harness and a release document take host messages from `hostMessages`, after the
shell has validated them once.

The one-line installers (`scripts/install.sh`, `scripts/install.ps1`) read only `version:` from the latest release's `latest-mac.yml` or `latest.yml`, then build `SPI-Code-<version>-arm64.zip` or `-x64.exe` and look it up in that tag's `SHA256SUMS`. Renaming an artifact, dropping the ZIP or leaving a file out of `SHA256SUMS` breaks them for every new user. The package jobs install the published release this way after their smoke, so a release that breaks them turns CI red on the next push.
Electron-builder's per-user NSIS install puts SPI Code under `%LOCALAPPDATA%\Programs\<sanitized package name>`, not the product name, so `install.ps1` finds the app through the HKCU Uninstall entry's `UninstallString` and checks its `DisplayVersion`.
