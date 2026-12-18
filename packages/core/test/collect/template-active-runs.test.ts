// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import { readTemplateActiveRuns } from "../../src/collect/template-active-runs.js";
import { RecordingExec } from "../../src/exec/index.js";

const repo = "Azure/osdu-spi-partition";
// Captured with gh api on 2026-12-18 from this workflow's runs endpoint, per_page=1.
const captured = {
  total_count: 317,
  workflow_runs: [
    {
      id: 50194053720,
      status: "completed",
      conclusion: "success",
      html_url: "https://github.com/Azure/osdu-spi-partition/actions/runs/50194053720",
      head_branch: "main",
      created_at: "2026-12-18T00:37:48Z",
      updated_at: "2026-12-18T00:38:50Z",
    },
  ],
} as const;
const queued = {
  ...captured.workflow_runs[0],
  status: "queued",
  conclusion: null,
  head_branch: null,
};
const response = (body: unknown) => ({ stdout: JSON.stringify(body), stderr: "", exit: 0 });
const empty = { ...captured, total_count: 0, workflow_runs: [] };

function fakeGh(reply: (status: string, page: number) => ReturnType<typeof response>) {
  const requests: string[] = [];
  const exec = new RecordingExec(
    async (cmd, args) => {
      expect(cmd).toBe("gh");
      expect(args[0]).toBe("api");
      expect(args[1]).toMatch(
        new RegExp(`^repos/${repo}/actions/workflows/sync-template.yml/runs\\?`),
      );
      const query = new URLSearchParams(args[1]?.split("?")[1]);
      const status = query.get("status") ?? "";
      const page = Number(query.get("page"));
      expect(query.get("per_page")).toBe("100");
      requests.push(`${status}:${page}`);
      return reply(status, page);
    },
    () => {},
  );
  return { exec, requests };
}

it("reads each active status and follows the queued list past the first page", async () => {
  const { exec, requests } = fakeGh((status, page) =>
    response(
      status === "queued"
        ? {
            total_count: 101,
            workflow_runs:
              page === 1
                ? Array.from({ length: 100 }, (_, index) => ({
                    ...queued,
                    id: queued.id + index + 1,
                  }))
                : [queued],
          }
        : empty,
    ),
  );
  const result = await readTemplateActiveRuns(exec, repo);
  expect(result.ok).toBe(true);
  expect(result.runs).toHaveLength(101);
  expect(result.runs.at(-1)).toEqual({ id: queued.id, status: "queued", url: queued.html_url });
  expect(requests.sort()).toEqual([
    "in_progress:1",
    "pending:1",
    "queued:1",
    "queued:2",
    "requested:1",
    "waiting:1",
  ]);
});

it.each([1000, 1001])(
  "reports a status search that reaches the GitHub cap as incomplete (%d)",
  async (total) => {
    const { exec, requests } = fakeGh((status, page) =>
      status === "queued"
        ? response({
            total_count: total,
            workflow_runs: Array.from({ length: 100 }, (_, index) => ({
              ...queued,
              id: queued.id + (page - 1) * 100 + index,
            })),
          })
        : response(empty),
    );
    const read = await readTemplateActiveRuns(exec, repo);
    expect(read).toMatchObject({ ok: false, unread: ["queued"] });
    expect(read.runs).toHaveLength(1000);
    expect(requests).not.toContain("queued:11");
  },
);

it.each(["http failure", "non-JSON", "null row", "short page", "total moved"])(
  "reports an incomplete status page as a failure (%s) and preserves visible runs",
  async (failure) => {
    const { exec } = fakeGh((status, page) => {
      if (status !== "queued") return response(empty);
      if (page === 1)
        return response({
          total_count: 101,
          workflow_runs: Array.from({ length: 100 }, (_, index) => ({
            ...queued,
            id: queued.id + index,
          })),
        });
      if (failure === "http failure") return { stdout: "", stderr: "HTTP 502", exit: 1 };
      if (failure === "non-JSON") return { stdout: "<html>", stderr: "", exit: 0 };
      return response({
        total_count: failure === "total moved" ? 100 : 101,
        workflow_runs: failure === "null row" ? [null] : [],
      });
    });
    await expect(readTemplateActiveRuns(exec, repo)).resolves.toMatchObject({
      ok: false,
      unread: ["queued"],
      runs: expect.arrayContaining([{ id: queued.id, status: "queued", url: queued.html_url }]),
    });
  },
);

it("does not report an empty complete read when the only response is unreadable", async () => {
  const { exec } = fakeGh((status) =>
    status === "pending" ? response({ workflow_runs: [] }) : response(empty),
  );
  await expect(readTemplateActiveRuns(exec, repo)).resolves.toEqual({
    ok: false,
    runs: [],
    unread: ["pending"],
  });
});
