# Security

The Security tab shows where open alerts pile up across the fleet, by rule and by repository, and whose move each is. Security is a tab of [Today](spi-code-today.md). Core computes every number and word; the window counts, sorts and pluralises nothing.

## The page

- The totals line counts open alerts by scanner in GitHub's terms: "275 open alerts: 82 Dependabot, 193 code scanning."
- The headline counts high and critical alerts in shipped code and how many are ours to fix. It names one rule or package ("22 from one rule in 12 forks") only when it holds more than half of our high and critical alerts.
- A banner names each list not read, with its Evidence link.
- Three bars on one scale: Shipped SPI code (ours to fix), Shipped upstream code (upstream's to fix; the fix arrives by sync), and Tests, tooling and settings (not in the running service). An alert's bar comes from its own path: a path the fork owns is SPI code, an upstream path is upstream's, and tests, tooling and alerts with no file are the third.
- Colour says whose move it is, never severity. A block's solid part, from its left, is its share of high or critical. A list not read is a hatched stub at the end of every bar.
- By rule and By repository show the chosen bar. Choosing a bar's name chooses it; choosing a block chooses its bar and opens its row. Rows open in place; Security has no popovers.
- The page opens on the first shipped bar with alerts, else any bar with alerts. A clean bar says "Nothing open" in its bar only.

## Blocks and order

A rule or package gets its own block when it holds at least 4% of the longest bar's alerts. In Shipped SPI code every rule with a high or critical alert keeps its own block however small. The rest share one block labelled with their count, with a divider at each rule.

| Where | Order |
|---|---|
| Blocks in a bar | Alert count |
| By rule | Worst severity, then high or critical count, then alert count |
| By repository | Alerts in the bar, then high or critical, then name |
| Where, in an opened rule | Repositories by count, then name; pills by file, then number |

## Rows

- A package's fix reads "N advisories, first patched ‹lowest› to ‹highest›", its one version for one advisory, or "no patched version". "N fix PRs closed unmerged" counts Dependabot PRs for that package and manifest.
- An alert pill reads "CodeQL #80" with no line number; the sweep does not collect one.
- A fork opens its service page's Security tab. osdu-spi opens the Template tab, osdu-spi-stack opens the Stack tab, and any other program repository opens on GitHub.
- The service page's Security count is alerts in shipped code, without tests; Template tallies high and critical in shipped code. Figures agree with other pages only by matching measure.
- No actions are offered on an opened row.

## Ask about this

Each rule or package has its own subject, `security-rule:` and its key, so a thread asked from it owns that rule alone. Ask about this is offered only when the rule sits in one fork and every list it draws on was read; it is then scoped to that fork. A rule in several forks or only in a program repository has none. Copilot gets scanner-written text only as the scanner wrote it: a title on one line, with no control, format or separator characters, within 120 characters and 360 UTF-8 bytes, else the rule's key. Help, paths and advisory summaries the page shows changed are left out. The rest is in [threads](spi-code-threads.md).

## Not read

A list is one scanner's alerts in one repository. Each list has its own read, judged as it stood when the saved sweep ended. Only a list read whole proves there are no more alerts.

| The list this sweep | Its alerts | Read |
|---|---|---|
| Read whole, with alerts or empty | The new ones; the older ones go | Yes |
| Read in part: some alerts could not be read, or a later page failed with nothing older kept | Those read, counted as this sweep's | In part |
| A later page failed with older alerts kept beside the new | Both, counted from an earlier read | No |
| Failed, with alerts kept from an earlier read | Those kept, counted from an earlier read | No |
| Failed, with an empty list or nothing kept | None counted | No |
| Put off by the sweep's budget, last read within two of its intervals | The last ones, counted as at least that many | In part |
| Read last more than two of its intervals ago | The last ones, counted from an earlier read | No |
| Hidden or off: GitHub says so in a 403 or 404 it is known to give | None counted; the older ones go | No |
| Saved before each list had its own read | The repository's older alerts, counted from an earlier read | No |

A rate limit, or a 403 or 404 with any other message, is a failure. A repository no longer in the fleet is left out.

The banner names a repository and its list when one list was not read, and the repository alone when neither was. A list read in part says "(read in part)". When no list was read whole and none read in part gave an alert, the page shows "Security not read." and the banner, with no counts and no bars.

## Where ≥ sits

≥ sits only on a number an unread list could change. A count is a number with the mark beside it, never a string with ≥ in it.

| Number | Carries ≥ when |
|---|---|
| The totals line's total, each bar's total and high count, the headline's counts, the grouped block's count | Any list was not read whole |
| The totals line's Dependabot or code scanning count | A list of that scanner was not read whole |
| A rule's total, fork count, file count and age | A list it draws on was not read whole somewhere |
| A repository's counts in By repository | That repository's list was not read whole |

A rule in one repository while a list it draws on was not read reads "≥1 fork". The line under a rule's strip names the repository that holds most of it only when every list the rule draws on was read whole. The line of repositories with nothing counts only repositories whose lists were all read whole.
