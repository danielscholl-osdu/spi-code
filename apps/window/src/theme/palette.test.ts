// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT
/// <reference types="node" />

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Appearance, minimumCvdDistance, wcagContrast } from "./palette.js";

const css = readFileSync("apps/window/src/theme/tokens.css", "utf8");
const surfaces = ["chrome", "sidebar", "surface", "surface-raised"];

function tokens(mode: Appearance, palette: "warm" | "neutral" = "warm"): Record<string, string> {
  const selector =
    palette === "warm"
      ? `:root[data-theme="${mode}"]`
      : `:root[data-palette="neutral"][data-theme="${mode}"]`;
  const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selectors]) => selectors?.split(",").some((item) => item.trim() === selector))
    .map(([, , block]) => block ?? "");
  if (blocks.length === 0) throw new Error(`missing ${palette} ${mode} tokens`);
  return Object.fromEntries(
    blocks.flatMap((block) =>
      [...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, role, value]) => [role, value]),
    ),
  );
}

function value(theme: Record<string, string>, role: string): string {
  const color = theme[role];
  if (!color) throw new Error(`missing token ${role}`);
  return color;
}

function textFailures(theme: Record<string, string>): string[] {
  const textRoles = [
    "text",
    "text-strong",
    "text-muted",
    "placeholder",
    "work",
    ...Object.keys(theme).filter((role) => role.endsWith("-text")),
  ];
  return textRoles.flatMap((role) => {
    const tint = `${role.replace(/-text$/, "")}-surface`;
    const backgrounds = tint in theme ? [...surfaces, tint] : surfaces;
    return backgrounds.flatMap((surface) => {
      const ratio = wcagContrast(value(theme, role), value(theme, surface));
      return ratio >= 4.5 ? [] : [`${role} on ${surface}: ${ratio.toFixed(2)}`];
    });
  });
}

describe.each(["warm", "neutral"] as const)("%s", (palette) => {
  describe.each(["light", "dark"] as const)("%s", (mode) => {
    const theme = tokens(mode, palette);

    it("meets AA for every text role on shared surfaces and its own tint", () => {
      expect(textFailures(theme)).toEqual([]);
      for (const role of ["accent", "error", "warning", "upstream"]) {
        expect(
          wcagContrast(value(theme, "on-fill"), value(theme, `${role}-text`)),
        ).toBeGreaterThanOrEqual(4.5);
      }
    });

    it("meets non-text contrast for fills and icons on their own tints", () => {
      for (const textRole of Object.keys(theme).filter((role) => role.endsWith("-text"))) {
        const role = textRole.replace(/-text$/, "");
        const surface = `${role}-surface`;
        if (!(surface in theme)) continue;
        expect(
          wcagContrast(value(theme, role), value(theme, surface)),
          `${role} on ${surface}`,
        ).toBeGreaterThanOrEqual(3);
      }
    });

    it("distinguishes upstream from every other palette role under CVD", () => {
      for (const [role, color] of Object.entries(theme)) {
        if (role.startsWith("upstream") || role === "lane-upstream") continue;
        for (const [hex] of color.matchAll(/#[0-9a-f]{6}/g)) {
          for (const variant of ["upstream", "upstream-text"]) {
            expect(
              minimumCvdDistance(value(theme, variant), hex),
              `${variant} versus ${role}`,
            ).toBeGreaterThanOrEqual(12);
          }
        }
      }
      expect(minimumCvdDistance(value(theme, "upstream"), value(theme, "upstream"))).toBe(0);
    });

    it("fails the same text gate for a planted below-AA variant", () => {
      expect(
        textFailures({ ...theme, placeholder: value(theme, "placeholder-fill") }),
      ).toHaveLength(4);
    });
  });
});

describe.each(["light", "dark"] as const)("Neutral %s", (mode) => {
  const theme = tokens(mode, "neutral");

  it("defines every Warm token without inheriting palette colours", () => {
    expect(Object.keys(theme).sort()).toEqual(Object.keys(tokens(mode)).sort());
  });
});

describe.each(["warm", "neutral"] as const)("%s shell tokens", (palette) => {
  it.each(["light", "dark"] as const)("supplies the shell roles in %s", (mode) => {
    const theme = tokens(mode, palette);
    for (const surface of ["hover", "kbd", "active", "success-surface", "work-surface"]) {
      for (const role of ["text", "text-strong"]) {
        expect(
          wcagContrast(value(theme, role), value(theme, surface)),
          `${role} on ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
