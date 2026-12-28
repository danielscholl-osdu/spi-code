// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import {
  HELP_MAX,
  parseCodeAlert,
  parseDependencyAlert,
  readSecurity,
  type SecurityRead,
} from "../../src/collect/security.js";
import { SECURITY_EVERY_MS } from "../../src/config.js";
import { createContext } from "../../src/context.js";
import { envelopeOf } from "../../src/evidence/index.js";
import { type Exec, type ExecOutput, RecordingExec } from "../../src/exec/index.js";
import type { AlertSources } from "../../src/facts.js";

const DEP = {
  number: 82,
  severity: "high",
  package: "com.fasterxml.jackson.core:jackson-databind",
  ecosystem: "maven",
  manifest: "pom.xml",
  scope: "runtime",
  fixed: "2.21.7",
  advisory: "GHSA-0000-0000-0000",
  cve: null,
  summary: "jackson-databind: unbounded number parse",
  url: "https://github.com/Azure/osdu-spi-partition/security/dependabot/82",
  createdAt: "2026-10-04T20:20:40Z",
};
const CODE = {
  number: 3,
  severity: null,
  ruleSeverity: "error",
  rule: "java/spring-disabled-csrf-protection",
  description: "Disabled Spring CSRF protection",
  tool: "CodeQL",
  path: "provider/partition-azure/src/main/java/Config.java",
  url: "https://github.com/Azure/osdu-spi-partition/security/code-scanning/3",
  createdAt: "2026-02-27T00:01:04Z",
};
const NOW = "2026-11-05T08:00:00.000Z";
const BEFORE = "2026-11-05T06:00:00.000Z";
const ctx = createContext({ clock: { now: () => new Date(NOW) } });

/** A fake gh behind the real exec path: what it prints and how it exits. */
function gh(answer: (path: string) => ExecOutput): Exec {
  return new RecordingExec(
    async (_cmd, args) => {
      expect(args[1]).toBe("--paginate");
      return answer(args[2] ?? "");
    },
    () => {},
  );
}
const printed = (...rows: object[]): ExecOutput => ({
  stdout: rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
  stderr: "",
  exit: 0,
});
/** gh prints the error's body after the pages it read, and its message with the status on stderr. */
const refused = (status: number, message: string, ...before: object[]): ExecOutput => ({
  stdout: `${printed(...before).stdout}${JSON.stringify({ message, documentation_url: "https://docs.github.com/rest", status: String(status) })}`,
  stderr: `gh: ${message} (HTTP ${status})\n`,
  exit: 1,
});
const empty = () => printed();
const failed = () => refused(502, "Bad Gateway");
const LIMITED =
  "API rate limit exceeded for user ID 1000001. If you reach out to GitHub Support for help, please include the request ID C0DE:1A2B:3C4D5E:6F7A8B:690B0000 and timestamp 2026-11-05 08:00:00 UTC. For more on scraping GitHub and how it may affect your rights, please review our Terms of Service (https://docs.github.com/en/site-policy/github-terms/github-terms-of-service)";
const envelope = (reads: Parameters<typeof envelopeOf>[0]) =>
  envelopeOf(reads, { intervalMs: SECURITY_EVERY_MS, now: Date.parse(NOW) });

describe("alert parsing", () => {
  test("keeps a Dependabot alert's fix and scope, and reads moderate as medium", () => {
    expect(parseDependencyAlert(DEP)).toMatchObject({ severity: "high", fixed: "2.21.7" });
    expect(parseDependencyAlert(DEP)?.cve).toBeUndefined();
    const moderate = parseDependencyAlert({ ...DEP, severity: "moderate", fixed: null });
    expect(moderate?.severity).toBe("medium");
    expect(moderate && "fixed" in moderate).toBe(false);
    expect(parseDependencyAlert({ ...DEP, manifest: null })).toBeUndefined();
  });

  test("a code-scanning rule without a security severity keeps only its rule severity", () => {
    const a = parseCodeAlert(CODE);
    expect(a?.severity).toBeUndefined();
    expect(a).toMatchObject({ ruleSeverity: "error", tool: "CodeQL" });
    expect(parseCodeAlert({ ...CODE, severity: "high" })?.severity).toBe("high");
  });

  test("keeps a rule's help on one line and its tags, and leaves both out when the scanner gave none", () => {
    const a = parseCodeAlert({
      ...CODE,
      fullDescription:
        "  Disabling CSRF protection makes the\n  application vulnerable to a `CSRF` attack.\n",
      tags: ["security", "external/cwe/cwe-352", 7, null, ""],
    });
    expect(a?.fullDescription).toBe(
      "Disabling CSRF protection makes the application vulnerable to a CSRF attack.",
    );
    expect(a?.tags).toEqual(["security", "external/cwe/cwe-352"]);
    for (const gone of [
      {},
      { fullDescription: null, tags: null },
      { fullDescription: " \n", tags: "security" },
      { tags: [] },
    ]) {
      const b = parseCodeAlert({ ...CODE, ...gone });
      expect(b).toMatchObject({ rule: CODE.rule, number: CODE.number });
      expect(b && ("fullDescription" in b || "tags" in b)).toBe(false);
    }
  });

  test("drops control and format characters from a rule's help before folding and the cap", () => {
    const help = (fullDescription: string) =>
      parseCodeAlert({ ...CODE, fullDescription })?.fullDescription;
    expect(
      help("Use\u202E safe\u0000 strings\u001B[31m with\u200B care\uFEFF.\u2066x\u2069\u0085"),
    ).toBe("Use safe strings[31m with care.x");
    expect(help("Café naïve 跨站请求伪造\tcheck")).toBe("Café naïve 跨站请求伪造 check");
    expect(help("\u200B\u202E\u0000")).toBeUndefined();
    const exact = "y".repeat(HELP_MAX);
    expect(help(`\u200F${[...exact].join("\u200B")}`)).toBe(exact);
  });

  test("cuts a long help at HELP_MAX characters and keeps at most 20 tags of 100 characters", () => {
    const long = parseCodeAlert({
      ...CODE,
      fullDescription: "word ".repeat(200),
      tags: ["x".repeat(101), ...Array.from({ length: 30 }, (_, i) => `tag-${i}`)],
    });
    expect(HELP_MAX).toBe(300);
    expect([...(long?.fullDescription ?? "")]).toHaveLength(HELP_MAX);
    expect(long?.fullDescription?.endsWith("word…")).toBe(true);
    expect(long?.tags).toHaveLength(20);
    expect(long?.tags?.[0]).toBe("tag-0");
    const exact = "y".repeat(HELP_MAX);
    expect(parseCodeAlert({ ...CODE, fullDescription: exact })?.fullDescription).toBe(exact);
  });

  test("never cuts help inside a word, so a credential across the cap leaves nothing", () => {
    const token = "fixture-scanner-credential-across-the-cap";
    const lead = `${"word ".repeat(59)}a `;
    const help = parseCodeAlert({
      ...CODE,
      fullDescription: `${lead}${token} tail`,
    })?.fullDescription;
    expect([...lead].length).toBeLessThan(HELP_MAX);
    expect([...lead, ...token].length).toBeGreaterThan(HELP_MAX);
    expect(help).toBe(`${lead.trimEnd()}…`);
    expect(help).not.toContain(token.slice(0, 2));
    expect(
      parseCodeAlert({ ...CODE, fullDescription: "安".repeat(HELP_MAX + 1) }),
    ).not.toHaveProperty("fullDescription");
  });

  test("keeps a rule's title as the scanner gave it, at any length", () => {
    const title = (description: unknown) => parseCodeAlert({ ...CODE, description });
    for (const long of [
      "安".repeat(10_000),
      "安全 ".repeat(3_400),
      `${"w ".repeat(55)}${"x".repeat(80)}\n  tail`,
    ]) {
      expect(title(long)?.description).toBe(long);
      expect(title(long)).not.toHaveProperty("cut");
    }
    expect(title(undefined)?.description).toBe(CODE.rule);
  });

  test.each([
    ["Plain help.", "verbatim"],
    ["y".repeat(HELP_MAX), "verbatim"],
    ["Help that ends in an ellipsis…", "verbatim"],
    ["Uses `eval` on input.", "cut"],
    ["A\ttab.", "cut"],
    ["CRLF\r\nhere.", "cut"],
    ["password: |\n  QzFixtureOnlyYamlPassword", "cut"],
    ["Two  spaces.", "cut"],
    [" Leading space.", "cut"],
    ["Trailing space. ", "cut"],
    ["Zero\u200bwidth.", "cut"],
    ["No\u00a0break.", "cut"],
    ["word ".repeat(200), "cut"],
    ["安".repeat(HELP_MAX + 1), "cut"],
    ["   ", "none"],
    [undefined, "none"],
  ] as const)("says whether help %j is the scanner's byte for byte: %s", (raw, said) => {
    const parsed = parseCodeAlert({ ...CODE, fullDescription: raw });
    expect(parsed?.verbatim === true).toBe(said === "verbatim");
    expect(parsed?.cut === true).toBe(said === "cut");
    if (said === "verbatim") expect(parsed?.fullDescription).toBe(raw);
    if (said === "none") expect(parsed).not.toHaveProperty("fullDescription");
  });
});

describe("readSecurity", () => {
  test("a hidden list reads as undefined, never as an empty one", async () => {
    for (const status of [403, 404]) {
      const out = await readSecurity(
        gh((path) =>
          path.includes("code-scanning") ? refused(status, "Not Found") : printed(DEP),
        ),
        undefined,
        ctx,
      );
      const first = out.data[ctx.fleet.repos[0] as string];
      expect(first?.dependabot).toHaveLength(1);
      expect(first?.code).toBeUndefined();
      expect(envelope(out.reads).state).toBe("fresh");
    }
  });

  test("a repository whose read fails keeps its last good lists", async () => {
    const failing = ctx.fleet.repos[1] as string;
    const before = createContext({ clock: { now: () => new Date(BEFORE) } });
    const prev = await readSecurity(gh(empty), undefined, before);
    const client = gh((path) => (path.includes(failing) ? failed() : empty()));
    const out = await readSecurity(client, prev, ctx);
    expect(out.data[failing]).toBe(prev.data[failing]);
    expect(out.data[ctx.fleet.repos[0] as string]).toEqual({ dependabot: [], code: [] });
    expect(out.reads.find((r) => r.source === failing)).toMatchObject({
      observedAt: NOW,
      retainedFrom: BEFORE,
      failure: expect.stringContaining("HTTP 502"),
    });
    expect(envelope(out.reads).state).toBe("failed");
    expect(envelope(out.reads).observedAt).toBe(BEFORE);
    for (const record of out.reads.filter((r) => r.source !== failing)) {
      expect(record.observedAt).toBe(NOW);
      expect(record.failure).toBeUndefined();
      expect(envelope([record]).state).toBe("fresh");
    }
    const repeated = await readSecurity(client, out, ctx);
    expect(repeated.reads.find((r) => r.source === failing)?.retainedFrom).toBe(BEFORE);
    const timeout = gh(() => ({ stdout: "", stderr: "", exit: null, error: "timeout" }));
    await expect(readSecurity(timeout, undefined, ctx)).rejects.toThrow("timeout");
    await expect(readSecurity(timeout, out, ctx)).rejects.toThrow("timeout");
    const legacy = await readSecurity(client, { data: prev.data, reads: [], at: BEFORE }, ctx);
    expect(legacy.reads.find((r) => r.source === failing)?.retainedFrom).toBe(BEFORE);
    const bare = await readSecurity(client, { data: prev.data, reads: [] }, ctx);
    expect(bare.reads.find((r) => r.source === failing)?.retainedFrom).toBeUndefined();
    const recovered = await readSecurity(gh(empty), out, ctx);
    expect(recovered.reads.every((r) => !r.failure && !r.retainedFrom)).toBe(true);
  });

  test("a real failure names the read before a throttle, between two lists and between repositories", async () => {
    const [first, last] = [ctx.fleet.repos[0] as string, ctx.fleet.repos.at(-1) as string];
    const limited = () => refused(403, LIMITED);
    const lists = await readSecurity(
      gh((path) =>
        !path.includes(`${first}/`) ? empty() : path.includes("dependabot") ? limited() : failed(),
      ),
      undefined,
      ctx,
    );
    expect(lists.reads.find((r) => r.source === first)?.failure).toContain("HTTP 502");
    const all = gh((path) => (path.includes(`${last}/`) ? failed() : limited()));
    await expect(readSecurity(all, undefined, ctx)).rejects.toThrow("HTTP 502");
  });

  test("each list keeps its own result, failure and read time, and the sibling's success stands", async () => {
    const repo = ctx.fleet.repos[0] as string;
    const at = (observed: string, dependabot: () => ExecOutput) => {
      const context = createContext({ clock: { now: () => new Date(observed) } });
      const client = gh((path) => (path.includes("dependabot") ? dependabot() : printed(CODE)));
      return async (prev?: SecurityRead, kept?: Record<string, AlertSources>) => {
        let sources: Record<string, AlertSources> = {};
        const keep = (read: Record<string, AlertSources>) => {
          sources = read;
        };
        const out = await readSecurity(client, prev, context, { kept, keep }).catch(() => prev);
        return { out, sources, own: sources[repo] };
      };
    };
    const good = () => printed(DEP);
    const first = await at(BEFORE, good)();
    expect(first.own?.dependabot).toMatchObject({ read: { observedAt: BEFORE }, rows: [{}] });

    const kept = await at(NOW, failed)(first.out, first.sources);
    expect(kept.own?.dependabot).toMatchObject({
      read: { failure: expect.stringContaining("HTTP 502"), retainedFrom: BEFORE },
      rows: first.own?.dependabot.rows,
    });
    expect(kept.own?.code).toMatchObject({ read: { observedAt: NOW }, rows: [{}] });
    expect(kept.own?.code.read.failure).toBeUndefined();

    const later = "2026-11-05T09:00:00.000Z";
    const again = await at(later, failed)(first.out, kept.sources);
    expect(again.own?.dependabot.read.retainedFrom).toBe(BEFORE);
    expect(again.own?.code.read.observedAt).toBe(later);

    const shipped = await at(NOW, failed)(first.out);
    expect(shipped.own?.dependabot).toEqual(kept.own?.dependabot);
    const cold = await at(NOW, failed)();
    expect(cold.own?.dependabot.rows).toBeUndefined();
    expect(cold.own?.dependabot.read.retainedFrom).toBeUndefined();

    const hidden = await at(NOW, () =>
      refused(403, "Dependabot alerts are disabled for this repository."),
    )(first.out, first.sources);
    expect(hidden.own?.dependabot.hidden).toBe(true);
    expect(hidden.own?.dependabot.read.failure).toBeUndefined();
    expect(hidden.own?.dependabot.rows).toBeUndefined();
  });

  test("both lists failed after one was: each keeps the rows and time of its own last read", async () => {
    const repo = ctx.fleet.repos[0] as string;
    let prev: SecurityRead | undefined;
    let kept: Record<string, AlertSources> | undefined;
    const sweep = async (observed: string, dependabot?: number, scanning?: number) => {
      const context = createContext({ clock: { now: () => new Date(observed) } });
      const client = gh((path) => {
        const [alert, number] = path.includes("dependabot") ? [DEP, dependabot] : [CODE, scanning];
        return number ? printed({ ...alert, number }) : failed();
      });
      const last = kept;
      const apart = {
        kept: last,
        keep: (sources: Record<string, AlertSources>) => {
          kept = sources;
        },
      };
      prev = await readSecurity(client, prev, context, apart).catch(() => prev);
      const own = kept?.[repo];
      return [own?.dependabot, own?.code].map((source) => [
        source?.rows?.map(({ number }) => number),
        source?.read.failure ? source.read.retainedFrom : source?.read.observedAt,
        !!source?.read.failure,
      ]);
    };
    expect(await sweep(BEFORE, 1, 2)).toEqual([
      [[1], BEFORE, false],
      [[2], BEFORE, false],
    ]);
    expect(await sweep(NOW, undefined, 3)).toEqual([
      [[1], BEFORE, true],
      [[3], NOW, false],
    ]);
    const last = [
      [[1], BEFORE, true],
      [[3], NOW, true],
    ];
    expect(await sweep("2026-11-05T09:00:00.000Z")).toEqual(last);
    expect(await sweep("2026-11-05T10:00:00.000Z")).toEqual(last);
    expect(prev?.data[repo]?.code?.map(({ number }) => number)).toEqual([2]);
  });

  const own = async (
    answer: ExecOutput,
    before?: Record<string, AlertSources>,
    list: "dependabot" | "code" = "code",
  ) => {
    let sources: Record<string, AlertSources> = {};
    const name = list === "code" ? "code-scanning" : "dependabot";
    await readSecurity(
      gh((path) => (path.includes(name) ? answer : empty())),
      undefined,
      ctx,
      {
        kept: before,
        keep: (read) => {
          sources = read;
        },
      },
    ).catch(() => undefined);
    return sources[ctx.fleet.repos[0] as string]?.[list];
  };
  const kept = Object.fromEntries(
    ctx.fleet.repos.map((repo) => {
      const read = {
        source: repo,
        observedAt: BEFORE,
        completeness: { kind: "complete" as const },
      };
      return [
        repo,
        {
          dependabot: { read: { ...read, object: "dependabot alerts" }, rows: [] },
          code: {
            read: { ...read, object: "code scanning alerts" },
            rows: [parseCodeAlert({ ...CODE, severity: "critical" })].flatMap((a) => a ?? []),
          },
        },
      ];
    }),
  );

  test.each([
    [404, "Not Found"],
    [404, "no analysis found"],
    [403, "Dependabot alerts are disabled for this repository."],
    [403, "Dependabot alerts are not available for archived repositories."],
    [403, "Advanced Security must be enabled for this repository to use code scanning."],
    [403, "Code Security must be enabled for this repository to use code scanning."],
    [
      403,
      "Code scanning is not enabled for this repository. Please enable code scanning in the repository settings.",
    ],
    [403, "Resource not accessible by integration"],
    [403, "Resource not accessible by personal access token"],
    [403, "You are not authorized to read code scanning alerts."],
    [403, "You are not authorized to perform this operation."],
  ])("GitHub's %i %j is a list it does not show", async (status, message) => {
    const source = await own(refused(status, message), kept);
    expect(source).toMatchObject({ hidden: true });
    expect(source).not.toHaveProperty("rows");
    expect(source?.read.failure).toBeUndefined();
  });

  test.each([
    ["a rate limit", refused(403, "API rate limit exceeded for user ID 1000001.")],
    ["a rate limit past the 200 characters the port keeps", refused(403, LIMITED)],
    [
      "a secondary rate limit",
      refused(
        403,
        "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
      ),
    ],
    [
      "abuse detection",
      refused(
        403,
        "You have triggered an abuse detection mechanism. Please wait a few minutes before you try again.",
      ),
    ],
    ["an unrecognised 403", refused(403, "Something new is in the way.")],
    ["a 403 with no message", { stdout: "<html>", stderr: "gh: HTTP 403\n", exit: 1 }],
    ["a hidden list's words without its status", refused(500, "Not Found")],
  ])("%s is a failed read, and the known alerts keep their time", async (_name, answer) => {
    const source = await own(answer, kept);
    expect(source).not.toHaveProperty("hidden");
    expect(source?.read).toMatchObject({ failure: expect.any(String), retainedFrom: BEFORE });
    expect(source?.rows).toMatchObject([{ number: CODE.number, severity: "critical" }]);
  });

  test("a page that failed after others keeps the rows it read beside the known ones, as a failed read", async () => {
    const answer = refused(404, "Not Found", { ...CODE, number: 9 });
    const cold = await own(answer);
    expect(cold).toMatchObject({ read: { failure: expect.any(String) }, rows: [{ number: 9 }] });
    expect(cold?.read.retainedFrom).toBeUndefined();
    const beside = await own(answer, kept);
    expect(beside?.rows?.map(({ number }) => number)).toEqual([9, CODE.number]);
    expect(beside?.read.retainedFrom).toBe(BEFORE);
  });

  test.each([
    ["nothing known before", [], [1], "2026-11-05T06:00:00.000Z"],
    ["an empty list known before", [[]], [1], "2026-11-05T06:00:00.000Z"],
    ["the same alert known before", [[1]], [1], "2026-11-05T06:00:00.000Z"],
    ["another alert known before", [[2]], [1, 2], "2026-11-05T04:00:00.000Z"],
  ])(
    "rows of a page read before a rate limit keep its time through later failed reads: %s",
    async (_name, before, numbers, at) => {
      const repo = ctx.fleet.repos[0] as string;
      const limit = (...rows: object[]) => refused(403, LIMITED, ...rows);
      const alert = (number: number) => ({ ...CODE, number, severity: "critical" });
      let prev: SecurityRead | undefined;
      let kept: Record<string, AlertSources> | undefined;
      const sweep = async (hour: string, answer: ExecOutput) => {
        const context = createContext({
          clock: { now: () => new Date(`2026-11-05T${hour}:00:00.000Z`) },
        });
        const client = gh((path) => (path.includes("code-scanning") ? answer : empty()));
        const keep = (sources: Record<string, AlertSources>) => {
          kept = sources;
        };
        prev = await readSecurity(client, prev, context, { kept, keep }).catch(() => prev);
        return kept?.[repo]?.code;
      };
      for (const rows of before) await sweep("04", printed(...rows.map(alert)));
      await sweep("06", limit(alert(1)));
      for (const hour of ["08", "10"]) {
        const code = await sweep(hour, limit());
        expect(code?.rows?.map(({ number }) => number)).toEqual(numbers);
        expect(code?.read).toMatchObject({ failure: expect.any(String), retainedFrom: at });
      }
    },
  );

  test("a malformed row is dropped and the read says it was not whole; a missing severity is not malformed", async () => {
    expect((await own(printed(CODE)))?.read.completeness).toEqual({ kind: "complete" });
    const cut = await own(printed(CODE, { ...CODE, rule: null }));
    expect(cut?.rows).toHaveLength(1);
    expect(cut?.read.completeness).toMatchObject({ kind: "cut", read: 1, total: 2 });
    const dropped = await own(printed({ ...DEP, severity: null }), undefined, "dependabot");
    expect(dropped).toMatchObject({ rows: [], read: { completeness: { kind: "cut" } } });
  });

  test("reads only the caller's fleet and keeps each fleet independent", async () => {
    const run = async (repo: string) => {
      const context = createContext({
        ...ctx,
        fleet: { ...ctx.fleet, services: [{ id: repo, repo, upstream: repo }] },
      });
      const paths: string[] = [];
      const result = await readSecurity(
        gh((path) => {
          paths.push(path);
          return empty();
        }),
        undefined,
        context,
      );
      expect(paths).toHaveLength(context.fleet.repos.length * 2);
      expect(paths.every((path) => path.includes("state=open&per_page=100"))).toBe(true);
      expect(Object.keys(result.data).sort()).toEqual([...context.fleet.repos].sort());
      return result;
    };
    const [one, two] = await Promise.all([run("one/service"), run("two/service")]);
    expect(one.data["two/service"]).toBeUndefined();
    expect(two.data["one/service"]).toBeUndefined();
  });
});
