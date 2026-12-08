// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { notesFromHistory, releaseNotes } from "./release-notes.mjs";

const limits = readFileSync(new URL("../docs/release-notes-limits.md", import.meta.url), "utf8");
const installUrl = "https://github.com/danielscholl-osdu/spi-code/blob/main/docs/install.md";
const options = { limits, installUrl, signed: true };

it("groups operator changes and drops other subjects and bead trailers", () => {
  const notes = releaseNotes(
    [
      "fix(core): keep the last sweep",
      "feat(window)!: open Settings",
      "perf: load Today faster",
      "style: spaces",
      "test: new fixture",
      "chore: bump dependencies",
      "docs: edit notes",
      "refactor: move a helper",
      "ci: restore checks",
      "Bead: spicode-ztze.4",
    ].join("\n"),
    { ...options, previous: "v0.1.0" },
  );
  expect(notes).toContain("### New features\n\n- open Settings");
  expect(notes).toContain("### Fixes\n\n- keep the last sweep");
  expect(notes).toContain("### Performance\n\n- load Today faster");
  expect(notes).not.toMatch(
    /spaces|new fixture|bump dependencies|edit notes|move a helper|restore checks|Bead:|first release/,
  );
});

it("includes the limits verbatim, an install link, and first-release and unsigned notes when applicable", () => {
  const notes = releaseNotes("", { ...options, signed: false });
  expect(notes).toContain("first release of SPI Code");
  expect(notes).toContain("Unsigned pre-release");
  expect(notes).toContain(limits);
  expect(notes).toContain(`[Installation instructions](${installUrl})`);
  expect(releaseNotes("", options)).not.toContain("Unsigned pre-release");
});

it("reads subjects between the previous release tag and pinned commit as text", () => {
  const sha = "f124a59f308d880848640e37ab042c0563725311";
  const run = vi.fn((_file: string, args: string[]) =>
    args[0] === "log" ? "fix: $(touch file)" : "",
  );
  expect(notesFromHistory("v0.1.0", sha, true, installUrl, run)).toContain("$(touch file)");
  expect(run.mock.calls).toEqual([
    ["git", ["merge-base", "--is-ancestor", "refs/tags/v0.1.0", sha]],
    ["git", ["log", "--format=%s", `refs/tags/v0.1.0..${sha}`, "--"]],
  ]);
});
