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

it.each([
  ["<img src=x onerror=alert(1)>", "\\<img src=x onerror=alert(1)\\>"],
  ["[click](javascript:alert(1))", "\\[click\\](javascript:alert(1))"],
  [`\`$(id)\` and \${{ example.value }}`, `\\\`$(id)\\\` and \${{ example.value }}`],
  ["line\\", "line\\\\"],
  ["faster *bold* _em_ ~~gone~~", "faster \\*bold\\* \\_em\\_ \\~\\~gone\\~\\~"],
  ["![img](https://example.invalid/x.png)", "!\\[img\\](`https://example.invalid/x.png`)"],
  ["&lt;script&gt; &#60;b&#62;", "\\&lt;script\\&gt; \\&`#60`;b\\&`#62`;"],
  [
    "add <img src=x onerror=alert(1)> [link](http://e)",
    "add \\<img src=x onerror=alert(1)\\> \\[link\\](`http://e`)",
  ],
  ["ping @example-user and #1", "ping `@example-user` and `#1`"],
  ["ping @someone about #12", "ping `@someone` about `#12`"],
  ["https://example.invalid/phish", "`https://example.invalid/phish`"],
  [
    "open <https://example.invalid> or www.example.invalid",
    "open \\<`https://example.invalid`\\> or `www.example.invalid`",
  ],
  ["ask @example/team about example/repo#123", "ask `@example/team` about `example/repo#123`"],
  ["contact example@example.invalid", "contact `example@example.invalid`"],
  ["compare @someone#123 and &#64;someone", "compare `@someone#123` and \\&`#64`;someone"],
  ["faster `x`", "faster \\`x\\`"],
])("renders commit subject text %j without Markdown or GitHub references", (subject, text) => {
  const notes = releaseNotes(`feat(ui)!: ${subject}`, { ...options, previous: "v0.1.0" });
  expect(notes).toBe(
    `### New features\n\n- ${text}\n\n${limits}\n[Installation instructions](${installUrl})\n`,
  );
});

it.each([
  "feat(today, places): two scopes",
  "feat(today places): spaced scope",
  "Feat: capital",
  "fix : space before colon",
  "fix:no space",
  "revert: feat: undo",
  'Revert "feat: add installer"',
  "fixup! feat: x",
  "Bead: spicode-1",
  "feat: trailing\r",
])("omits an unsupported subject %j", (subject) => {
  const opts = { ...options, previous: "v0.0.1" };
  expect(releaseNotes(subject, opts)).toBe(releaseNotes("", opts));
});

it("accepts punctuation in a single scope", () => {
  expect(releaseNotes("feat(a/b.c-d_e)!: kept", options)).toContain("- kept");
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
