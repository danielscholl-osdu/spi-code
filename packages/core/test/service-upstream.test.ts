// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { ServiceUpstreamSecuritySchema } from "@spi-code/contracts";
import { expect, test } from "vitest";
import { openUpstream, serviceUpstream } from "../src/brief/service-upstream";
import type { Facts, MrFact } from "../src/facts";
import type { SweepReads } from "../src/sweep/index";
import { SWEEP_1116_NOW as now, sweep1116Facts, sweep1116Model } from "./sweep-1116";

const service = "search";
const repo = `Azure/osdu-spi-${service}`;
const upstream = "osdu/platform/system/search-service";
const MR_LIST = "merge_requests?state=opened&target_branch=master";
const day = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(now.getTime() - days * day).toISOString();

function project(facts: Facts, reads: SweepReads = {}, model = sweep1116Model(facts)) {
  const result = serviceUpstream({ model, facts, reads, now }).get(service);
  if (!result) throw new Error("No lists for search");
  return ServiceUpstreamSecuritySchema.parse(result);
}

function mr(iid: number, updatedDaysAgo: number, draft = false): MrFact {
  return {
    iid,
    title: `MR ${iid}`,
    author: "someone",
    draft,
    labels: [],
    createdAt: ago(60),
    updatedAt: ago(updatedDaysAgo),
    headSha: `sha${iid}`,
    url: `https://community.opengroup.org/${upstream}/-/merge_requests/${iid}`,
  };
}

test("open upstream shows moving non-drafts newest first and counts a draft that is also idle once, as a draft", () => {
  const list = openUpstream(
    [mr(1, 2), mr(2, 45), mr(3, 40, true), mr(4, 1, true), mr(5, 29), mr(6, 0.5)],
    now,
  );
  expect(list.shown.map(({ iid }) => iid)).toEqual([6, 1, 5]);
  expect(list).toMatchObject({ total: 6, drafts: 2, idle: 1 });
  expect(list.shown.length + list.drafts + list.idle).toBe(list.total);
});

function withMrs(mrs: MrFact[] | undefined) {
  const facts = sweep1116Facts();
  const services = facts.radar.data?.services;
  if (!services?.[service]) throw new Error("Search radar missing");
  if (mrs) services[service].mrs = mrs;
  else delete services[service];
  return facts;
}

const failedList = (retainedFrom?: string): SweepReads => ({
  radar: [
    {
      source: upstream,
      object: MR_LIST,
      observedAt: now.toISOString(),
      completeness: { kind: "complete" },
      failure: "GitLab unavailable",
      ...(retainedFrom ? { retainedFrom } : {}),
    },
  ],
});

test("a failed MR read with an earlier good read shows the stale rows with their read time, not read", () => {
  const earlier = ago(1);
  const { open } = project(withMrs([mr(1, 2), mr(2, 3, true)]), failedList(earlier)).upstream;
  expect(open).toMatchObject({ read: false, at: earlier, list: { total: 2, drafts: 1 } });
  expect(open.list?.shown.map(({ iid }) => iid)).toEqual([1]);

  const area = withMrs([mr(1, 2)]);
  area.radar = { ...area.radar, error: "GitLab unavailable", errorAt: now.toISOString() };
  expect(project(area).upstream.open).toMatchObject({
    read: false,
    at: area.radar.at,
    list: { total: 1 },
  });
});

test("a failed MR read with no good read gives no rows, not read", () => {
  const { open } = project(withMrs(undefined), failedList()).upstream;
  expect(open).toEqual({ read: false });
});

test("a good read with no open MRs is an empty list, read", () => {
  const facts = withMrs([]);
  const { open } = project(facts).upstream;
  expect(open).toEqual({
    read: true,
    at: facts.radar.at,
    list: { total: 0, shown: [], drafts: 0, idle: 0 },
  });
});

test("a cut merged-MR read leaves To port not read, with the kept rows' read time", () => {
  const facts = sweep1116Facts();
  const kept = ago(3);
  const { upstream: lists } = project(facts, {
    radar: [
      {
        source: upstream,
        object: "merged MRs",
        observedAt: now.toISOString(),
        completeness: {
          kind: "cut",
          reason: "Merged MRs page is incomplete",
          read: 100,
          total: 101,
        },
        retainedFrom: kept,
      },
    ],
  });
  expect(project(facts).upstream.toPort.read).toBe(true);
  expect(lists.count).toBeNull();
  expect(lists.toPort).toMatchObject({ read: false, at: kept });
});

test("an open sync PR whose holdings are unknown leaves Next sync not read, with no queue", () => {
  const facts = sweep1116Facts();
  const model = sweep1116Model(facts);
  const fork = model.upstream.forks.find((entry) => entry.service === service);
  if (!fork) throw new Error("Search fork missing");
  expect(project(facts, {}, model).upstream.nextSync).toMatchObject({ read: true });
  fork.syncPr = {
    number: 99,
    url: `https://github.com/${repo}/pull/99`,
    headSha: "abc",
    verdict: "green",
  };
  const { nextSync } = project(facts, {}, model).upstream;
  expect(nextSync).toEqual({ read: false, at: facts.upstream.at });
});
