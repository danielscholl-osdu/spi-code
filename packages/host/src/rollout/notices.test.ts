// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RolloutBar } from "@spi-code/contracts";
import { expect, it } from "vitest";
import { bar, MINUTE, page, READ_AT, T } from "../../test/rollout-fixture.js";
import { RolloutNotices } from "./notices.js";

const at = (minutes: number) => new Date(READ_AT + minutes * MINUTE);
const run = (id: number) => ({ run: { id, url: "https://github.com/r" } });
const on = { auto: { on: true } };

it("says nothing of what was so at open, then each fork, state and run once", () => {
  const notices = new RolloutNotices();
  const look = (...bars: RolloutBar[]) => notices.look(page(bars), at(0), undefined);
  const legal = bar("legal", "failed", run(1));
  expect(look(legal, bar("file", "checking"))).toBeUndefined();
  expect(look(legal, bar("file", "failed", run(2)))).toEqual({
    type: "rollout-notice",
    id: "aaaaaaa:Azure/osdu-spi-file:failed:2",
    title: "Needs you · Rollout aaaaaaa",
    body: "file: failed.",
  });
  expect(look(legal, bar("file", "checking"))).toBeUndefined();
  expect(look(legal, bar("file", "failed", run(2)))).toBeUndefined();
  expect(look(legal, bar("file", "failed", run(3)))?.body).toBe("file: failed.");
});

it.each(["failed", "stuck", "blocked", "different"] as const)(
  "tells of a fork gone %s",
  (state) => {
    const notices = new RolloutNotices();
    notices.look(page([bar("file", "checking")]), at(0), undefined);
    expect(notices.look(page([bar("file", state)]), at(0), undefined)?.body).toBe(
      `file: ${state}.`,
    );
  },
);

it("joins what one read changed, and keeps quiet about a fork moving along", () => {
  const notices = new RolloutNotices();
  const slow = { slow: true as const, ...run(4) };
  notices.look(page([bar("a", "checking"), bar("b", "checking"), bar("c", "unsent")]), at(0), 0);
  const told = notices.look(
    page([bar("a", "checking", slow), bar("b", "stuck"), bar("c", "to-approve")]),
    at(0),
    undefined,
  );
  expect(told?.body).toBe("a: Slow. b: stuck.");
});

it("says when a press that had to wait can go", () => {
  const notices = new RolloutNotices();
  const press = { verb: "send" as const, label: "Send file" };
  const held = { ...press, label: "Send file after storage", off: true };
  notices.look(page([bar("file", "unsent", { press: held })]), at(0), undefined);
  const free = page([bar("file", "unsent", { press })]);
  expect(notices.look(free, at(0), undefined)?.body).toBe("Send file can go now.");
  expect(notices.look(free, at(0), undefined)).toBeUndefined();
});

it("says nothing of a press that only a missing read held", () => {
  const seven = ["a", "b", "c", "d", "e", "f", "g"];
  const told = (...held: string[]) => {
    const notices = new RolloutNotices();
    const look = (after: string) =>
      notices.look(
        page(
          seven.map((name) => {
            const press = { verb: "send" as const, label: `Send ${name}${after}` };
            return bar(name, "unsent", { press: after ? { ...press, off: true } : press });
          }),
        ),
        at(0),
        undefined,
      );
    for (const after of held) look(after);
    return look("")?.body;
  };
  expect(told(" when GitHub is read")).toBeUndefined();
  expect(told(" when GitHub can merge it")).toBeUndefined();
  for (const after of [
    " after storage",
    " after the nightly sync",
    " when the environment is free",
    " when a place is free",
  ])
    expect(told(after, " when GitHub is read"), after).toMatch(/^Send a can go now\. .* g can go/u);
});

it("asks for no press on a page that cannot send, and still tells what changed", () => {
  const notices = new RolloutNotices();
  const pr = { number: 1, url: "https://github.com/p", head: T };
  const press = { verb: "send" as const, label: "Send a" };
  const only = { ...on, sends: false };
  const look = (bars: RolloutBar[], more = {}) =>
    notices.look(page(bars, { ...only, ...more }), at(0), +at(100))?.body;
  look([
    bar("a", "failed", { press: { ...press, label: "Send a after b", off: true } }),
    bar("b", "checking"),
    bar("c", "checking"),
  ]);
  expect(
    look([bar("a", "failed", { press }), bar("b", "to-approve", { pr }), bar("c", "approved")], {
      approve: { label: "Approve and merge 1", services: ["b"] },
    }),
  ).toBeUndefined();
  expect(look([bar("a", "failed"), bar("b", "blocked"), bar("c", "approved")])).toBe("b: blocked.");
});

it("says a finished rollout once", () => {
  const notices = new RolloutNotices();
  notices.look(page([bar("a", "merging"), bar("b", "taken-out")]), at(0), undefined);
  const done = page([bar("a", "done"), bar("b", "taken-out")]);
  expect(notices.look(done, at(0), undefined)).toMatchObject({
    title: "Rollout aaaaaaa",
    body: "Rollout done.",
  });
  expect(notices.look(done, at(0), undefined)).toBeUndefined();
});

it("asks for approval only with Auto on", () => {
  const pr = { number: 1, url: "https://github.com/p", head: T };
  const ready = [bar("file", "to-approve", { pr })];
  const approve = { approve: { label: "Approve and merge 1", services: ["file"] } };
  for (const [auto, body] of [
    [{}, undefined],
    [on, "Approve and merge 1: file."],
  ] as const) {
    const notices = new RolloutNotices();
    notices.look(page([bar("file", "checking")], auto), at(0), undefined);
    expect(notices.look(page(ready, { ...approve, ...auto }), at(0), undefined)?.body).toBe(body);
  }
});

it("says reads failed for 10 minutes with Auto on, but not after the computer slept", () => {
  const awake = new RolloutNotices();
  const slept = new RolloutNotices();
  const stale = page([bar("file", "checking")], on);
  slept.look(stale, at(0), undefined);
  expect(slept.look(stale, at(60), undefined)).toBeUndefined();
  const said = Array.from({ length: 25 }, (_, half) => awake.look(stale, at(half / 2), undefined));
  expect(said.flatMap((notice, half) => (notice ? [[half / 2, notice.body]] : []))).toEqual([
    [10, "GitHub has not been read for 10 minutes."],
  ]);
});

it("warns 2 hours before the nightly sync when approved PRs will not all merge in time", () => {
  const sync = +at(120);
  const approved = [bar("a", "approved"), bar("b", "approved")];
  const told = (finish: number | undefined, minutes: number) => {
    const notices = new RolloutNotices();
    const time = finish === undefined ? {} : { finish: at(finish).toISOString() };
    const more = { ...on, time };
    notices.look(page([bar("a", "checking")], on), at(minutes), sync);
    return notices.look(page(approved, more), at(minutes), sync)?.body;
  };
  expect(told(100, 0)).toMatch(/^2 approved pull requests may not merge before the nightly sync/u);
  expect(told(80, 0)).toBeUndefined();
  expect(told(100, -1)).toBeUndefined();
  expect(told(undefined, 0)).toMatch(/^2 approved/u);
  expect(told(undefined, 89)).toMatch(/^2 approved/u);
  expect(told(undefined, 90)).toBeUndefined();
  expect(told(undefined, -1)).toBeUndefined();
});

it("leaves out a move Auto makes itself, and tells of one only a person makes", () => {
  const told = (state: "unsent" | "failed", auto: { on: boolean; stopped?: boolean }) => {
    const notices = new RolloutNotices();
    const press = { verb: "send" as const, label: "Send file" };
    const look = (off: boolean) =>
      notices.look(
        page(
          [
            bar("file", state, {
              press: off ? { ...press, label: "Send file after storage", off } : press,
            }),
          ],
          { auto },
        ),
        at(0),
        undefined,
      );
    look(true);
    return look(false)?.body;
  };
  expect(told("unsent", { on: true })).toBeUndefined();
  expect(told("failed", { on: true })).toBe("Send file can go now.");
  expect(told("unsent", { on: true, stopped: true })).toBe("Send file can go now.");
  expect(told("unsent", { on: false })).toBe("Send file can go now.");
});
