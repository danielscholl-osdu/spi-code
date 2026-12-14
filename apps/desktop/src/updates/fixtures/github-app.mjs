// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, autoUpdater, net, session } from "electron";
import updaterPackage from "electron-updater";
import {
  CHECK_INTERVAL_MS,
  CHECK_TIMEOUT_MS,
  createUpdateController,
  DOWNLOAD_TIMEOUT_MS,
  FIRST_CHECK_MS,
} from "../../../dist/updates/controller.js";
import { createGitHubUpdater } from "../../../dist/updates/github.js";
import { disabledReason } from "../../../dist/updates/state.js";

const [, , , suiteDirectory] = process.argv;
const { MacUpdater, NsisUpdater } = updaterPackage;
const platform = process.platform === "win32" ? "win32" : "darwin";
const extension = platform === "darwin" ? "zip" : "exe";
const latestYml = platform === "darwin" ? "latest-mac.yml" : "latest.yml";
const releasePath = "/danielscholl-osdu/spi-code/releases";
const origin = "https://github.com";
const cdn = "https://release-assets.githubusercontent.com";
const asset = (version = feed.version) => Buffer.from(`SPI Code ${version} update fixture`);
const digest = () => createHash("sha512").update(asset()).digest("base64");
const atomFixture = readFileSync(new URL("./releases.atom", import.meta.url), "utf8")
  .replaceAll("OWNER/REPO", "danielscholl-osdu/spi-code")
  .replaceAll("REPO", "spi-code");
const macMetadata = readFileSync(new URL("./latest-mac.yml", import.meta.url), "utf8");
const windowsMetadata = macMetadata
  .replace(/ {2}- url:.*\.dmg\n {4}sha512: SHA512\n {4}size: SIZE\n/u, "")
  .replaceAll(".zip", ".exe");

let directory;
let configPath;
let userDataPath;
const browserData = join(suiteDirectory, "browser");
mkdirSync(browserData);
app.setPath("userData", browserData);
app.commandLine.appendSwitch("disable-background-networking");

function prepareRow(row) {
  directory = join(suiteDirectory, row);
  configPath = join(directory, "app-update.yml");
  userDataPath = join(directory, "data");
  mkdirSync(userDataPath, { recursive: true });
  writeFileSync(
    configPath,
    [
      "provider: github",
      "owner: danielscholl-osdu",
      "repo: spi-code",
      "updaterCacheDirName: spi-code-test-updater",
      "",
    ].join("\n"),
  );
}

const requests = [];
const unexpected = [];
const stagingHeaders = [];
const machines = [];
const feed = {};
let downloadRelease;
let latestRelease;
let assetStream;
let nativeChecks = 0;
let installs = 0;
const quitHandlers = [];
if (platform === "darwin") {
  autoUpdater.checkForUpdates = () => {
    nativeChecks++;
    autoUpdater.emit("error", new Error("Squirrel.Mac must not fetch a staged zip"));
  };
  autoUpdater.quitAndInstall = () => {
    installs++;
    throw new Error("The app must not install an update");
  };
}

function resetFeed(overrides = {}) {
  for (const key of Object.keys(feed)) delete feed[key];
  Object.assign(feed, { version: "1.1.0", ...overrides });
  requests.length = 0;
  stagingHeaders.length = 0;
  latestRelease = undefined;
  downloadRelease = undefined;
  assetStream = undefined;
}
resetFeed();

const assetPath = () =>
  `${releasePath}/download/v${feed.version}/SPI-Code-${feed.version}-${process.arch}.${extension}`;
function manifest() {
  const fixture = platform === "darwin" ? macMetadata : windowsMetadata;
  return (
    fixture
      .replaceAll("VERSION", feed.version)
      .replaceAll("ARCH", process.arch)
      .replaceAll("SHA512", digest())
      .replaceAll("SIZE", String(asset().length)) + (feed.metadata ?? "")
  );
}

const manifestPath = () => `${releasePath}/download/v${feed.version}/${latestYml}`;
const tagPath = () => `${releasePath}/tag/v${feed.version}`;

const transport = async (request) => {
  const { origin: host, pathname } = new URL(request.url);
  console.error(`[updates] request ${host}${pathname}`);
  if ((host !== origin && host !== cdn) || request.headers.has("authorization")) {
    unexpected.push(request.url);
    return Response.error();
  }
  stagingHeaders.push(request.headers.get("x-user-staging-id"));
  requests.push(host === origin ? pathname : host + pathname);
  if (host === cdn && pathname === "/metadata") {
    if (feed.yaml === "missing") return new Response("missing", { status: 404 });
    return new Response(feed.yaml ?? manifest());
  }
  if (host === cdn && pathname === "/asset") {
    if (feed.hang === "download")
      await new Promise((resolve) => {
        downloadRelease = resolve;
      });
    if (feed.downloadStatus) return new Response("unavailable", { status: feed.downloadStatus });
    if (feed.stream) {
      return new Response(
        new ReadableStream({
          start(controller) {
            assetStream = controller;
          },
        }),
      );
    }
    const bytes = feed.corrupt ? Buffer.alloc(asset().length) : asset();
    return new Response(bytes, { headers: { "Content-Length": String(bytes.length) } });
  }
  if (host !== origin) {
    unexpected.push(request.url);
    return Response.error();
  }
  if (pathname === `${releasePath}.atom`) {
    if (feed.atomStatus) return new Response("unavailable", { status: feed.atomStatus });
    if (feed.atomBody !== undefined) return new Response(feed.atomBody);
    let body = atomFixture.replaceAll("VERSION", feed.atomVersion ?? feed.version);
    if (feed.empty) body = body.replace(/ {2}<entry>[\s\S]*?<\/entry>\n/u, "");
    return new Response(body, { headers: { "Content-Type": "application/atom+xml" } });
  }
  if (pathname === `${releasePath}/latest`) {
    assert.equal(request.headers.get("accept"), "application/json");
    if (feed.hang === "check")
      await new Promise((resolve) => {
        latestRelease = resolve;
      });
    if (feed.latest === "drop") return Response.error();
    if (feed.latest === "self") return Response.redirect(request.url);
    if (feed.latest === "redirect404") return Response.redirect(`${origin}/unrelated`);
    if (feed.latest === "http") return Response.redirect("http://github.com/unrelated");
    if (typeof feed.latest === "number")
      return new Response("unavailable", { status: feed.latest });
    return Response.redirect(origin + tagPath());
  }
  if (pathname === tagPath()) {
    if (feed.latest === "bad-json") return new Response("not JSON");
    return Response.json({ id: 1, tag_name: `v${feed.version}`, ...feed.latest });
  }
  if (pathname === "/unrelated" && feed.latest === "redirect404")
    return new Response("missing", { status: 404 });
  if (pathname === manifestPath()) return Response.redirect(`${cdn}/metadata`);
  if (pathname === assetPath())
    return Response.redirect(
      feed.cleartextAsset ? "http://release-assets.githubusercontent.com/asset" : `${cdn}/asset`,
    );
  unexpected.push(pathname);
  return Response.error();
};

function machine({
  version = "1.0.0",
  selectedPlatform = platform,
  directory: cacheDir = directory,
  policy,
  userData = userDataPath,
} = {}) {
  const sent = [];
  const warnings = [];
  const timers = new Set();
  const result = policy ? disabledReason(policy) : undefined;
  const player = result
    ? undefined
    : createGitHubUpdater(selectedPlatform, {
        version,
        name: "SPI Code updater fixture",
        isPackaged: true,
        appUpdateConfigPath: configPath,
        userDataPath: userData,
        baseCachePath: cacheDir,
        whenReady: () => app.whenReady(),
        onQuit: (handler) => quitHandlers.push(handler),
        relaunch: () => assert.fail("relaunch"),
        quit: () => assert.fail("quit"),
      });

  if (player) {
    player.updater.checkForUpdatesAndNotify = () => assert.fail("notification check");
    player.updater.quitAndInstall = () => {
      installs++;
      return false;
    };
    if (player.updater instanceof NsisUpdater)
      player.updater.doInstall = () => {
        installs++;
        return false;
      };
  }
  const updates = createUpdateController({
    initial: result ? { status: "disabled", reason: result } : { status: "idle" },
    ...(player ? { driver: player.driver } : {}),
    send: (state) => sent.push(state),
    warn: (message) => warnings.push(message),
    now: () => new Date("2026-12-07T15:19:02.000Z"),
    schedule(ms, callback) {
      const entry = { ms, callback };
      timers.add(entry);
      return () => timers.delete(entry);
    },
  });
  machines.push(updates);
  function tick(ms) {
    const scheduled = [...timers].find((entry) => entry.ms === ms);
    assert(scheduled, `No timer scheduled for ${ms}`);
    timers.delete(scheduled);
    scheduled.callback();
  }
  return { ...updates, player, sent, warnings, timers, tick };
}

const downloaded = (version = "1.1.0") => ({ status: "downloaded", updateVersion: version });
const current = { status: "up-to-date", checkedAt: "2026-12-07T15:19:02.000Z" };
const error = (reason) => ({ status: "error", reason });
const statuses = (update) =>
  update.sent
    .map(({ status }) => status)
    .filter((status, index, all) => index === 0 || status !== all[index - 1]);
const atomCount = () => requests.filter((path) => path.endsWith(".atom")).length;
async function until(read) {
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    if (read()) return;
    await delay(10);
  }
  assert.fail("the request or download progress did not arrive");
}
async function settles(promise, stage) {
  console.error(`[updates] waiting for ${stage}`);
  let timer;
  try {
    await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${stage} did not settle`)), 15_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function pendingFiles() {
  const pending = join(directory, "spi-code-test-updater", "pending");
  return existsSync(pending) ? readdirSync(pending) : [];
}

async function offer(update) {
  await update.check();
  assert.deepEqual(update.state(), downloaded());
}

const rows = {
  async 1() {
    resetFeed({ hang: "download" });
    const update = machine();
    const check = update.check();
    await until(() => downloadRelease);
    assert.equal(update.state().status, "downloading");
    update.ready();
    update.tick(FIRST_CHECK_MS);
    assert.equal(update.check(), check);
    assert.equal(update.check(), check);
    assert.equal(atomCount(), 1);
    downloadRelease();
    await check;
    assert.equal(atomCount(), 1);
    assert.deepEqual(statuses(update), ["checking", "available", "downloading", "downloaded"]);
    update.stop();
  },
  async 2() {
    const update = machine();
    await offer(update);
    update.sent.length = 0;
    resetFeed({ latest: 503 });
    await update.check();
    assert.deepEqual(update.state(), downloaded());
    assert.deepEqual(update.sent, []);
    assert.deepEqual(update.warnings, ["Updates: release feed could not be read (HTTP 503)"]);
  },
  async 3() {
    const update = machine();
    await offer(update);
    resetFeed({ version: "1.0.0" });
    await update.check();
    assert.deepEqual(update.state(), current);
    assert(!requests.includes(assetPath()));
  },
  async 4() {
    const update = machine();
    await offer(update);
    resetFeed();
    update.sent.length = 0;
    await offer(update);
    assert.deepEqual(update.sent, []);
    assert(!requests.includes(assetPath()));
  },
  async 5() {
    assert.equal(CHECK_TIMEOUT_MS, 60_000);
    assert.equal(DOWNLOAD_TIMEOUT_MS, 120_000);
    for (const hasOffer of [false, true]) {
      const update = machine();
      if (hasOffer) await offer(update);
      resetFeed({ hang: "check" });
      update.sent.length = 0;
      const stalled = update.check();
      await until(() => latestRelease);
      update.tick(CHECK_TIMEOUT_MS);
      assert.deepEqual(update.state(), hasOffer ? downloaded() : error("check did not answer"));
      if (hasOffer) assert.deepEqual(update.sent, []);
      await settles(stalled, "aborted feed request");
      resetFeed({ version: hasOffer ? "1.0.0" : "1.1.0" });
      const next = update.check();
      assert.notEqual(next, stalled);
      await settles(next, "feed retry after abort");
      assert.deepEqual(update.state(), hasOffer ? current : downloaded());
      assert.equal(atomCount(), 1);
    }
    for (const stream of [false, true]) {
      const version = stream ? "1.3.0" : "1.2.0";
      resetFeed(stream ? { version, stream } : { version, hang: "download" });
      const update = machine();
      const pending = update.check();
      await until(() => (stream ? assetStream : downloadRelease));
      if (stream) {
        const firstDeadline = [...update.timers].find(({ ms }) => ms === DOWNLOAD_TIMEOUT_MS);
        assert(firstDeadline);
        assetStream.enqueue(asset().subarray(0, 5));
        await until(() => !update.timers.has(firstDeadline));
      }
      update.tick(DOWNLOAD_TIMEOUT_MS);
      assert.deepEqual(update.state(), error("download did not progress"));
      await settles(pending, "aborted asset download");
      assert.deepEqual(pendingFiles(), []);
      resetFeed({ version });
      const next = update.check();
      assert.notEqual(next, pending);
      await settles(next, "asset download retry after abort");
      assert.deepEqual(update.state(), downloaded(version));
      assert.equal(atomCount(), 1);
      assert(requests.includes(`${cdn}/asset`));
    }
  },
  async 6() {
    for (const stage of ["check", "download"]) {
      resetFeed(stage === "check" ? { hang: "check" } : { stream: true });
      const update = machine();
      update.ready();
      const pending = update.check();
      await until(() => (stage === "check" ? latestRelease : assetStream));
      if (stage === "download") {
        const firstDeadline = [...update.timers].find(({ ms }) => ms === DOWNLOAD_TIMEOUT_MS);
        assert(firstDeadline);
        assetStream.enqueue(asset().subarray(0, 5));
        await until(() => !update.timers.has(firstDeadline));
      }
      const seen = update.sent.slice();
      update.stop();
      assert.equal(update.timers.size, 0);
      await settles(pending, `quit during ${stage}`);
      await update.check();
      assert.equal(atomCount(), 1);
      assert.deepEqual(update.sent, seen);
      assert.deepEqual(pendingFiles(), []);
    }
  },
  async 7() {
    await offer(machine());
    resetFeed();
    const second = machine();
    await offer(second);
    assert.deepEqual(statuses(second), ["checking", "available", "downloaded"]);
    assert(!requests.includes(assetPath()));
    const file = join(directory, "spi-code-test-updater", "pending", assetPath().split("/").at(-1));
    writeFileSync(file, Buffer.alloc(asset().length));
    second.sent.length = 0;
    await offer(second);
    assert.deepEqual(statuses(second), ["downloading", "downloaded"]);
    assert(requests.includes(assetPath()));
  },
  async 8() {
    for (const metadata of ["minimumSystemVersion: 999.0.0", "stagingPercentage: 0"]) {
      resetFeed({ metadata });
      const update = machine();
      await update.check();
      assert.deepEqual(update.state(), error("update withheld"));
      assert(!requests.includes(assetPath()));
    }
  },
  async withheldAfterDownload() {
    for (const version of ["1.1.0", "1.2.0"]) {
      resetFeed();
      const update = machine();
      await offer(update);
      resetFeed({ version, metadata: "stagingPercentage: 0" });
      await update.check();
      assert.deepEqual(update.state(), error("update withheld"));
      assert(!requests.includes(assetPath()));
      resetFeed({ latest: 503 });
      await update.check();
      assert.deepEqual(update.state(), error("release feed could not be read"));
    }
  },
  async 9() {
    for (const response of [{ empty: true }, { atomBody: "<html><title>Blocked</title></html>" }]) {
      resetFeed(response);
      const update = machine();
      await update.check();
      assert.deepEqual(update.state(), error("no release read"));
    }
  },
  async foreignAtom() {
    for (const [version, latest] of [
      ["1.1.0", undefined],
      ["9.0.0-rc.1", 404],
    ]) {
      resetFeed({
        atomBody: atomFixture
          .replaceAll("VERSION", version)
          .replaceAll("danielscholl-osdu/spi-code", "someone-else/other"),
        latest,
      });
      const update = machine();
      await update.check();
      assert.deepEqual(update.state(), error("release feed could not be read"));
      assert.deepEqual(requests, [`${releasePath}.atom`]);
    }
  },
  async 10() {
    for (const latest of [404, 503, 429, "drop", "bad-json", "redirect404", "http"]) {
      resetFeed({ atomVersion: "9.0.0-rc.1", latest });
      const update = machine();
      await update.check();
      assert.equal(update.state().status, latest === 404 ? "up-to-date" : "error", String(latest));
      assert.equal(requests[1], `${releasePath}/latest`);
    }
    resetFeed({ atomVersion: "9.0.0", latest: 404 });
    const numericPrerelease = machine();
    await numericPrerelease.check();
    assert.deepEqual(numericPrerelease.state(), current);
    for (const response of [
      { atomBody: atomFixture.replaceAll("VERSION", "9.0.0-rc.1").slice(0, -8), latest: 404 },
      {
        atomBody: atomFixture.replaceAll("VERSION", "9.0.0-rc.1").replace("</entry>", "</broken>"),
        latest: 404,
      },
      {
        atomBody: atomFixture
          .replaceAll("VERSION", "9.0.0-rc.1")
          .replace("</feed>", "<!-- </feed>"),
        latest: 404,
      },
    ]) {
      resetFeed(response);
      const update = machine();
      await update.check();
      assert.equal(update.state().status, "error");
    }
  },
  async 11() {
    const update = machine();
    await offer(update);
    resetFeed({ version: "1.2.0", hang: "download", downloadStatus: 503 });
    const next = update.check();
    await until(() => downloadRelease);
    assert.deepEqual(update.state(), { status: "downloading", updateVersion: "1.2.0", percent: 0 });
    downloadRelease();
    await next;
    assert.deepEqual(update.state(), error("download failed"));
    assert.deepEqual(update.warnings, ["Updates: download failed (HTTP 503)"]);
    resetFeed({ version: "1.3.0" });
    await update.check();
    assert.deepEqual(update.state(), downloaded("1.3.0"));
  },
  async 12() {
    const update = machine();
    if (platform === "darwin") assert(update.player.updater instanceof MacUpdater);
    await offer(update);
    assert.equal(nativeChecks, 0);
    resetFeed({ version: "1.2.0", corrupt: true });
    await update.check();
    assert.deepEqual(update.state(), error("download checksum mismatch"));
    assert.equal(nativeChecks, 0);
  },
  async failedTransfers() {
    resetFeed({ stream: true });
    const truncated = machine();
    const pending = truncated.check();
    await until(() => assetStream);
    assetStream.enqueue(asset().subarray(0, 5));
    assetStream.close();
    await settles(pending, "truncated asset");
    assert.deepEqual(truncated.state(), error("download checksum mismatch"));
    assert.deepEqual(pendingFiles(), []);
    resetFeed({ cleartextAsset: true });
    const cleartext = machine();
    await settles(cleartext.check(), "cleartext asset redirect");
    assert.deepEqual(cleartext.state(), error("download failed"));
    assert(!requests.includes(`${cdn}/asset`));
    assert.deepEqual(pendingFiles(), []);
  },
  async squirrelHandoffIsDeferred() {
    if (platform !== "darwin") return;
    const setFeedURL = autoUpdater.setFeedURL;
    let errors = 0;
    autoUpdater.setFeedURL = () => {
      errors++;
      autoUpdater.emit("error", new Error("Could not get code signature for running application"));
    };
    try {
      const update = machine();
      await offer(update);
      assert.equal(errors, 0);
      resetFeed();
      await offer(update);
      assert.equal(atomCount(), 1);
      assert.equal(errors, 0);
      assert.equal(nativeChecks, 0);
    } finally {
      autoUpdater.setFeedURL = setFeedURL;
    }
  },
  async unlistedUpdateCannotInstall() {
    const update = machine();
    await offer(update);
    assert.equal(update.prepareInstall()?.version, "1.1.0");
    resetFeed({ version: "1.2.0", yaml: "missing" });
    await update.check();
    assert.equal(update.state().status, "error");
    assert.equal(update.prepareInstall(), undefined);
    assert.equal(nativeChecks, 0);
  },
  async 13() {
    const base = {
      smoke: true,
      proof: true,
      disable: "0",
      packaged: false,
      version: "0.0.0",
      hasConfig: () => false,
    };
    for (const [reason, next] of [
      ["smoke", { smoke: false }],
      ["proof", { proof: false }],
      ["switch", { disable: "" }],
      ["unpackaged", { packaged: true }],
      ["dev", { version: "1.0.0" }],
      ["missing-config", { hasConfig: () => true }],
    ]) {
      const update = machine({ policy: base });
      assert.deepEqual(update.state(), { status: "disabled", reason });
      update.ready();
      assert.equal(update.timers.size, 0);
      await update.check();
      assert.deepEqual(update.sent, []);
      assert.deepEqual(requests, []);
      Object.assign(base, next);
    }
    const enabled = machine({ policy: base });
    assert.equal(enabled.state().status, "idle");
    await offer(enabled);
  },
  async 14() {
    const update = machine({ version: "1.0.0-beta.1" });
    const { updater } = update.player;
    assert.equal(updater.channel, null);
    assert.equal(updater.autoDownload, true);
    assert.equal(updater.allowPrerelease, false);
    assert.equal(updater.allowDowngrade, false);
    assert.equal(updater.autoInstallOnAppQuit, false);
    await offer(update);
    for (const handler of quitHandlers) handler(0);
    assert.equal(quitHandlers.length, 0);
    assert.equal(installs, 0);
    assert.equal(nativeChecks, 0);
    resetFeed({ version: "2.0.0-rc.1", atomVersion: "2.0.0-rc.1", latest: { prerelease: true } });
    await update.check();
    assert.deepEqual(update.state(), downloaded());
    assert(!requests.includes(assetPath()));
    const stable = machine();
    resetFeed({ version: "0.9.0" });
    await stable.check();
    assert.deepEqual(stable.state(), current);
  },
  async 15() {
    const update = machine();
    assert.equal(update.player.updater.netSession, session.fromPartition("electron-updater"));
    await offer(update);
    assert.deepEqual(requests, [
      `${releasePath}.atom`,
      `${releasePath}/latest`,
      tagPath(),
      manifestPath(),
      `${cdn}/metadata`,
      assetPath(),
      `${cdn}/asset`,
    ]);
    assert.deepEqual(statuses(update), ["checking", "available", "downloading", "downloaded"]);
  },
  async stagingPrivacy() {
    await offer(machine());
    assert.deepEqual(readdirSync(userDataPath), []);
    const headers = [...stagingHeaders];
    assert(new Set(headers.filter((value) => value !== null)).size <= 1);
    assert.equal(stagingHeaders.length, 7);
    const otherDirectory = join(directory, "other");
    const otherUserData = join(otherDirectory, "data");
    mkdirSync(otherUserData, { recursive: true });
    resetFeed();
    await offer(machine({ directory: otherDirectory, userData: otherUserData }));
    assert.deepEqual(readdirSync(otherUserData), []);
    assert.deepEqual(stagingHeaders, headers);
    for (const root of [directory, otherDirectory]) {
      assert(
        !readdirSync(root, { recursive: true }).some(
          (path) => path.endsWith(".updaterId") && !path.includes("spi-code-test-updater"),
        ),
      );
    }
  },
  async overlap() {
    resetFeed({ hang: "check", version: "1.0.0" });
    const update = machine();
    update.ready();
    update.tick(FIRST_CHECK_MS);
    await until(() => latestRelease);
    const active = update.check();
    assert.equal(update.check(), active);
    assert.equal(update.state().status, "checking");
    assert.equal(atomCount(), 1);
    latestRelease();
    await active;
    assert.deepEqual(update.state(), current);
    resetFeed({ latest: 500 });
    update.tick(CHECK_INTERVAL_MS);
    await update.check();
    assert.equal(update.state().status, "error");
    assert.equal(atomCount(), 1);
    resetFeed({ version: "1.0.0" });
    update.tick(CHECK_INTERVAL_MS);
    await update.check();
    assert.deepEqual(update.state(), current);
    update.stop();
  },
  async metadata() {
    const mismatched = manifest().replace("version: 1.1.0", "version: 1.2.0");
    for (const yaml of [
      "missing",
      "[[",
      "version: 1.1.0",
      manifest().replaceAll(digest(), "bad"),
      mismatched,
    ]) {
      resetFeed({ yaml });
      const update = machine();
      await update.check();
      assert.equal(update.state().status, "error");
      if (yaml === mismatched) assert.deepEqual(update.state(), error("invalid update metadata"));
      assert(!requests.includes(assetPath()));
    }
  },
  async networkDiagnostics() {
    const request = net.request;
    try {
      for (const failure of ["ERR_NAME_NOT_RESOLVED", "ERR_CERT_AUTHORITY_INVALID"]) {
        net.request = (options) => {
          if (options.path !== `${releasePath}/latest`) return request(options);
          const failing = new EventEmitter();
          failing.end = () =>
            queueMicrotask(() => failing.emit("error", new Error(`net::${failure}`)));
          failing.abort = () => {};
          return failing;
        };
        resetFeed();
        const update = machine();
        await update.check();
        assert.deepEqual(update.state(), error("release feed could not be read"));
        assert.deepEqual(update.warnings, [`Updates: release feed could not be read (${failure})`]);
      }
    } finally {
      net.request = request;
    }
  },
  async releaseFeedHttpError() {
    resetFeed({ atomStatus: 503 });
    const update = machine();
    await update.check();
    assert.deepEqual(update.state(), error("release feed returned HTTP 503"));
  },
  async latestRedirectLoop() {
    resetFeed({ atomVersion: "9.0.0-rc.1", latest: "self" });
    const update = machine();
    await update.check();
    assert.equal(update.state().status, "error");
  },
  async proxy407(partition) {
    let connects = 0;
    const proxy = createServer((_request, response) => response.writeHead(407).end());
    proxy.on("connect", (_request, socket) => {
      connects++;
      socket.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fixture"\r\nContent-Length: 0\r\n\r\n',
      );
    });
    await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      await partition.setProxy({
        mode: "fixed_servers",
        proxyRules: `http://127.0.0.1:${proxy.address().port}`,
      });
      partition.protocol.unhandle("https");
      const update = machine();
      let logins = 0;
      update.player.updater.prependListener("login", () => logins++);
      let credentials;
      update.player.updater.emit("login", { isProxy: true }, (...parts) => {
        credentials = parts;
      });
      assert.deepEqual(credentials, ["", ""]);
      console.error("[updates] connecting to the local 407 proxy");
      await settles(update.check(), "proxy login rejection");
      assert.deepEqual(update.state(), error("release feed could not be read"));
      assert(connects > 0);
      assert(logins > 0);
    } finally {
      proxy.close();
    }
  },
};

async function run() {
  await app.whenReady();
  const partition = session.fromPartition("electron-updater", { cache: false });
  partition.protocol.handle("https", transport);
  partition.protocol.handle("http", (request) => {
    unexpected.push(request.url);
    return Response.error();
  });
  for (const [row, probe] of Object.entries(rows)) {
    console.error(`[updates] starting row ${row}`);
    prepareRow(row);
    resetFeed();
    unexpected.length = 0;
    quitHandlers.length = 0;
    nativeChecks = 0;
    installs = 0;
    const nativeEvents = new Map(
      autoUpdater.eventNames().map((event) => [event, autoUpdater.listeners(event)]),
    );
    try {
      await probe(partition);
      assert.deepEqual(unexpected, []);
    } finally {
      for (const update of machines.splice(0)) update.stop();
      for (const event of autoUpdater.eventNames()) {
        const existing = nativeEvents.get(event) ?? [];
        for (const listener of autoUpdater.listeners(event)) {
          if (!existing.includes(listener)) autoUpdater.removeListener(event, listener);
        }
      }
    }
    console.error(`[updates] passed row ${row}`);
  }
}

void run().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  },
);
