// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const assets = join(root, "assets", "icons");
/** @type {readonly (readonly [string, string])[]} */
const masters = [
  ["spi-code-icon-c-128.svg", "ad2a63d30491024f05846ffbdb64fb4ba267064bdd0c6e353920fdaff1a147e6"],
  ["spi-code-icon-c-32.svg", "cda73339d8750f0ce2529175f9ed86e948401e8958bd39a1ee57925ad6592dff"],
  ["spi-code-icon-c-16.svg", "7d0856243c91bdcd61305e45b7c994dbb43e23c23685246b8d0c5c9d677ea804"],
];

/** @param {string} command @param {string[]} args */
const run = (command, args) =>
  execFileSync(command, args, { cwd: root, stdio: "inherit", timeout: 120000 });

/** @param {string} source @param {string} destination @param {number} size */
function rasterize(source, destination, size) {
  run("rsvg-convert", [
    "--width",
    String(size),
    "--height",
    String(size),
    "--output",
    destination,
    source,
  ]);
}

/** @param {string} destination @param {string} source @param {number} size */
function inset(destination, source, size) {
  const tile = Math.round((size * 824) / 1024);
  const offset = Math.floor((size - tile) / 2);
  run("magick", [
    "-background",
    "none",
    source,
    "-resize",
    `${tile}x${tile}`,
    "-gravity",
    "NorthWest",
    "-bordercolor",
    "none",
    "-border",
    `${offset}x${offset}`,
    "-extent",
    `${size}x${size}`,
    "-strip",
    `PNG32:${destination}`,
  ]);
}

async function verifyMasters() {
  for (const [name, expected] of masters) {
    const digest = createHash("sha256")
      .update(await readFile(join(assets, name)))
      .digest("hex");
    if (digest !== expected) throw new Error(`Unexpected optical master hash: ${name}`);
  }
}

await verifyMasters();
if (process.platform !== "darwin")
  throw new Error("Export the checked-in ICNS on macOS; the source hashes were verified");

const temporary = await mkdtemp(join(tmpdir(), "spi-code-icons-"));
try {
  const iconset = join(temporary, "spi-code.iconset");
  await mkdir(iconset);
  const large = join(assets, "spi-code-icon-c-128.svg");
  const medium = join(assets, "spi-code-icon-c-32.svg");
  const small = join(assets, "spi-code-icon-c-16.svg");
  rasterize(small, join(iconset, "icon_16x16.png"), 16);
  rasterize(medium, join(iconset, "icon_16x16@2x.png"), 32);
  rasterize(medium, join(iconset, "icon_32x32.png"), 32);
  /** @type {readonly (readonly [string, number])[]} */
  const macFrames = [
    ["icon_32x32@2x.png", 64],
    ["icon_128x128.png", 128],
    ["icon_128x128@2x.png", 256],
    ["icon_256x256.png", 256],
    ["icon_256x256@2x.png", 512],
    ["icon_512x512.png", 512],
    ["icon_512x512@2x.png", 1024],
  ];
  for (const [name, size] of macFrames) {
    const rendered = join(temporary, `render-${size}.png`);
    rasterize(large, rendered, Number(size));
    inset(join(iconset, String(name)), rendered, Number(size));
  }
  const icns = join(assets, "spi-code.icns");
  run("iconutil", ["--convert", "icns", "--output", icns, iconset]);
  const frames = join(temporary, "frames.iconset");
  run("iconutil", ["--convert", "iconset", "--output", frames, icns]);
  await copyFile(join(frames, "icon_512x512.png"), join(assets, "spi-code-512.png"));

  const windowsSmall = join(temporary, "windows-16.png");
  const windowsMedium = join(temporary, "windows-32.png");
  const windowsLarge = join(temporary, "windows-256.png");
  rasterize(small, windowsSmall, 16);
  rasterize(medium, windowsMedium, 32);
  rasterize(large, windowsLarge, 256);
  run("magick", [windowsSmall, windowsMedium, windowsLarge, join(assets, "spi-code.ico")]);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
