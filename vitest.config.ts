// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { deal, longestFirst } from "./scripts/test-shards.mjs";

const shifted = process.env.SPI_TEST_CLOCK_SHIFT === "1";
const setupFiles = shifted
  ? [fileURLToPath(new URL("./scripts/shift-test-clock.ts", import.meta.url))]
  : [];

// What the first as-is shard spends on lint, the type check and the notices, in test seconds.
const STATIC_CHECKS = 50;

/** Starts the longest test files first, and splits --shard by recorded time rather than by path. */
class RecordedSequencer extends BaseSequencer {
  private file = (spec: TestSpecification) =>
    relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/");

  override async shard(specs: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const shards = deal(specs, count, this.file, { firstHas: shifted ? 0 : STATIC_CHECKS });
    return shards[index - 1] ?? [];
  }

  override async sort(specs: TestSpecification[]) {
    return longestFirst(specs, this.file);
  }
}

// These read only the tooling, so CI leaves them out of a push that changes none of it.
const toolingTests = process.env.SPI_TOOLING_UNCHANGED
  ? [
      "scripts/check-quick.test.ts",
      "scripts/land.test.ts",
      "scripts/land-{ci,keeps,review,together}.test.ts",
      "scripts/release-*.test.ts",
    ]
  : [];

const projectSetup: Record<string, string[]> = {
  "apps/window": ["./apps/window/src/test-utils/web-storage.ts"],
  "packages/host": ["./packages/host/test/without-fsync.ts"],
};

// Time budgets sized for scripts/check on a machine busy with parallel worktree builds;
// the boundary scans parse every source and the exec tests spawn real process trees.
const timeouts = { testTimeout: 30_000, hookTimeout: 30_000 };

export default defineConfig({
  test: {
    ...timeouts,
    sequence: { sequencer: RecordedSequencer },
    projects: [
      {
        test: {
          ...timeouts,
          setupFiles,
          name: "scripts",
          include: ["scripts/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...toolingTests],
          environment: "node",
        },
      },
      ...[
        "apps/desktop",
        "apps/window",
        "packages/contracts",
        "packages/core",
        "packages/host",
        "packages/threads",
        "packages/tools",
      ].map((directory) => ({
        test: {
          ...timeouts,
          setupFiles: [
            ...setupFiles,
            ...(projectSetup[directory] ?? []).map((path) =>
              fileURLToPath(new URL(path, import.meta.url)),
            ),
          ],
          name: directory,
          include: [
            `${directory}/src/**/*.test.{ts,tsx}`,
            ...(directory === "packages/core" ? [`${directory}/test/**/*.test.ts`] : []),
          ],
          environment: directory === "apps/window" ? "happy-dom" : "node",
        },
      })),
    ],
  },
});
