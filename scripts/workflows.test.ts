// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { type Document, isScalar, parseDocument, visit } from "yaml";
import { macReleaseBuilderTimeoutMs } from "./mac-release-signing.mjs";
import { smokeEvidence } from "./smoke-evidence.mjs";

const workflows = new URL("../.github/workflows/", import.meta.url);
const workflow = (name: string) => parseDocument(readFileSync(new URL(name, workflows), "utf8"));
const smoke = workflow("packaged-smoke.yml");
const release = workflow("release.yml");
const mainRuleset = JSON.parse(
  readFileSync(new URL("../.github/rulesets/main.json", import.meta.url), "utf8"),
) as {
  rules: {
    type: string;
    parameters?: {
      required_status_checks?: { context: string; integration_id: number }[];
      strict_required_status_checks_policy?: boolean;
    };
  }[];
};

type MatrixValue = string | number | boolean;
type MatrixRow = Record<string, MatrixValue>;
type Matrix = Record<string, MatrixValue[] | MatrixRow[]> & {
  include?: MatrixRow[];
  exclude?: MatrixRow[];
};
type Job = {
  env?: Record<string, string>;
  name?: string;
  strategy?: { matrix?: Matrix };
  needs?: string | string[];
  if?: string;
  steps?: {
    id?: string;
    name?: string;
    if?: string;
    run?: string;
    env?: Record<string, string>;
  }[];
};

function matrixRows(matrix: Matrix): MatrixRow[] {
  expect(matrix).toBeTypeOf("object");
  const { include = [], exclude = [], ...axes } = matrix;
  const entries = Object.entries(axes);
  const original = entries
    .reduce<MatrixRow[]>(
      (rows, [axis, values]) => {
        expect(values, `matrix axis ${axis}`).toBeInstanceOf(Array);
        return rows.flatMap((row) =>
          values.map((value) => {
            expect(["string", "number", "boolean"], `matrix value for ${axis}`).toContain(
              typeof value,
            );
            return { ...row, [axis]: value as MatrixValue };
          }),
        );
      },
      entries.length === 0 ? [] : [{}],
    )
    .filter(
      (row) =>
        !exclude.some((skip) => Object.entries(skip).every(([key, value]) => row[key] === value)),
    );

  const combinations = original.map((axes) => ({ axes, row: { ...axes } }));
  const added: MatrixRow[] = [];
  for (const addition of include) {
    const matches = combinations.filter(({ axes }) =>
      Object.entries(addition).every(
        ([key, value]) => !Object.hasOwn(axes, key) || axes[key] === value,
      ),
    );
    for (const { row } of matches) Object.assign(row, addition);
    if (matches.length === 0) added.push(addition);
  }
  return [...combinations.map(({ row }) => row), ...added];
}

function checkContexts(jobs: Record<string, Job>): string[] {
  return Object.entries(jobs).flatMap(([id, job]) => {
    const matrix = job.strategy?.matrix;
    if (matrix !== undefined)
      expect(job.name, `matrix job ${id} must name its checks`).toBeDefined();
    const rows = matrix === undefined ? [{}] : matrixRows(matrix);
    expect(rows.length, `job ${id} must produce a check`).toBeGreaterThan(0);
    return rows.map((row) => {
      const name = (job.name ?? id).replaceAll(
        /\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g,
        (_, key: string) => {
          expect(Object.hasOwn(row, key), `job ${id} references an absent matrix key ${key}`).toBe(
            true,
          );
          return String(row[key]);
        },
      );
      expect(name, `job ${id} has an unresolved check name`).not.toContain("${{");
      return name;
    });
  });
}

it("requires exactly the six matrix checks produced by Packaged smoke", () => {
  expect(smoke.errors).toEqual([]);
  const { jobs } = smoke.toJS() as { jobs: Record<string, Job> };
  const { classify, tests, ...requiredJobs } = jobs;
  expect(classify).toBeDefined();
  expect(classify?.strategy).toBeUndefined();
  const contexts = checkContexts(requiredJobs);
  const shards = checkContexts({ tests: tests ?? {} });
  expect(new Set([...contexts, ...shards]).size).toBe(contexts.length + shards.length);
  for (const name of shards) expect(name).toMatch(/^tests \/ /);
  expect(contexts).toHaveLength(6);
  expect(new Set(contexts).size, "job check names must be unique").toBe(contexts.length);

  const required = mainRuleset.rules.find((rule) => rule.type === "required_status_checks");
  const checks = required?.parameters?.required_status_checks ?? [];
  expect(checks.map(({ context }) => context).sort()).toEqual(contexts.sort());
  expect(checks.map(({ integration_id }) => integration_id)).toEqual(contexts.map(() => 15368));
});

it("keeps the Packaged smoke job matrices", () => {
  const { jobs } = smoke.toJS() as { jobs: Record<string, Job> };
  expect(jobs.package?.strategy?.matrix).toEqual({
    include: [
      { os: "macos-latest", arch: "arm64", package: "mac" },
      { os: "windows-latest", arch: "x64", package: "win" },
    ],
  });
  expect(jobs.check?.strategy?.matrix).toEqual({
    os: ["macos-latest", "windows-latest"],
    pass: ["as-is", "shifted"],
    include: [
      { os: "macos-latest", arch: "arm64" },
      { os: "windows-latest", arch: "x64" },
    ],
  });
});

it("runs every shard of both passes on each platform", () => {
  const { jobs } = smoke.toJS() as { jobs: Record<string, Job> };
  const rows = matrixRows(jobs.tests?.strategy?.matrix ?? {});
  const groups = new Map<string, MatrixRow[]>();
  for (const row of rows) {
    const group = `${row.os}: ${row.passes}`;
    groups.set(group, [...(groups.get(group) ?? []), row]);
  }

  expect([...groups.keys()].sort()).toEqual([
    "macos-latest: as-is shifted-mac",
    "windows-latest: as-is shifted",
  ]);
  for (const [group, shards] of groups) {
    expect(shards.map(({ shard }) => shard).sort(), group).toEqual(
      Array.from({ length: shards.length }, (_, index) => index + 1),
    );
    expect(new Set(shards.map(({ of }) => of)), group).toEqual(new Set([shards.length]));
  }
  expect(JSON.stringify(jobs)).not.toContain('"exclude"');
  expect(Object.keys(jobs).filter((id) => "continue-on-error" in (jobs[id] ?? {}))).toEqual([
    "classify",
  ]);
});

it("is proof of full smoke with every job it names, and with none of them missing", () => {
  const { jobs } = smoke.toJS() as { jobs: Record<string, Job> };
  const sha = "a".repeat(40);
  const listing = Object.entries(jobs).flatMap(([id, job]) =>
    checkContexts({ [id]: job }).map((name) => ({
      name,
      steps: (job.steps ?? []).map((step) => ({
        name: (step.name ?? "Run an action").replace(
          /\$\{\{.*\}\}/,
          name.split(" / ").at(-1) ?? "",
        ),
        status: "completed",
        conclusion: /^smoke inherited|versioned/.test(step.name ?? "") ? "skipped" : "success",
      })),
    })),
  );
  const evidence = (names: { name: string }[]) =>
    smokeEvidence((_file, args) => {
      const rows = args[1]?.includes("/attempts/")
        ? names.map((job, i) => ({
            ...job,
            id: i + 1,
            run_id: 7,
            head_sha: sha,
            status: "completed",
            conclusion: "success",
          }))
        : [{ id: 7, run_attempt: 1, head_sha: sha, status: "completed" }];
      const key = args[1]?.includes("/attempts/") ? "jobs" : "workflow_runs";
      return `HTTP/2.0 200 OK\n\n${JSON.stringify({ total_count: rows.length, [key]: rows })}`;
    }, sha);

  expect(evidence(listing)).toEqual({ runId: 7, attempt: 1, smokeSha: sha });
  for (const missing of listing.filter(({ name }) => name !== "classify")) {
    expect(evidence(listing.filter((job) => job !== missing)), missing.name).toBeUndefined();
  }
});

/** Runs a job step's script in bash, with the matrix values it names filled in. */
function runStep(
  job: Job | undefined,
  name: string,
  options: { row?: MatrixRow; env?: Record<string, string>; cwd?: string } = {},
) {
  const script = job?.steps?.find((step) => step.name === name)?.run;
  expect(script, name).toBeTypeOf("string");
  const filled = String(script).replaceAll(/\$\{\{ matrix\.(\w+) \}\}/g, (_, key: string) =>
    String(options.row?.[key]),
  );
  expect(filled).not.toContain("${{");
  return spawnSync("bash", ["-eo", "pipefail", "-c", filled], {
    cwd: options.cwd,
    encoding: "utf8",
    env: { ...process.env, ...options.env },
  });
}

it.each([
  ["", 0],
  ["as-is", 1],
  ["shifted-mac", 1],
])("a test job runs its shard of each pass and fails when '%s' does", (failing, status) => {
  const { jobs } = smoke.toJS() as { jobs: Record<string, Job> };
  const cwd = mkdtempSync(join(tmpdir(), "spi tests job-"));
  try {
    mkdirSync(join(cwd, "scripts"));
    writeFileSync(
      join(cwd, "scripts/check"),
      `echo "$*" >>calls.log\n[[ $1 != "--${failing}" ]]\n`,
    );

    const result = runStep(jobs.tests, "Run this shard of each pass", {
      row: { passes: "as-is shifted-mac", shard: 2, of: 3 },
      cwd,
    });

    expect(result.status, result.stderr).toBe(status);
    expect(readFileSync(join(cwd, "calls.log"), "utf8")).toBe(
      "--as-is --shard 2/3\n--shifted-mac --shard 2/3\n",
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.each([
  ["success", 0],
  ["failure", 1],
  ["cancelled", 1],
  ["skipped", 1],
  ["", 1],
])("a check job passes only when every test shard did: '%s' exits %s", (tests, status) => {
  const { jobs } = smoke.toJS() as { jobs: Record<string, Job> };
  const name = `Check (\${{ matrix.pass }} pass)`;
  const step = jobs.check?.steps?.find((step) => step.name === name);

  expect(jobs.check?.needs).toEqual(["classify", "tests"]);
  expect(jobs.check?.if).toBe(`\${{ always() }}`);
  expect(step?.if).toBe("env.SPI_SMOKE_SOURCE == '' && always()");
  expect(step?.env).toEqual({ TESTS: `\${{ needs.tests.result }}` });
  expect(runStep(jobs.check, name, { env: { TESTS: tests } }).status).toBe(status);
});

it("skips the tests of a commit that inherits its smoke, and only then", () => {
  const { jobs } = smoke.toJS() as { jobs: Record<string, Job> };
  expect(jobs.tests?.needs).toBe("classify");
  expect(jobs.tests?.if).toBe(
    `\${{ !cancelled() && !(needs.classify.result == 'success' && needs.classify.outputs.source) }}`,
  );
});

it("packs the smoke fast, and a release checked and fully compressed", () => {
  const { jobs } = smoke.toJS() as { jobs: Record<string, Job> };
  const packaging = jobs.package?.steps?.filter(({ run }) => run?.startsWith("pnpm run package:"));

  expect(packaging).toHaveLength(2);
  for (const step of packaging ?? [])
    expect(step.env).toMatchObject({ ELECTRON_BUILDER_COMPRESSION_LEVEL: "1" });
  expect(jobs.package?.env).toMatchObject({ SPI_UNCHECKED_BUILD: "1" });
  expect(release.toString()).not.toMatch(/compression|SPI_UNCHECKED_BUILD/i);
});

it("package waits for classify", () => {
  const { jobs } = smoke.toJS() as { jobs: Record<string, Job> };
  expect(jobs.package?.needs).toBe("classify");
  expect(jobs.package?.if).toBe(`\${{ !cancelled() }}`);
});

it.each(["package", "check"])("%s keeps inheritance at step level", (id) => {
  const { jobs } = smoke.toJS() as { jobs: Record<string, Job> };
  const job = jobs[id];
  const [inherited, ...full] = job?.steps ?? [];
  expect(inherited).toMatchObject({
    name: `smoke inherited from \${{ needs.classify.outputs.source }}`,
    if: "env.SPI_SMOKE_SOURCE != ''",
  });
  expect(full.length).toBeGreaterThan(0);
  for (const step of full) expect(step.if).toContain("env.SPI_SMOKE_SOURCE == ''");
});

it.each<[string, string[], string]>([
  [
    "product code alone",
    ["packages/core/src/a.ts", "docs/notes/a.md"],
    "unchanged=true\nshifted-tests<<END\nnone\nEND\n",
  ],
  [
    "product code and its test",
    ["packages/core/src/a.ts", "packages/core/src/a.test.ts"],
    "unchanged=true\nshifted-tests<<END\npackages/core/src/a.test.ts\nEND\n",
  ],
  ["a script", ["packages/core/src/a.ts", "scripts/land"], ""],
  ["a workflow", [".github/workflows/release.yml"], ""],
  ["the lockfile", ["pnpm-lock.yaml"], ""],
  ["the page the release notes test reads", ["docs/release-notes-limits.md"], ""],
  ["nothing against main", [], ""],
])("skips the tooling tests only when no tooling changed: %s", (_case, paths, expected) => {
  const { jobs } = smoke.toJS() as { jobs: Record<string, Job> };
  const script = jobs.classify?.steps?.find(({ id }) => id === "tooling")?.run;
  const cwd = mkdtempSync(join(tmpdir(), "spi-tooling-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    const commit = () =>
      git(
        ...["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"],
        ...["commit", "--allow-empty", "--quiet", "--no-gpg-sign", "-m", "Commit"],
      );
    git("init", "--quiet");
    commit();
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    for (const path of paths) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), "changed\n");
      git("add", path);
    }
    if (paths.length) commit();
    const output = join(cwd, "output");
    writeFileSync(output, "");
    execFileSync("bash", ["-eo", "pipefail", "-c", script as string], {
      cwd,
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        GITHUB_SHA: git("rev-parse", "HEAD").trim(),
      },
    });
    expect(readFileSync(output, "utf8")).toBe(expected);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.each([true, false])("runs only the parent classifier, available = %s", (parentHasScript) => {
  const { jobs } = smoke.toJS() as { jobs: Record<string, Job> };
  const script = jobs.classify?.steps?.find(({ id }) => id === "smoke")?.run;
  expect(script).toBeTypeOf("string");
  const sandbox = mkdtempSync(join(tmpdir(), "spi-smoke-judge-"));
  try {
    const cwd = join(sandbox, "repo");
    mkdirSync(join(cwd, "scripts"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    git("init", "--quiet");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.com");
    const addClassifier = (source: string) => {
      writeFileSync(
        join(cwd, "scripts/smoke-evidence.mjs"),
        `import { appendFileSync } from "node:fs";
appendFileSync(process.env.GITHUB_OUTPUT, "source=${source}\\n");
`,
      );
      git("add", "scripts/smoke-evidence.mjs");
    };
    if (parentHasScript) addClassifier("parent");
    git("commit", "--allow-empty", "--quiet", "--no-gpg-sign", "-m", "Parent");
    addClassifier("pushed");
    git("commit", "--quiet", "--no-gpg-sign", "-m", "Pushed");
    const output = join(sandbox, "output");
    writeFileSync(output, "");
    execFileSync("bash", ["-eo", "pipefail", "-c", script as string], {
      cwd,
      env: {
        ...process.env,
        RUNNER_TEMP: sandbox.replaceAll("\\", "/"),
        GITHUB_OUTPUT: output,
        GITHUB_SHA: git("rev-parse", "HEAD").trim(),
      },
    });
    expect(readFileSync(output, "utf8")).toBe(parentHasScript ? "source=parent\n" : "");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

it("protects the default branch against force pushes and deletion with no bypass", () => {
  expect(mainRuleset).toMatchObject({
    target: "branch",
    enforcement: "active",
    bypass_actors: [],
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
  });
  expect(mainRuleset.rules.map(({ type }) => type).sort()).toEqual([
    "deletion",
    "non_fast_forward",
    "required_status_checks",
  ]);
  const required = mainRuleset.rules.find((rule) => rule.type === "required_status_checks");
  expect(required?.parameters?.strict_required_status_checks_policy).toBe(false);
});

function assertNoSecrets(document: Document) {
  visit(document, {
    Scalar(_key, { value }) {
      const secrets = /\bsecrets\b/iu;
      expect(typeof value === "string" && secrets.test(value), "secrets context reference").toBe(
        false,
      );
    },
  });
}

it("keeps secrets and deployment environments out of Packaged smoke", () => {
  expect(smoke.errors).toEqual([]);
  assertNoSecrets(smoke);
  visit(smoke, {
    Pair(_key, pair) {
      expect(
        isScalar(pair.key) && pair.key.value === "environment",
        "deployment environment key",
      ).toBe(false);
    },
  });
});

type ReleasePolicy = {
  on: unknown;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  permissions?: string | Record<string, string>;
  jobs: Record<
    string,
    {
      environment?: string | { name: string };
      needs?: string | string[];
      "runs-on"?: string;
      "timeout-minutes"?: number;
      steps?: {
        id?: string;
        run?: string;
        uses?: string;
        with?: { ref?: string };
      }[];
      permissions?: string | Record<string, string>;
    }
  >;
};

it("starts releases by dispatch only, with a single version input", () => {
  expect(release.errors).toEqual([]);
  const { on } = release.toJS() as ReleasePolicy;
  expect(on).toEqual({
    workflow_dispatch: {
      inputs: {
        version: { description: expect.any(String), required: true, type: "string" },
      },
    },
  });
});

it("serializes releases across refs and versions without cancelling a running release", () => {
  const { concurrency } = release.toJS() as ReleasePolicy;
  expect(concurrency).toEqual({ group: "spi-code-release", "cancel-in-progress": false });
});

it("gives contents write only to the draft, an ID token only to Windows, and release to the builds", () => {
  const { jobs, permissions } = release.toJS() as ReleasePolicy;
  expect(permissions).toEqual({ contents: "read" });
  const writers = Object.entries(jobs).filter(([, job]) => {
    const value = job.permissions;
    return value === "write-all" || Object.values(value ?? {}).includes("write");
  });
  expect(writers.map(([name]) => name)).toEqual(["build-win", "draft"]);
  expect(jobs["build-win"]?.permissions).toEqual({ contents: "read", "id-token": "write" });
  expect(jobs.draft?.permissions).toEqual({ contents: "write" });
  expect(Object.entries(jobs).filter(([, job]) => job.environment !== undefined)).toEqual([
    ["build-mac", expect.objectContaining({ environment: "release", "runs-on": "macos-latest" })],
    ["build-win", expect.objectContaining({ environment: "release", "runs-on": "windows-latest" })],
  ]);
});

it("keeps release values out of shell interpolation and gates draft on pinned builds", () => {
  const { jobs } = release.toJS() as ReleasePolicy;
  for (const [name, job] of Object.entries(jobs)) {
    for (const step of job.steps ?? []) {
      expect(step.run ?? "", name).not.toMatch(
        /github\.event\.inputs|\$\{\{\s*(?:inputs|needs)\./u,
      );
    }
  }

  for (const name of ["build-mac", "build-win", "draft"]) {
    const checkouts = jobs[name]?.steps?.filter((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(
      checkouts?.map((step) => step.with?.ref),
      name,
    ).toEqual([`\${{ needs.preflight.outputs.sha }}`]);
  }
  expect(jobs.draft?.needs).toEqual(["preflight", "build-mac", "build-win"]);
  expect(jobs.draft).not.toHaveProperty("if");
});

function assertOtherEnvironment(environment: string | { name: string } | undefined, file: string) {
  const name = typeof environment === "string" ? environment : environment?.name;
  expect(name?.toLowerCase(), file).not.toBe("release");
}

it.each(["Release", { name: "rElEaSe" }])(
  "rejects other workflow jobs using the release environment as %j",
  (environment) => {
    expect(() => assertOtherEnvironment(environment, "fixture.yml")).toThrow();
  },
);

it("rejects references to the whole secrets context inside expressions", () => {
  const document = parseDocument(`env: { ALL: "\${{ format('{0}', toJSON(secrets)) }}" }`);
  expect(document.errors).toEqual([]);
  expect(() => assertNoSecrets(document)).toThrow("secrets context reference");
});

it("allows time for macOS release preparations, signing and both notarizations", () => {
  const { jobs } = release.toJS() as ReleasePolicy;
  expect(macReleaseBuilderTimeoutMs).toBeGreaterThanOrEqual(45 * 60_000);
  expect(jobs["build-mac"]?.["timeout-minutes"]).toBeGreaterThanOrEqual(
    macReleaseBuilderTimeoutMs / 60_000 + 15,
  );
});

it("keeps the release environment isolated to the release workflow", () => {
  for (const file of readdirSync(workflows)) {
    if (file === "release.yml" || !/\.ya?ml$/u.test(file)) continue;
    const document = workflow(file);
    expect(document.errors, file).toEqual([]);
    const { jobs } = document.toJS() as ReleasePolicy;
    for (const { environment } of Object.values(jobs)) {
      assertOtherEnvironment(environment, file);
    }
  }
});

it("scopes the macOS signing secrets to its packaging step and signs Windows by federation", () => {
  const { jobs } = release.toJS() as ReleasePolicy;
  const steps = jobs["build-mac"]?.steps ?? [];
  expect(steps.filter(({ id }) => id === "package-mac")).toHaveLength(1);
  const index = steps.findIndex(({ id }) => id === "package-mac");
  expect(steps[index]).toEqual({
    id: "package-mac",
    name: expect.any(String),
    env: {
      SPI_CODE_VERSION: `\${{ needs.preflight.outputs.version }}`,
      SPI_CODE_MAC_RELEASE: "1",
      NODE_DEBUG: "",
      NODE_DEBUG_NATIVE: "",
      NODE_OPTIONS: "",
      CSC_LINK: `\${{ secrets.CSC_LINK }}`,
      CSC_KEY_PASSWORD: `\${{ secrets.CSC_KEY_PASSWORD }}`,
      APPLE_API_KEY: `\${{ secrets.APPLE_API_KEY }}`,
      APPLE_API_KEY_ID: `\${{ secrets.APPLE_API_KEY_ID }}`,
      APPLE_API_ISSUER: `\${{ secrets.APPLE_API_ISSUER }}`,
    },
    run: "pnpm run package:mac",
  });
  const winSteps = jobs["build-win"]?.steps ?? [];
  expect(winSteps.filter(({ id }) => id === "package-win")).toHaveLength(1);
  const winIndex = winSteps.findIndex(({ id }) => id === "package-win");
  expect(winSteps[winIndex]).toEqual({
    id: "package-win",
    name: expect.any(String),
    env: {
      SPI_CODE_VERSION: `\${{ needs.preflight.outputs.version }}`,
      SPI_CODE_WIN_RELEASE: "1",
      NODE_DEBUG: "",
      NODE_DEBUG_NATIVE: "",
      NODE_OPTIONS: "",
      SPI_CODE_WIN_PUBLISHER: `\${{ vars.SPI_CODE_WIN_PUBLISHER }}`,
      SPI_CODE_WIN_SIGNING_ENDPOINT: `\${{ vars.SPI_CODE_WIN_SIGNING_ENDPOINT }}`,
      SPI_CODE_WIN_SIGNING_ACCOUNT: `\${{ vars.SPI_CODE_WIN_SIGNING_ACCOUNT }}`,
      SPI_CODE_WIN_SIGNING_PROFILE: `\${{ vars.SPI_CODE_WIN_SIGNING_PROFILE }}`,
      SPI_CODE_WIN_SIGNING_CLIENT_ID: `\${{ vars.AZURE_CLIENT_ID }}`,
      SPI_CODE_WIN_SIGNING_TENANT_ID: `\${{ vars.AZURE_TENANT_ID }}`,
    },
    run: "pnpm run package:win",
  });
  expect(winSteps.some((step) => step.uses?.startsWith("azure/login@"))).toBe(false);
  const rest = release.clone();
  rest.deleteIn(["jobs", "build-mac", "steps", index, "env"]);
  rest.toJS(); // An alias to any removed value is now unresolved.
  assertNoSecrets(rest);
});

it("pins release actions and uses the Packaged smoke Windows confinement setting", () => {
  visit(release, {
    Pair(_key, { key, value }) {
      if (isScalar(key) && key.value === "uses") {
        expect(isScalar(value) && value.value).toMatch(/^[^@]+@[0-9a-f]{40}$/u);
      }
    },
    Scalar(_key, { value }) {
      if (typeof value === "string") expect(value).not.toContain("SPI_CODE_WINDOWS_CONFINEMENT");
    },
  });
});
