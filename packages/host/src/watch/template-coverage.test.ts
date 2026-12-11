// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { type Exec, Gh, readTemplate, TEMPLATE_REPO } from "@spi-code/core";
import { expect, it } from "vitest";
import { recordedInput } from "../../test/watch/snapshot-fixture.js";
import { projectWatch, type WatchInput } from "./project.js";

const OLD = "5398e930000000000000000000000000000000aa";
const NEW = "7d269b50000000000000000000000000000000bb";
const DOCS = ["docs/index.md"];

type Route = (path: string) => unknown;
const gh = (route: Route) => {
  const exec: Exec = {
    runJSON: async <T>(_cmd: string, args: string[]) => {
      const value = route(args[1] ?? "");
      return value instanceof Error
        ? { ok: false, error: value.message, code: 1 }
        : { ok: true, data: value as T };
    },
    runText: async () => ({ ok: false, error: "no paged read is expected", code: 1 }),
  };
  return new Gh(exec);
};

/** Forks at OLD, template main at `head`; compares hold `commits` first-parent commits up to it. */
const github = (files: readonly string[], commits = 1): Route => {
  const chain = Array.from({ length: commits }, (_, i) => ({
    sha: i === commits - 1 ? NEW : `commit-${i}`,
    parents: [i === 0 ? OLD : `commit-${i - 1}`],
    message: `docs: ${i}`,
    date: "2026-11-05T16:31:10Z",
    url: "",
  }));
  return (path) => {
    if (path.includes("/git/trees/"))
      return { truncated: false, paths: [".github/CODEOWNERS", "NOTICE-OSDU-SPI"] };
    if (path.includes("/contents/")) return { dirs: [".github/actions"], files: [] };
    const page = /[?&]page=(\d+)/.exec(path)?.[1];
    if (!page) return files;
    const same = path.includes(`${OLD}...${OLD}`);
    return same
      ? {
          status: "identical",
          ahead_by: 0,
          behind_by: 0,
          total_commits: 0,
          commits: [],
          base_commit: {
            sha: OLD,
            parents: [`${OLD}-parent`],
            message: "docs: base",
            date: "2026-11-05T16:31:10Z",
            url: "",
          },
        }
      : {
          status: "ahead",
          ahead_by: commits,
          behind_by: 0,
          total_commits: commits,
          files,
          commits: chain.slice((Number(page) - 1) * 100, Number(page) * 100),
          base_commit: {
            sha: OLD,
            parents: [`${OLD}-parent`],
            message: "docs: base",
            date: "2026-11-05T16:31:10Z",
            url: "",
          },
        };
  };
};

/** The 6 Nov sweep with no template PR or merge, and template main at `head`. */
function steady(head: string): WatchInput {
  const input = recordedInput();
  const repos = input.facts.github.data?.repos;
  const template = repos?.[TEMPLATE_REPO];
  if (!repos || !template) throw new Error("6 Nov read its repositories");
  for (const repo of Object.values(repos)) {
    Object.assign(repo, { prs: [], openPrs: 0, pastPrs: [] });
    delete repo.prsUnread;
  }
  for (const fork of input.context.fleet.forks) {
    const repo = repos[fork.repo];
    if (repo) repo.marker = OLD;
  }
  delete template.release;
  template.head = { sha: head, at: "2026-11-05T16:31:10Z" };
  return input;
}

type Read = Awaited<ReturnType<typeof readTemplate>>;
async function sent(head: string, route: Route, previous?: Read) {
  const input = steady(head);
  const read = await readTemplate(
    input.context,
    gh(route),
    input.facts.github.data?.repos ?? {},
    previous?.state,
    previous,
  );
  const { state: _state, reads, ...data } = read;
  const { briefing } = projectWatch({
    ...input,
    facts: { ...input.facts, template: { ...input.facts.template, data } },
    reads: { ...input.reads, template: reads },
  });
  const door = briefing.today?.fleet?.doors.find(({ id }) => id === "template");
  return { door, row: briefing.today?.moving.find(({ id }) => id === "template"), read };
}

const NEXT = "2026-11-07T08:00:00.000Z";
const CAPPED = Array.from({ length: 300 }, (_, i) => `docs/${i}.md`);

it.each([
  ["every fork on template main", OLD, github(DOCS), true, true],
  ["every fork behind by docs only", NEW, github(DOCS), false, false],
  ["a capped commit list", NEW, github(DOCS, 1_050), false, false],
  ["a capped file list", NEW, github(CAPPED), false, false],
] as const)(
  "with no rollout, Template's coverage from the collector: %s",
  async (_case, head, route, read, complete) => {
    const { door, row } = await sent(head, route);
    expect(door?.coverage).toMatchObject({ of: 13, read, complete });
    expect(door?.owed).toEqual(read ? { dispatch: 0, review: 0 } : undefined);
    expect(row).toMatchObject({ at: NEXT, count: 0 });
  },
);

it("with no rollout, a failed compare that kept the old head proves nothing about the new one", async () => {
  const actions = github([".github/actions/build/action.yml"]);
  const { read: earlier } = await sent(OLD, actions);
  const offline: Route = (path) =>
    path.includes(`...${NEW}`) ? new Error("compare offline") : actions(path);
  const failed = await sent(NEW, offline, earlier);
  expect(failed.door?.coverage).toMatchObject({ of: 13, read: false, complete: false });
  expect(failed.door).not.toHaveProperty("owed");
  expect(failed.row).toMatchObject({ at: NEXT, count: 0 });

  const completed = await sent(NEW, actions, failed.read);
  expect(completed.door?.owed).toEqual({ dispatch: 13, review: 0 });
  expect(completed.row).toMatchObject({ at: NEXT });
});
