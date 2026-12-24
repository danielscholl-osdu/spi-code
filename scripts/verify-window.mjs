// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/** @typedef {Awaited<ReturnType<typeof openWindow>>} VerifyWindow what a `--script` receives */

const root = fileURLToPath(new URL("..", import.meta.url));
const watch = join(root, "fixtures/watch");
const built = join(root, "apps/window/build/index.html");
const GENERATED = ["busy", "calm", "bad"];
const MIN_WIDTH = 740;
const RUN_MS = 60_000;
/** The places the window opens, as `parseRoute` in apps/window/src/app/navigation.tsx reads them. */
const PLACE =
  /^(today(\/(yours|forks)(\/(upstream|sync|integration|template|main|release|dependabot|other))?|\/template|\/stack(\/(7-days|\d{4}-\d\d-\d\d))?|\/releases(\/[\w-]+)?|\/security)?|upstream(\/(open|queued|synced))?|evidence(\?.*)?|service\/[a-z0-9-]+(\/[a-z-]+)?)$/;
const USAGE = `Usage: node scripts/verify-window.mjs [options] [place ...]

Runs the built window hidden over a recorded sweep, with no host, and saves a PNG per place.
A place is a location hash: today, today/forks, upstream, service/legal.

  --fixture <name>   ${GENERATED.join(", ")}, 1106, live (this Mac app's last sweep) or a path; default busy
  --width <px>       default 1440, at least ${MIN_WIDTH}
  --height <px>      default 800
  --dark             dark appearance
  --script <file>    a module whose default export receives the window's helpers
  --out <directory>  default build/verify`;

/**
 * Run in the page: logs an error, which fails the run, for each place that scrolls sideways on any
 * frame. A place scrolls in the centre pane, not the document.
 */
const WATCH_SIDEWAYS = `{
  const seen = new Set();
  const read = () => {
    const over = Math.max(...[document.scrollingElement, ...document.querySelectorAll(".centre-body > *")]
      .map((element) => element ? element.scrollWidth - element.clientWidth : 0));
    if (over > 1 && !seen.has(location.hash)) {
      seen.add(location.hash);
      console.error((location.hash || "#today") + " scrolls " + over + " px sideways at " + innerWidth + " px wide");
    }
    requestAnimationFrame(read);
  };
  requestAnimationFrame(read);
}`;
const inElectron = process.versions.electron !== undefined;
const { values, positionals } = parseArgs({
  // Electron's own argv also holds the data folder and this file.
  args: process.argv.slice(inElectron ? 3 : 2),
  allowPositionals: true,
  options: {
    fixture: { type: "string", default: "busy" },
    width: { type: "string", default: "1440" },
    height: { type: "string", default: "800" },
    dark: { type: "boolean", default: false },
    script: { type: "string" },
    out: { type: "string", default: join(root, "build/verify") },
    help: { type: "boolean", default: false },
  },
});

if (values.help) {
  console.log(USAGE);
} else if (!values.script && positionals.length === 0) {
  console.error(USAGE);
  process.exitCode = 1;
} else if (inElectron) {
  // Outlives a launcher that was itself killed.
  setTimeout(() => {
    console.error(`Stopped: a run has ${RUN_MS / 1000} seconds.`);
    quit(1);
  }, RUN_MS);
  // Not awaited: Electron holds `ready` until this module has finished loading.
  verify().then(
    (code) => quit(code),
    (error) => {
      console.error(error);
      return quit(1);
    },
  );
} else {
  pixels(values.width, MIN_WIDTH);
  pixels(values.height, 1);
  assertFreshBuild();
  if (GENERATED.includes(values.fixture)) {
    const { verifyGenerated } = await import("./watch-generated.mjs");
    verifyGenerated();
  }
  const { default: electron } = await import("electron");
  const data = mkdtempSync(join(tmpdir(), "spi-code-verify-"));
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
  try {
    const { status, signal, error } = spawnSync(
      String(electron),
      [`--user-data-dir=${data}`, fileURLToPath(import.meta.url), ...process.argv.slice(2)],
      {
        env: { ...env, ELECTRON_DISABLE_SECURITY_WARNINGS: "true" },
        stdio: "inherit",
        timeout: RUN_MS + 10_000,
        killSignal: "SIGKILL",
      },
    );
    if (status !== 0)
      console.error(`The run failed: ${error?.message ?? signal ?? `exit ${status}`}`);
    process.exitCode = status ?? 1;
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** @param {number} code */
async function quit(code) {
  const { app } = await import("electron");
  app.exit(code);
}

/** Refuses to draw a window built before its source last changed. */
function assertFreshBuild() {
  const at = statSync(built, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  for (const source of ["apps/window/src", "packages/contracts/src"])
    for (const entry of readdirSync(join(root, source), { recursive: true, encoding: "utf8" }))
      assert(
        /\.test[.-]/.test(entry) || statSync(join(root, source, entry)).mtimeMs <= at,
        `${source}/${entry} is newer than the built window. Run: pnpm build && pnpm --filter @spi-code/window build`,
      );
}

/** @param {string} value @param {number} least */
function pixels(value, least) {
  assert(
    /^\d+$/.test(value) && Number(value) >= least,
    `Not a size of at least ${least}: ${value}`,
  );
  return Number(value);
}

async function verify() {
  const window = await openWindow();
  if (values.script) {
    const { default: steps } = await import(pathToFileURL(resolve(values.script)).href);
    await steps(window);
    await window.size(Number(values.width), Number(values.height));
  }
  for (const place of positionals) {
    await window.open(place);
    const name = [place.replaceAll(/[^\w-]+/g, "-"), values.fixture.replaceAll(/[^\w-]+/g, "-")];
    await window.shot([...name, values.width, ...(values.dark ? ["dark"] : [])].join("-"));
  }
  const problems = [...new Set(window.problems)];
  console.log(problems.length ? `Problems:\n${problems.join("\n")}` : "No console errors.");
  return problems.length ? 1 : 0;
}

/** @param {string} name */
function fixturePath(name) {
  if (GENERATED.includes(name)) return join(watch, `generated/snapshot-${name}.json`);
  return name === "1106" ? join(watch, "snapshot-1106.json") : resolve(name);
}

/** @returns {Promise<unknown>} */
async function readSnapshot() {
  if (values.fixture !== "live")
    return JSON.parse(readFileSync(fixturePath(values.fixture), "utf8"));
  assert(process.platform === "darwin", "--fixture live reads the Mac app's data.");
  const [{ DatabaseSync }, { createSnapshotStore }] = await Promise.all([
    import("node:sqlite"),
    import("@spi-code/host"),
  ]);
  const path = join(homedir(), "Library/Application Support/spi-code/runs.sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const saved = createSnapshotStore(db).snapshotsSince(0).at(-1);
    assert(saved, "The app on this Mac has no saved sweep.");
    return Object.assign({ cursor: saved.cursor }, saved.envelope);
  } finally {
    db.close();
  }
}

async function openWindow() {
  const [
    { app, BrowserWindow, ipcMain },
    { parseMessage, PROTOCOL_VERSION, ViewSnapshotSchema },
    { windowTitleBarOptions },
  ] = await Promise.all([
    import("electron"),
    import("@spi-code/contracts"),
    import("../apps/desktop/dist/window-chrome.js"),
  ]);
  let wide = pixels(values.width, MIN_WIDTH);
  const snapshot = ViewSnapshotSchema.parse(await readSnapshot());
  /** @type {{ id: string }[]} */
  const inspected = JSON.parse(readFileSync(join(watch, "inspect-1106.json"), "utf8"));
  app.dock?.hide();
  await app.whenReady();
  const window = new BrowserWindow({
    width: wide,
    height: pixels(values.height, 1),
    useContentSize: true,
    show: false,
    ...windowTitleBarOptions(values.dark, process.platform),
    webPreferences: {
      preload: join(root, "apps/desktop/src/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: ["--spi-smoke"],
      // Gives an element the `computedName` a screen reader hears.
      enableBlinkFeatures: "ComputedAccessibilityInfo",
    },
  });
  const { webContents } = window;

  /** @type {string[]} */
  const problems = [];
  webContents.on("console-message", ({ level, message }) => {
    if (level === "error" || level === "warning") problems.push(`${level}: ${message}`);
  });
  webContents.on("render-process-gone", (_event, { reason }) => {
    console.error(`The renderer is gone: ${reason}`);
    quit(1);
  });

  /** Sends the window what the host would. @param {string} type @param {unknown} payload @param {string} [replyTo] the request it answers */
  function send(type, payload, replyTo) {
    const parsed = parseMessage({
      version: PROTOCOL_VERSION,
      id: replyTo ?? "verify",
      kind: replyTo ? "response" : "event",
      type,
      payload,
    });
    assert(parsed.ok, `Not a valid ${type} message`);
    webContents.send("smoke:fixture", parsed.message);
  }

  /** What the window asked the host for, oldest first. @type {{ id: string, type: string, payload: unknown }[]} */
  const requests = [];
  ipcMain.on("smoke:request", (_event, input) => {
    const parsed = parseMessage(input);
    if (!parsed.ok) {
      problems.push("The window sent the host an invalid message");
      return;
    }
    const { message } = parsed;
    requests.push(message);
    if (message.type !== "inspect.request") return;
    const { id } = message.payload;
    const answer = inspected.find((item) => item.id === id);
    if (answer) return send("inspect.result", answer, message.id);
    console.log(`Not recorded: the detail of ${id}. The window is told it was not found.`);
    const missing = { code: "not_found", message: "Nothing in the latest sweep has this id" };
    send("error", missing, message.id);
  });
  ipcMain.handle("window:appearance", () => true);
  /** Links opened and text copied; nothing leaves the window. @type {string[]} */
  const outgoing = [];
  for (const channel of ["external:open", "clipboard:write"])
    ipcMain.handle(channel, (_event, value) => {
      outgoing.push(`${channel} ${value}`);
      return true;
    });

  // The debugger answers only once a page exists.
  await window.loadURL("about:blank");
  webContents.debugger.attach("1.3");
  /** @param {string} method @param {object} [params] */
  const command = (method, params) => webContents.debugger.sendCommand(method, params);
  webContents.debugger.on("message", (_event, method, { sessionId }) => {
    if (method === "Page.screencastFrame")
      command("Page.screencastFrameAck", { sessionId }).catch(() => {});
  });
  await command("Page.enable");
  // A hidden window draws at full rate only while something watches it.
  await command("Page.startScreencast", { format: "png", maxWidth: 64, maxHeight: 64 });
  const live = values.fixture === "live";
  const now = live ? Date.now() : Date.parse(snapshot.sweptAt) + 60 * 60 * 1000;
  if (!live) await command("Emulation.setTimezoneOverride", { timezoneId: "America/Chicago" });
  await command("Page.addScriptToEvaluateOnNewDocument", {
    source: `${live ? "" : `Date.now = () => ${now};`}
      localStorage.setItem("spi-code.appearance", "${values.dark ? "dark" : "light"}");
      ${WATCH_SIDEWAYS}`,
  });

  /** @param {number} ms */
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  /** @param {string} code an expression, run in the page */
  const evaluate = (code) => webContents.executeJavaScript(code);
  /** @param {string} condition an expression, waited on until it is true */
  async function until(condition, ms = 5000) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(25))
      if (await evaluate(`!!(${condition})`)) return;
    throw new Error(`Still not true after ${ms} ms: ${condition}`);
  }
  async function reload() {
    await window.loadFile(built);
    await until(`document.querySelector(".shell [data-sidebar-row=settings]")`);
    send("view.snapshot", snapshot);
    send("sweep.status", {
      remaining: 4865,
      floor: 100,
      resetAt: new Date(now + 32 * 60 * 1000).toISOString(),
      deferredAreas: [],
      nextSweepAt: null,
      schedule: {
        sweepMs: 300_000,
        gitlabMs: 1_800_000,
        securityMs: 1_800_000,
        releasesMs: 3_600_000,
      },
      lastSweep: null,
    });
    send("setup.state", {
      checkedAt: new Date(now).toISOString(),
      watchReady: true,
      disabledReason: null,
      tools: ["copilot", "git", "gh", "glab"].map((tool) => ({
        tool,
        state: "ready",
        action: null,
        ...(tool === "copilot" ? { reason: "octocat · Business seat" } : { version: "2.0.0" }),
      })),
    });
    // The top row names the sweep it draws.
    await until(`document.querySelector('time[datetime="${snapshot.sweptAt}"]')`);
    await sleep(100);
  }
  /** The page and tab on screen. */
  const showing = () =>
    evaluate(`["[data-place]", "[role=tab][aria-selected=true]"]
      .map((selector) => document.querySelector(selector)?.innerText.split("\\n")[0])
      .filter(Boolean).join(" > ")`);
  /** @param {string} place */
  async function open(place) {
    await evaluate(`location.hash = ${JSON.stringify(`#${place}`)}`);
    await sleep(250);
    const [head, part, tab] = place.split("/");
    const wanted = { today: part ?? "yours", service: tab ?? "overview" }[head ?? ""];
    const drawn = await evaluate(`document.querySelector(
      ${head === "service"} ? ".service-tabs [aria-selected=true]" : ".centre-body .today"
    )?.dataset.tab`);
    if (!PLACE.test(place) || (wanted && drawn !== wanted))
      problems.push(`${place} is not a place: the window shows ${await showing()}`);
  }
  /** Gives the page two frames, so the sideways watch has read what is drawn. */
  const look = () =>
    evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))");
  /**
   * Looks at the page a step leaves and the one it reaches. Every helper a script gets that touches
   * the page goes through this.
   * @template {unknown[]} A @template R @param {(...args: A) => Promise<R>} step
   */
  const looking =
    (step) =>
    /** @param {A} args */
    async (...args) => {
      await look();
      const result = await step(...args);
      await look();
      return result;
    };
  /**
   * Finds the first control on screen with this name (its accessible name, text, placeholder or
   * title), else the first whose name starts with it, else the first match of it as a selector, and
   * moves the pointer there.
   * @param {string} name
   */
  async function hover(name) {
    const at = await evaluate(`(() => {
      const wanted = ${JSON.stringify(name)};
      const shown = (element) => element.checkVisibility({ visibilityProperty: true }) &&
        element.getBoundingClientRect().width > 0;
      const names = (element) => [element.computedName, element.innerText, element.placeholder, element.title]
        .map((name) => (name ?? "").replace(/\\s+/g, " ").trim());
      const controls = [...document.querySelectorAll(
        "a, button, input, select, summary, textarea, [role=button], [role=menuitem], [role=option], [role=tab]",
      )].filter(shown);
      const exact = controls.filter((element) => names(element).includes(wanted));
      const named = exact.length ? exact
        : controls.filter((element) => names(element).some((name) => name.startsWith(wanted)));
      let found = named[0];
      try {
        found ??= [...document.querySelectorAll(wanted)].find(shown);
      } catch {}
      if (!found) return null;
      found.scrollIntoView({ block: "nearest" });
      window.verifyTarget = found;
      const { x, y, width, height } = found.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2, of: named.length };
    })()`);
    assert(at, `Nothing on screen is called or matches: ${name}`);
    const { x, y, of } = at;
    if (of > 1) console.log(`${of} controls are called ${name}; took the first`);
    await command("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await sleep(150);
    // Read after the pointer arrives, since some controls appear only under it.
    const over = await evaluate(`(() => {
      const found = window.verifyTarget;
      const top = document.elementFromPoint(${x}, ${y});
      if (!found.contains(top) && ![...(found.labels ?? [])].some((label) => label.contains(top)))
        return "covered by " + top?.outerHTML.slice(0, 120);
      return found.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ? "" : "not visible";
    })()`);
    assert(!over, `${name} is ${over}`);
    return { x, y };
  }
  /** Hovers, then presses; the pointer stays there. @param {string} name */
  async function click(name) {
    const at = await hover(name);
    for (const type of ["mousePressed", "mouseReleased"])
      await command("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
    await sleep(150);
  }
  /** Picks from a native select, whose menu a hidden window does not open. @param {string} name @param {string} option */
  async function choose(name, option) {
    await click(name);
    const chosen = await evaluate(`(() => {
      const select = window.verifyTarget;
      const option = [...(select.options ?? [])].find((option) => !option.matches(":disabled, :disabled *") && option.label === ${JSON.stringify(option)});
      if (!option || select.matches(":disabled")) return false;
      select.value = option.value;
      return select.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    assert(chosen, `${name} has no option to pick called ${option}`);
    await sleep(150);
  }
  /** @param {string} text typed where the focus is */
  async function type(text) {
    const editable = `document.activeElement?.matches("input, textarea, [contenteditable]")`;
    assert(await evaluate(editable), `Nothing with the focus takes text: ${text}`);
    await command("Input.insertText", { text });
  }
  /**
   * @param {string} name one character, or the name of a key
   * @param {("shift" | "control" | "alt" | "meta" | "mod")[]} [held] `mod` is Cmd on a Mac and Ctrl elsewhere
   */
  async function key(name, held = []) {
    const keyCode = name.replace(/^Arrow/, "");
    // Electron sends an empty key for a name it does not know.
    assert(
      /^(.|Tab|Enter|Escape|Space|Backspace|Delete|Up|Down|Left|Right|Home|End|PageUp|PageDown)$/.test(
        keyCode,
      ),
      `Not a key: ${name}`,
    );
    const modifiers = held.map((modifier) =>
      modifier === "mod" ? (process.platform === "darwin" ? "meta" : "control") : modifier,
    );
    webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    if (keyCode === "Enter") webContents.sendInputEvent({ type: "char", keyCode: "\r", modifiers });
    webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await sleep(150);
  }
  /** @param {number} width */
  async function size(width, height = 800) {
    wide = pixels(String(width), MIN_WIDTH);
    window.setContentSize(width, height);
    await sleep(200);
  }
  /** @param {string} [selector] @returns {Promise<string | undefined>} */
  const text = (selector = "body") =>
    evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText`);
  /** @param {string} name */
  async function shot(name) {
    const drawn = await evaluate("innerWidth");
    if (Math.abs(drawn - wide) > 1) problems.push(`${name}: drawn ${drawn} px wide, not ${wide}`);
    const { data } = await command("Page.captureScreenshot", { format: "png" });
    mkdirSync(values.out, { recursive: true });
    const path = join(resolve(values.out), `${name}.png`);
    writeFileSync(path, Buffer.from(data, "base64"));
    console.log(`${await showing()}: ${path}`);
  }

  await reload();
  return {
    choose: looking(choose),
    click: looking(click),
    evaluate: looking(evaluate),
    hover: looking(hover),
    key: looking(key),
    open: looking(open),
    outgoing,
    problems,
    reload: looking(reload),
    requests,
    send,
    shot: looking(shot),
    showing: looking(showing),
    size: looking(size),
    snapshot,
    text: looking(text),
    type: looking(type),
    until: looking(until),
  };
}
