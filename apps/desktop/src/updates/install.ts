// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { createServer } from "node:http";
import { type DownloadedUpdate, requireUpdateFile, UpdateFailure } from "./controller.js";

const MAC_STAGE_MS = 180_000;
const MAC_RELAUNCH_MS = 15_000;

type MacReady = (
  event: Electron.Event,
  notes: string,
  name: string,
  date: Date,
  url: string,
) => void;
type MacEvents = {
  "update-downloaded": MacReady;
  "update-not-available": () => void;
  error: (error: Error) => void;
};
interface NativeUpdater
  extends Pick<Electron.AutoUpdater, "checkForUpdates" | "setFeedURL" | "quitAndInstall"> {
  on<Event extends keyof MacEvents>(event: Event, listener: MacEvents[Event]): unknown;
  off<Event extends keyof MacEvents>(event: Event, listener: MacEvents[Event]): unknown;
}
interface NativeQuit {
  once(event: "will-quit", listener: () => void): unknown;
  off(event: "will-quit", listener: () => void): unknown;
}

async function verifyUpdate({ path, sha512 }: DownloadedUpdate) {
  requireUpdateFile(path);
  const releaseHash = createHash("sha512");
  const nativeHash = createHash("sha256");
  let size = 0;
  try {
    for await (const chunk of createReadStream(path)) {
      releaseHash.update(chunk);
      nativeHash.update(chunk);
      size += chunk.length;
    }
  } catch {
    throw new UpdateFailure("downloaded update file could not be read");
  }
  if (releaseHash.digest("base64") !== sha512)
    throw new UpdateFailure("download checksum mismatch");
  return { size, sha256: nativeHash.digest("hex") };
}

function macFailure(action: string, error: unknown) {
  const message = error instanceof Error ? error.message : "";
  const reason = /read.only|read only|volume.*writ/u.test(message.toLowerCase())
    ? "app is on a read-only volume"
    : /signature|designated requirement|code sign/iu.test(message)
      ? "code signature check failed"
      : undefined;
  const domain = error instanceof Error && "domain" in error ? error.domain : undefined;
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const details =
    typeof domain === "string" && /^[A-Za-z0-9.]{1,64}$/u.test(domain) && Number.isSafeInteger(code)
      ? `${domain} ${code}`
      : undefined;
  return new UpdateFailure([action, reason ?? details].filter(Boolean).join(". "));
}

async function stageMacUpdate(
  native: NativeUpdater,
  update: DownloadedUpdate,
  { size, sha256 }: { size: number; sha256: string },
  timeout: number,
): Promise<void> {
  const feed = `/${randomUUID()}`;
  const asset = `/${randomUUID()}.zip`;
  const deadline = performance.now() + timeout;
  const timeoutError = new UpdateFailure("macOS update staging timed out");
  const loopbackError = new UpdateFailure("macOS update loopback failed");
  let cleanup = () => {};
  try {
    await new Promise<void>((resolve, reject) => {
      let url: string | undefined;
      const server = createServer((request, response) => {
        if (request.method !== "GET" || !url) {
          response.writeHead(404).end();
        } else if (request.url === feed) {
          response.writeHead(200, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          response.end(JSON.stringify({ url, name: update.version, size, sha256 }));
        } else if (request.url === asset) {
          response.writeHead(200, { "Content-Type": "application/zip", "Content-Length": size });
          const stream = createReadStream(update.path);
          stream.on("error", () => reject(loopbackError));
          response.once("close", () => stream.destroy());
          stream.pipe(response);
        } else {
          response.writeHead(404).end();
        }
      });
      let failed = false;
      const nativeError = (error: Error) => {
        failed = true;
        reject(macFailure("macOS update staging failed", error));
      };
      const notAvailable = () => reject(new UpdateFailure("macOS update could not be staged"));
      const ready: MacReady = (
        _event: Electron.Event,
        _notes: string,
        name: string,
        _date: Date,
        value: string,
      ) => {
        if (!url || name !== update.version || value !== url) return;
        if (performance.now() >= deadline) reject(timeoutError);
        else resolve();
      };
      const timer = setTimeout(() => reject(timeoutError), timeout);
      cleanup = () => {
        clearTimeout(timer);
        native.off("error", nativeError);
        native.off("update-downloaded", ready);
        native.off("update-not-available", notAvailable);
        server.close();
        server.closeAllConnections();
      };
      native.on("error", nativeError);
      native.on("update-downloaded", ready);
      native.on("update-not-available", notAvailable);
      server.on("error", () => reject(loopbackError));
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") return reject(loopbackError);
        if (performance.now() >= deadline) return reject(timeoutError);
        const origin = `http://127.0.0.1:${address.port}`;
        url = origin + asset;
        try {
          native.setFeedURL({ url: origin + feed, headers: { "Cache-Control": "no-cache" } });
          if (!failed) native.checkForUpdates();
        } catch (error) {
          nativeError(error instanceof Error ? error : new Error());
        }
      });
    });
  } finally {
    cleanup();
  }
  if (performance.now() >= deadline) throw timeoutError;
}

function relaunchMac(native: NativeUpdater, app: NativeQuit, allowNativeQuit: () => void) {
  return new Promise<boolean>((resolve, reject) => {
    const clean = () => {
      clearTimeout(timer);
      native.off("error", failed);
      app.off("will-quit", quitting);
    };
    const failed = (error: Error) => {
      clean();
      reject(macFailure("macOS update could not relaunch", error));
    };
    const quitting = () => {
      clean();
      resolve(true);
    };
    const timer = setTimeout(() => {
      clean();
      reject(new UpdateFailure("macOS update relaunch timed out"));
    }, MAC_RELAUNCH_MS);
    native.on("error", failed);
    app.once("will-quit", quitting);
    try {
      allowNativeQuit();
      native.quitAndInstall();
    } catch (error) {
      failed(error instanceof Error ? error : new Error());
    }
  });
}

export async function installMacUpdate(
  update: DownloadedUpdate,
  restart: boolean,
  allowNativeQuit: () => void,
  native: NativeUpdater,
  app: NativeQuit,
  stageMs = MAC_STAGE_MS,
): Promise<boolean> {
  const verified = await verifyUpdate(update);
  await stageMacUpdate(native, update, verified, stageMs);
  return restart ? relaunchMac(native, app, allowNativeQuit) : false;
}

export async function installWindowsUpdate(
  update: DownloadedUpdate,
  restart: boolean,
  launch = spawn,
): Promise<false> {
  await verifyUpdate(update);
  try {
    // The packaged installer is per-user. Wait for spawn before allowing desktop main to exit.
    const child = launch(update.path, ["--updated", "/S", ...(restart ? ["--force-run"] : [])], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    await once(child, "spawn");
    child.unref();
    return false;
  } catch {
    throw new UpdateFailure("Windows update installer could not start");
  }
}
