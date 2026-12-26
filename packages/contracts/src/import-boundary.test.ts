// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const graph = {
  contracts: { path: "packages/contracts", allows: [] },
  core: { path: "packages/core", allows: ["contracts"] },
  tools: { path: "packages/tools", allows: ["contracts"] },
  threads: { path: "packages/threads", allows: [] },
  host: { path: "packages/host", allows: ["core", "contracts", "tools", "threads"] },
  window: { path: "apps/window", allows: ["contracts"] },
  desktop: {
    path: "apps/desktop",
    allows: ["contracts", "core", "host"],
    testTools: ["scripts/watch-generated.mjs"],
  },
} satisfies Record<string, { path: string; allows: string[]; testTools?: string[] }>;
type Package = keyof typeof graph;
const sections = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;
type Manifest = Partial<Record<(typeof sections)[number], Record<string, string>>>;

function forbiddenSpecifier(owner: Package, specifier: string, file: string): boolean {
  if (
    ((owner === "contracts" || owner === "window") && specifier.startsWith("node:")) ||
    ((owner === "contracts" || owner === "window" || owner === "core") &&
      /^electron(?:\/|$)/.test(specifier))
  ) {
    return true;
  }
  let target = /^@spi-code\/([^/]+)/.exec(specifier)?.[1];
  if (specifier.startsWith(".")) {
    const path = resolve(dirname(file), specifier);
    target = Object.entries(graph).find(([, config]) => {
      const packagePath = resolve(root, config.path);
      return path === packagePath || path.startsWith(`${packagePath}${sep}`);
    })?.[0];
    if (
      owner === "desktop" &&
      /\.test\.[cm]?[jt]sx?$/.test(file) &&
      graph.desktop.testTools.some((tool) => path === resolve(root, tool))
    )
      return false;
    if (target === undefined) return true;
    if (target === owner) return false;
  }
  if (owner === "desktop" && target !== undefined && specifier !== `@spi-code/${target}`)
    return true;
  const allows: readonly string[] = graph[owner].allows;
  return target !== undefined && !allows.includes(target);
}

function importSpecifiers(source: string): string[] {
  const tokens = (
    source.match(
      /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[\w$]+|[^\s]/g,
    ) ?? []
  ).filter((token) => !token.startsWith("//") && !token.startsWith("/*"));
  return tokens.flatMap((token, index) => {
    let specifier: string | undefined;
    if (token === "from" || token === "import") {
      specifier = tokens[index + 1];
    }
    if ((token === "import" || token === "require") && tokens[index + 1] === "(") {
      specifier = tokens[index + 2];
    }
    return specifier && /^["'`]/.test(specifier) ? [specifier.slice(1, -1)] : [];
  });
}

function forbiddenImports(
  source: string,
  owner: Package = "contracts",
  file = resolve(root, graph[owner].path, "src/index.ts"),
): string[] {
  return importSpecifiers(source).filter((specifier) => forbiddenSpecifier(owner, specifier, file));
}

// Judged by where the path leads, so a folder the graph does not name counts too.
function foreignDistImports(source: string, file: string): string[] {
  const place = (path: string) => relative(root, path).split(sep);
  const [ownGroup, ownName] = place(file);
  return importSpecifiers(source).filter((specifier) => {
    if (!/^\.\.?\//.test(specifier)) return false;
    const [group = "", name, folder] = place(resolve(dirname(file), specifier));
    return (
      ["apps", "packages"].includes(group) &&
      folder === "dist" &&
      (group !== ownGroup || name !== ownName)
    );
  });
}

function forbiddenDependencies(owner: Package, manifest: Manifest): string[] {
  return sections.flatMap((section) =>
    Object.entries(manifest[section] ?? {})
      .filter(
        ([specifier, version]) =>
          forbiddenSpecifier(owner, specifier, resolve(root, graph[owner].path, "package.json")) ||
          (version.startsWith("workspace:") &&
            !graph[owner].allows.some((name) => specifier === `@spi-code/${name}`)),
      )
      .map(([specifier]) => specifier),
  );
}

it("places every workspace in the graph", () => {
  const workspaces = ["apps", "packages"].flatMap((group) =>
    readdirSync(resolve(root, group))
      .filter((name) => existsSync(resolve(root, group, name, "src")))
      .map((name) => `${group}/${name}`),
  );
  expect(workspaces.sort()).toEqual(
    Object.values(graph)
      .map(({ path }) => path)
      .sort(),
  );
});

it.each(Object.keys(graph) as Package[])(
  "enforces the D3 package graph for %s runtime imports and manifests",
  (owner) => {
    const packageRoot = resolve(root, graph[owner].path);
    const violations = ["src", "test"]
      .filter((folder) => existsSync(resolve(packageRoot, folder)))
      .flatMap((folder) =>
        readdirSync(resolve(packageRoot, folder), { recursive: true }).map((file) =>
          join(folder, String(file)),
        ),
      )
      .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
      .flatMap((file) => {
        const path = resolve(packageRoot, file);
        const source = readFileSync(path, "utf8");
        const specifiers = new Set(foreignDistImports(source, path));
        const test = file.startsWith(`test${sep}`) || /\.test\.[cm]?[jt]sx?$/.test(file);
        if (owner === "desktop" || !test)
          for (const specifier of forbiddenImports(source, owner, path)) specifiers.add(specifier);
        return [...specifiers].map((specifier) => `${file}: ${specifier}`);
      });
    expect(violations).toEqual([]);

    const manifest: Manifest = JSON.parse(
      readFileSync(resolve(root, graph[owner].path, "package.json"), "utf8"),
    );
    expect(forbiddenDependencies(owner, manifest)).toEqual([]);
  },
);

it.each([
  ['import { app } from "electron";', "electron"],
  ['import type { X } from "electron/main";', "electron/main"],
  ['export * from "node:fs";', "node:fs"],
  ['const host = import("@spi-code/host");', "@spi-code/host"],
  ['const host = require("../../host/src/index.js");', "../../host/src/index.js"],
  ['type Host = import("@spi-code/host").Host;', "@spi-code/host"],
  ['import fs = require("node:fs");', "node:fs"],
  ['import { model } from "@spi-code/core";', "@spi-code/core"],
  ['export * from "../../core/src/index.js";', "../../core/src/index.js"],
  ['const core = import("@spi-code/core/model");', "@spi-code/core/model"],
])("detects planted forbidden imports: %s", (source, specifier) => {
  expect(forbiddenImports(source)).toEqual([specifier]);
});

it.each([
  ["contracts", "core"],
  ["contracts", "tools"],
  ["core", "host"],
  ["tools", "core"],
  ["window", "core"],
  ["window", "tools"],
  ["host", "window"],
] as const)("rejects planted %s-to-%s imports and dependencies", (owner, target) => {
  const specifier = `@spi-code/${target}`;
  expect(forbiddenImports(`import "${specifier}";`, owner)).toEqual([specifier]);
  expect(forbiddenDependencies(owner, { dependencies: { [specifier]: "workspace:*" } })).toEqual([
    specifier,
  ]);
});

it.each([
  ["../../../apps/desktop/src/main.js", "import"],
  ["../../../apps/desktop/src/main.js", "export"],
  ["../../../scripts/check.js", "dynamic"],
  ["../../../scripts/check.js", "require"],
  ["../../core-other/src/index.js", "import"],
] as const)("rejects planted core escapes to %s via %s", (specifier, form) => {
  const source = {
    import: `import "${specifier}";`,
    export: `export * from "${specifier}";`,
    dynamic: `const outside = import("${specifier}");`,
    require: `const outside = require("${specifier}");`,
  }[form];
  expect(forbiddenImports(source, "core")).toEqual([specifier]);
});

it.each(["electron", "electron/main"])(
  "rejects planted core imports and dependencies on %s",
  (specifier) => {
    expect(forbiddenImports(`import "${specifier}";`, "core")).toEqual([specifier]);
    expect(forbiddenDependencies("core", { dependencies: { [specifier]: "1.0.0" } })).toEqual([
      specifier,
    ]);
  },
);

it("allows exactly the D3 edges, including relative imports", () => {
  for (const owner of Object.keys(graph) as Package[]) {
    for (const target of Object.keys(graph) as Package[]) {
      const specifier = `@spi-code/${target}`;
      expect(forbiddenImports(`export * from "${specifier}";`, owner).length === 0).toBe(
        (graph[owner].allows as readonly string[]).includes(target),
      );
    }
  }
  expect(forbiddenImports('import "../../contracts/src/index.js";', "core")).toEqual([]);
  expect(forbiddenImports('import "./watch/index.js";')).toEqual([]);
  expect(forbiddenImports('import "node:fs";', "core")).toEqual([]);
  expect(forbiddenDependencies("core", { dependencies: { "node:fs": "*" } })).toEqual([]);
});

it.each([
  'import { GraphqlBudget } from "../../../core/dist/forge.js";',
  'export * from "../../../core/dist/index.js";',
  'import "../../../core/dist/index.js";',
  'const core = import("../../../core/dist/index.js");',
  'const core = require("../../../core/dist/index.js");',
  'type Budget = import("../../../core/dist/index.js").GraphqlBudget;',
])("rejects relative imports into another workspace's dist: %s", (source) => {
  const file = resolve(root, "packages/host/src/sweep/service.ts");
  expect(foreignDistImports(source, file)).toHaveLength(1);
});

it.each([
  ["packages/host/src/index.ts", "../../../apps/window/dist/index.js"],
  ["packages/host/src/retired.test.ts", "../../retired/dist/index.js"],
  ["apps/desktop/src/index.ts", "../../../packages/host/dist/main.js"],
  ["apps/window/src/retired.test.tsx", "../../retired/dist/index.js"],
])("rejects from %s the dist import %s", (file, specifier) => {
  expect(foreignDistImports(`export * from "${specifier}";`, resolve(root, file))).toEqual([
    specifier,
  ]);
});

it("allows package imports, another workspace's source and a workspace's own dist", () => {
  expect(
    foreignDistImports(
      `import { GraphqlBudget } from "@spi-code/core";
import { budget } from "../../../core/src/forge.js";
import { SweepService } from "../../dist/sweep/service.js";
// import "../../../core/dist/forge.js";
/* export * from "../../../core/dist/index.js"; */
const example = 'import "../../../core/dist/forge.js";';`,
      resolve(root, "packages/host/src/sweep/holder.mjs"),
    ),
  ).toEqual([]);
});

it("does not mistake comments or strings for imports", () => {
  expect(
    forbiddenImports(
      '// import "electron";\nconst example = \'import "node:fs";\';\nimport { z } from "zod";',
    ),
  ).toEqual([]);
});

it.each(["src/example.ts", "src/example.test.ts"])(
  "enforces desktop entry points in %s",
  (name) => {
    const file = resolve(root, graph.desktop.path, name);
    expect(forbiddenImports('import "@spi-code/host";', "desktop", file)).toEqual([]);
    expect(
      forbiddenImports('import "../../../packages/host/src/index.js";', "desktop", file),
    ).toEqual(["../../../packages/host/src/index.js"]);
    expect(forbiddenImports('import "../../../unknown/src/index.js";', "desktop", file)).toEqual([
      "../../../unknown/src/index.js",
    ]);
    expect(forbiddenImports('export * from "@spi-code/host/store";', "desktop", file)).toEqual([
      "@spi-code/host/store",
    ]);
  },
);

it("allows the named fixture tooling only in desktop tests", () => {
  const specifier = "../../../scripts/watch-generated.mjs";
  for (const test of [false, true]) {
    const file = resolve(root, graph.desktop.path, `src/example${test ? ".test" : ""}.ts`);
    expect(forbiddenImports(`import "${specifier}";`, "desktop", file)).toEqual(
      test ? [] : [specifier],
    );
  }
});
