// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { clipboardHandler } from "./clipboard.js";

function harness() {
  const contents = { mainFrame: {} };
  const writeText = vi.fn(async (_text: string) => {});
  const warn = vi.fn();
  const write = clipboardHandler(contents, { writeText, warn });
  const event = { sender: contents, senderFrame: contents.mainFrame };
  return { write, writeText, warn, event };
}

it("writes a string from the window's main frame through the preload call", async () => {
  const host = harness();
  const invoke = vi.fn(async (_channel: string, text: unknown) => host.write(host.event, text));
  const exposeInMainWorld =
    vi.fn<(name: string, bridge: { writeClipboard(text: string): Promise<boolean> }) => void>();
  runInNewContext(readFileSync(new URL("./preload.cjs", import.meta.url), "utf8"), {
    require: () => ({
      contextBridge: { exposeInMainWorld },
      ipcRenderer: { invoke, on: vi.fn() },
    }),
    process: { argv: [] },
  });
  const bridge = exposeInMainWorld.mock.calls[0]?.[1];
  if (!bridge) throw new Error("Missing preload bridge");
  const url = "https://github.com/Azure/osdu-spi.git";
  await expect(bridge.writeClipboard(url)).resolves.toBe(true);
  expect(invoke).toHaveBeenCalledWith("clipboard:write", url);
  expect(host.writeText).toHaveBeenCalledExactlyOnceWith(url);
  expect(host.warn).not.toHaveBeenCalled();
});

it.each([
  ["another window", { sender: {} }],
  ["a subframe", { senderFrame: {} }],
])("refuses a write from %s", async (_, from) => {
  const host = harness();
  await expect(
    host.write({ ...host.event, ...from }, "https://github.com/Azure/osdu-spi.git"),
  ).resolves.toBe(false);
  expect(host.writeText).not.toHaveBeenCalled();
  expect(host.warn).toHaveBeenCalledExactlyOnceWith("Refused clipboard write: untrusted sender");
});

it.each([null, undefined, 42, ["text"], { text: "https://github.com/Azure/osdu-spi.git" }])(
  "refuses a write that is not a string: %j",
  async (input) => {
    const host = harness();
    await expect(host.write(host.event, input)).resolves.toBe(false);
    expect(host.writeText).not.toHaveBeenCalled();
    expect(host.warn).toHaveBeenCalledExactlyOnceWith("Refused clipboard write: not a string");
  },
);

it("reports a failed write without the text", async () => {
  const host = harness();
  host.writeText.mockRejectedValue(
    new Error("Clipboard busy: https://github.com/Azure/osdu-spi.git"),
  );
  await expect(host.write(host.event, "https://github.com/Azure/osdu-spi.git")).resolves.toBe(
    false,
  );
  expect(host.warn).toHaveBeenCalledExactlyOnceWith("Could not write the clipboard");
});
