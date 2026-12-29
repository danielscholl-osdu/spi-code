// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Exec, ExecOptions } from "@spi-code/core";
import { z } from "zod";

type RefReadOptions = Pick<ExecOptions, "cwd" | "signal">;

const repoSchema = z.object({
  default_branch: z
    .string()
    .min(1)
    .refine((name) => !/\s/u.test(name)),
});

export async function readSyncTemplateRef(
  exec: Pick<Exec, "runJSON">,
  repo: string,
  options: RefReadOptions,
): Promise<string | undefined> {
  try {
    const result = await exec.runJSON("gh", ["api", `repos/${repo}`], {
      ...options,
      timeoutMs: 15_000,
    });
    if (!result.ok) return undefined;
    const parsed = repoSchema.safeParse(result.data);
    return parsed.success ? parsed.data.default_branch : undefined;
  } catch {
    return undefined;
  }
}
