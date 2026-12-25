// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

// A repository whose package scripts only record that they ran, and with what.
// Most tests intercept `pnpm run` via BASH_ENV to avoid booting the pnpm CLI ~100 times;
// pass { realPnpm: true } to exercise real pnpm script dispatch end to end.
function fixture(options: { realPnpm?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "spi code quick-"));
  directories.push(directory);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        directory,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=f@example.test",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { encoding: "utf8" },
    ).trim();
  const script = (name: string) => `node record.mjs ${name}`;
  cpSync(join(root, "scripts/check"), join(directory, "check"));
  mkdirSync(join(directory, "node_modules"));
  mkdirSync(join(directory, "scripts"));
  for (const script of ["check-dependents.mjs", "watch-inputs.mjs"])
    cpSync(join(root, "scripts", script), join(directory, "scripts", script));
  mkdirSync(join(directory, "apps"));
  mkdirSync(join(directory, "packages"));
  writeFileSync(join(directory, ".gitignore"), "node_modules\ncalls.log\npnpm-shim.sh\n");
  const shim = join(directory, "pnpm-shim.sh");
  if (!options.realPnpm) {
    writeFileSync(
      shim,
      `pnpm() {
  if [[ \${1:-} == run ]]; then
    shift
    node record.mjs "$@"
  else
    command pnpm "$@"
  fi
}
`,
    );
  }
  writeFileSync(
    join(directory, "record.mjs"),
    `import { appendFileSync } from "node:fs";
appendFileSync("calls.log", JSON.stringify({ args: process.argv.slice(2), shifted: process.env.SPI_TEST_CLOCK_SHIFT ?? "" }) + "\\n");
if (process.env.RECORD_FAILS && process.env.RECORD_FAILS === process.argv[2]) process.exit(1);
`,
  );
  writeFileSync(join(directory, "scripts/third-party-notices.mjs"), 'import "../record.mjs";\n');
  writeFileSync(
    join(directory, "scripts/watch-generated.mjs"),
    'process.argv[2] = "watch-generated";\nawait import("../record.mjs");\n',
  );
  writeFileSync(
    join(directory, "scripts/check-sync-delete.mjs"),
    'process.argv[2] = "sync-delete";\nawait import("../record.mjs");\n',
  );
  writeFileSync(
    join(directory, "scripts/test-shards.mjs"),
    `process.argv.splice(2, 0, "test-shards");
await import("../record.mjs");
if (process.argv[3] === "mac-shifted") console.log("a b.test.ts\\nc.test.tsx");
`,
  );
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({
      type: "module",
      scripts: Object.fromEntries(
        ["check", "lint", "typecheck", "check:headers", "test"].map((name) => [name, script(name)]),
      ),
    }),
  );
  git("init", "--quiet", "-b", "main");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("switch", "--quiet", "-c", "bead/fixture");
  const run = (env: Record<string, string>, args: string[]) =>
    spawnSync("bash", ["check", ...args], {
      cwd: directory,
      encoding: "utf8",
      env: {
        ...process.env,
        ...(options.realPnpm ? {} : { BASH_ENV: shim.replaceAll("\\", "/") }),
        SPI_TEST_CLOCK_SHIFT: "",
        SPI_TEST_ZONE: "",
        SPI_CHECK_REPORT_DIR: "",
        SPI_SHIFTED_TESTS: "",
        ...env,
      },
      timeout: 60_000,
    });
  return {
    directory,
    base,
    write(path: string, contents = "changed\n") {
      mkdirSync(join(directory, path, ".."), { recursive: true });
      writeFileSync(join(directory, path), contents);
    },
    copy: (path: string) => cpSync(join(root, path), join(directory, path)),
    commit() {
      git("add", ".");
      git("commit", "--quiet", "-m", "change");
    },
    // Commits what is written so far on main, as if it had landed before the bead began.
    land() {
      git("switch", "--quiet", "main");
      git("add", ".");
      git("commit", "--quiet", "-m", "landed");
      git("switch", "--quiet", "bead/fixture");
      git("merge", "--quiet", "--ff-only", "main");
      return git("rev-parse", "main");
    },
    checkWith: (env: Record<string, string>, ...args: string[]) => run(env, args),
    check: (...args: string[]) => run({}, args),
    calls: (): { args: string[]; shifted: string }[] =>
      existsSync(join(directory, "calls.log"))
        ? readFileSync(join(directory, "calls.log"), "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [],
  };
}

it("--quick lints, typechecks, checks headers and runs once the tests the diff against main reaches", () => {
  const repo = fixture({ realPnpm: true });
  repo.write("scripts/tool.ts");
  repo.commit();

  const result = repo.check("--quick");

  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(repo.calls()).toEqual([
    { args: ["lint"], shifted: "" },
    { args: ["typecheck"], shifted: "" },
    { args: ["check:headers"], shifted: "" },
    { args: ["sync-delete"], shifted: "" },
    { args: ["watch-generated"], shifted: "" },
    { args: ["test", "--changed", repo.base, "--passWithNoTests"], shifted: "" },
  ]);
  expect(result.stdout).toContain("CI runs every test");
}, 90_000);

it("--quick runs disk-reading tests like upstream-boundary.test.tsx for a changed non-ASCII CSS file under apps/window/src", () => {
  const repo = fixture();
  repo.write("apps/window/package.json", JSON.stringify({ name: "@fixture/window" }));
  repo.write(
    "apps/window/src/views/today/upstream-boundary.test.tsx",
    'import { directoryPaths } from "../../test-utils/directory-paths.js";\nconst files = directoryPaths("apps/window/src");\n',
  );
  repo.write("apps/window/src/views/today/évidence.css", ".today { color: inherit; }\n");
  const base = repo.land();
  repo.write("apps/window/src/views/today/évidence.css", ".today { color: var(--fg); }\n");

  const result = repo.check("--quick");

  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(repo.calls().slice(5)).toEqual([
    { args: ["test", "--changed", base, "--passWithNoTests"], shifted: "" },
    { args: ["test", "apps/window/src/views/today/upstream-boundary.test.tsx"], shifted: "" },
  ]);
}, 90_000);

it("--quick runs direct disk readers when their target file is deleted or renamed", () => {
  const repo = fixture();
  repo.write(
    "scripts/release-notes.test.ts",
    'import { readFileSync } from "node:fs";\nreadFileSync("../docs/release-notes-limits.md", "utf8");\n',
  );
  repo.write("docs/release-notes-limits.md", "limits\n");
  const base = repo.land();
  rmSync(join(repo.directory, "docs/release-notes-limits.md"));
  repo.write("docs/release-notes-moved.md", "limits\n");
  repo.commit();

  const result = repo.check("--quick");

  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(repo.calls().slice(5)).toEqual([
    { args: ["test", "--changed", base, "--passWithNoTests"], shifted: "" },
    { args: ["test", "scripts/release-notes.test.ts"], shifted: "" },
  ]);
}, 90_000);

it("--quick splits long explicit extra-file lists below Windows cmd.exe command-line limits", () => {
  const repo = fixture();
  repo.write("apps/window/package.json", JSON.stringify({ name: "@fixture/window" }));
  repo.write("apps/window/src/shared.css", ".shared {}\n");
  const longDir = `apps/window/src/${"very-long-segment/".repeat(7)}`;
  for (let i = 0; i < 35; i++) {
    repo.write(
      `${longDir}reader-${String(i).padStart(2, "0")}.test.tsx`,
      'import { readFileSync } from "node:fs";\nreadFileSync("apps/window/src/shared.css", "utf8");\n',
    );
  }
  repo.land();
  repo.write("apps/window/src/shared.css", ".shared { color: red; }\n");

  const result = repo.check("--quick");

  expect(result.status, result.stdout + result.stderr).toBe(0);
  const extraCalls = repo.calls().slice(6);
  expect(extraCalls.length).toBeGreaterThan(1);
  for (const call of extraCalls) {
    expect(call.args.join(" ").length).toBeLessThanOrEqual(4200);
  }
  expect(extraCalls.flatMap((call) => call.args.slice(1))).toHaveLength(35);
}, 90_000);

it("--quick runs the scripts project whole for a changed script, and the test beside any other file no test imports", () => {
  const repo = fixture();
  repo.write("scripts/land.test.ts");
  repo.write("scripts/land");
  repo.write("styles/panel.test.ts");
  repo.commit();
  repo.write("styles/panel.css");

  const result = repo.check("--quick");

  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(repo.calls().slice(5)).toEqual([
    { args: ["test", "--project", "scripts"], shifted: "" },
    { args: ["test", "styles/panel.test.ts"], shifted: "" },
  ]);
}, 90_000);

it("--quick runs whole the packages that depend on a changed one", () => {
  const repo = fixture();
  repo.write("apps/window/package.json", JSON.stringify({ name: "@fixture/window" }));
  repo.write("packages/core/package.json", JSON.stringify({ name: "@fixture/core" }));
  repo.write(
    "packages/host/package.json",
    JSON.stringify({ name: "@fixture/host", dependencies: { "@fixture/core": "workspace:*" } }),
  );
  const base = repo.land();
  repo.write("packages/core/src.ts");

  const result = repo.check("--quick");

  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(repo.calls().slice(5)).toEqual([
    {
      args: [
        "test",
        "--changed",
        base,
        "--passWithNoTests",
        "--project",
        "apps/window",
        "--project",
        "packages/core",
        "--project",
        "scripts",
      ],
      shifted: "",
    },
    { args: ["test", "--project", "packages/host"], shifted: "" },
  ]);
}, 90_000);

it("with no option runs the whole check, the shifted pass and the notices", () => {
  const repo = fixture();

  const result = repo.check();

  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(repo.calls()).toEqual([
    { args: ["lint"], shifted: "" },
    { args: ["typecheck"], shifted: "" },
    { args: ["watch-generated"], shifted: "" },
    { args: ["test"], shifted: "" },
    { args: ["check:headers"], shifted: "" },
    { args: ["sync-delete"], shifted: "" },
    { args: ["test"], shifted: "1" },
    { args: [], shifted: "" },
  ]);
}, 90_000);

const asIs = [
  { args: ["lint"], shifted: "" },
  { args: ["typecheck"], shifted: "" },
  { args: ["watch-generated"], shifted: "" },
  { args: ["test"], shifted: "" },
  { args: ["check:headers"], shifted: "" },
  { args: ["sync-delete"], shifted: "" },
  { args: [], shifted: "" },
];
const shifted = [
  { args: ["typecheck"], shifted: "" },
  { args: ["watch-generated"], shifted: "" },
  { args: ["test"], shifted: "1" },
];

it.each([
  ["--as-is", asIs],
  ["--shifted", shifted],
])(
  "%s runs its own pass of the whole check and no other",
  (option, calls) => {
    const repo = fixture();

    const result = repo.check(option);

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(repo.calls()).toEqual(calls);
  },
  90_000,
);

it("the two passes together run every step of the whole check", () => {
  const repo = fixture();

  expect(repo.check().status).toBe(0);

  const steps = (calls: unknown[]) => new Set(calls.map((call) => JSON.stringify(call)));
  expect(steps([...asIs, ...shifted])).toEqual(steps(repo.calls()));
}, 90_000);

const macFiles = ["a b.test.ts", "c.test.tsx"];
const unchecked = [
  { args: ["typecheck", "--noCheck"], shifted: "" },
  { args: ["watch-generated"], shifted: "" },
];

it("--shifted-mac runs only the test files Windows may skip part of, with the clock shifted", () => {
  const repo = fixture();

  const result = repo.check("--shifted-mac");

  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(repo.calls()).toEqual([
    { args: ["typecheck"], shifted: "" },
    { args: ["watch-generated"], shifted: "" },
    { args: ["test-shards", "mac-shifted"], shifted: "" },
    { args: ["test", ...macFiles], shifted: "1" },
  ]);
}, 90_000);

it("the first as-is shard alone type-checks and runs what is not a test", () => {
  const repo = fixture();

  const result = repo.check("--as-is", "--shard", "1/2");

  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(repo.calls()).toEqual(
    asIs.map((call) =>
      call.args[0] === "test" ? { ...call, args: ["test", "--shard=1/2"] } : call,
    ),
  );
  expect(result.stdout).toContain("shard 1/2 of the as-is pass only");
}, 90_000);

it.each([
  ["--as-is", "2/2", [...unchecked, { args: ["test", "--shard=2/2"], shifted: "" }]],
  ["--as-is", "10/12", [...unchecked, { args: ["test", "--shard=10/12"], shifted: "" }]],
  ["--shifted", "1/3", [...unchecked, { args: ["test", "--shard=1/3"], shifted: "1" }]],
  [
    "--shifted-mac",
    "1/2",
    [
      ...unchecked,
      { args: ["test-shards", "mac-shifted"], shifted: "" },
      { args: ["test", "--shard=1/2", ...macFiles], shifted: "1" },
    ],
  ],
])(
  "%s shard %s builds without type-checking and runs its tests alone",
  (pass, shard, calls) => {
    const repo = fixture();

    const result = repo.check(pass, "--shard", shard);

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(repo.calls()).toEqual(calls);
  },
  90_000,
);

it.each([
  [["--as-is", "--shard"]],
  [["--as-is", "--shard", "0/2"]],
  [["--as-is", "--shard", "3/2"]],
  [["--as-is", "--shard", "2"]],
  [["--as-is", "--shard", "1/2", "--quick"]],
])("refuses the shard in %j, before running anything", (args) => {
  const repo = fixture();

  const result = repo.check(...args);

  expect(result.status).toBe(2);
  expect(result.stderr).toContain("--shard takes <n>/<count>");
  expect(repo.calls()).toEqual([]);
});

it.each<[string, string, string[] | undefined]>([
  ["--shifted", "none", undefined],
  ["--shifted", "a b.test.ts\nd.test.ts", ["--passWithNoTests", "a b.test.ts", "d.test.ts"]],
  ["--shifted-mac", "a b.test.ts\nd.test.ts", ["--passWithNoTests", "a b.test.ts"]],
  ["--shifted-mac", "d.test.ts", undefined],
])("%s narrowed to %j shifts only those files, and none means none", (option, tests, ran) => {
  const repo = fixture();
  const result = repo.checkWith({ SPI_SHIFTED_TESTS: tests }, option);
  expect(result.status, result.stderr).toBe(0);
  expect(
    repo
      .calls()
      .find(({ args }) => args[0] === "test")
      ?.args.slice(1),
  ).toEqual(ran);
});

it("--shifted fails when a test it skipped would run shifted nowhere", () => {
  const repo = fixture();

  const result = repo.checkWith(
    { SPI_CHECK_REPORT_DIR: "reports", RECORD_FAILS: "test-shards" },
    "--shifted",
  );

  expect(result.status, result.stdout + result.stderr).not.toBe(0);
  expect(repo.calls().at(-1)?.args).toEqual(["test-shards", "skipped", "reports/pass-2.json"]);
}, 90_000);

it.each(["--as-is", "--shifted", "--shifted-mac"])(
  "%s fails when its test run fails",
  (option) => {
    const repo = fixture();

    const result = repo.checkWith({ RECORD_FAILS: "test" }, option);

    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(repo.calls().at(-1)?.args[0]).toBe("test");
  },
  90_000,
);

it.each(["--static", "--quick", "--as-is"])(
  "%s fails when the synchronous recursive delete rule fails",
  (option) => {
    const repo = fixture();

    const result = repo.checkWith({ RECORD_FAILS: "sync-delete" }, option);

    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(repo.calls().at(-1)?.args).toEqual(["sync-delete"]);
  },
  90_000,
);

it.each(["--as-is", "--shifted", "--shifted-mac"])(
  "%s fails in a repository with no test to run",
  (option) => {
    const repo = fixture();
    rmSync(join(repo.directory, "package.json"));

    const result = repo.check(option);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`no package.json, so ${option} has no test to run`);
  },
);

it.each([
  ["--as-is", 1, ""],
  ["--shifted", 2, "1"],
])(
  "%s keeps the JSON report of its own pass",
  (option, pass, clock) => {
    const repo = fixture();

    const result = repo.checkWith({ SPI_CHECK_REPORT_DIR: "reports" }, option);

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(repo.calls().filter((call) => call.args[0] === "test")).toEqual([
      { args: reporter(pass), shifted: clock },
    ]);
  },
  90_000,
);

it.each([[[]], [["--quick"]], [["--as-is"]], [["--shifted"]]])(
  "with options %j fails before any test when the watch fixtures cannot be generated",
  (args) => {
    const repo = fixture();
    repo.write("scripts/tool.ts");
    repo.commit();

    const result = repo.checkWith({ RECORD_FAILS: "watch-generated" }, ...args);

    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(repo.calls().filter((call) => call.args[0] === "test")).toEqual([]);
  },
  90_000,
);

it.each(["--fast", "--", "--as-is=1", "shifted", "--shard"])(
  "refuses option %s, before running anything",
  (option) => {
    const repo = fixture();

    const result = repo.check(option);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`unknown option ${option}`);
    expect(repo.calls()).toEqual([]);
  },
);

it("fails when the project helper fails, before running any test", () => {
  const repo = fixture();
  repo.write("scripts/check-dependents.mjs", "process.exit(3);\n");

  const result = repo.check("--quick");

  expect(result.status, result.stdout + result.stderr).not.toBe(0);
  expect(repo.calls().filter((call) => call.args[0] === "test")).toEqual([]);
  expect(result.stdout).not.toContain("quick pass only");
}, 90_000);

it.each([
  ["--quick", "--typo"],
  ["--as-is", "--shifted"],
  ["--shifted", "--quick"],
  ["--shifted", "--shifted"],
  ["--shifted", "--shifted-mac"],
  ["--quick", "--shard"],
  ["--static", "--shard"],
])("refuses %s with a second option %s, before running anything", (first, second) => {
  const repo = fixture();

  const result = repo.check(first, second);

  expect(result.status).toBe(2);
  expect(result.stderr).toContain(`unexpected option ${second}`);
  expect(repo.calls()).toEqual([]);
});

it("--static lints, typechecks and checks headers, and runs no test", () => {
  const repo = fixture();
  repo.write("scripts/tool.ts");
  repo.commit();

  const result = repo.check("--static");

  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(repo.calls()).toEqual([
    { args: ["lint"], shifted: "" },
    { args: ["typecheck"], shifted: "" },
    { args: ["check:headers"], shifted: "" },
    { args: ["sync-delete"], shifted: "" },
  ]);
  expect(result.stdout).toContain("no test ran");
}, 90_000);

const reporter = (pass: number) => [
  "test",
  "--reporter=default",
  "--reporter=json",
  `--outputFile.json=reports/pass-${pass}.json`,
];

it("with a report directory runs the same steps in the same order, with a JSON report of each pass", () => {
  const repo = fixture();

  const result = repo.checkWith({ SPI_CHECK_REPORT_DIR: "reports" });

  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(repo.calls()).toEqual([
    { args: ["lint"], shifted: "" },
    { args: ["typecheck"], shifted: "" },
    { args: ["watch-generated"], shifted: "" },
    { args: reporter(1), shifted: "" },
    { args: ["check:headers"], shifted: "" },
    { args: ["sync-delete"], shifted: "" },
    { args: reporter(2), shifted: "1" },
    { args: ["test-shards", "skipped", "reports/pass-2.json"], shifted: "" },
    { args: [], shifted: "" },
  ]);
}, 90_000);

it("still fails when a test fails under a report directory", () => {
  const repo = fixture();

  const result = repo.checkWith({ SPI_CHECK_REPORT_DIR: "reports", RECORD_FAILS: "test" });

  expect(result.status, result.stdout + result.stderr).not.toBe(0);
  expect(repo.calls().map((call) => call.args[0])).toEqual([
    "lint",
    "typecheck",
    "watch-generated",
    "test",
  ]);
}, 90_000);

it("spells out exactly the steps of the package's check script, so the two cannot drift", () => {
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;

  expect(scripts.check).toBe(
    "pnpm run lint && pnpm run typecheck && pnpm run test && pnpm run check:headers",
  );
});

it.each(["--quick", "--as-is", "--shifted"])(
  "refuses Bun 1.3.3 with the minimum version before running %s",
  (option) => {
    const repo = fixture();
    repo.write("old-bun.sh", "bun() { echo 1.3.3; }\n");
    const result = repo.checkWith(
      { BASH_ENV: join(repo.directory, "old-bun.sh").replaceAll("\\", "/") },
      option,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Bun >= 1.3.13 required for record-sweep tests; found 1.3.3");
    expect(repo.calls()).toEqual([]);
  },
);

it("--quick defaults VITEST_MAX_WORKERS to 3 without overriding explicit values or full passes", () => {
  const repo = fixture();
  repo.write(
    "record.mjs",
    `import { appendFileSync } from "node:fs";
appendFileSync("workers.log", JSON.stringify({ args: process.argv.slice(2), workers: process.env.VITEST_MAX_WORKERS ?? "" }) + "\\n");
`,
  );
  repo.write("scripts/tool.ts");
  repo.commit();
  const readWorkers = () =>
    readFileSync(join(repo.directory, "workers.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[]; workers: string })
      .filter((entry) => entry.args[0] === "test")
      .map((entry) => entry.workers);

  const quickDefault = repo.checkWith({ VITEST_MAX_WORKERS: "" }, "--quick");
  expect(quickDefault.status, quickDefault.stdout + quickDefault.stderr).toBe(0);
  expect(readWorkers()).toEqual(["3"]);

  rmSync(join(repo.directory, "workers.log"));
  const quickExplicit = repo.checkWith({ VITEST_MAX_WORKERS: "5" }, "--quick");
  expect(quickExplicit.status, quickExplicit.stdout + quickExplicit.stderr).toBe(0);
  expect(readWorkers()).toEqual(["5"]);

  rmSync(join(repo.directory, "workers.log"));
  const asIs = repo.checkWith({ VITEST_MAX_WORKERS: "" }, "--as-is");
  expect(asIs.status, asIs.stdout + asIs.stderr).toBe(0);
  expect(readWorkers()).toEqual([""]);
}, 90_000);

it("falls back to HOME/.bun/bin/bun when an older bun precedes it on PATH, and still refuses when absent", () => {
  const repo = fixture();
  const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const oldBin = join(repo.directory, "old-bin");
  const fakeHome = join(repo.directory, "home");
  const homeBunDir = join(fakeHome, ".bun", "bin");
  mkdirSync(oldBin, { recursive: true });
  writeFileSync(join(oldBin, "bun"), "#!/bin/sh\necho 1.3.3\n", { mode: 0o755 });
  const envBase = {
    [pathKey]: `${oldBin}${delimiter}${process.env[pathKey] ?? ""}`,
    HOME: fakeHome,
  };

  const refused = repo.checkWith(envBase, "--static");
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain("Bun >= 1.3.13 required for record-sweep tests; found 1.3.3");
  expect(repo.calls()).toEqual([]);

  mkdirSync(homeBunDir, { recursive: true });
  writeFileSync(join(homeBunDir, "bun"), "#!/bin/sh\necho 1.3.13\n", { mode: 0o755 });
  repo.write(
    "record.mjs",
    `import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
const bunVersion = process.argv[2] === "lint" ? execFileSync("bash", ["-c", "bun --version"], { encoding: "utf8" }).trim() : "";
appendFileSync("calls.log", JSON.stringify({ args: process.argv.slice(2), shifted: bunVersion }) + "\\n");
`,
  );

  const recovered = repo.checkWith(envBase, "--static");
  expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
  expect(repo.calls()[0]).toEqual({ args: ["lint"], shifted: "1.3.13" });
}, 90_000);
