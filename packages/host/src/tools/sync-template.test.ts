// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Exec } from "@spi-code/core";
import { expect, it } from "vitest";
import { HostExec } from "../exec/host-exec.js";
import { readSyncTemplateRef } from "./sync-template.js";

const repo = "Azure/osdu-spi-partition";

it("reads the fork's default branch without the shell's credentials, or says it was not read", async () => {
  const directory = await mkdtemp(join(tmpdir(), "spi-ref-"));
  try {
    const script = join(directory, "fake-gh.cjs");
    await writeFile(
      script,
      `
      const [path, reply] = process.argv.slice(2);
      if (Object.keys(process.env).some(key => /^(GH_TOKEN|GITHUB_TOKEN|GH_HOST)$/i.test(key)) ||
          path !== ${JSON.stringify(`repos/${repo}`)}) process.exit(14);
      if (reply === "fail") process.exit(1);
      process.stdout.write(reply);
    `,
    );
    const host = new HostExec({
      appData: directory,
      capturedPath: process.env.PATH ?? "",
      installer: { binDir: async () => undefined },
      env: {
        ...process.env,
        GH_TOKEN: "fixture-only-token",
        GITHUB_TOKEN: "fixture-second-token",
        GH_HOST: "fixture-host",
      },
    });
    const read = (reply: string) => {
      const exec: Pick<Exec, "runJSON"> = {
        runJSON: <T>(cmd: string, args: string[], options?: Parameters<Exec["runJSON"]>[2]) => {
          expect([cmd, ...args]).toEqual(["gh", "api", `repos/${repo}`]);
          return host.runJSON<T>(process.execPath, [script, args[1] ?? "", reply], options);
        },
      };
      return readSyncTemplateRef(exec, repo, {});
    };
    for (const reply of ["fail", "", "{", '{"default_branch":null}', '{"default_branch":" "}'])
      expect(await read(reply), reply).toBeUndefined();
    expect(await read('{"default_branch":"main"}')).toBe("main");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
