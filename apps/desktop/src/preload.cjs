// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

const { contextBridge, ipcRenderer } = require("electron");

let port;
let fixture = false;
const listeners = new Set();
const navigators = new Set();
const leavers = new Set();
const updateListeners = new Set();
let latestUpdate;
let pendingDestination;
// The closed set of places desktop main may send the window to; anything else is dropped here.
const DESTINATIONS = new Set(["evidence", "readiness", "about", "rollout"]);
function windowDestination(input) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const keys = Object.keys(input);
  if (
    keys.length === 2 &&
    keys.includes("to") &&
    keys.includes("item") &&
    input.to === "today" &&
    typeof input.item === "string" &&
    input.item.length <= 256 &&
    input.item.length > 0 &&
    input.item.trim() === input.item &&
    !["__proto__", "constructor", "prototype"].includes(input.item) &&
    !/(?:^|[:/\\])\.\.(?:[/\\]|$)/.test(input.item) &&
    !/%2e|\.\.(?:%2f|\/)|(?:%2f|\/)\.\./i.test(input.item) &&
    !/^(?:[./~\\]|[a-z]:\/|(?:https?|file|data|javascript|vbscript|mailto):)|\\|:\/\/|[\p{Cc}\u2028\u2029]/iu.test(
      input.item,
    ) &&
    (!input.item.includes("/") || /^[a-z][a-z0-9-]*:/i.test(input.item))
  )
    return { to: "today", item: input.item };
  if (
    keys.length === 2 &&
    keys.includes("to") &&
    keys.includes("id") &&
    input.to === "thread" &&
    typeof input.id === "string" &&
    input.id !== "new" &&
    /^[A-Za-z0-9-]{1,128}$/.test(input.id)
  )
    return { to: "thread", id: input.id };
  if (keys.length !== 1 || keys[0] !== "to") return undefined;
  if (typeof input.to !== "string" || !DESTINATIONS.has(input.to)) return undefined;
  return { to: input.to };
}
const UPDATE_FIELDS = {
  disabled: ["reason"],
  idle: [],
  checking: [],
  "up-to-date": ["checkedAt"],
  available: ["updateVersion"],
  downloading: ["updateVersion", "percent"],
  downloaded: ["updateVersion"],
  error: ["reason"],
};
const UPDATE_DISABLED_REASONS = new Set([
  "smoke",
  "proof",
  "switch",
  "unpackaged",
  "dev",
  "missing-config",
]);
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
function updateSnapshot(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const { status, version, commit, dev, reason, checkedAt, updateVersion, percent } = input;
  if (typeof status !== "string" || !Object.hasOwn(UPDATE_FIELDS, status)) return undefined;
  const required = ["status", "version", "commit", "dev", ...UPDATE_FIELDS[status]];
  // An install failure names the version that couldn't be installed.
  if (status === "error" && Object.hasOwn(input, "updateVersion")) required.push("updateVersion");
  if (
    Object.keys(input).length !== required.length ||
    !required.every((key) => Object.hasOwn(input, key))
  )
    return undefined;
  if (
    typeof version !== "string" ||
    !VERSION.test(version) ||
    version.length > 64 ||
    typeof commit !== "string" ||
    (commit !== "unknown" && !/^[0-9a-f]{7}$/u.test(commit)) ||
    typeof dev !== "boolean"
  )
    return undefined;
  const build = { version, commit, dev };
  switch (status) {
    case "disabled":
      return UPDATE_DISABLED_REASONS.has(reason) ? { ...build, status, reason } : undefined;
    case "idle":
    case "checking":
      return { ...build, status };
    case "up-to-date": {
      if (typeof checkedAt !== "string" || checkedAt.length !== 24) return undefined;
      const time = new Date(checkedAt);
      return Number.isFinite(time.valueOf()) && time.toISOString() === checkedAt
        ? { ...build, status, checkedAt }
        : undefined;
    }
    case "error":
      if (
        typeof reason !== "string" ||
        reason.length === 0 ||
        reason.length > 120 ||
        /[\p{Cc}]/u.test(reason)
      )
        return undefined;
      if (updateVersion === undefined) return { ...build, status, reason };
      return typeof updateVersion === "string" && /^\d+\.\d+\.\d+$/u.test(updateVersion)
        ? { ...build, status, reason, updateVersion }
        : undefined;
    case "available":
    case "downloading":
    case "downloaded":
      if (
        typeof updateVersion !== "string" ||
        !/^\d+\.\d+\.\d+$/u.test(updateVersion) ||
        updateVersion.length > 64
      )
        return undefined;
      if (status !== "downloading") return { ...build, status, updateVersion };
      return Number.isFinite(percent) && percent >= 0 && percent <= 100
        ? { ...build, status, updateVersion, percent }
        : undefined;
  }
}

contextBridge.exposeInMainWorld("spi", {
  proof: process.argv.includes("--spi-proof"),
  openExternal(url) {
    return ipcRenderer.invoke("external:open", url);
  },
  writeClipboard(text) {
    return ipcRenderer.invoke("clipboard:write", text);
  },
  setAppearance(theme) {
    return ipcRenderer.invoke("window:appearance", theme);
  },
  postMessage(message) {
    if (fixture) {
      ipcRenderer.send("smoke:request", message);
      return;
    }
    if (!port) throw new Error("Host port is not connected");
    if (
      process.argv.includes("--spi-proof") &&
      (message.type === "turn.start" ||
        (process.argv.includes("--spi-smoke") && message.type === "view.subscribe"))
    )
      ipcRenderer.send("proof:message", message);
    port.postMessage(message);
  },
  onMessage(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  checkForUpdates() {
    return ipcRenderer.invoke("updates:check");
  },
  restartToUpdate(...args) {
    return ipcRenderer.invoke("updates:restart", ...args);
  },
  openThirdPartyNotices() {
    return ipcRenderer.invoke("updates:notices");
  },
  onUpdateState(listener) {
    updateListeners.add(listener);
    if (latestUpdate) listener({ ...latestUpdate });
    return () => updateListeners.delete(listener);
  },
  onNavigate(listener) {
    navigators.add(listener);
    if (pendingDestination) {
      const destination = pendingDestination;
      pendingDestination = undefined;
      listener(destination);
    }
    return () => navigators.delete(listener);
  },
  onLeave(listener) {
    leavers.add(listener);
    return () => leavers.delete(listener);
  },
});
ipcRenderer.on("updates:state", (_event, input) => {
  const snapshot = updateSnapshot(input);
  if (!snapshot) return;
  latestUpdate = snapshot;
  for (const listener of updateListeners) listener({ ...snapshot });
});
// leave.ts in desktop main holds the same channel name.
ipcRenderer.on("window:leave", () => {
  for (const listener of leavers) listener();
});
ipcRenderer.on("window:navigate", (_event, input) => {
  const destination = windowDestination(input);
  if (!destination) return;
  // Held for the renderer when it has not subscribed yet, so a tray click before it mounts lands.
  if (navigators.size === 0) pendingDestination = destination;
  for (const listener of navigators) listener({ ...destination });
});
ipcRenderer.on("host:port", (event) => {
  if (port) port.close();
  port = event.ports[0];
  if (!port) throw new Error("Host port was not transferred");
  port.onmessage = ({ data }) => {
    for (const listener of listeners) listener(data);
    if (process.argv.includes("--spi-proof")) ipcRenderer.send("proof:message", data);
  };
  port.start();
});
if (process.argv.includes("--spi-smoke")) {
  ipcRenderer.on("smoke:fixture", (_event, message) => {
    fixture = true;
    for (const listener of listeners) listener(message);
  });
  ipcRenderer.on("smoke:malformed", () => {
    if (!port) throw new Error("Smoke port is not connected");
    // Current PROTOCOL_VERSION, so the host rejects the probe for its extra field alone.
    port.postMessage({
      version: 11,
      id: "bad",
      kind: "request",
      type: "ping",
      payload: { extra: true },
    });
  });
}
