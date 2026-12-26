// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { KNOWN_SERVICES } from "@spi-code/core";
import type { ToolOutputRedactor } from "@spi-code/threads";
import { describe, expect, it, vi } from "vitest";
import { ScopeRegistry } from "../../scopes/registry.js";
import { runLogOffers } from "../../tools/run-log.js";
import { spiGuideTool } from "../../tools/spi-guide.js";
import { offeredTools, spiReadTools } from "../../tools/spi-reads.js";
import { allGuides, guidesFor, programRules, type ScopeKind } from "./knowledge.js";
import { threadContext } from "./provider.js";

const plain: Pick<ToolOutputRedactor, "text" | "value"> = {
  text: (text) => text,
  value: (value) => value,
};
const reads = offeredTools(spiReadTools(() => undefined, plain));
const tools = [...reads, ...offeredTools([spiGuideTool()])];
const INSTRUCTION_BYTE_BUDGET = 9_000;
const scopes = new ScopeRegistry();
const prepare = (scope: string, offered = tools, registry = scopes) =>
  threadContext({ scopes: registry, tools: offered, redactor: plain }).prepare({
    thread: { scope },
    message: { prompt: "Question" },
  }).instructions;

describe("scope instructions", () => {
  it("name the scope's repositories and remotes, and where its changes land", () => {
    const legal = scopes.lookup("legal");
    if (legal?.kind !== "service" || !legal.upstream) throw new Error("No legal scope");
    const service = prepare("legal");
    expect(service).toContain(`origin ${legal.origin.repo} on GitHub`);
    expect(service).toContain(`upstream ${legal.upstream.repo} on GitLab`);
    expect(service).toContain("Fork · fork_integration");
    expect(service).toContain("File ownership follows .github/upstream-filter.yml");
    expect(service).toContain("unlisted entries are unknown");
    const program = prepare("program");
    for (const scope of scopes.list()) {
      if (scope.kind !== "program") expect(program).toContain(scope.origin.repo);
    }
    expect(program).toContain("Lands in: Asking only.");
    expect(program).not.toContain("Fork · main");
    expect(program).not.toContain("File ownership follows");
    expect(program).toContain("changes no code");
    expect(program).toContain("You write only through the cards offered");
    expect(program).toContain("no file, write or shell tools");
    expect(service).toContain("This thread is Asking: you read the clone and do not edit files.");
  });

  it.each([
    ["fork-main", "This one lands in main."],
    ["fork-integration", "This one lands in fork_integration."],
    ["upstream", "This one lands in Upstream."],
  ] as const)("tells a thread on a %s branch that it is there, and edits here", (target, lands) => {
    const { instructions } = threadContext({ scopes, tools, redactor: plain }).prepare({
      thread: {
        scope: "legal",
        landsIn: {
          target,
          branch: "spi/work",
          baseRef: "refs/remotes/origin/main",
          worktree: "/worktree",
          head: "a".repeat(40),
        },
      },
      message: { prompt: "Question" },
    });
    expect(instructions).toContain(lands);
    expect(instructions).toContain("your folder is its worktree");
    expect(instructions).toContain("You have no command tool");
    expect(instructions).not.toContain("This thread is Asking");
  });

  it("close Copilot's session folder in a thread that has file tools", () => {
    const line = "The session folder your setup names";
    expect(prepare("legal")).toContain(line);
    expect(prepare("template")).toContain(line);
    expect(prepare("program")).not.toContain(line);
  });

  it("list exactly the SPI tools offered, and the fleet they are given", () => {
    for (const { name } of tools) expect(prepare("program")).toContain(`- ${name}: `);
    expect(prepare("program", [])).not.toMatch(/spi_\w+/);
    const [first, second] = KNOWN_SERVICES;
    if (!first || !second) throw new Error("No services");
    const narrowed = prepare("program", tools, new ScopeRegistry([first]));
    expect(narrowed).toContain(scopes.lookup(first.id)?.title ?? first.id);
    const retired = scopes.lookup(second.id);
    expect(retired?.kind === "service" && narrowed.includes(retired.origin.repo)).toBe(false);
  });

  it("tells a thread without change tools where an operator can raise a card", () => {
    const instructions = prepare("environment");
    expect(instructions).toContain(
      "Program operations (sync, merge) are not offered in this thread. When the operator asks for one, name the thread that can raise its card: All services, the Template thread, or the affected fork's own thread, as appropriate. The app runs an approved card; it is not a reason to use a forge by hand, and you never claim the action was taken.",
    );
    expect(instructions).not.toContain("You have no sign-in");
    expect(instructions).not.toContain("Offered program operations");
  });

  it("does not describe an offered card tool as changing nothing", () => {
    const instructions = prepare("template", [
      ...tools,
      {
        name: "sync_template",
        description: "Raise a Sync Template card.",
        tier: "Change",
      },
    ]);
    expect(instructions).toContain(
      "Offered program operations: sync_template. Calling one raises a card for the operator to decide; it does not take the action.",
    );
    expect(instructions).not.toContain("change nothing");
    expect(instructions).not.toContain("are not offered in this thread");
  });

  it("makes a Template thread read once and card every ready rollout row", () => {
    const instructions = prepare("template", [
      ...tools,
      {
        name: "merge_pr",
        description: "Raise a merge card.",
        tier: "Change",
      },
    ]);
    expect(instructions).toContain(
      "For template rollout status, call spi_template once and answer from that read; its counts are complete even when rows are cut.",
    );
    expect(instructions).toContain(
      "When the operator asks you to act on the rollout, raise one merge_pr card for every Ready row.",
    );
  });

  it("does not tell a Template thread to raise merge cards it cannot offer", () => {
    const instructions = prepare("template", tools);
    expect(instructions).toContain(
      "For template rollout status, call spi_template once and answer from that read; its counts are complete even when rows are cut.",
    );
    expect(instructions).not.toContain("raise one merge_pr card for every Ready row");
  });
});

describe("program knowledge", () => {
  const KINDS: readonly [ScopeKind, string][] = [
    ["program", "program"],
    ["service", "legal"],
    ["template", "template"],
    ["environment", "environment"],
  ];
  // A rule written for some kinds only, keyed by the first kind that has it.
  const own = (kind: ScopeKind) =>
    programRules(kind).filter((rule) => !programRules("program").includes(rule));

  it.each(KINDS)("a %s thread carries its rules and no other kind's", (kind, scope) => {
    const text = prepare(scope);
    for (const rule of programRules(kind)) expect(text).toContain(`- ${rule}`);
    for (const [other] of KINDS) {
      for (const rule of own(other)) {
        if (!programRules(kind).includes(rule)) expect(text).not.toContain(rule);
      }
    }
  });

  it("sends a rule written for one kind of scope to that kind alone", () => {
    const only: Record<Exclude<ScopeKind, "program">, string> = {
      service: "The root pom and the shared modules are upstream's.",
      template: "Never patch one fork by hand to get a template change green.",
      environment: "The stack repository merges by squash only",
    };
    for (const [kind, scope] of KINDS) {
      for (const [owner, rule] of Object.entries(only)) {
        expect(prepare(scope).includes(rule)).toBe(owner === kind);
      }
    }
  });

  it("gives each scoped kind a rule of its own beside the ones every thread gets", () => {
    expect(programRules("program").length).toBeGreaterThan(0);
    for (const kind of ["service", "template", "environment"] as const) {
      expect(own(kind).length).toBeGreaterThan(0);
    }
  });

  it.each(KINDS)("a %s thread lists its guides by id, never their steps", (kind, scope) => {
    const text = prepare(scope);
    const listed = guidesFor(kind);
    expect(listed.length).toBeGreaterThan(0);
    for (const guide of allGuides()) {
      const line = `- ${guide.id}: when ${guide.when}.`;
      if (listed.includes(guide)) expect(text).toContain(line);
      else expect(text).not.toContain(line);
      expect(text).not.toContain(guide.steps);
      expect(text).not.toContain(guide.steps.split("\n\n")[0]);
    }
  });

  it("names no guide when the tool that reads one is not offered", () => {
    for (const [, scope] of KINDS) {
      const text = prepare(scope, reads);
      expect(text).not.toContain("Guides hold the steps");
      for (const guide of allGuides()) expect(text).not.toContain(`- ${guide.id}: when `);
      expect(text).toContain("Program rules, learned running this program:");
    }
  });

  it.each(KINDS)("keeps a %s thread's instructions inside the budget", (_kind, scope) => {
    const own = runLogOffers(scopes.lookup(scope), () => scopes.list(), {
      latest: () => undefined,
      exec: { runJSON: vi.fn(), runText: vi.fn() },
      text: { known: plain.text, text: plain.text },
      redact: (value) => value,
    }).map(({ description }) => description);
    const text = prepare(scope, [...tools, ...own]);
    expect(text.includes("Call read_run_log with a failed run's number")).toBe(own.length > 0);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(INSTRUCTION_BYTE_BUDGET);
  });
});

describe("the context seam", () => {
  it("sends the chips the message snapshotted, names included, through the model redactor", () => {
    const fake = ["gh", "p_", "FAKE".repeat(9)].join("");
    const masking: Pick<ToolOutputRedactor, "text"> = {
      text: (text) => `<${text.replaceAll(fake, "[redacted]")}>`,
    };
    const context = threadContext({ scopes, tools, redactor: masking }).prepare({
      thread: { scope: "template" },
      message: {
        prompt: "Question",
        attachments: [{ name: `context:pr:${fake}`, content: '{"id":"rollout"}' }],
      },
    });
    expect(context.attachments).toEqual([
      { name: "<context:pr:[redacted]>", content: '<{"id":"rollout"}>' },
    ]);
  });

  it("refuses a scope it does not know", () => {
    expect(() => prepare("nope")).toThrow("No scope nope.");
  });
});
