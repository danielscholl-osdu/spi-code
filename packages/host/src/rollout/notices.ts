// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutNotice, RolloutPage } from "@spi-code/contracts";

const MINUTE = 60_000;
const SILENT_MS = 10 * MINUTE;
const WARN_MS = 120 * MINUTE;
/** Nothing is sent from this long before the nightly sync. */
const QUIET_MS = 30 * MINUTE;
/** A longer gap between looks means the computer slept, which is not reads failing. */
const SLEPT_MS = 2 * MINUTE;
/** How core ends the label of a press that waits on other work, and not on a read. */
const WAITS = / (?:after .+|when the environment is free|when a place is free)$/u;
const NEEDS_YOU = new Set(["failed", "stuck", "blocked", "different"]);

interface Told {
  key: string;
  text: string;
  needsYou?: boolean;
}

/** What a page newly says that a person asked to be told, once each while the app is open. */
export class RolloutNotices {
  private told: Set<string> | undefined;
  private readonly waited = new Set<string>();
  private offered = false;
  private lookedAt = 0;
  private awakeSince = 0;

  look(page: RolloutPage, now: Date, sync: number | undefined): RolloutNotice | undefined {
    const at = +now;
    if (at - this.lookedAt > SLEPT_MS) this.awakeSince = at;
    this.lookedAt = at;
    const found = [
      ...this.bars(page),
      ...(page.auto.on && page.sends ? this.auto(page, at, sync) : []),
      ...this.done(page),
    ].map((told) => ({ ...told, key: `${page.target.short}:${told.key}` }));
    this.offered = !!page.approve;
    const already = this.told;
    this.told = new Set([...(already ?? []), ...found.map(({ key }) => key)]);
    if (!already) return;
    const fresh = found.filter(({ key }) => !already.has(key));
    if (!fresh.length) return;
    const rollout = `Rollout ${page.target.short}`;
    return {
      type: "rollout-notice",
      id: fresh.map(({ key }) => key).join(" "),
      title: fresh.some(({ needsYou }) => needsYou) ? `Needs you · ${rollout}` : rollout,
      body: fresh.map(({ text }) => text).join(" "),
    };
  }

  private bars(page: RolloutPage): Told[] {
    return page.bars.flatMap(({ repo, service, state, word, slow, run, pr, press }) => {
      const on = run?.id ?? pr?.head ?? "";
      const found: Told[] = [];
      if (NEEDS_YOU.has(state))
        found.push({
          key: `${repo}:${state}:${on}`,
          text: `${service}: ${word}.`,
          needsYou: true,
        });
      if (slow) found.push({ key: `${repo}:slow:${on}`, text: `${service}: Slow.` });
      const waited = `${repo}:${press?.verb}`;
      const { on: auto, stopped } = page.auto;
      // Auto makes this one itself.
      if (auto && !stopped && (state === "unsent" || state === "approved"))
        this.waited.delete(waited);
      else if (press?.off) {
        if (WAITS.test(press.label)) this.waited.add(waited);
      } else if (press && this.waited.delete(waited) && page.sends)
        found.push({ key: `${waited}:${on}`, text: `${press.label} can go now.`, needsYou: true });
      return found;
    });
  }

  private auto(page: RolloutPage, now: number, sync: number | undefined): Told[] {
    const found: Told[] = [];
    if (page.approve && !this.offered) {
      const heads = page.bars.flatMap(({ service, pr }) =>
        pr && page.approve?.services.includes(service) ? [pr.head] : [],
      );
      found.push({
        key: `approve:${heads.join()}`,
        text: `${page.approve.label}: ${page.approve.services.join(", ")}.`,
        needsYou: true,
      });
    }
    const read = page.readAt ? Date.parse(page.readAt) : 0;
    if (now - Math.max(read, this.awakeSince) >= SILENT_MS)
      found.push({ key: `unread:${read}`, text: "GitHub has not been read for 10 minutes." });
    const approved = page.bars.filter(
      ({ state, pr }) => state === "approved" || (state === "waiting" && pr),
    ).length;
    const { finish } = page.time;
    const left = sync === undefined ? 0 : sync - now;
    // Core gives no finish once the merges cannot all start in time.
    if (
      approved &&
      left > QUIET_MS &&
      left <= WARN_MS &&
      !(Date.parse(finish ?? "") <= now + left - QUIET_MS)
    )
      found.push({
        key: `sync:${sync}`,
        text: `${approved} approved pull request${approved === 1 ? "" : "s"} may not merge before the nightly sync, which clears approvals.`,
        needsYou: true,
      });
    return found;
  }

  private done(page: RolloutPage): Told[] {
    const over = page.bars.every(({ state }) => state === "done" || state === "taken-out");
    return over && page.done > 0 ? [{ key: "done", text: "Rollout done." }] : [];
  }
}
