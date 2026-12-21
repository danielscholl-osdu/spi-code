// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createLifecycle } from "../lifecycle.js";
import { createUpdateController, type UpdateAttempt, type UpdateResult } from "./controller.js";
import { createRestartHandler } from "./restart.js";

const version = "1.2.0";
const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

function fixture(count?: number) {
  const dir = mkdtempSync(join(tmpdir(), "spi-restart-"));
  directories.push(dir);
  const mainFrame = {} as Electron.WebFrameMain;
  const contents = { mainFrame } as Electron.WebContents;
  const event = { sender: contents, senderFrame: mainFrame };
  const path = join(dir, "spi-update");
  writeFileSync(path, "installer");
  const update = { kind: "downloaded", version, path, sha512: "fixture" } as const;
  const check = vi.fn<(attempt: UpdateAttempt) => Promise<UpdateResult>>(async () => update);
  const warn = vi.fn();
  const controller = createUpdateController({
    initial: { status: "idle" },
    driver: { check },
    send: vi.fn(),
    warn,
  });
  const countTurns = vi.fn(async () => count);
  const restart = vi.fn<() => boolean | Promise<boolean>>(() => true);
  const isQuitting = vi.fn(() => false);
  const handle = createRestartHandler({
    contents,
    prepare: controller.prepareInstall,
    countTurns,
    isQuitting,
    restart,
    warn,
  });
  return {
    path,
    update,
    controller,
    event,
    contents,
    check,
    countTurns,
    restart,
    isQuitting,
    warn,
    handle,
    ask: (...args: unknown[]) => handle(event, ...args),
  };
}

const ask = { confirmed: false };
const confirm = { confirmed: true, version };
const refused = { status: "refused" };
const restarting = { status: "restarting" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

it.each([0, 2, undefined])(
  "authorizes an unconfirmed restart with an active-turn count of %s",
  async (count) => {
    const app = fixture(count);
    await app.controller.check();
    expect(app.restart).not.toHaveBeenCalled();
    expect(app.countTurns).not.toHaveBeenCalled();
    const result = await app.ask(ask);
    expect(app.countTurns).toHaveBeenCalledOnce();
    if (count === 0) {
      expect(result).toEqual(restarting);
      expect(app.restart).toHaveBeenCalledOnce();
    } else {
      expect(result).toEqual({ status: "needs-confirmation", count: count ?? null, version });
      expect(app.restart).not.toHaveBeenCalled();
    }
  },
);

it("binds confirmations to the downloaded version and joins a restart already under way", async () => {
  const app = fixture(4);
  await app.controller.check();
  await expect(app.ask(ask)).resolves.toMatchObject({
    status: "needs-confirmation",
    count: 4,
    version,
  });

  await expect(app.ask({ ...confirm, version: "1.1.0" })).resolves.toEqual(refused);
  expect(app.controller.state()).toEqual({ status: "downloaded", updateVersion: version });
  const results = await Promise.all([app.ask(confirm), app.ask(confirm), app.ask(ask)]);
  expect(results).toEqual([restarting, restarting, restarting]);
  expect(app.restart).toHaveBeenCalledExactlyOnceWith({
    version,
    path: app.path,
    sha512: "fixture",
  });
  expect(app.countTurns).toHaveBeenCalledOnce();
});

it("releases the restart reservation when rollout quit is cancelled", async () => {
  const app = fixture(0);
  await app.controller.check();
  const dialog = deferred<boolean>();
  const confirmQuit = vi.fn().mockReturnValueOnce(dialog.promise).mockResolvedValueOnce(true);
  const stopHost = vi.fn(async () => {});
  const install = vi.fn(async (_restart: boolean) => false);
  const lifecycle = createLifecycle(
    Object.assign(new EventEmitter(), { requestSingleInstanceLock: () => true, quit: vi.fn() }),
    { confirmQuit, stopHost, dispose: vi.fn(), onError: vi.fn() },
  );
  if (!lifecycle) throw new Error("Missing lifecycle.");
  app.restart.mockImplementation(() => lifecycle.restart(install));
  const first = app.ask(confirm);
  const joined = app.ask(confirm);
  dialog.resolve(false);
  await expect(first).resolves.toEqual(refused);
  await expect(joined).resolves.toEqual(refused);
  expect(app.restart).toHaveBeenCalledOnce();
  expect(confirmQuit).toHaveBeenCalledOnce();
  expect(stopHost).not.toHaveBeenCalled();
  await expect(app.ask(confirm)).resolves.toEqual(restarting);
  expect(app.restart).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(install).toHaveBeenCalledWith(true, expect.any(Function)));
});

it("refuses restart from another sender, a subframe, or an invalid body and logs no content", async () => {
  const app = fixture(0);
  await app.controller.check();
  for (const [event, args] of [
    [{ ...app.event, sender: {} as Electron.WebContents }, [ask]],
    [{ ...app.event, senderFrame: {} as Electron.WebFrameMain }, [confirm]],
    [{ ...app.event, senderFrame: null }, [confirm]],
    [app.event, []],
    [app.event, [null]],
    [app.event, [ask, "extra argument"]],
    [app.event, [{ ...ask, count: 0 }]],
    [app.event, [{ ...confirm, secret: "extra field" }]],
    [app.event, [{ confirmed: "true", version }]],
    [app.event, [{ confirmed: true }]],
    [app.event, [{ confirmed: true, version: "v1.2.0" }]],
  ] as const)
    await expect(app.handle(event, ...args)).resolves.toEqual(refused);
  expect(app.warn.mock.calls).toEqual(
    Array.from({ length: 11 }, () => ["Updates: refused invalid restart request"]),
  );
  expect(app.countTurns).not.toHaveBeenCalled();
  expect(app.restart).not.toHaveBeenCalled();
});

it("refuses before any download and once a normal quit has started", async () => {
  const app = fixture(0);
  await expect(app.ask(ask)).resolves.toEqual(refused);
  await expect(app.ask(confirm)).resolves.toEqual(refused);
  await app.controller.check();
  app.isQuitting.mockReturnValue(true);
  await expect(app.ask(ask)).resolves.toEqual(refused);
  await expect(app.ask(confirm)).resolves.toEqual(refused);
  expect(app.countTurns).not.toHaveBeenCalled();
  expect(app.restart).not.toHaveBeenCalled();
});

it.each(["up-to-date", "different version", "removed file", "in-flight check"])(
  "rechecks the install receipt after the count when it sees %s",
  async (change) => {
    const app = fixture(0);
    await app.controller.check();
    const count = deferred<number>();
    app.countTurns.mockReturnValueOnce(count.promise);
    const restart = app.ask(ask);
    const check = deferred<UpdateResult>();
    let checking: Promise<void> | undefined;
    if (change === "removed file") {
      rmSync(app.path);
    } else if (change === "in-flight check") {
      app.check.mockReturnValueOnce(check.promise);
      checking = app.controller.check();
      expect(app.controller.state().status).toBe("downloaded");
      await expect(app.ask(confirm)).resolves.toEqual(refused);
    } else {
      app.check.mockResolvedValueOnce(
        change === "up-to-date" ? { kind: "current" } : { ...app.update, version: "1.3.0" },
      );
      await app.controller.check();
      await expect(app.ask(confirm)).resolves.toEqual(refused);
    }
    count.resolve(0);
    await expect(restart).resolves.toEqual(refused);
    expect(app.restart).not.toHaveBeenCalled();
    if (change === "removed file") {
      expect(app.controller.state()).toEqual({
        status: "error",
        reason: "downloaded update file is unavailable",
      });
      expect(app.controller.prepareInstall()).toBeUndefined();
    }
    check.resolve(app.update);
    await checking;
  },
);

it("refuses when the downloaded file is already gone, for either restart or quit", async () => {
  const app = fixture(0);
  await app.controller.check();
  rmSync(app.path);
  await expect(app.ask(confirm)).resolves.toEqual(refused);
  expect(app.controller.state()).toEqual({
    status: "error",
    reason: "downloaded update file is unavailable",
  });
  expect(app.controller.prepareInstall()).toBeUndefined();
  expect(app.countTurns).not.toHaveBeenCalled();
  expect(app.restart).not.toHaveBeenCalled();
});
