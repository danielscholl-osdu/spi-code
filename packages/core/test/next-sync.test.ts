// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import type { PrFact, RepoFact, TemplateSyncEvidence } from "../src/facts.js";
import { dependabotChanged, type NextSyncInput, predictNextSync } from "../src/model/next-sync.js";
import type { TemplateRow } from "../src/model/template.js";

const now = new Date("2026-12-10T07:00:00Z");
const head = { sha: "head", at: "2026-12-10T06:00:00Z" };
const fork = (service: string): RepoFact => ({
  repo: `Azure/osdu-spi-${service}`,
  url: "",
  head: { sha: `${service}-main`, at: "2026-12-10T06:00:00Z" },
  marker: `${service}-marker`,
  syncCrons: ["0 8 * * *"],
  prs: [],
  issues: [],
  deployments: [],
});
const row = (service: string): TemplateRow => ({
  service,
  repo: `Azure/osdu-spi-${service}`,
  marker: `${service}-marker`,
  behind: 0,
  failures: [],
  delivery: { state: "unknown" },
  ready: false,
  dependabot: [],
});
const evidence = (
  service: string,
  change: Partial<TemplateSyncEvidence> = {},
): TemplateSyncEvidence => ({
  head: head.sha,
  forkHead: `${service}-main`,
  markerRead: true,
  marker: `${service}-marker`,
  observedAt: "2026-12-10T06:30:00Z",
  paths: [],
  pathRead: "complete",
  tracked: [".github/CODEOWNERS", "NOTICE-OSDU-SPI", ".github/dependabot.yml"],
  treeRead: "complete",
  codeowners: false,
  notice: false,
  dependabot: false,
  dropped: [],
  ...change,
});
const pr = (service: string): PrFact => ({
  repo: `Azure/osdu-spi-${service}`,
  number: 267,
  title: "chore(template-sync): sync template updates",
  url: "",
  createdAt: "2026-12-09T08:00:00Z",
  updatedAt: "2026-12-09T08:00:00Z",
  draft: false,
  head: "template-sync/20261209",
  base: "main",
  headSha: "old-head",
  reviewDecision: "APPROVED",
  labels: ["template-sync"],
  checks: [],
});

function input(
  services: string[],
  change: (service: string, repo: RepoFact, read: TemplateSyncEvidence) => void = () => {},
): NextSyncInput {
  const repos = Object.fromEntries(services.map((service) => [fork(service).repo, fork(service)]));
  const syncs = Object.fromEntries(
    services.map((service) => {
      const repo = repos[fork(service).repo] as RepoFact;
      const read = evidence(service);
      change(service, repo, read);
      return [repo.repo, read];
    }),
  );
  return {
    head,
    repos,
    rows: services.map(row),
    fleet: services.map((service) => ({ id: service, repo: `Azure/osdu-spi-${service}` })),
    facts: {
      compares: {},
      synced: { dirs: [".github"], files: [] },
      syncs,
    },
    now,
  };
}

it("the 10 Dec shape rewrites 14 open PRs and stages nothing for three template-only-only forks", () => {
  const untouched = ["dataset", "register", "notification"];
  const open = Array.from({ length: 14 }, (_, i) => `open-${i + 1}`);
  const result = predictNextSync(
    input([...untouched, ...open], (service, repo, read) => {
      if (untouched.includes(service)) read.paths = ["README.md"];
      else {
        repo.prs = [pr(service)];
        read.paths = [".github/workflows/validate.yml"];
      }
    }),
  );
  expect(
    result.forks.filter(({ service }) => untouched.includes(service)).map(({ state }) => state),
  ).toEqual(["nothing", "nothing", "nothing"]);
  expect(result.forks.filter(({ state }) => state === "rewrite")).toHaveLength(14);
  expect(result.opens).toBe(0);
  expect(result.hot).toBe(true);
  expect(result.reason).toContain("new head");
});

it("a proved missing plant opens from zero commits behind", () => {
  const result = predictNextSync(
    input(["partition"], (_service, _repo, read) => {
      read.codeowners = true;
    }),
  );
  expect(result.forks[0]).toMatchObject({
    state: "stage",
    opener: true,
    reason: "CODEOWNERS plant",
  });
  expect(result.opens).toBe(1);
  expect(result.hot).toBe(true);
});

it("an unread prerequisite warns without becoming an opener", () => {
  const result = predictNextSync(
    input(["unknown"], (_service, _repo, read) => {
      delete read.codeowners;
    }),
  );
  expect(result.forks[0]).toMatchObject({ state: "unknown", opener: false, reason: "not read" });
  expect(result.opens).toBe(0);
  expect(result.reason).toContain("not read");
});

it("unread PR coverage warns without proving an opener or rewrite", () => {
  const result = predictNextSync(
    input(["unknown"], (_service, repo, read) => {
      repo.openPrs = 1;
      read.codeowners = true;
    }),
  );
  expect(result.forks[0]).toMatchObject({
    state: "unknown",
    opener: false,
    reason: "open PRs not read",
  });
  expect(result.opens).toBe(0);
  expect(result.hot).toBe(true);
});

it("a capped or retained net read is unknown", () => {
  for (const pathRead of ["cut", "retained"] as const) {
    const result = predictNextSync(
      input(["legal"], (_service, _repo, read) => {
        read.pathRead = pathRead;
        read.paths = [".github/workflows/validate.yml"];
      }),
    );
    expect(result.forks[0]?.state).toBe("unknown");
    expect(result.opens).toBe(0);
  }
});

it("missing net paths are unknown", () => {
  const result = predictNextSync(
    input(["legal"], (_service, _repo, read) => {
      delete read.paths;
    }),
  );
  expect(result.forks[0]).toMatchObject({ state: "unknown", opener: false, reason: "not read" });
  expect(result.opens).toBe(0);
});

it("sync config is syncable without an expanded sync rule", () => {
  const result = predictNextSync(
    input(["legal"], (_service, _repo, read) => {
      read.paths = [".github/sync-config.json"];
    }),
  );
  expect(result.forks[0]).toMatchObject({
    state: "stage",
    opener: true,
    reason: "synced change",
  });
});

it("rewrite only applies to the labelled main PR when the staged diff is proved non-empty", () => {
  const noDiff = predictNextSync(
    input(["legal"], (service, repo) => {
      repo.prs = [pr(service)];
    }),
  );
  expect(noDiff.forks[0]?.state).toBe("nothing");

  const wrongBase = predictNextSync(
    input(["legal"], (service, repo, read) => {
      repo.prs = [{ ...pr(service), base: "release" }];
      read.paths = [".github/settings.yml"];
    }),
  );
  expect(wrongBase.forks[0]?.state).toBe("stage");

  const rewrite = predictNextSync(
    input(["legal"], (service, repo, read) => {
      repo.prs = [pr(service)];
      read.paths = [".github/settings.yml"];
    }),
  );
  expect(rewrite.forks[0]).toMatchObject({ state: "rewrite", opener: false });
  expect(rewrite.forks[0]?.approvalDismissed).toBeUndefined();
});

it("an open PR keeps an in-flight or unchanged clock hot with its PR reason", () => {
  for (const state of ["unchanged", "in-flight"] as const) {
    const current = input(["legal"], (service, repo) => {
      repo.prs = [pr(service)];
    });
    if (state === "in-flight") {
      current.rows = [
        {
          ...(current.rows[0] as TemplateRow),
          syncing: {
            id: 1,
            name: "Sync Template",
            path: "",
            event: "schedule",
            status: "in_progress",
            createdAt: "2026-12-10T07:00:00Z",
            updatedAt: "2026-12-10T07:00:00Z",
            sha: "run",
            title: "",
            url: "",
            attempt: 1,
          },
        },
      ];
    }
    const result = predictNextSync(current);
    expect(result.hot).toBe(true);
    expect(result.reason).toBe("An open template PR keeps the clock hot");
    expect(result.opens).toBe(0);
  }
});

it("not-read warning wins over an open template PR reason", () => {
  const result = predictNextSync(
    input(["unknown", "open"], (service, repo, read) => {
      if (service === "unknown") delete read.codeowners;
      else repo.prs = [pr(service)];
    }),
  );
  expect(result.reason).toBe("Some forks were not read; they are not counted");
});

it("claims approval dismissal only after approval and the dismissal rule are both read", () => {
  const result = predictNextSync(
    input(["legal"], (service, repo, read) => {
      repo.prs = [pr(service)];
      read.paths = [".github/settings.yml"];
      read.approvalDismissalRead = true;
      read.dismissesApproval = true;
    }),
  );
  expect(result.forks[0]).toMatchObject({ state: "rewrite", approvalDismissed: true });
  expect(result.forks[0]?.reason).toContain("approval dismissed");
});

it("renders the exact fork-owned Dependabot directories before deciding on a re-render", () => {
  const template = ["updates:", '  - "/provider/*-azure"', '  - "/testing/*-test-azure"', ""].join(
    "\n",
  );
  const filter = ["fork_owned:", "  - provider/legal-azure", "  - tools", ""].join("\n");
  const tracked = ["provider/legal-azure/pom.xml", "tools/module-a/pom.xml", "tools/readme.md"];
  const current = ["updates:", '  - "/provider/legal-azure"', '  - "/tools/module-a"', ""].join(
    "\n",
  );
  expect(dependabotChanged(template, filter, tracked, current)).toBe(false);
  expect(dependabotChanged(template, filter, tracked, `${current}# drift\n`)).toBe(true);
  expect(dependabotChanged(template, "service: legal\n", tracked, template)).toBe(false);
});

it("a change and its revert make no net synced change", () => {
  const added = { sha: "added", title: "ci: add a gate", url: "", at: "2026-12-10T05:00:00Z" };
  const reverted = { ...added, sha: "reverted", title: "revert: ci: add a gate" };
  const paths = [".github/workflows/gate.yml"];
  const read = input(["file"]);
  read.rows = [{ ...row("file"), behind: 2 }];
  read.facts = {
    ...read.facts,
    compares: {
      "file-marker": {
        marker: "file-marker",
        head: head.sha,
        label: "main +2",
        aheadBy: 2,
        shas: [added.sha, reverted.sha],
        changes: [added, reverted],
        netPaths: [],
      },
    },
    files: { [added.sha]: paths, [reverted.sha]: paths },
  };
  expect(predictNextSync(read).forks[0]).toMatchObject({ state: "nothing", opener: false });
});

it("in-flight and stale rows never count as openers", () => {
  const flying = input(["partition"], () => {});
  const flyingRows = [
    {
      ...(flying.rows[0] as TemplateRow),
      syncing: {
        id: 1,
        name: "Sync Template",
        path: "",
        event: "schedule",
        status: "in_progress",
        createdAt: "2026-12-10T07:00:00Z",
        updatedAt: "2026-12-10T07:00:00Z",
        sha: "run",
        title: "",
        url: "",
        attempt: 1,
      },
    },
  ];
  expect(predictNextSync({ ...flying, rows: flyingRows }).forks[0]?.state).toBe("in-flight");

  const stale = input(["partition"], (_service, repo, read) => {
    read.head = "old-template-head";
    repo.marker = "new-marker";
  });
  expect(predictNextSync(stale).forks[0]).toMatchObject({
    state: "stale",
    opener: false,
    reason: "stale",
  });
  expect(predictNextSync(stale).hot).toBe(true);
});

it("a completed run stays stale until a current fork read covers its outcome", () => {
  const completed = input(["partition"], (_service, _repo, read) => {
    read.codeowners = true;
  });
  completed.runs = {
    "Azure/osdu-spi-partition": {
      template: [
        {
          id: 1,
          name: "Sync Template",
          path: "",
          event: "schedule",
          status: "completed",
          conclusion: "success",
          createdAt: "2026-12-10T08:00:00Z",
          updatedAt: "2026-12-10T08:05:00Z",
          sha: "run",
          title: "",
          url: "",
          attempt: 1,
        },
      ],
    },
  };
  expect(predictNextSync(completed).forks[0]?.state).toBe("stale");
  expect(
    predictNextSync({
      ...completed,
      repoReadAt: { "Azure/osdu-spi-partition": "2026-12-10T08:06:00Z" },
    }).forks[0]?.state,
  ).toBe("stage");
});

describe("schedule slots", () => {
  it("counts proved openers only in the shown slot", () => {
    const result = predictNextSync(
      input(["early", "late"], (service, repo, read) => {
        read.codeowners = true;
        repo.syncCrons = [service === "early" ? "0 8 * * *" : "0 9 * * *"];
      }),
    );
    expect(result.at).toBe("2026-12-10T08:00:00.000Z");
    expect(result.opens).toBe(1);
  });

  it("a disabled or manual-only schedule has no time and no scheduled opener", () => {
    const result = predictNextSync(
      input(["manual"], (_service, repo, read) => {
        repo.syncCrons = [];
        read.codeowners = true;
      }),
    );
    expect(result.at).toBeUndefined();
    expect(result.opens).toBe(0);
    expect(result.reason).toBe("Sync Template is manual-only");
  });

  it("an unread schedule has no opener and no time", () => {
    const result = predictNextSync(
      input(["manual"], (_service, repo, read) => {
        delete repo.syncCrons;
        read.codeowners = true;
      }),
    );
    expect(result.at).toBeUndefined();
    expect(result.opens).toBe(0);
    expect(result.reason).toBe("Sync schedule not read");
  });

  it("a retained schedule is not a proved slot", () => {
    const retained = input(["partition"], (_service, _repo, read) => {
      read.codeowners = true;
    });
    retained.repoReads = { "Azure/osdu-spi-partition": false };
    const result = predictNextSync(retained);
    expect(result.at).toBeUndefined();
    expect(result.opens).toBe(0);
    expect(result.forks[0]?.state).toBe("unknown");
  });
});

describe("scheduled row proof", () => {
  const proofOf = (value: NextSyncInput) => {
    const proof = predictNextSync(value).proof;
    if (!proof) throw new Error("the scheduled row has a proof");
    return proof;
  };
  const flying = (runRead = true) => {
    const value = input(["partition"], () => {});
    value.rows = [
      {
        ...(value.rows[0] as TemplateRow),
        syncing: {
          id: 1,
          name: "Sync Template",
          path: "",
          event: "schedule",
          status: "in_progress",
          createdAt: "2026-12-10T07:00:00Z",
          updatedAt: "2026-12-10T07:00:00Z",
          sha: "run",
          title: "",
          url: "",
          attempt: 1,
        },
      },
    ];
    if (!runRead) value.runReads = { "Azure/osdu-spi-partition": false };
    return value;
  };

  it.each([
    ["S1", input(["partition"]), "complete", 0, []],
    [
      "S2",
      input(["partition"], (_service, _repo, read) => {
        read.codeowners = true;
      }),
      "complete",
      1,
      [],
    ],
    [
      "S3",
      input(["open", "capped"], (service, _repo, read) => {
        if (service === "open") read.codeowners = true;
        else read.pathRead = "cut";
      }),
      "partial",
      1,
      ["capped"],
    ],
    [
      "S4",
      input(["capped"], (_service, _repo, read) => {
        read.pathRead = "cut";
      }),
      "unknown",
      0,
      ["capped"],
    ],
  ] as const)(
    "S rows %s bind the opener count to complete or partial evidence",
    (_id, value, state, proved, forks) => {
      expect(proofOf(value)).toMatchObject({
        at: "2026-12-10T08:00:00.000Z",
        proved,
        coverage: { state, forks: [...forks] },
      });
    },
  );

  it("S5 names a scheduled fork whose Template row is absent", () => {
    const value = input(["missing"]);
    value.rows = [];
    expect(proofOf(value)).toMatchObject({
      proved: 0,
      coverage: { state: "unknown", reason: "missing: not read", forks: ["missing"] },
    });
  });

  it("S6 leaves a running member unsettled in the proof", () => {
    expect(proofOf(flying()).coverage).toEqual({
      state: "unknown",
      reason: "partition: sync in flight",
      forks: ["partition"],
    });
  });

  it("S7 scopes an unread run to the scheduled row proof", () => {
    const result = predictNextSync(flying(false));
    expect(result).toMatchObject({
      hot: false,
      reason: "Sync Template is in flight",
      forks: [{ service: "partition", state: "in-flight" }],
    });
    expect(result.proof?.coverage).toEqual({
      state: "unknown",
      reason: "partition: run not read",
      forks: ["partition"],
    });
  });

  it("S8 ignores an unread opener outside the displayed slot", () => {
    const value = input(["early", "late"], (service, repo, read) => {
      repo.syncCrons = [service === "early" ? "0 8 * * *" : "0 9 * * *"];
      if (service === "early") read.codeowners = true;
      else read.pathRead = "retained";
    });
    expect(proofOf(value)).toMatchObject({
      proved: 1,
      coverage: { state: "complete", forks: [] },
    });
  });

  it("S9 keeps stale and capped reasons together", () => {
    const value = input(["stale", "capped"], (service, _repo, read) => {
      if (service === "stale") read.head = "old";
      else read.pathRead = "cut";
    });
    expect(proofOf(value).coverage).toEqual({
      state: "unknown",
      reason: "stale: stale; capped: not read",
      forks: ["stale", "capped"],
    });
  });

  it("S10 marks the candidate slot unknown when another schedule is invalid", () => {
    const value = input(["valid", "invalid"], (_service, repo) => {
      if (repo.repo.endsWith("invalid")) repo.syncCrons = ["not a cron"];
    });
    expect(proofOf(value)).toMatchObject({
      proved: 0,
      coverage: {
        state: "unknown",
        reason: "schedule not all read",
        forks: ["invalid"],
      },
    });
  });

  it("S11 binds the proof's time to the predicted scheduled row", () => {
    expect(proofOf(input(["bound"])).at).toBe("2026-12-10T08:00:00.000Z");
  });

  it.each(["S12", "L"] as const)("%s has no proof when the schedule is unread", () => {
    const value = input(["unknown"], (_service, repo) => {
      delete repo.syncCrons;
    });
    expect(predictNextSync(value)).not.toHaveProperty("proof");
  });

  it("S13 keeps a manual-only schedule apart from unread schedules", () => {
    const result = predictNextSync(
      input(["manual"], (_service, repo) => {
        repo.syncCrons = [];
      }),
    );
    expect(result).not.toHaveProperty("proof");
    expect(result.reason).toBe("Sync Template is manual-only");
  });

  it("S14 leaves proved retry evidence outside the scheduled opener count", () => {
    const value = input(["retry"], (service, repo, read) => {
      repo.prs = [pr(service)];
      read.codeowners = true;
    });
    expect(proofOf(value)).toMatchObject({
      proved: 0,
      coverage: { state: "complete", forks: [] },
    });
    expect(predictNextSync(value).forks).toContainEqual(
      expect.objectContaining({ service: "retry", state: "rewrite", opener: false }),
    );
  });

  it("S15 proves an exact figure independently of rollout work", () => {
    const value = input(["exact"], (_service, _repo, read) => {
      read.codeowners = true;
    });
    expect(proofOf(value)).toMatchObject({
      proved: 1,
      coverage: { state: "complete", forks: [] },
    });
  });

  it.each([
    [
      "D1",
      input(["early", "late"], (service, repo) => {
        if (service === "late") {
          repo.syncCrons = ["0 9 * * *"];
          repo.prs = [pr(service)];
        }
      }),
      "An open template PR keeps the clock hot",
    ],
    [
      "D2",
      input(["open"], (_service, _repo, read) => {
        read.codeowners = true;
      }),
      "The sync opens 1 template PR",
    ],
    [
      "D3",
      input(["rewrite"], (service, repo, read) => {
        repo.prs = [pr(service)];
        read.paths = [".github/settings.yml"];
      }),
      "An open template PR will get a new head and Validation will re-run",
    ],
  ] as const)("%s gives the window an independent deadline reason", (_id, value, reason) => {
    expect(proofOf(value).deadline).toBe(reason);
  });
});
