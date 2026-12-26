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
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const gitIn =
  (directory: string) =>
  (...args: string[]) =>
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
        "-c",
        "maintenance.auto=false",
        ...args,
      ],
      { encoding: "utf8" },
    ).trim();

// Each step a check runs is one line of calls.log: the shifted clock, the worker cap, and what it
// was run with, each ended by a unit separator.
const recorder = `import { appendFileSync } from "node:fs";
const { SPI_TEST_CLOCK_SHIFT = "", VITEST_MAX_WORKERS = "", RECORD_FAILS } = process.env;
const fields = [SPI_TEST_CLOCK_SHIFT, VITEST_MAX_WORKERS, ...process.argv.slice(2)];
appendFileSync("calls.log", fields.map((field) => field + "\\x1f").join("") + "\\n");
if (RECORD_FAILS && RECORD_FAILS === process.argv[2]) process.exit(1);
`;
// Records the same from inside the check's own shell, which starts no process for a step. A step
// whose program is not on its PATH fails, and a variable the check does not export is one a real
// step would not see, so it is left empty.
const shim = `record() {
  local clock= workers=
  if compgen -e SPI_TEST_CLOCK_SHIFT >/dev/null; then clock=$SPI_TEST_CLOCK_SHIFT; fi
  if compgen -e VITEST_MAX_WORKERS >/dev/null; then workers=$VITEST_MAX_WORKERS; fi
  printf '%s\\037' "$clock" "$workers" "$@" >> calls.log
  echo >> calls.log
  [[ -z \${RECORD_FAILS:-} || $RECORD_FAILS != "\${1:-}" ]]
}
pnpm() {
  [[ \${1:-} == run ]] || { command pnpm "$@"; return; }
  type -P pnpm >/dev/null || return 127
  shift
  record "$@"
}
node() {
  type -P node >/dev/null || return 127
  case \${1:-} in
    scripts/watch-generated.mjs) record watch-generated "\${@:2}" ;;
    scripts/check-sync-delete.mjs) record sync-delete "\${@:2}" ;;
    scripts/third-party-notices.mjs) record "\${@:2}" ;;
    scripts/test-shards.mjs)
      record test-shards "\${@:2}" || return
      if [[ \${2:-} == mac-shifted ]]; then printf '%s\\n' 'a b.test.ts' c.test.tsx; fi
      ;;
    *) command node "$@" ;;
  esac
}
`;

let template = "";
let base = "";
beforeAll(() => {
  template = mkdtempSync(join(tmpdir(), "spi code quick template-"));
  const git = gitIn(template);
  const write = (path: string, contents: string) => writeFileSync(join(template, path), contents);
  cpSync(join(root, "scripts/check"), join(template, "check"));
  for (const directory of ["node_modules", "scripts", "apps", "packages"])
    mkdirSync(join(template, directory));
  for (const script of ["check-dependents.mjs", "watch-inputs.mjs"])
    cpSync(join(root, "scripts", script), join(template, "scripts", script));
  write(".gitignore", "node_modules\ncalls.log\nshim.sh\n");
  write("shim.sh", shim);
  write("record.mjs", recorder);
  for (const [script, name] of [
    ["watch-generated", "watch-generated"],
    ["check-sync-delete", "sync-delete"],
    ["test-shards", "test-shards"],
  ])
    write(
      `scripts/${script}.mjs`,
      `process.argv.splice(2, 0, "${name}");
await import("../record.mjs");
if (process.argv[3] === "mac-shifted") console.log("a b.test.ts\\nc.test.tsx");
`,
    );
  write("scripts/third-party-notices.mjs", 'import "../record.mjs";\n');
  write(
    "package.json",
    JSON.stringify({
      type: "module",
      scripts: Object.fromEntries(
        ["lint", "typecheck", "check:headers", "test"].map((name) => [
          name,
          `node record.mjs ${name}`,
        ]),
      ),
    }),
  );
  git("init", "--quiet", "--template=", "-b", "main");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  base = git("rev-parse", "HEAD");
  git("switch", "--quiet", "-c", "bead/fixture");
});
afterAll(() => rmSync(template, { recursive: true, force: true }));

// A repository whose steps only record that they ran, and with what. realPnpm dispatches them
// through the real pnpm and node instead of the shell's stand-ins.
function fixture(options: { realPnpm?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "spi code quick-"));
  directories.push(directory);
  cpSync(template, directory, { recursive: true });
  const git = gitIn(directory);
  const run = (env: NodeJS.ProcessEnv, args: string[]) =>
    spawnSync("bash", ["check", ...args], {
      cwd: directory,
      encoding: "utf8",
      env: {
        ...process.env,
        ...(options.realPnpm ? {} : { BASH_ENV: join(directory, "shim.sh").replaceAll("\\", "/") }),
        SPI_TEST_CLOCK_SHIFT: undefined,
        SPI_TEST_ZONE: undefined,
        SPI_CHECK_REPORT_DIR: "",
        ...env,
      },
      timeout: 60_000,
    });
  // One entry for each step recorded so far.
  const recorded = () =>
    existsSync(join(directory, "calls.log"))
      ? readFileSync(join(directory, "calls.log"), "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => {
            const [shifted = "", workers = "", ...args] = line.split("\x1f").slice(0, -1);
            return { shifted, workers, args };
          })
      : [];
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
      git("add", ".");
      git("commit", "--quiet", "-m", "landed");
      git("update-ref", "refs/heads/main", "HEAD");
      return git("rev-parse", "main");
    },
    checkWith: (env: NodeJS.ProcessEnv, ...args: string[]) => run(env, args),
    check: (...args: string[]) => run({}, args),
    calls: () => recorded().map(({ args, shifted }) => ({ args, shifted })),
    // The worker cap each test run had, and nothing left of them for the next look.
    takeWorkers() {
      const runs = recorded().filter(({ args }) => args[0] === "test");
      rmSync(join(directory, "calls.log"));
      return runs.map(({ workers }) => workers);
    },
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
    const repo = fixture({ realPnpm: true });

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
  const repo = fixture({ realPnpm: true });

  const result = repo.check("--shifted-mac");

  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(repo.calls()).toEqual([
    { args: ["typecheck"], shifted: "" },
    { args: ["watch-generated"], shifted: "" },
    { args: ["test-shards", "mac-shifted"], shifted: "" },
    { args: ["test", ...macFiles], shifted: "1" },
  ]);
}, 90_000);

it("--shifted-mac fails and runs no test when the test files cannot be listed", () => {
  const repo = fixture();

  const result = repo.checkWith({ RECORD_FAILS: "test-shards" }, "--shifted-mac", "--shard", "1/3");

  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(repo.calls()).toEqual([
    ...unchecked,
    { args: ["test-shards", "mac-shifted"], shifted: "" },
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
  repo.write("scripts/tool.ts");
  repo.commit();

  for (const unset of [undefined, ""]) {
    const quickDefault = repo.checkWith({ VITEST_MAX_WORKERS: unset }, "--quick");
    expect(quickDefault.status, quickDefault.stdout + quickDefault.stderr).toBe(0);
    expect(repo.takeWorkers()).toEqual(["3"]);

    const asIs = repo.checkWith({ VITEST_MAX_WORKERS: unset }, "--as-is");
    expect(asIs.status, asIs.stdout + asIs.stderr).toBe(0);
    expect(repo.takeWorkers()).toEqual([""]);
  }

  const quickExplicit = repo.checkWith({ VITEST_MAX_WORKERS: "5" }, "--quick");
  expect(quickExplicit.status, quickExplicit.stdout + quickExplicit.stderr).toBe(0);
  expect(repo.takeWorkers()).toEqual(["5"]);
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
  // What a step the check starts finds as bun.
  repo.write("shim.sh", `${shim}\npnpm() { bash -c 'bun --version' >> bun.log; }\n`);

  const recovered = repo.checkWith(envBase, "--static");
  expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
  expect(readFileSync(join(repo.directory, "bun.log"), "utf8")).toBe("1.3.13\n".repeat(3));
}, 90_000);
