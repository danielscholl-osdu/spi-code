// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import { buildBriefing, todayLines } from "../src/brief/index";
import type { Facts, PrFact } from "../src/facts";
import { buildModel } from "../src/model/index";
import { TEMPLATE_MAIN_EXCLUDED } from "../src/model/queue";
import { fixtureContext } from "./briefing-setup";
import { settled } from "./flow-states";
import { FIXTURE_NOW, releasedFacts as released } from "./harness";

function dependabotPr(repo: string, number: number): PrFact {
  return {
    repo,
    number,
    title: "build(deps): bump spring-boot",
    url: `https://github.com/${repo}/pull/${number}`,
    createdAt: "2026-10-11T00:00:00Z",
    updatedAt: "2026-10-11T00:00:00Z",
    draft: false,
    head: `dependabot/maven/spring-boot-${number}`,
    base: "main",
    headSha: "d0d0",
    author: "dependabot",
    labels: [],
    checks: [],
  };
}

function model(edit?: (f: Facts) => void) {
  const f = settled(released());
  edit?.(f);
  return buildModel(f, FIXTURE_NOW, {}, fixtureContext);
}

describe("the template rollout", () => {
  test("each fork's row reads its position, PR, review and open Dependabot PRs", () => {
    const m = model((f) => {
      const repos = f.github.data?.repos;
      repos?.["Azure/osdu-spi-entitlements"]?.prs.push(
        dependabotPr("Azure/osdu-spi-entitlements", 52),
        dependabotPr("Azure/osdu-spi-entitlements", 54),
      );
      const legal = repos?.["Azure/osdu-spi-legal"]?.prs.find((p) => p.number === 33);
      if (legal) legal.reviewDecision = "APPROVED";
    });
    const row = (svc: string) => m.template.rows.find((r) => r.service === svc);
    expect(row("schema")?.label).toBe("v1.2.0 +2");
    expect(row("entitlements")?.pr?.number).toBe(48);
    expect(row("entitlements")?.dependabot.map((p) => p.number)).toEqual([52, 54]);
    expect(row("file")?.dependabot).toEqual([]);
    expect(row("legal")?.pr?.reviewDecision).toBe("APPROVED");
  });

  test("a template-sync PR failing on its own counts as failing; one red on the stack does not", () => {
    const m = model((f) => {
      const file = f.github.data?.repos["Azure/osdu-spi-file"]?.prs.find((p) => p.number === 51);
      const deploy = file?.checks.find((c) => c.name === "Deploy and Test");
      const key = `Azure/osdu-spi-file#${deploy?.id}`;
      const detail = f.details.data?.[key];
      if (!detail || !f.details.data) throw new Error("file #51 Deploy and Test");
      f.details.data[key] = { ...detail, failedStep: "Prove", reason: "2 acceptance tests failed" };
    });
    const step = m.template.steps.find((s) => s.label === "v1.2.0 +2");
    expect(step?.failing).toEqual(["file"]);
    expect(step?.waiting).toHaveLength(3);
  });

  test("a red PR on osdu-spi is a P0", () => {
    const m = model((f) => {
      f.github.data?.repos["Azure/osdu-spi"]?.prs.push({
        ...dependabotPr("Azure/osdu-spi", 263),
        reviewDecision: "REVIEW_REQUIRED",
        checks: [
          { id: 9, name: "Lint", workflow: "CI", status: "COMPLETED", conclusion: "FAILURE" },
        ],
      });
    });
    const item = m.queue.items.find((i) => i.id === "template-pr:263");
    expect(item?.rung).toBe(0);
    expect(item?.text).toMatch(/· fails Lint$/);
  });
});

describe("osdu-spi's own main", () => {
  const run = (conclusion: string) => ({
    id: 77,
    workflowId: 5,
    name: "Template Development CI",
    path: ".github/workflows/dev-ci.yml",
    branch: "main",
    event: "push",
    revision: "c".repeat(40),
    attempt: 1,
    status: "completed",
    conclusion,
    createdAt: "2026-10-12T09:00:00Z",
    updatedAt: "2026-10-12T09:10:00Z",
    url: "https://github.com/Azure/osdu-spi/actions/runs/77",
  });
  const withMain = (
    conclusion: string,
    edit?: (fact: NonNullable<Facts["serviceRuns"]>[string]) => void,
  ) =>
    model((f) => {
      const result = run(conclusion);
      const fact = {
        read: {
          source: "github",
          object: "repos/Azure/osdu-spi/actions/runs",
          observedAt: "2026-10-12T10:00:00Z",
          completeness: { kind: "complete" as const },
        },
        jobs: [],
        history: {
          cut: false,
          runs: [result],
          failures: conclusion === "failure" ? [{ run: result, job: "build", step: "Test" }] : [],
          workflows: [
            {
              id: 5,
              name: result.name,
              path: result.path,
              state: "active",
              scope: "main" as const,
              result,
              lastReadAt: "2026-10-12T10:00:00Z",
            },
            {
              id: 6,
              name: "OpenSSF Scorecard",
              path: ".github/workflows/scorecard.yml",
              state: "active",
              scope: "main" as const,
              result: { ...result, id: 78, workflowId: 6, name: "OpenSSF Scorecard" },
              lastReadAt: "2026-10-12T10:00:00Z",
            },
          ],
        },
      };
      edit?.(fact);
      f.serviceRuns = { ...f.serviceRuns, "Azure/osdu-spi": fact };
    });
  const blocked = (m: ReturnType<typeof model>) => {
    const items = m.queue.items.filter((i) => i.kind === "template-main");
    const briefing = buildBriefing(
      m,
      { state: "clear", problems: [] },
      FIXTURE_NOW,
      fixtureContext,
    );
    const all = todayLines(m, [...briefing.focus, ...briefing.rest], FIXTURE_NOW, fixtureContext);
    const lines = all.filter(({ members }) =>
      members.some(({ id }) => id.startsWith("template-main:")),
    );
    return { items, lines };
  };

  test("a failed newest run on main is one Blocked row homed on osdu-spi", () => {
    const { items, lines } = blocked(withMain("failure"));
    expect(items.map(({ id, rung, scope, url }) => ({ id, rung, scope, url }))).toEqual([
      {
        id: "template-main:5",
        rung: 0,
        scope: "osdu-spi",
        url: "https://github.com/Azure/osdu-spi/actions/runs/77",
      },
    ]);
    expect(items[0]?.text).toBe(
      "main red: Template Development CI › build › Test failed on ccccccc",
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.section).toBe("blocked");
    expect(lines[0]?.members.map(({ home, primary }) => ({ home, primary }))).toEqual([
      {
        home: "engineering",
        primary: expect.objectContaining({ kind: "run", url: items[0]?.url }),
      },
    ]);
  });

  test("a green main holds no row", () => {
    expect(blocked(withMain("success"))).toEqual({ items: [], lines: [] });
  });

  test("a workflow read fresh this sweep is Blocked though the repository's runs read failed", () => {
    const aggregateFailed = withMain("failure", (fact) => {
      fact.read = { ...fact.read, failure: "offline", retainedFrom: "2026-10-11T10:00:00Z" };
    });
    expect(blocked(aggregateFailed).items.map(({ id }) => id)).toEqual(["template-main:5"]);
    expect(blocked(aggregateFailed).lines.map(({ section }) => section)).toEqual(["blocked"]);
  });

  test("a main not read this sweep claims nothing", () => {
    const retained = withMain("failure", (fact) => {
      fact.read = { ...fact.read, failure: "offline", retainedFrom: "2026-10-11T10:00:00Z" };
      for (const workflow of fact.history?.workflows ?? [])
        workflow.lastReadAt = "2026-10-11T10:00:00Z";
    });
    expect(blocked(retained)).toEqual({ items: [], lines: [] });
    const retainedOnly = withMain("failure", (fact) => {
      fact.read = { ...fact.read, retainedFrom: "2026-10-11T10:00:00Z" };
      for (const workflow of fact.history?.workflows ?? [])
        workflow.lastReadAt = "2026-10-11T10:00:00Z";
    });
    expect(blocked(retainedOnly)).toEqual({ items: [], lines: [] });
    const ownReadFailed = withMain("failure", (fact) => {
      fact.read = { ...fact.read, failure: "offline" };
      const [dev] = fact.history?.workflows ?? [];
      if (dev) dev.unread = true;
    });
    expect(blocked(ownReadFailed)).toEqual({ items: [], lines: [] });
    const unread = withMain("failure", (fact) => {
      const [dev] = fact.history?.workflows ?? [];
      if (dev) dev.unread = true;
    });
    expect(blocked(unread)).toEqual({ items: [], lines: [] });
    expect(
      blocked(
        model((f) => {
          delete f.serviceRuns?.["Azure/osdu-spi"];
        }),
      ),
    ).toEqual({ items: [], lines: [] });
  });

  test("only osdu-spi's named scan and automation workflows stay out of Blocked", () => {
    expect([...TEMPLATE_MAIN_EXCLUDED]).toEqual([
      "OpenSSF Scorecard",
      "Dependabot Updates",
      "Dependency Graph",
      "CodeQL",
      "Copilot",
      "Copilot code review",
      "Copilot cloud agent",
      "pages-build-deployment",
    ]);
    const named = (name: string, path: string) =>
      blocked(
        withMain("failure", (fact) => {
          const [dev] = fact.history?.workflows ?? [];
          if (!dev?.result) return;
          Object.assign(dev, { name, path });
          dev.result = { ...dev.result, name, path };
        }),
      ).items.map(({ id }) => id);
    for (const name of TEMPLATE_MAIN_EXCLUDED)
      expect(named(name, `dynamic/${name}`), name).toEqual([]);
    for (const [name, path] of [
      ["CodeQL Analysis", ".github/workflows/codeql.yml"],
      ["Release Management", ".github/workflows/dev-release.yml"],
      ["Cascade Monitor", ".github/workflows/cascade-monitor.yml"],
      ["Copilot Setup Steps", "dynamic/copilot-setup-steps"],
    ] as const)
      expect(named(name, path), name).toEqual(["template-main:5"]);
  });
});
