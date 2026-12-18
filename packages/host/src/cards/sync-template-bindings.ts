// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { classifyPr, type Exec, MARKER_PATH, TEMPLATE_REPO } from "@spi-code/core";
import { z } from "zod";

export const commitSha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const mainSchema = z.object({ sha: commitSha });
const variablePage = z.object({
  total_count: z.int().nonnegative(),
  variables: z.array(z.object({ name: z.string(), value: z.string() })),
});
const compareSchema = z.object({ status: z.enum(["ahead", "behind", "identical", "diverged"]) });
const marker = z.object({ text: z.string() }).nullable();
const pull = z.object({
  number: z.int().positive(),
  headRefName: z.string(),
  headRef: z
    .object({
      target: z.object({ file: z.object({ object: marker }).nullable() }).nullable(),
    })
    .nullable(),
  labels: z.object({
    totalCount: z.int().nonnegative(),
    nodes: z.array(z.object({ name: z.string() })),
  }),
});
const forkPage = z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  data: z.object({
    repository: z.object({
      marker,
      pullRequests: z.object({
        totalCount: z.int().nonnegative(),
        nodes: z.array(pull),
      }),
    }),
  }),
});

async function read<T>(exec: Exec, args: string[], schema: z.ZodType<T>): Promise<T | undefined> {
  const result = await exec
    .runJSON("gh", ["api", "--hostname", "github.com", ...args], {
      timeoutMs: 15_000,
    })
    .catch(() => undefined);
  if (!result?.ok) return;
  const parsed = schema.safeParse(result.data);
  if (parsed.success) return parsed.data;
}

export async function readTemplateMain(exec: Exec): Promise<string | undefined> {
  const result = await read(exec, [`repos/${TEMPLATE_REPO}/commits/main`], mainSchema);
  return result?.sha;
}

/** The list can prove SYNC_MODE is absent without confusing that with an unreadable variable. */
export async function readSyncMode(
  exec: Exec,
  repo: string,
): Promise<{ mode?: string } | undefined> {
  const collected = new Map<string, string>();
  let total: number | undefined;
  for (let page = 1; page <= 10; page++) {
    const input = await read(
      exec,
      [`repos/${repo}/actions/variables?per_page=100&page=${page}`],
      variablePage,
    );
    if (!input) return;
    total ??= input.total_count;
    const size = collected.size;
    for (const variable of input.variables) collected.set(variable.name, variable.value);
    if (
      input.total_count !== total ||
      input.variables.length !== Math.min(100, total - size) ||
      collected.size !== size + input.variables.length
    )
      return;
    if (collected.size === total) {
      const mode = collected.get("SYNC_MODE");
      return mode === undefined ? {} : { mode };
    }
  }
}

async function markerPosition(exec: Exec, value: string | undefined, main: string, target: string) {
  const parsed = commitSha.safeParse(value?.trim());
  if (!parsed.success) return;
  const sha = parsed.data;
  if (sha === main || sha === target) return "current";
  const relativeToTarget = await read(
    exec,
    [`repos/${TEMPLATE_REPO}/compare/${sha}...${target}`],
    compareSchema,
  );
  if (relativeToTarget?.status === "ahead") return "behind";
  if (relativeToTarget?.status !== "behind") return;
  const relativeToMain = await read(
    exec,
    [`repos/${TEMPLATE_REPO}/compare/${sha}...${main}`],
    compareSchema,
  );
  if (relativeToMain?.status === "ahead") return "current";
}

export async function currentnessFailure(
  exec: Exec,
  repo: string,
  main: string,
  target: string,
): Promise<string | undefined> {
  const [owner, name] = repo.split("/");
  const query = `query {
    repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
      marker: object(expression: "main:${MARKER_PATH}") { ... on Blob { text } }
      pullRequests(states: OPEN, first: 40) { totalCount nodes {
        number headRefName
        headRef { target { ... on Commit { file(path: "${MARKER_PATH}") { object { ... on Blob { text } } } } } }
        labels(first: 15) { totalCount nodes { name } }
      } }
    }
  }`;
  const result = await read(exec, ["graphql", "-f", `query=${query}`], forkPage);
  if (!result) return "fork main marker or open PRs not read";
  const { marker, pullRequests } = result.data.repository;
  const mainPosition = await markerPosition(exec, marker?.text, main, target);
  if (!mainPosition) return "fork main marker not read";
  if (mainPosition === "current") return `already current at ${marker?.text.trim()}`;
  if (
    pullRequests.nodes.length !== pullRequests.totalCount ||
    new Set(pullRequests.nodes.map(({ number }) => number)).size !== pullRequests.totalCount ||
    pullRequests.nodes.some(({ labels }) => labels.nodes.length !== labels.totalCount)
  )
    return "open PRs not read";
  for (const pr of pullRequests.nodes) {
    const labels = pr.labels.nodes.map(({ name }) => name);
    if (classifyPr({ head: pr.headRefName, labels }) !== "template") continue;
    const position = await markerPosition(
      exec,
      pr.headRef?.target?.file?.object?.text,
      main,
      target,
    );
    if (!position) return `template PR #${pr.number} marker not read`;
    if (position === "current") return `template PR #${pr.number} already carries the target`;
  }
}
