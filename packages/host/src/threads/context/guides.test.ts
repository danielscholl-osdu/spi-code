// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CASCADE_MONITOR } from "@spi-code/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GUIDE_BYTES, readGuides } from "./guides.js";

let data: string;
let folder: string;

beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "spi-guides-"));
  folder = join(data, "guides");
  mkdirSync(folder);
});
afterEach(() => rm(data, { recursive: true, force: true }));

const guide = (title = "My stacks", when = "the operator names a stack", steps = "Ask Ada.") =>
  `---\ntitle: ${title}\nwhen: ${when}\n---\n\n${steps}\n`;
const put = (name: string, content: string | Uint8Array = guide()) =>
  writeFileSync(join(folder, name), content);
const find = (id: string) => readGuides(data).guides.find((entry) => entry.id === id);
const shipped = readGuides();

describe("shipped guides", () => {
  it("load from the app's files, each with what it was checked against", () => {
    expect(shipped.skipped).toEqual([]);
    expect(shipped.guides.map(({ id }) => id)).toEqual(
      expect.arrayContaining(["stacks", "pull-requests", "landing", "ask-first", "cascade"]),
    );
    for (const { id, checked, from } of shipped.guides)
      expect({ id, checked, from }).toEqual({
        id,
        checked: expect.stringMatching(/\S/u),
        from: "SPI Code",
      });
  });

  it("name the cascade monitor's schedule as core has it", () => {
    expect(shipped.guides.find(({ id }) => id === "cascade")?.steps).toContain(
      `the ${CASCADE_MONITOR.every} Cascade Monitor`,
    );
  });
});

describe("the operator's guides", () => {
  it("replace a shipped guide by id, add a new one, and give the shipped one back when removed", () => {
    const original = find("stacks");
    expect(original?.from).toBe("SPI Code");
    put("Stacks.md");
    put("oncall.md", guide("On call", "When a lane is red.", "Page nobody."));
    expect(find("stacks")).toEqual({
      id: "stacks",
      title: "My stacks",
      when: "the operator names a stack",
      steps: "Ask Ada.",
      from: "the operator",
    });
    expect(find("oncall")).toMatchObject({ title: "On call", when: "a lane is red" });
    expect(readGuides(data).guides).toHaveLength(shipped.guides.length + 1);
    expect(readGuides(data).skipped).toEqual([]);
    rmSync(join(folder, "Stacks.md"));
    rmSync(join(folder, "oncall.md"));
    expect(readGuides(data)).toEqual(shipped);
    expect(find("stacks")).toEqual(original);
  });

  it("read a file an editor saved with a byte order mark, CRLF, quotes and its own fields", () => {
    const text = `\uFEFF---\ntitle: "Stacks: mine"\nauthor: Ada\nwhen: 'a stack is named'\nchecked: by hand\n---\nOne.\n\nTwo.\n`;
    put("stacks.md", text.replaceAll("\n", "\r\n"));
    expect(find("stacks")).toMatchObject({
      title: "Stacks: mine",
      when: "a stack is named",
      checked: "by hand",
      steps: "One.\n\nTwo.",
    });
  });

  it("are the shipped ones when there is no folder", async () => {
    await rm(folder, { recursive: true });
    expect(readGuides(data)).toEqual(shipped);
  });

  it.each<[string, string | Uint8Array, string]>([
    ["no front matter", "Just text.", "title and when lines are not between"],
    [
      "an open front matter",
      "---\ntitle: A\nwhen: b\nText",
      "title and when lines are not between",
    ],
    ["an empty file", "", "title and when lines are not between"],
    ["no title", "---\nwhen: b\n---\nText", "no title line"],
    ["an empty title", '---\ntitle: ""\nwhen: b\n---\nText', "no title line"],
    ["no when line", "---\ntitle: A\n---\nText", "no when line"],
    ["no steps", "---\ntitle: A\nwhen: b\n---\n\n", "no text under"],
    ["a long title", guide("x".repeat(121)), "title line is over"],
    ["a long when line", guide("A", "x".repeat(241)), "when line is over"],
    ["too many bytes", guide("A", "b", "x".repeat(GUIDE_BYTES)), "over 10000 bytes"],
    ["bytes that are not UTF-8", Buffer.from(guide(), "utf16le"), "title and when lines are not"],
    ["broken UTF-8", new Uint8Array([0xff, 0xfe, 0x2d]), "not UTF-8"],
  ])("skip a file with %s, by name, and keep the shipped guide", (_, content, reason) => {
    put("stacks.md", content);
    put("oncall.md");
    const read = readGuides(data);
    expect(read.skipped).toEqual([{ file: "stacks.md", reason: expect.stringContaining(reason) }]);
    expect(find("stacks")?.from).toBe("SPI Code");
    expect(find("oncall")?.from).toBe("the operator");
  });

  it("skip a name that is no id, and leave files that are not guides alone", () => {
    put("my stacks.md");
    put("notes.txt");
    put("._stacks.md");
    mkdirSync(join(folder, "folder.md"));
    expect(readGuides(data)).toEqual({
      guides: shipped.guides,
      skipped: [
        { file: "folder.md", reason: "it is not a file" },
        { file: "my stacks.md", reason: expect.stringContaining("letters, digits and hyphens") },
      ],
    });
  });

  it("say the folder is not one when a file has its name", async () => {
    await rm(folder, { recursive: true });
    writeFileSync(folder, guide());
    expect(readGuides(data)).toEqual({
      guides: shipped.guides,
      skipped: [{ file: "guides", reason: "it is not a folder" }],
    });
  });

  describe.skipIf(process.platform === "win32")("behind a link", () => {
    it.each(["outside", "guides"])("a file linked from %s is skipped", (from) => {
      mkdirSync(join(data, "outside"));
      const target = join(data, from, "target.txt");
      writeFileSync(target, guide("Elsewhere"));
      symlinkSync(target, join(folder, "stacks.md"));
      expect(readGuides(data).skipped).toEqual([
        { file: "stacks.md", reason: "it is a link, and links are not followed" },
      ]);
      expect(find("stacks")?.from).toBe("SPI Code");
    });

    it("a linked folder is not read at all", async () => {
      await rm(folder, { recursive: true });
      const outside = join(data, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "oncall.md"), guide());
      symlinkSync(outside, folder);
      expect(readGuides(data)).toEqual({
        guides: shipped.guides,
        skipped: [{ file: "guides", reason: "the folder is a link, and links are not followed" }],
      });
    });
  });
});
