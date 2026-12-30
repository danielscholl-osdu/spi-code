// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { KNOWN_SERVICES } from "@spi-code/core";
import type { ToolOutputRedactor } from "@spi-code/threads";
import { describe, expect, it, vi } from "vitest";
import { ScopeRegistry } from "../../scopes/registry.js";
import { rolloutStatusOffers } from "../../tools/rollout-status.js";
import { runLogOffers } from "../../tools/run-log.js";
import { spiGuideTool } from "../../tools/spi-guide.js";
import { offeredTools, spiReadTools } from "../../tools/spi-reads.js";
import { startBranchOffers } from "../../tools/start-branch.js";
import { type Guides, readGuides } from "./guides.js";
import { programRules, type ScopeKind } from "./knowledge.js";
import { threadContext } from "./provider.js";

const plain: Pick<ToolOutputRedactor, "text" | "value"> = {
  text: (text) => text,
  value: (value) => value,
};
const reads = offeredTools(spiReadTools(() => undefined, plain));
const tools = [...reads, ...offeredTools([spiGuideTool(plain)])];
const { guides } = readGuides();
const INSTRUCTION_BYTE_BUDGET = 10_000;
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
    expect(service).toContain("File ownership follows .github/upstream-filter.yml");
    expect(service).toContain("unlisted entries are unknown");
    const program = prepare("program");
    for (const scope of scopes.list()) {
      if (scope.kind !== "program") expect(program).toContain(scope.origin.repo);
    }
    expect(program).not.toContain("File ownership follows");
    expect(program).toContain("changes no code");
    expect(program).toContain("no file tools");
    expect(service).toContain(
      "This thread has no branch: you read the clone and do not edit files.",
    );
  });

  const upstreamWhenAsked =
    "Upstream is public: branch from it and open its merge request only when the operator asked for an upstream merge request.";
  it.each([
    [
      "a service",
      "legal",
      [
        "The fork's main is the default",
        "fork_integration is for work about integration",
        upstreamWhenAsked,
        "when the operator did not ask, say so and stop",
        "never ask the operator to choose",
      ],
    ],
    ["Template", "template", ["main only", "with a pull request into main"]],
    ["Environment", "environment", ["main only", "with a pull request into main"]],
    ["All services", "program", ["nowhere from here", "changes no code"]],
  ])("tell %s where its work lands, and name upstream only as asked for", (_name, scope, says) => {
    const offered = startBranchOffers(scopes.lookup(scope), vi.fn());
    const text = prepare(scope, [...tools, ...offered.map(({ description }) => description)]);
    expect(text).toContain("Where work lands");
    for (const words of says) expect(text).toContain(words);
    expect(text).not.toContain("Lands in");
    const consent = "that is consent to a branch: say in one line where it lands and why";
    expect(text.includes(consent)).toBe(scope !== "program");
    expect(text.includes(upstreamWhenAsked)).toBe(scope === "legal");
    expect(text.includes("only when the operator asked for an upstream merge request.")).toBe(
      scope === "legal",
    );
  });

  it.each([
    ["fork-main", "started from main, and its pull request goes into main."],
    ["fork-integration", "its pull request goes into fork_integration."],
    ["upstream", "its merge request goes there."],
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
    expect(instructions).toContain("Shell access is unavailable");
    expect(instructions).not.toContain("This thread has no branch");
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

  it("tells a thread without change tools that the Rollout page sends", () => {
    const instructions = prepare("environment");
    expect(instructions).toContain(
      "Program operations (sync, merge) are not offered to you. When the operator asks to sync or merge a template change, say that the Rollout page sends it. That is not a reason to use a forge by hand, and you never claim the action was taken.",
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
      "Program operations that raise a card for the operator: sync_template.",
    );
    expect(instructions).not.toContain("change nothing");
    expect(instructions).not.toContain("are not offered to you");
  });

  it("sends every thread to rollout_status for the rollout, and a Template thread on to spi_template", () => {
    const offered = [
      ...tools,
      ...rolloutStatusOffers({ page: () => undefined, redact: (value) => value }).map(
        ({ description }) => description,
      ),
    ];
    const whole = "call spi_template once and answer from that read; its counts are complete";
    for (const scope of ["program", "legal", "template", "environment"]) {
      const instructions = prepare(scope, offered);
      expect(instructions).toContain("For the template rollout's progress, call rollout_status");
      expect(instructions.includes(whole)).toBe(scope === "template");
    }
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

  it.each(KINDS)("a %s thread lists every guide by id, never its steps", (_kind, scope) => {
    const text = prepare(scope);
    for (const { id, title, when, steps } of guides) {
      expect(text).toContain(`- ${id} (${title}): when ${when}.`);
      expect(text).not.toContain(steps.split("\n\n")[0]);
    }
    expect(text).toContain('"My stack" is the operator\'s current kube context');
    expect(text).not.toContain("SPI Code skipped");
  });

  it("names the operator's skipped files, every one, and redacts what the operator wrote", () => {
    const fake = ["gh", "p_", "FAKE".repeat(9)].join("");
    const listed = (read: Guides) =>
      threadContext({
        scopes,
        tools,
        redactor: { text: (text) => text.replaceAll(fake, "[redacted]") },
        guides: () => read,
      }).prepare({ thread: { scope: "legal" }, message: { prompt: "Question" } }).instructions;
    const own = {
      id: "oncall",
      title: `On call ${fake}`,
      when: `a lane is red ${fake}`,
      steps: "Page nobody.",
      from: "the operator",
    } as const;
    const text = listed({
      guides: [own],
      skipped: [{ file: "stacks.md", reason: "it has no title line" }],
    });
    expect(text).toContain("- oncall (On call [redacted]): when a lane is red [redacted].");
    expect(text).toContain('operator\'s guides folder: "stacks.md" (it has no title line). ');
    const many = [...Array.from({ length: 10 }, (_, at) => `bad-${at}.md`), "stacks.md"];
    expect(
      listed({ guides: [], skipped: many.map((file) => ({ file, reason: "bad" })) }),
    ).toContain(`guides folder: ${many.map((file) => `"${file}" (bad)`).join("; ")}. `);
  });

  it("names no guide when the tool that reads one is not offered", () => {
    for (const [, scope] of KINDS) {
      const text = prepare(scope, reads);
      expect(text).not.toContain("Guides hold the steps");
      for (const { id, title } of guides) expect(text).not.toContain(`- ${id} (${title})`);
      expect(text).not.toContain("My stack");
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
