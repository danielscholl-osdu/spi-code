// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const core = fileURLToPath(new URL("../", import.meta.url));
const repository = resolve(core, "../..");
const release = resolve(core, process.argv[2] ?? "release");
const npmExecPath = process.env.npm_execpath;
const executable =
  npmExecPath && /^(?:pnpm|pnpm\.exe|pnpm\.cjs|pnpm\.mjs|pnpm\.js)$/iu.test(basename(npmExecPath))
    ? npmExecPath
    : undefined;
const javascriptPnpm = executable && /\.(?:c|m)?js$/iu.test(executable);
const shell =
  process.platform === "win32" && (!executable || (!javascriptPnpm && /\.cmd$/iu.test(executable)));
const pnpm = executable ? (javascriptPnpm ? process.execPath : executable) : "pnpm";
const pnpmArgs = (args) => (javascriptPnpm ? [executable, ...args] : args);
const arg = (value) => {
  if (!shell) return value;
  if (/["%]/.test(value)) throw new Error(`Cannot pass ${value} through cmd.exe`);
  return `"${value}"`;
};

/**
 * Builds core and contracts from a copy of their sources. A checkout's own dist can hold modules
 * whose source is gone, and tests running beside this one read it.
 */
function buildCopy(checkout) {
  const sources = ["src", "package.json", "tsconfig.json"];
  for (const path of [
    "tsconfig.base.json",
    ...sources.map((name) => `packages/contracts/${name}`),
    ...[...sources, "tsconfig.build.json"].map((name) => `packages/core/${name}`),
  ])
    cpSync(join(repository, path), join(checkout, path), {
      recursive: true,
      filter: (source) => !/\.test\.tsx?$/.test(source),
    });
  symlinkSync(join(repository, "node_modules"), join(checkout, "node_modules"), "junction");
  const scope = join(checkout, "packages/core/node_modules/@spi-code");
  mkdirSync(scope, { recursive: true });
  symlinkSync(join(checkout, "packages/contracts"), join(scope, "contracts"), "junction");
  const tsc = join(repository, "node_modules/typescript/bin/tsc");
  // Set in a CI job of a commit that another job type-checks. The bytes are the same.
  const noCheck = process.env.SPI_UNCHECKED_BUILD === "1" ? ["--noCheck"] : [];
  execFileSync(process.execPath, [tsc, "-b", ...noCheck, "packages/core/tsconfig.build.json"], {
    cwd: checkout,
    stdio: "inherit",
  });
  return join(checkout, "packages");
}

const temporary = realpathSync(mkdtempSync(join(tmpdir(), "spi-core-pack-")));
try {
  const built = buildCopy(join(temporary, "checkout"));
  const staging = join(temporary, "staging");
  mkdirSync(staging);
  const manifest = JSON.parse(readFileSync(join(core, "package.json"), "utf8"));
  delete manifest.dependencies["@spi-code/contracts"];
  delete manifest.scripts;
  writeFileSync(join(staging, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  cpSync(join(built, "core/dist"), join(staging, "dist"), {
    recursive: true,
    filter: (path) =>
      !/^(?:src|test|fixtures|testing)$/.test(basename(path)) && !/\.test\.|\.map$/.test(path),
  });
  const sharedContracts = [
    {
      bindings: ["import { inRange, timeUnit }", "import { timeUnit }", "import { when }"],
      source: "time",
      module: "time",
    },
    { bindings: ["import { isStoppedFork }"], source: "stopped-forks", module: "stopped-forks" },
    {
      bindings: ["import { todayWording as plain }"],
      source: "today-wording",
      module: "today-wording",
    },
    {
      bindings: ["import type { ServiceHome }"],
      source: "watch/service-home",
      module: "service-home",
      typeOnly: true,
    },
    {
      bindings: ["import type { ServiceWork }"],
      source: "watch/service-work",
      module: "service-work",
      typeOnly: true,
    },
    {
      bindings: [
        "import type { CanWaitCause, CanWaitCauses }",
        "import type { CanWaitCauses, TodayFleet }",
        "import type { TodayMemberStation }",
      ],
      source: "watch/fleet",
      module: "fleet",
      typeOnly: true,
    },
    { bindings: ["export type *"], source: "watch/security", module: "security", typeOnly: true },
    {
      bindings: ["import { SECURITY_NOT_READ }"],
      source: "watch/security/words",
      module: "security/words",
    },
    {
      bindings: [
        "export type { UpstreamCard, UpstreamCell, UpstreamCount, UpstreamFigure, UpstreamGap, UpstreamGroup, UpstreamItem, UpstreamLens, UpstreamPair, UpstreamPlace, UpstreamRow, UpstreamSection, UpstreamStage, UpstreamStageId }",
      ],
      source: "watch/upstream-place",
      module: "upstream-place",
      typeOnly: true,
    },
    {
      bindings: [
        "export type { ServiceCell, ServicePart, ServiceRow, ServiceSection, ServiceView }",
      ],
      source: "watch/service-view",
      module: "service-view",
      typeOnly: true,
    },
    ...["base", "by-repo", "by-rule", "opened-rule", "top"].map((name) => ({
      bindings: [],
      source: `watch/security/${name}`,
      module: `security/${name}`,
      typeOnly: true,
    })),
  ];
  for (const { source, module, typeOnly } of sharedContracts) {
    const target = join(staging, "dist/contracts", module);
    mkdirSync(dirname(target), { recursive: true });
    for (const extension of typeOnly ? [".d.ts"] : [".js", ".d.ts"]) {
      cpSync(join(built, "contracts/dist", `${source}${extension}`), `${target}${extension}`);
    }
  }
  function linkContracts(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) linkContracts(path);
      else {
        const source = readFileSync(path, "utf8");
        let linked = source;
        for (const { bindings, module } of sharedContracts) {
          const target = relative(dirname(path), join(staging, "dist/contracts", `${module}.js`))
            .split(sep)
            .join("/");
          for (const binding of bindings)
            linked = linked.replace(
              `${binding} from "@spi-code/contracts";`,
              `${binding} from "${target.startsWith(".") ? target : `./${target}`}";`,
            );
        }
        if (linked.includes("@spi-code/contracts")) {
          throw new Error(`Cannot omit contracts dependency: ${path} references it`);
        }
        if (linked !== source) writeFileSync(path, linked);
      }
    }
  }
  linkContracts(join(staging, "dist"));
  for (const file of ["LICENSE", "README.md"]) {
    cpSync(join(core, file), join(staging, file));
  }
  mkdirSync(release, { recursive: true });
  execFileSync(pnpm, pnpmArgs(["pack", "--pack-destination", arg(staging)]), {
    cwd: staging,
    stdio: "inherit",
    shell,
  });
  const tarball = `spi-code-core-${manifest.version}.tgz`;
  const packed = join(staging, tarball);
  // zlib writes its build OS into gzip header byte 9 (19 on macOS, 10 on Windows, 3 on Linux).
  // Pin the macOS value so every OS packs the bytes vendored shas were recorded from.
  const gzip = readFileSync(packed);
  if (gzip[0] !== 0x1f || gzip[1] !== 0x8b || (gzip[3] & 0x02) !== 0) {
    throw new Error("Unexpected gzip header from pnpm pack");
  }
  gzip[9] = 19;
  writeFileSync(packed, gzip);
  const entries = execFileSync("tar", ["-tzf", tarball], {
    cwd: staging,
    encoding: "utf8",
  })
    .trim()
    .split("\n");
  if (entries.some((entry) => /\/(?:src|test|fixtures)\//.test(entry) || /\.test\./.test(entry))) {
    throw new Error("Release tarball contains sources, tests or fixtures");
  }
  const destination = join(release, tarball);
  cpSync(packed, destination);
  const sha256 = createHash("sha256").update(readFileSync(destination)).digest("hex");
  console.log(`${sha256}  ${destination}`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
