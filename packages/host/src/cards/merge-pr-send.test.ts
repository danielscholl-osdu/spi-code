// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Exec, TEMPLATE_REPO, templateProofKey } from "@spi-code/core";
import { expect, it, vi } from "vitest";
import { killSent } from "../../test/kill-sent.js";
import {
  account,
  ack,
  baseSha,
  captured,
  cardId,
  check,
  checkName,
  collect,
  commits,
  compareUrl,
  fixtureExec,
  fixtureFork,
  forks,
  ghUsage,
  graphPull,
  headMarker,
  headSha,
  liveChecks,
  mergeArgv,
  mergeSha,
  need,
  noGhAuth,
  number,
  open,
  other,
  peer,
  primary,
  repo,
  reviewsUrl,
  rulesUrl,
  sendKey,
  sends,
  services,
  setMerged,
  tokenRead,
  url,
  useMergeFixture,
  validSweep,
  variableUrl,
  world,
  writeConfig,
} from "../../test/merge-pr-fixture.js";
import { sendCredential, sendToken } from "../../test/send-credential.js";
import { credentialKinds, showsCredential, splitFromEnd } from "../../test/split-tokens.js";
import { HostExec } from "../exec/host-exec.js";
import { admissionLanes } from "../sweep/template-dispatch.js";
import { sendMergePr } from "./merge-pr-send.js";

useMergeFixture({ spawnReads: true });

it("says why the raise was refused if another card wins it", async () => {
  const exec = fixtureExec();
  world.saved = await validSweep(exec);
  const { host, raise } = open(exec);
  vi.spyOn(host.cards, "raise").mockReturnValueOnce({
    raised: false,
    id: "other-card",
    state: "pending",
    threadId: "other-thread",
    count: 1,
  });
  // Copilot reads this as text, so the order counts too.
  expect(JSON.stringify(await raise())).toBe(
    JSON.stringify({
      raised: false,
      id: "other-card",
      state: "pending",
      threadId: "other-thread",
      count: 1,
      reason: "This fork already has a live card.",
    }),
  );
});

it.each([
  [1, noGhAuth],
  [4, "HTTP 401: Bad credentials"],
  [1, "unknown flag: --match-head-commit"],
  [1, "error connecting to api.github.com"],
  [97, ""],
] as const)(
  "does not mistake an unproved Merge error at exit %i for a local refusal",
  async (exit, stderr) => {
    world.replies[sendKey] = { exit, stderr };
    expect(await sendMergePr(fixtureExec(), mergeArgv, sendCredential)).toEqual({
      receipt: expect.anything(),
    });
  },
);

it.each([
  [null, false, ""],
  [null, false, "x"],
  [null, true, ""],
  [1, false, ""],
] as const)(
  "does not mistake an ambiguous spawn failure for a local refusal (%s, %s, %s)",
  async (code, exited, output) => {
    const exec: Exec = {
      ...fixtureExec(),
      async runText(_cmd, _args, opts) {
        if (output) opts?.onOutput?.("stderr", output);
        if (exited) opts?.onExit?.();
        return { ok: false, code, error: "spawn gh ENOENT" };
      },
    };
    expect(await sendMergePr(exec, mergeArgv, sendCredential)).toEqual({
      receipt: expect.anything(),
    });
  },
);

it.each([
  [4, noGhAuth, "output"],
  [4, noGhAuth.padEnd(4_001, "\n"), ""],
  [4, `unknown flag: --match-head-commit\n${ghUsage}`, ""],
  [1, "accepts at most 1 arg(s), received 1\n", ""],
] as const)(
  "does not accept an invalid local refusal diagnosis (%s, %s)",
  async (exitCode, stderr, data) => {
    const exec: Exec = {
      ...fixtureExec(),
      async runText(_cmd, _args, opts) {
        opts?.onOutput?.("stderr", stderr);
        opts?.onExit?.();
        return { ok: true, data, exitCode };
      },
    };
    expect(await sendMergePr(exec, mergeArgv, sendCredential)).toEqual({
      receipt: expect.anything(),
    });
  },
);

it.each(credentialKinds)("keeps no part of a %s where the receipt is cut", async (kind) => {
  for (const stderr of splitFromEnd(4000, kind)) {
    const exec: Exec = {
      ...fixtureExec(),
      async runText(_cmd, _args, opts) {
        for (let at = 0; at < stderr.length; at += 1000)
          opts?.onOutput?.("stderr", stderr.slice(at, at + 1000));
        opts?.onExit?.();
        return { ok: true, data: "", exitCode: 1 };
      },
    };
    const { receipt } = await sendMergePr(exec, mergeArgv, sendCredential);
    expect(receipt.output).toMatch(/y{50}$/u);
    expect(receipt.output?.length).toBeLessThanOrEqual(4000);
    expect(showsCredential(receipt), receipt.output?.slice(0, 80)).toBe(false);
  }
});

it("decides a refusal on what GitHub said, not on the masked text", async () => {
  const send = (stderr: string) =>
    sendMergePr(
      {
        ...fixtureExec(),
        async runText(_cmd, _args, opts) {
          opts?.onOutput?.("stderr", stderr);
          opts?.onExit?.();
          return { ok: true, data: "", exitCode: 1 };
        },
      },
      mergeArgv,
      sendCredential,
    );
  const key = (between: string) =>
    [`-----BEGIN ${"PRIVATE KEY"}-----`, "QZ".repeat(20), `-----END ${"PRIVATE KEY"}-----`].join(
      between,
    );
  const split = await send(`GraphQL: HTTP 403: ${key("\n")} (mergePullRequest)\n`);
  expect(split.receipt.output).toContain("GraphQL: HTTP 403: [redacted] (mergePullRequest)");
  expect(split).not.toHaveProperty("refusal");
  const whole = await send(`GraphQL: HTTP 403: ${key(" ")} (mergePullRequest)\n`);
  expect(whole.refusal).toBe("GraphQL: HTTP 403: [redacted] (mergePullRequest)");
});

it("preserves the flag-off single-fork merge path for the same local diagnostic", async () => {
  world.saved = await validSweep();
  const { host, threadId, raise } = open();
  const id = cardId(await raise());
  world.replies[sendKey] = { exit: 4, stderr: noGhAuth };
  expect(await sendMergePr(fixtureExec(), mergeArgv, sendCredential)).toMatchObject({
    localRefusal: "gh is not signed in",
  });
  expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
    card: { state: "executing" },
  });
  expect(host.cards.laneCharges()).toEqual([repo.toLowerCase()]);
});

it("reports a missing gh executable as a local Merge refusal", async () => {
  const missing = join(world.directory, "empty-path");
  mkdirSync(missing);
  const exec = new HostExec({
    appData: world.directory,
    managedTools: [],
    capturedPath: missing,
    installer: { binDir: async () => undefined },
    env: { PATH: missing },
  });
  expect(await sendMergePr(exec, ["pr", "merge", "--help"], sendCredential)).toMatchObject({
    localRefusal: expect.stringMatching(/gh.*not found/i),
  });
});

it("keeps an approved card waiting when the newer sweep reads its merge order", async () => {
  const exec = fixtureExec();
  world.saved = await validSweep(exec);
  const { host, threadId, raise } = open(exec);
  const id = cardId(await raise());
  const evidence = need(world.saved.actionEvidence);
  const rollout = {
    ...evidence.context.rollout,
    ordering: [{ service: "legal", after: ["schema"] }],
  };
  need(evidence.facts.fleet.data).rollout = JSON.stringify({ schema: 1, ...rollout });
  world.saved = {
    ...world.saved,
    actionEvidence: { ...evidence, context: { ...evidence.context, rollout } },
  };
  expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
    card: { state: "waiting", outcome: { reason: "merges after schema" } },
  });
  expect(host.cards.listIntents()).toEqual([]);
  expect(sends()).toEqual([]);
});

it.each([
  ["a fleet stop", "merges paused: schema stopped on main"],
  ["an unread rollout", "rollout not read"],
] as const)(
  "waits when %s appears during the approved merge's binding reads",
  async (change, reason) => {
    const exec = fixtureExec();
    world.saved = await validSweep(exec);
    const clear = world.saved;
    const paused = await validSweep(exec);
    const { facts } = need(paused.actionEvidence);
    if (change === "a fleet stop")
      facts.rolloutStops = {
        [peer]: { why: "real", where: "main", run: 99, at: paused.view.sweptAt },
      };
    else delete need(facts.github.data).repos[TEMPLATE_REPO];
    const { host, threadId, raise } = open(exec);
    world.saved = paused;
    expect(await raise()).toMatchObject({ raised: false, reason });
    world.saved = clear;
    const id = cardId(await raise());
    world.beforeCommand = (args) => {
      if (args.includes(reviewsUrl)) world.saved = paused;
    };
    expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
      card: { state: "waiting", outcome: { reason } },
    });
    expect(host.cards.listIntents()).toEqual([]);
    expect(sends()).toEqual([]);

    world.beforeCommand = undefined;
    world.saved = clear;
    await host.reconcileAll(() => false);
    expect(sends()).toEqual([mergeArgv]);
  },
);

it("records the bound merge and charge before sending once, then looks up the receipt", async () => {
  world.saved = await validSweep();
  const { host, db, threadId, raise, requestSweep } = open();
  const templateThread = host.engine.create({ scope: "template" });
  const rollout = host.rollouts(templateThread);
  expect(rollout).toMatchObject({ sync: true, merge: true });
  const [board] = rollout.boards;
  expect(board).toMatchObject({ cardIds: [] });
  expect(board?.rows).toHaveLength(services.length);
  const id = cardId(await raise());
  expect(host.cards.get(id)).toMatchObject({
    target: { repo, label: `${repo}#${number} → main` },
    bindings: expect.arrayContaining([
      { name: "headSha", value: headSha },
      { name: "baseSha", value: baseSha },
      { name: "templateCommit", value: headMarker },
      { name: "laneRoom", value: "checked on approval" },
    ]),
  });
  expect(requestSweep).not.toHaveBeenCalled();
  requestSweep.mockImplementation(async () => {
    expect(host.cards.get(id)?.state).toBe("applied");
    throw new Error("sweep unavailable");
  });
  world.beforeCommand = (args) => {
    if (args[0] !== "pr") return;
    expect(host.cards.get(id)?.state).toBe("executing");
    const onDisk = db
      .prepare("SELECT intent_json, charged FROM act_intents WHERE card_id = ?")
      .get(id);
    expect(onDisk?.charged).toBe(1);
    expect(JSON.parse(String(onDisk?.intent_json))).toMatchObject({
      argv: mergeArgv,
      mergePr: { repo, number, headSha, baseSha },
      accountId: String(account.id),
      bindings: expect.arrayContaining([{ name: "laneRoom", value: "0 of 1 before dispatch" }]),
    });
    world.replies[sendKey] = {
      stderr: `${"line\n".repeat(1000)}\x1b[35m${ack}\x1b[0m\n`,
      stdout: "stdout is not a receipt",
    };
    setMerged();
  };
  world.hostCalls = [];
  const decision = { threadId, cardId: id, decision: "approve" as const };
  const logError = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const results = await Promise.all([host.decideCard(decision), host.decideCard(decision)]);
    expect(results.map(({ decided }) => decided)).toEqual([true, false]);
    await vi.waitFor(
      () =>
        expect(host.cards.get(id)).toMatchObject({
          state: "applied",
          outcome: { mergeSha, merge: { mergedBy: account, source: "receipt" } },
        }),
      { timeout: 8000 },
    );
    expect(requestSweep).toHaveBeenCalledOnce();
    await expect(requestSweep.mock.results[0]?.value).rejects.toThrow("sweep unavailable");
    expect(logError).toHaveBeenCalledExactlyOnceWith(
      "Could not request a sweep after a template write.",
    );
  } finally {
    logError.mockRestore();
  }
  expect(sends()).toEqual([mergeArgv]);
  const sent = world.hostCalls.findIndex(({ args }) => args[0] === "pr");
  const asked = (calls: typeof world.hostCalls) =>
    calls.map(({ args, opts: { cwd: _cwd, signal: _signal, ...opts } }) => ({ args, opts }));
  expect(asked([need(world.hostCalls[sent])])).toEqual([
    {
      args: mergeArgv,
      opts: {
        env: { GH_FORCE_TTY: "true", GH_PROMPT_DISABLED: "1", GH_DEBUG: "" },
        credential: sendCredential,
        acceptNonZeroExit: true,
        timeoutMs: 30_000,
        onExit: expect.any(Function),
        onOutput: expect.any(Function),
      },
    },
  ]);
  const root = `repos/${repo}`;
  const text = ["--jq", '{text: (.content | gsub("\\n"; "") | @base64d)}'];
  const read = (timeoutMs: number, ...args: string[]) => ({
    args: ["api", ...args],
    opts: { timeoutMs },
  });
  const byArgs = (a: { args: string[] }, b: { args: string[] }) =>
    a.args.join(" ") < b.args.join(" ") ? -1 : 1;
  const [live, ...proof] = asked(world.hostCalls.slice(0, sent)).sort((a, b) =>
    a.args[1] === "graphql" ? -1 : b.args[1] === "graphql" ? 1 : byArgs(a, b),
  );
  expect(live).toEqual({
    args: ["api", "graphql", "-f", expect.stringContaining(`pullRequest(number: ${number})`)],
    opts: { timeoutMs: 60_000, acceptNonZeroExit: true },
  });
  expect(proof).toEqual(
    [
      { args: ["auth", "token", "--hostname", "github.com"], opts: {} },
      {
        args: ["api", "--hostname", "github.com", "user"],
        opts: { timeoutMs: 15_000, credential: sendCredential },
      },
      read(15_000, "--hostname", "github.com", variableUrl(repo)),
      ...[
        ["user"],
        [url],
        [compareUrl],
        [`${root}/git/trees/${baseSha}?recursive=1`],
        [`${root}/git/trees/${headSha}?recursive=1`],
        [rulesUrl],
        [reviewsUrl],
        [liveChecks],
        [`${commits}/status?per_page=100&page=1`],
        [`${root}/contents/.github/CODEOWNERS?ref=${baseSha}`, ...text],
        [`${root}/contents/.github/workflows/validate.yml?ref=${baseSha}`, ...text],
      ].map((args) => read(45_000, ...args)),
    ].sort(byArgs),
  );
  const { intent } = need(host.cards.listIntents()[0]);
  expect(intent.receipt?.output).toContain(ack);
  expect(intent.receipt?.output).not.toContain("stdout");
  expect(intent.receipt?.output?.length).toBeLessThanOrEqual(4000);
  expect(intent.receipt?.sendEndedAt).toBeGreaterThanOrEqual(intent.intentAt);
});

it("waits on an applied merge until the next sweep reads it settled", async () => {
  const exec = fixtureExec();
  const extra = { id: "storage", repo: "Azure/osdu-spi-storage", upstream: "" };
  const repository = need(captured.github.data?.repos[extra.repo]);
  const extraPr = need(repository.prs.find(({ head }) => head.startsWith("template-sync/")));
  for (const fork of [...forks, { name: extra.repo, repository, pr: extraPr, alias: "r_fork2" }]) {
    const fixture = fixtureFork(fork.name, fork.repository, fork.pr, "docs/adr.md");
    Object.assign(world.replies, fixture.routes, {
      [fork.alias]: { json: { data: { [fork.alias]: fixture.graph } } },
    });
  }
  world.saved = await collect(exec, [...services, extra]);
  const { host, threadId, raise } = open(exec);
  const approve = (cardId: string) => host.decideCard({ threadId, cardId, decision: "approve" });
  const peerFork = need(forks[1]);
  const peerOffer = () => raise(peer, { number: peerFork.pr.number });
  const first = cardId(await raise());
  const second = cardId(await peerOffer());
  const mergedAt = new Date(Date.parse(world.saved.view.sweptAt) + 1000).toISOString();
  world.beforeCommand = (args) => {
    if (args[0] === "pr" && args.includes(repo)) setMerged(mergedAt);
  };
  await approve(first);
  await vi.waitFor(
    () =>
      expect(host.cards.get(first)).toMatchObject({
        state: "applied",
        outcome: { mergedAt },
      }),
    { timeout: 8000 },
  );

  world.beforeCommand = undefined;
  const peerFixture = fixtureFork(peer, peerFork.repository, peerFork.pr, "docs/adr.md");
  world.replies.fork = {
    json: {
      data: {
        fork: {
          nameWithOwner: peer,
          main: { target: { oid: peerFork.repository.head?.sha } },
          pullRequest: peerFixture.pull,
        },
      },
    },
  };
  const peerArgv = [
    "pr",
    "merge",
    String(peerFork.pr.number),
    "-R",
    peer,
    "--merge",
    "--match-head-commit",
    peerFork.pr.headSha,
  ];
  world.replies[peerArgv.join(" ")] = {
    stderr: `✓ Merged pull request ${peer}#${peerFork.pr.number} (Sync Template)\n`,
  };
  const reason = "merges after legal settles";
  expect(await raise(extra.repo, { number: extraPr.number })).toMatchObject({
    raised: false,
    reason,
  });
  expect(await approve(second)).toMatchObject({ card: { state: "waiting", outcome: { reason } } });
  expect(sends()).toEqual([mergeArgv]);

  const { facts } = need(world.saved.actionEvidence);
  const github = need(facts.github.data);
  const legalRepo = need(github.repos[repo]);
  const list = need(github.lists?.[repo]);
  const pr = need(legalRepo.prs[0]);
  legalRepo.marker = headMarker;
  legalRepo.prs = [];
  legalRepo.openPrs = 0;
  list.pullRequests = { ...list.pullRequests, data: { total: 0, rows: [] } };
  list.pastPrs = { ...list.pastPrs, data: { rows: [{ ...pr, mergedAt, mergeSha }] } };
  const run = need(captured.runs.data?.[repo]?.main[0]);
  need(facts.runs.data)[repo] = {
    main: [
      {
        ...run,
        sha: mergeSha,
        createdAt: mergedAt,
        updatedAt: mergedAt,
        status: "completed",
        conclusion: "success",
      },
    ],
    template: [],
    cascade: [],
    sync: [],
  };
  world.saved = {
    ...world.saved,
    view: { ...world.saved.view, sweptAt: new Date(Date.parse(mergedAt) + 1000).toISOString() },
  };
  await host.reconcileAll(() => false);
  expect(sends()).toEqual([mergeArgv, peerArgv]);
});

it.each([
  ["both required check apps", "success", null, "github-actions, github-advanced-security"],
  [
    "the neutral run's title",
    "neutral",
    "1 configuration\nnot found",
    "code scanning neutral: 1 configuration not found",
  ],
])(
  "shows %s and the unrequired queued CLA on the raised merge card",
  async (_label, conclusion, title, detail) => {
    graphPull({ mergeStateStatus: "UNSTABLE" });
    world.replies[liveChecks] = {
      json: {
        total_count: 3,
        check_runs: [
          {
            ...check(headSha, 15368),
            conclusion,
            app: { id: 15368, slug: "github-actions" },
          },
          {
            ...check(headSha, 57789),
            conclusion,
            output: { title },
            app: { id: 57789, slug: "github-advanced-security" },
          },
          {
            ...check(headSha, 95686),
            name: "license/cla",
            status: "queued",
            conclusion: null,
            app: { id: 95686, slug: "microsoft-github-policy-service" },
          },
        ],
      },
    };
    world.saved = await collect(fixtureExec());
    const { host, raise } = open();
    const id = cardId(
      await raise((name) => (name === repo ? { repo } : { reason: "Fork not read" }), {
        fork: repo,
        number,
      }),
    );
    expect(host.cards.get(id)?.bindings).toEqual(
      expect.arrayContaining([
        {
          name: "Required checks",
          value: `${checkName}: green (${detail})`,
        },
        {
          name: "Checks not required",
          value: "license/cla: queued (microsoft-github-policy-service)",
        },
      ]),
    );
    expect(sends()).toEqual([]);
  },
);

it.each(["unread", "moved"] as const)(
  "distinguishes a %s template marker after a lane wait",
  async (variant) => {
    const exec = fixtureExec();
    world.saved = await validSweep(exec);
    const { host, threadId, raise } = open(exec);
    const id = cardId(await raise());
    const original = world.saved;
    const linked = need(original.actionEvidence);
    world.saved = {
      ...original,
      actionEvidence: {
        ...linked,
        facts: {
          ...linked.facts,
          runs: { ...linked.facts.runs, error: "not read" },
        },
      },
    };
    expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
      card: { state: "waiting" },
    });
    world.saved = original;
    graphPull({
      headRef: { target: { file: { object: variant === "moved" ? { text: other } : null } } },
    });
    await host.reconcileAll(() => false);
    expect(host.cards.get(id)).toMatchObject({
      state: variant === "moved" ? "binding failed" : "waiting",
      outcome: { reason: "Template commit moved or is not read." },
    });
    expect(host.cards.listIntents()).toEqual([]);
    expect(sends()).toEqual([]);
    graphPull({});
    await host.reconcileAll(() => false);
    expect(sends()).toEqual(variant === "unread" ? [mergeArgv] : []);
  },
);

it.each(["peer author", "peer pull", "peer delta"] as const)(
  "uses the latest sweep assessment when the %s cannot prove a shared delta",
  async (gap) => {
    const exec = fixtureExec();
    world.saved = await validSweep(exec);
    const { host, threadId, raise } = open(exec);
    const id = cardId(await raise());
    const source = need(world.saved.actionEvidence);
    const proof = need(
      source.facts.template.data?.proofs?.[templateProofKey(peer, need(forks[1]).pr.number)],
    );
    if (gap === "peer author") {
      const pr = need(source.facts.github.data?.lists?.[peer]?.pullRequests.data?.rows[0]);
      pr.authorApp = false;
    } else {
      const objects = gap === "peer pull" ? [proof.reads.pull] : proof.reads.delta;
      const before = new Date(source.context.clock.now().getTime() - 11 * 60_000).toISOString();
      const unread =
        gap === "peer pull" ? { observedAt: before } : { failure: "delta read failed" };
      source.reads.template =
        source.reads.template?.map((record) =>
          objects.includes(record.object) ? { ...record, ...unread } : record,
        ) ?? [];
    }
    expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
      card: {
        state: "waiting",
        outcome: { reason: expect.stringContaining("group's delta is not read") },
      },
    });
    expect(sends()).toEqual([]);
  },
);

it.each([
  ...[400, 401, 403, 404, 422, 429].map(
    (status) => [`GraphQL: HTTP ${status}: rejected (mergePullRequest)`, true] as const,
  ),
  ["GraphQL: Head sha was modified. Review and try the merge again. (mergePullRequest)", true],
  ["GraphQL: HTTP 403: rejected (repository.pullRequest)", false],
  ["HTTP 403: Forbidden (https://api.github.com/graphql)", false],
  ["GraphQL: HTTP 500: unavailable (mergePullRequest)", false],
] as const)("handles only a proved send refusal: %s", async (stderr, refused) => {
  world.saved = await validSweep();
  const { host, threadId, raise } = open();
  const id = cardId(await raise());
  world.replies[sendKey] = { exit: 1, stderr: `${stderr}\n` };
  const result = await host.decideCard({ threadId, cardId: id, decision: "approve" });
  expect(result).toMatchObject({ card: { state: refused ? "not applied" : "executing" } });
  expect(host.cards.laneCharges()).toEqual(refused ? [] : [repo.toLowerCase()]);
  expect(sends()).toEqual([mergeArgv]);
});

it("records GitHub's refusal when the head moves between approval and send", async () => {
  world.saved = await validSweep();
  const { host, threadId, raise } = open();
  const id = cardId(await raise());
  world.beforeCommand = (argv) => {
    if (argv[0] !== "pr") return;
    graphPull({ headRefOid: other });
    const matched = argv[argv.indexOf("--match-head-commit") + 1];
    world.replies[sendKey] =
      matched !== other
        ? {
            exit: 1,
            stderr:
              "GraphQL: Head sha was modified. Review and try the merge again. (mergePullRequest)\n",
          }
        : { stderr: `${ack}\n` };
  };
  expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
    card: {
      state: "not applied",
      outcome: { reason: expect.stringContaining("Head sha was modified") },
    },
  });
  expect(host.cards.laneCharges()).toEqual([]);
  expect(sends()).toEqual([mergeArgv]);
});

it.each([
  ["token", tokenRead, "GitHub token not read."],
  ["account id", "user", "GitHub account id not read."],
])("writes and sends nothing when the %s is not read", async (_what, key, reason) => {
  world.saved = await validSweep();
  const { host, threadId, raise } = open();
  const id = cardId(await raise());
  world.replies[key] = { exit: 1, stderr: "not read" };
  expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
    card: { state: "waiting", outcome: { reason } },
  });
  expect(host.cards.listIntents()).toEqual([]);
  expect(host.cards.laneCharges()).toEqual([]);
  expect(sends()).toEqual([]);
});

it("merges as the account it admitted when the stored sign-in changes before the send", async () => {
  world.saved = await validSweep();
  const { host, threadId, raise } = open();
  const id = cardId(await raise());
  world.beforeCommand = (args) => {
    if (args.includes("user")) world.replies[tokenRead] = { stdout: "made-up-other-token\n" };
  };
  await host.decideCard({ threadId, cardId: id, decision: "approve" });
  expect(host.cards.listIntents()).toMatchObject([
    { intent: { accountId: String(account.id), receipt: { exitCode: 0 } } },
  ]);
  expect(sends()).toEqual([mergeArgv]);
});

it("refuses a merge that never started, and keeps its token out of the store", async () => {
  const exec = fixtureExec();
  world.saved = await validSweep(exec);
  const { host, threadId, raise } = open(exec);
  const first = cardId(await raise());
  const run = exec.runText;
  exec.runText = async (cmd, args, opts) =>
    args[0] === "pr"
      ? { ok: false, error: "spawn gh ENOENT", code: null, notStarted: true }
      : run(cmd, args, opts);
  expect(await host.decideCard({ threadId, cardId: first, decision: "approve" })).toMatchObject({
    card: { state: "not applied", outcome: { reason: "gh executable not found" } },
  });
  expect(host.cards.listIntents()).toMatchObject([{ closedAs: "not applied", charged: false }]);
  // Printed raw, as no real call does, so only the host's own list of secrets can hide it.
  exec.runText = async (cmd, args, opts) => {
    if (args[0] !== "pr") return run(cmd, args, opts);
    opts?.onOutput?.("stderr", `token ${sendToken}\n`);
    opts?.onExit?.();
    return { ok: true, data: "", exitCode: 1 };
  };
  const second = cardId(await raise());
  await host.decideCard({ threadId, cardId: second, decision: "approve" });
  const { intent } = need(host.cards.listIntents().find(({ card }) => card.id === second));
  expect(intent.receipt?.output).toMatch(/^token .?redacted.?$/mu);
  const database = join(world.directory, "store.sqlite");
  for (const path of [database, `${database}-wal`, join(world.directory, "gh.log")])
    if (existsSync(path)) expect(readFileSync(path).includes(sendToken), path).toBe(false);
});

it.each(["before the command is asked for", "as the command starts"])(
  "sends no merge once the host is stopping, when the stop comes %s",
  async (when) => {
    world.saved = await validSweep();
    const { host, threadId, raise } = open();
    const id = cardId(await raise());
    let stopping: Promise<void> | undefined;
    // Not awaited here: stopping waits for the approval that is asking for this command.
    if (when === "as the command starts")
      world.beforeCommand = ([command]) => {
        if (command === "pr") stopping = host.stop();
      };
    else {
      const cards = host.cards as unknown as { executing(id: string): unknown };
      const executing = cards.executing.bind(cards);
      cards.executing = (card) => {
        stopping = host.stop();
        return executing(card);
      };
    }
    const result = await host.decideCard({ threadId, cardId: id, decision: "approve" });
    expect(stopping).toBeDefined();
    await stopping;
    expect(sends()).toEqual([]);
    expect(result).toMatchObject({
      card: { state: "not applied", outcome: { reason: "stopped before sending" } },
    });
    expect(host.cards.listIntents()).toMatchObject([{ closedAs: "not applied", charged: false }]);
    expect(host.cards.laneCharges()).toEqual([]);
  },
);

it.skipIf(process.platform === "win32")(
  "records a killed merge's observed send end without treating it as an acknowledgment",
  async () => {
    world.saved = await validSweep();
    const { host, threadId, raise } = open();
    const id = cardId(await raise());
    world.replies[sendKey] = { kill: true };
    await host.decideCard({ threadId, cardId: id, decision: "approve" });
    const { intent } = need(host.cards.listIntents()[0]);
    expect(intent.receipt?.exitCode).toBeNull();
    expect(intent.receipt?.sendEndedAt).toBeGreaterThanOrEqual(intent.intentAt);
    expect(sends()).toEqual([mergeArgv]);
  },
);

function syncReplies() {
  const main = need(captured.github.data?.repos[TEMPLATE_REPO]?.head).sha;
  const old = need(primary.repository.marker);
  world.replies["auth status --hostname github.com"] = {
    stdout: readFileSync(new URL("../setup/fixtures/gh-status-ok.txt", import.meta.url), "utf8"),
  };
  world.replies[`repos/${TEMPLATE_REPO}/commits/main`] = { json: { sha: main } };
  world.replies[`repos/${TEMPLATE_REPO}/compare/${old}...${main}`] = { json: { status: "ahead" } };
  world.replies[`repos/${peer}`] = { json: { default_branch: "main" } };
  for (const status of ["queued", "in_progress", "waiting", "requested", "pending"]) {
    world.replies[
      `repos/${peer}/actions/workflows/sync-template.yml/runs?status=${status}&per_page=100&page=1`
    ] = {
      json: { total_count: 0, workflow_runs: [] },
    };
  }
  world.replies.currentness = {
    json: {
      data: {
        repository: {
          marker: { text: old },
          pullRequests: { nodes: [], totalCount: 0 },
        },
      },
    },
  };
  world.replies[`workflow run sync-template.yml -R ${peer} --ref main`] = {
    stdout: `https://github.com/${peer}/actions/runs/50184710980\n`,
  };
  return main;
}

it("admits one write when merge and Sync Template race for the last lane", async () => {
  const exec = fixtureExec();
  world.saved = await validSweep(exec);
  const { host, threadId, raise } = open(exec);
  const mergeId = cardId(await raise());
  const main = syncReplies();
  const sync = host.cards.raise({
    threadId,
    tool: "sync_template",
    tier: "change",
    target: { repo: peer, label: peer },
    args: {},
    bindings: [
      { name: "templateMain", value: main },
      { name: "templateTarget", value: main },
      { name: "workflowRef", value: "main" },
      { name: "laneRoom", value: "checked on approval" },
    ],
  });
  if (!sync.raised) throw new Error("Could not raise fixture Sync Template card.");
  let readStarted = () => {};
  const syncRead = new Promise<void>((resolve) => {
    readStarted = resolve;
  });
  const readWhileSending = vi.fn(readStarted);
  let sending = false;
  world.beforeCommand = async ([command, what]) => {
    if (command === "auth" && what === "status" && sending) readWhileSending();
    if (command !== "pr") return;
    sending = true;
    // The send ends only once the other card reads, so a lock held through the send hangs here.
    await Promise.race([syncRead, waiting]);
  };
  const approve = (cardId: string) => host.decideCard({ threadId, cardId, decision: "approve" });
  const merging = approve(mergeId);
  const waiting = approve(sync.card.id);
  const [, lost] = await Promise.all([merging, waiting]);
  expect(lost).toMatchObject({
    card: { state: "waiting", outcome: { reason: "lane full (1 of 1)" } },
  });
  expect(readWhileSending).toHaveBeenCalledOnce();
  expect(sends()).toEqual([mergeArgv]);
  expect(host.cards.laneCharges()).toEqual([repo.toLowerCase()]);
});

it.each([
  ["approved", 0, "binding failed"],
  ["intent", 0, "unknown"],
  ["executing", 0, "unknown"],
  ["sent", 1, "unknown"],
  ["receipt", 1, "applied"],
  ["closed", 1, "not applied"],
] as const)("never sends again after the host dies at %s", async (point, count, expected) => {
  world.saved = await validSweep();
  const { threadId, raise } = open();
  const id = cardId(await raise());
  await world.dispose?.();
  world.dispose = undefined;
  const source = need(world.saved.actionEvidence);
  const database = join(world.directory, "store.sqlite");
  const evidence = join(world.directory, "evidence.json");
  writeFileSync(
    evidence,
    JSON.stringify({
      facts: source.facts,
      reads: source.reads,
      services,
      at: source.context.clock.now().toISOString(),
      rollout: source.context.rollout,
    }),
  );
  if (point === "closed")
    world.replies[sendKey] = {
      stderr: "GraphQL: HTTP 422: request refused (mergePullRequest)\n",
      exit: 1,
    };
  writeConfig(point === "sent");
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL("./fixtures/merge-pr-crash.mjs", import.meta.url)),
      database,
      world.configPath,
      point,
      id,
      evidence,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const ended = once(child, "exit");
  const sentFile = `${world.configPath}.sent`;
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    errors += chunk;
  });
  try {
    await vi.waitFor(
      () => {
        if (point === "sent") expect(existsSync(sentFile), errors).toBe(true);
        else expect(output, errors).toContain(`checkpoint ${point}`);
      },
      { timeout: 8000 },
    );
  } finally {
    child.kill("SIGKILL");
    await ended;
    await killSent(sentFile);
  }
  if (point === "receipt") setMerged();
  const { host } = open();
  await vi.waitFor(
    () => {
      const card = host.cards.get(id);
      expect(card?.state, JSON.stringify(card?.outcome)).toBe(expected);
    },
    { timeout: 8000 },
  );
  if (expected === "unknown") {
    await vi.waitFor(
      () => expect(host.cards.get(id)?.outcome?.reason).toBe("Merge send end time not recorded."),
      { timeout: 8000 },
    );
  }
  expect(await host.decideCard({ threadId, cardId: id, decision: "approve" })).toMatchObject({
    decided: false,
  });
  expect(sends()).toHaveLength(count);
});

it("admits a proved path-filtered merge without charging a full lane", async () => {
  for (const { name, repository, pr } of forks) {
    Object.assign(world.replies, fixtureFork(name, repository, pr, "docs/adr.md").routes);
  }
  world.saved = await collect(fixtureExec());
  const facts = need(world.saved.actionEvidence).facts;
  const occupied = need(facts.runs.data?.[peer]);
  const recorded = need(captured.runs.data?.[peer]?.main[0]);
  occupied.main = [{ ...recorded, status: "in_progress" }];
  expect(admissionLanes(world.saved.actionEvidence).load).toMatchObject({
    cap: 1,
    inflight: [expect.objectContaining({ repo: peer })],
  });
  const { host, threadId, raise } = open();
  const id = cardId(await raise());
  await host.decideCard({ threadId, cardId: id, decision: "approve" });
  expect(sends()).toEqual([mergeArgv]);
  expect(host.cards.laneCharges()).toEqual([]);
  expect(host.cards.get(id)?.bindings).toContainEqual({
    name: "laneRoom",
    value: "does not borrow",
  });
});
