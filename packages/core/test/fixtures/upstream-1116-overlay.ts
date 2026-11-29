// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Facts, SyncRange } from "../../src/facts.js";
import { sweep1116Facts } from "../sweep-1116.js";

const searchMerge = "495851d636d25e374dd43c3fd9a3329e252d638f";
const searchChange = "a6d57bff9a6db7d4d6e81354c73619e47b403875";

const ranges: Record<string, SyncRange> = {
  partition: {
    pr: 244,
    fromSha: "62df5bab",
    toSha: "f5cfc2df",
    commits: [
      {
        sha: "f5cfc2df00000000000000000000000000000000",
        title: "Update os-core-common to 10.0.1",
        at: "2026-11-10T22:00:00Z",
        url: "https://gitlab.example/partition/-/commit/f5cfc2df",
        merge: false,
      },
    ],
  },
  search: {
    pr: 72,
    fromSha: "4f474136",
    toSha: "0b0fde4f",
    commits: [
      {
        sha: "c0de000000000000000000000000000000000001",
        title: "Update os-core-common to 10.0.1",
        at: "2026-11-08T12:00:00Z",
        url: "https://gitlab.example/search/-/commit/c0de000000000000000000000000000000000001",
        merge: false,
      },
      {
        sha: "0b0fde4f00000000000000000000000000000000",
        title: "Merge branch 'update-os-core-common' into 'master'",
        at: "2026-11-09T12:00:00Z",
        url: "https://gitlab.example/search/-/commit/0b0fde4f",
        merge: true,
      },
    ],
  },
};

/** Constructed readiness, diff and compare observations over the recorded sweep. */
export function upstream1116Overlay(): Facts {
  const facts = sweep1116Facts();
  const { indexer, storage, file, search } = facts.radar.data?.services ?? {};
  const conflict = indexer?.mrs.find((mr) => mr.iid === 1036);
  const ready = storage?.mrs.find((mr) => mr.iid === 1252);
  const inReview = file?.mrs.find((mr) => mr.iid === 767);
  const merge = search?.queued.find((commit) => commit.sha === searchMerge);
  const change = search?.queued.find((commit) => commit.sha === searchChange);
  const upstreamSearch = facts.upstream.data?.search;
  const mergeSource = upstreamSearch?.commits.find((commit) => commit.sha === searchMerge);
  const changeSource = upstreamSearch?.commits.find((commit) => commit.sha === searchChange);
  if (!conflict || !ready || !inReview || !merge || !change || !mergeSource || !changeSource)
    throw new Error("The 16 Nov overlay requires the recorded MRs and queued commits");

  conflict.mergeStatus = "conflict";
  conflict.hasConflicts = true;
  conflict.cut = true;
  delete conflict.hunks?.["pom.xml"];
  ready.mergeStatus = "mergeable";
  ready.hasConflicts = false;
  inReview.mergeStatus = "not_approved";
  inReview.hasConflicts = false;
  merge.merge = mergeSource.merge = true;
  change.merge = changeSource.merge = false;

  for (const [id, range] of Object.entries(ranges)) {
    const fact = facts.upstream.data?.[id];
    if (!fact) throw new Error(`Missing upstream fact for ${id}`);
    fact.syncRange = structuredClone(range);
  }
  return facts;
}
