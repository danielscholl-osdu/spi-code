// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { RequestOptions } from "node:http";
import { CancellationToken, HttpError, parseXml } from "builder-util-runtime";
import type { ClientRequest, IncomingMessage } from "electron";
import updaterPackage, { type AppUpdater, type UpdateDownloadedEvent } from "electron-updater";
import type { AppAdapter } from "electron-updater/out/AppAdapter.js";
import type { UpdateInfoAndProvider } from "electron-updater/out/AppUpdater.js";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import sax from "sax";
import semver from "semver";
import { type UpdateAttempt, type UpdateDriver, UpdateFailure } from "./controller.js";

const { MacUpdater, NsisUpdater } = updaterPackage;

function code(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

function errorDetail(error: unknown): string | undefined {
  if (error instanceof HttpError) return `HTTP ${error.statusCode}`;
  const errorCode = code(error);
  if (typeof errorCode === "string" && /^[A-Z][A-Z0-9_]+$/u.test(errorCode)) return errorCode;
  if (error instanceof Error) return /^net::(ERR_[A-Z0-9_]+)$/u.exec(error.message)?.[1];
  return undefined;
}

function stableVersion(tag: string): string | undefined {
  const version = tag.replace(/^v/u, "");
  return semver.valid(version) === version && !semver.prerelease(version) ? version : undefined;
}

function publicReleasePath(config: unknown): string {
  if (
    !config ||
    typeof config !== "object" ||
    !("provider" in config && config.provider === "github") ||
    !("owner" in config && typeof config.owner === "string" && /^[\w-]+$/u.test(config.owner)) ||
    !("repo" in config && typeof config.repo === "string" && /^[\w.-]+$/u.test(config.repo)) ||
    ("host" in config && config.host !== "github.com") ||
    ("protocol" in config && config.protocol !== "https") ||
    ("private" in config && config.private !== false) ||
    "token" in config ||
    "channel" in config ||
    "requestHeaders" in config
  ) {
    throw new UpdateFailure("invalid update configuration");
  }
  return `/${config.owner}/${config.repo}/releases`;
}

function verifyReleaseFeed(xml: string | null, releasePath: string): void {
  if (!xml?.trimEnd().endsWith("</feed>")) throw new UpdateFailure("no release read");
  // builder-util-runtime parses with write() alone, which can accept an unfinished document.
  const parser = sax.parser(true);
  parser.onerror = () => {
    throw new UpdateFailure("release feed could not be read");
  };
  parser.write(xml).close();
  const feed = parseXml(xml);
  if (feed.name !== "feed" || feed.attributes?.xmlns !== "http://www.w3.org/2005/Atom")
    throw new UpdateFailure("no release read");
  const entries = feed.getElements("entry");
  if (entries.length === 0) throw new UpdateFailure("no release read");
  const prefix = `https://github.com${releasePath}/tag/`;
  for (const entry of entries) {
    const href = entry.element("link").attribute("href");
    if (!href.startsWith(prefix) || href.length === prefix.length)
      throw new UpdateFailure("release feed could not be read");
  }
}

interface FeedAttempt extends UpdateAttempt {
  releasePath: string;
  completeFeed: boolean;
  latest404: boolean;
  requestFailure?: string;
  version?: string;
  tag?: string;
  downloading: boolean;
  downloaded?: UpdateDownloadedEvent;
}

class ReleaseExecutor extends ElectronHttpExecutor {
  attempt: FeedAttempt | undefined;

  override createRequest(
    options: RequestOptions,
    callback: (response: IncomingMessage) => void,
  ): ClientRequest {
    const attempt = this.attempt;
    if (!attempt || options.protocol !== "https:")
      throw new UpdateFailure("invalid update request");
    attempt.signal.throwIfAborted();
    if (attempt.downloading) attempt.transfer();
    const request = super.createRequest(
      { ...options, redirect: "manual" },
      (response: IncomingMessage) => {
        if (
          options.hostname === "github.com" &&
          options.port === undefined &&
          options.path === `${attempt.releasePath}/latest` &&
          response.statusCode === 404
        ) {
          attempt.latest404 = true;
        }
        if (response.statusCode >= 400) attempt.requestFailure = `HTTP ${response.statusCode}`;
        callback(response);
        if (attempt.downloading && response.statusCode >= 200 && response.statusCode < 300)
          response.on("data", (chunk) => {
            if (chunk.length > 0) attempt.transfer(true);
          });
      },
    );
    request.on("error", (error) => {
      const detail = errorDetail(error);
      if (detail) attempt.requestFailure ??= detail;
    });
    return request;
  }

  protected override addRedirectHandlers(
    request: ClientRequest,
    options: RequestOptions,
    reject: (error: Error) => void,
    count: number,
    handler: (options: RequestOptions) => void,
  ) {
    super.addRedirectHandlers(request, options, reject, count, (redirect) => {
      try {
        if (redirect.protocol !== "https:") throw new UpdateFailure("invalid update redirect");
        const attempt = this.attempt;
        attempt?.signal.throwIfAborted();
        if (
          redirect.hostname !== "github.com" &&
          (options.path === `${attempt?.releasePath}.atom` ||
            options.path === `${attempt?.releasePath}/latest`)
        )
          throw new UpdateFailure("invalid release feed redirect");
        handler(redirect);
      } catch (error) {
        reject(error instanceof Error ? error : new UpdateFailure("invalid update redirect"));
      }
    });
  }

  override async request(
    options: RequestOptions,
    parent?: CancellationToken,
  ): Promise<string | null> {
    const attempt = this.attempt;
    if (!attempt) throw new UpdateFailure("invalid update request");
    attempt.signal.throwIfAborted();
    const token = new CancellationToken(parent);
    const cancel = () => token.cancel();
    attempt.signal.addEventListener("abort", cancel, { once: true });
    try {
      const body = await super.request(options, token);
      if (options.hostname === "github.com" && options.path === `${attempt.releasePath}.atom`) {
        verifyReleaseFeed(body, attempt.releasePath);
        attempt.completeFeed = true;
      }
      if (options.hostname === "github.com" && options.path === `${attempt.releasePath}/latest`) {
        const release: unknown = JSON.parse(body ?? "");
        if (
          !release ||
          typeof release !== "object" ||
          !("tag_name" in release && typeof release.tag_name === "string") ||
          ("prerelease" in release && release.prerelease !== false) ||
          ("draft" in release && release.draft !== false)
        ) {
          throw new UpdateFailure("invalid latest release");
        }
        const version = stableVersion(release.tag_name);
        if (!version) throw new UpdateFailure("invalid latest release");
        attempt.version = version;
        attempt.tag = release.tag_name;
        attempt.latest(version);
      }
      return body;
    } finally {
      attempt.signal.removeEventListener("abort", cancel);
      token.dispose();
    }
  }
}

function feedFailure(error: unknown, requestFailure: string | undefined): UpdateFailure {
  if (error instanceof UpdateFailure) return error;
  const detail = requestFailure ?? errorDetail(error);
  switch (code(error)) {
    case "ERR_XML_MISSED_ELEMENT":
      return new UpdateFailure("no release read", true, detail);
    case "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND":
    case "ERR_UPDATER_INVALID_UPDATE_INFO":
      return new UpdateFailure("update metadata could not be read", true, detail);
    default:
      return new UpdateFailure(
        error instanceof HttpError
          ? `release feed returned HTTP ${error.statusCode}`
          : "release feed could not be read",
        true,
        error instanceof HttpError ? undefined : detail,
      );
  }
}

export function createGitHubUpdater(
  platform: "darwin" | "win32",
  appAdapter?: AppAdapter,
): { driver: UpdateDriver; updater: AppUpdater } {
  const updater =
    platform === "darwin"
      ? new MacUpdater(undefined, appAdapter)
      : new NsisUpdater(undefined, appAdapter);
  const transport = new ReleaseExecutor((info, callback) => updater.emit("login", info, callback));

  // These 6.8.12 internals connect the real provider, HTTP executor and cache.
  const internals = updater as unknown as {
    httpExecutor: ReleaseExecutor;
    configOnDisk: { value: Promise<unknown> };
    stagingUserIdPromise: { value: Promise<string> };
    downloadedUpdateHelper: { downloadedFileInfo: { sha512: string } | null } | null;
    getUpdateInfoAndProvider(): Promise<UpdateInfoAndProvider>;
    updateDownloaded?: (zip: unknown, event: UpdateDownloadedEvent) => Promise<string[]>;
  };
  internals.httpExecutor = transport;
  if (platform === "darwin") {
    // Keep MacUpdater's verified disk cache, but leave Squirrel untouched until shutdown.
    internals.updateDownloaded = async (_zip, event) => {
      updater.emit("update-downloaded", event);
      return [event.downloadedFile];
    };
  }
  // One shared bucket accepts full rollouts without reading or creating .updaterId.
  internals.stagingUserIdPromise = {
    value: Promise.resolve("ffffffff-ffff-4fff-bfff-fffffffffffe"),
  };
  const readUpdate = internals.getUpdateInfoAndProvider.bind(updater);
  internals.getUpdateInfoAndProvider = async () => {
    const attempt = transport.attempt;
    if (!attempt) throw new UpdateFailure("no update check in progress");
    const result = await readUpdate();
    attempt.signal.throwIfAborted();
    const { info, provider } = result;
    if (
      !attempt.version ||
      info.version !== attempt.version ||
      !("tag" in info && info.tag === attempt.tag) ||
      "packages" in info
    ) {
      throw new UpdateFailure("invalid update metadata");
    }
    const files = provider.resolveFiles(info);
    const prefix = `${attempt.releasePath}/download/${attempt.tag}/`;
    const extension = platform === "darwin" ? ".zip" : ".exe";
    if (
      !files.some((file) => file.url.pathname.endsWith(extension)) ||
      files.some(
        ({ url, info }) =>
          url.origin !== "https://github.com" ||
          !url.pathname.startsWith(prefix) ||
          !/^[A-Za-z0-9+/]{85}[AQgw]==$/u.test(info.sha512),
      )
    ) {
      throw new UpdateFailure("invalid update metadata");
    }
    // Force the disk cache path to verify SHA-512, even for a repeated check in this process.
    internals.downloadedUpdateHelper = null;
    return result;
  };

  updater.autoDownload = true;
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  updater.autoInstallOnAppQuit = false;
  updater.disableWebInstaller = true;
  updater.disableDifferentialDownload = true;
  updater.requestHeaders = null;
  updater.logger = null;
  updater.on("login", (_info, callback) => callback("", ""));
  updater.on("update-available", ({ version }) => {
    const attempt = transport.attempt;
    if (!attempt) return;
    attempt.downloading = true;
    attempt.available(version);
  });
  updater.on("download-progress", ({ percent }) => transport.attempt?.progress(percent));
  updater.on("update-downloaded", (event) => {
    const attempt = transport.attempt;
    if (attempt) attempt.downloaded = event;
  });

  const driver: UpdateDriver = {
    async check(callbacks) {
      const attempt: FeedAttempt = {
        ...callbacks,
        releasePath: "",
        completeFeed: false,
        latest404: false,
        downloading: false,
      };
      transport.attempt = attempt;
      try {
        let result: Awaited<ReturnType<typeof updater.checkForUpdates>>;
        try {
          attempt.releasePath = publicReleasePath(await internals.configOnDisk.value);
          attempt.signal.throwIfAborted();
          result = await updater.checkForUpdates();
        } catch (error) {
          if (
            code(error) === "ERR_UPDATER_INVALID_RELEASE_FEED" &&
            attempt.completeFeed &&
            attempt.latest404
          ) {
            return { kind: "current" };
          }
          throw feedFailure(error, attempt.requestFailure);
        }
        if (!result) throw new UpdateFailure("release feed could not be read");
        const version = result.updateInfo.version;
        if (!result.isUpdateAvailable) {
          if (semver.gt(version, updater.currentVersion.version))
            throw new UpdateFailure("update withheld", false);
          return { kind: "current" };
        }
        const cancel = () => result.cancellationToken?.cancel();
        attempt.signal.addEventListener("abort", cancel, { once: true });
        if (attempt.signal.aborted) cancel();
        let sha512: string;
        try {
          await result.downloadPromise;
          if (attempt.downloaded?.version !== version) throw new Error("missing download receipt");
          const checksum = internals.downloadedUpdateHelper?.downloadedFileInfo?.sha512;
          if (!checksum) throw new Error("missing download checksum");
          sha512 = checksum;
        } catch (error) {
          throw new UpdateFailure(
            code(error) === "ERR_CHECKSUM_MISMATCH"
              ? "download checksum mismatch"
              : "download failed",
            true,
            attempt.requestFailure ?? errorDetail(error),
          );
        } finally {
          attempt.signal.removeEventListener("abort", cancel);
        }
        return { kind: "downloaded", version, sha512, path: attempt.downloaded.downloadedFile };
      } finally {
        transport.attempt = undefined;
      }
    },
  };
  return { driver, updater };
}
