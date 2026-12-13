// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { type Document, isScalar, parseDocument, visit } from "yaml";
import { macReleaseBuilderTimeoutMs } from "./mac-release-signing.mjs";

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
  name?: string;
  strategy?: { matrix?: Matrix };
  needs?: string;
  if?: string;
  steps?: { id?: string; name?: string; if?: string; run?: string }[];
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
  const { classify, ...requiredJobs } = jobs;
  expect(classify).toBeDefined();
  expect(classify?.strategy).toBeUndefined();
  const contexts = checkContexts(requiredJobs);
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
      { os: "macos-latest", arch: "arm64", workers: 4 },
      { os: "windows-latest", arch: "x64", workers: 4 },
    ],
  });
});

it.each(["package", "check"])("%s waits for classify and keeps inheritance at step level", (id) => {
  const { jobs } = smoke.toJS() as { jobs: Record<string, Job> };
  const job = jobs[id];
  expect(job?.needs).toBe("classify");
  expect(job?.if).toBe(`\${{ !cancelled() }}`);
  const [inherited, ...full] = job?.steps ?? [];
  expect(inherited).toMatchObject({
    name: `smoke inherited from \${{ needs.classify.outputs.source }}`,
    if: "env.SPI_SMOKE_SOURCE != ''",
  });
  expect(full.length).toBeGreaterThan(0);
  for (const step of full) expect(step.if).toContain("env.SPI_SMOKE_SOURCE == ''");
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
    },
    run: "pnpm run package:win",
  });
  const login = winSteps[winIndex - 1] as { uses?: string; with?: Record<string, unknown> };
  expect(login.uses).toMatch(/^azure\/login@[0-9a-f]{40}$/u);
  expect(login.with).toEqual({
    "client-id": `\${{ vars.AZURE_CLIENT_ID }}`,
    "tenant-id": `\${{ vars.AZURE_TENANT_ID }}`,
    "allow-no-subscriptions": true,
  });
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
