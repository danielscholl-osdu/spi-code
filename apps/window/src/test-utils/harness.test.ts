// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import * as ts from "typescript/unstable/ast";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import { API } from "typescript/unstable/sync";
import { afterAll, beforeAll, expect, it } from "vitest";
import { readFixture } from "../../../../scripts/watch-generated.mjs";
import { directoryPaths } from "./directory-paths.test.js";
import { fixtureLoader } from "./harness.js";

const loadFixture = fixtureLoader(readFixture);

const virtualRoot = `${process.cwd().replaceAll("\\", "/")}/build/window-spi-guard`;
const configPath = `${virtualRoot}/tsconfig.json`;
const sourcePath = `${virtualRoot}/scan.test.tsx`;
const fs = createVirtualFileSystem({
  [configPath]: JSON.stringify({
    compilerOptions: { noLib: true, noResolve: true, types: [], jsx: "preserve" },
    files: ["scan.test.tsx"],
  }),
  [sourcePath]: "",
});
let api: API;
beforeAll(() => {
  api = new API({ fs });
  api.updateSnapshot({ openProjects: [configPath] }).dispose();
});
afterAll(() => api.close());

function mayAssignSpi(source: string): boolean {
  const window = source.indexOf("window");
  const spi = source.indexOf("spi", window);
  return window >= 0 && spi >= 0 && source.indexOf("=", spi) >= 0;
}

function assignments(source: string): boolean {
  if (!mayAssignSpi(source)) return false;
  fs.writeFile?.(sourcePath, source);
  const snapshot = api.updateSnapshot({ fileChanges: { changed: [sourcePath] } });
  api.clearSourceFileCache();
  let found = false;
  function visit(node: ts.Node) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = node.left;
      if (
        ((ts.isPropertyAccessExpression(left) && left.name.text === "spi") ||
          (ts.isElementAccessExpression(left) &&
            ts.isStringLiteral(left.argumentExpression) &&
            left.argumentExpression.text === "spi")) &&
        ts.isIdentifier(left.expression) &&
        left.expression.text === "window"
      )
        found = true;
    }
    node.forEachChild(visit);
  }
  try {
    const file = snapshot.getProject(configPath)?.program.getSourceFile(sourcePath);
    if (!file) throw new Error("Missing SPI scan source file");
    visit(file);
    return found;
  } finally {
    snapshot.dispose();
  }
}

it("keeps hand-written SPI assignments only in the harness", () => {
  const files = directoryPaths("apps/window/src")
    .filter((file) => /\.tsx?$/.test(file))
    .filter((file) => assignments(readFileSync(`apps/window/src/${file}`, "utf8")));
  expect(files).toEqual(["test-utils/harness.ts"]);
});

it.each([
  [["window.spi", "= {}"].join(" "), true],
  ['window["spi"] = other', true],
  ["window /* comment */ . spi = other", true],
  ["window.spi = previous", true],
  ["window.spi.openExternal = fn", false],
  [['const text = "window.spi', '= {}"'].join(" "), false],
])("recognizes SPI assignments in %s", (source, found) => {
  expect(assignments(source)).toBe(found);
});

it("names the generator when a generated snapshot cannot be read", () => {
  const missing = () => {
    throw new Error("ENOENT");
  };
  expect(() => loadFixture("snapshot-calm.json", missing)).toThrow(
    "pnpm build && node scripts/watch-generated.mjs",
  );
});
