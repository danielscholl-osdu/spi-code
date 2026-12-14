// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

// Run on macOS after pnpm build: node scripts/copilot-research-probe.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { CopilotClient } from "@microsoft/copilot-sdk";
import { probeReport } from "../packages/host/dist/copilot/probe-report.js";
import { buildClientOptions } from "../packages/host/dist/copilot/runtime.js";
import { openSandboxedThread } from "../packages/host/dist/copilot/thread-session.js";

if (process.platform !== "darwin") throw new Error("This probe requires macOS Seatbelt.");

class ProbeClient extends CopilotClient {
  /** @param {Parameters<CopilotClient["createSession"]>[0]} options */
  async createSession(options) {
    this.opened = await super.createSession(options);
    return this.opened;
  }
}

const root = await mkdtemp(join(homedir(), ".spicode-research-probe-"));
try {
  const base = await realpath(root);
  const appDataDir = join(base, "app");
  const canaryRoot = join(appDataDir, "sandbox-checks");
  const sessionState = join(appDataDir, "copilot", "session-state");
  const clonePath = join(base, "clone");
  const worktreePath = join(base, "linked");
  const tempPath = join(base, "thread-temp");
  const runtimeTemp = join(base, "runtime-temp");
  await mkdir(canaryRoot, { recursive: true });
  for (const path of [clonePath, tempPath, runtimeTemp]) await mkdir(path);
  /** @param {string[]} args */
  const git = (...args) =>
    execFileSync("/usr/bin/git", args, {
      cwd: clonePath,
      env: { HOME: base, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" },
    });
  git("init", "-q", "--template=");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture",
    "commit",
    "--allow-empty",
    "-qm",
    "fixture",
  );
  git("worktree", "add", "-qb", "fixture", worktreePath);

  const client = new ProbeClient(
    buildClientOptions({ appDataDir, capturedPath: "/usr/bin:/bin" }, undefined, runtimeTemp),
  );
  try {
    await client.start();
    let requests = 0;
    const thread = await openSandboxedThread(
      client,
      "",
      { clonePath, worktreePath, tempPath },
      { canaryRoot, tempPath: runtimeTemp, sessionState },
      {
        onPermissionRequest: () => {
          requests++;
          return { kind: "reject" };
        },
      },
      () => true,
      (operation) => operation(),
    );
    try {
      assert.deepEqual(thread.sandbox, { kind: "confined", backend: "seatbelt" });
      const session = client.opened;
      assert.ok(session, "The SDK created the fixture session.");
      /** @param {string} name @param {Record<string, string>} args */
      const execute = async (name, args) => {
        const result = await session.rpc.tools.execute({
          name,
          arguments: args,
          toolCallId: randomUUID(),
        });
        assert.ok(result && typeof result === "object" && "resultType" in result, name);
        return result.resultType;
      };
      const sessionDir = join(sessionState, thread.sessionId);
      const research = join(sessionDir, "research");
      const existing = join(research, "read.txt");
      const created = join(research, "create.txt");
      const marker = "scratch research marker\n";
      await mkdir(research, { recursive: true });
      await writeFile(existing, marker);

      assert.equal(await execute("view", { path: existing }), "failure", "Research view");
      assert.equal(
        await execute("create", { path: created, file_text: "fixture" }),
        "failure",
        "Research create",
      );
      await assert.rejects(readFile(created), { code: "ENOENT" });
      assert.equal(await readFile(existing, "utf8"), marker);
      assert.equal(
        await execute("view", { path: join(sessionDir, "events.jsonl") }),
        "success",
        "Transcript view",
      );
      const file = join(sessionDir, "files", "fixture.txt");
      assert.equal(
        await execute("create", { path: file, file_text: "fixture" }),
        "success",
        "Session file create",
      );
      assert.equal(await readFile(file, "utf8"), "fixture");
      assert.equal(requests, 0, "The thread permission handler received no requests.");
      console.log(
        JSON.stringify({
          ...probeReport({ copilot: true, mxc: true }),
          sandbox: thread.sandbox,
          researchView: "blocked",
          researchCreate: "blocked",
          transcriptView: "passed",
          sessionFileCreate: "passed",
          permissionRequests: requests,
        }),
      );
    } finally {
      await thread.release();
    }
  } finally {
    await client.forceStop();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
