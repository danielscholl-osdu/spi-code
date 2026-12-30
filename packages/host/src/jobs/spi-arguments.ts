// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import type { PolicyDecision } from "../tools/registry.js";

const off = {
  commands: new Set(["token", "up", "down", "users", "update"]),
  flags: new Set([
    "--source",
    "--jar",
    "--env-file",
    "--show-secrets",
    "--watch",
    "-w",
    "--install-completion",
  ]),
};

const testValueFlags = new Set(["--suite", "--set", "--as", "--partition", "--timeout"]);

export const spiArguments = z.strictObject({
  argv: z.array(z.string().refine((arg) => !arg.includes("\0"), "Arguments cannot contain NUL.")),
});

export function spiPermission({ argv }: z.output<typeof spiArguments>): PolicyDecision {
  const separator = argv.indexOf("--");
  if (separator >= 0 && separator < argv.length - 1)
    return { allowed: false, reason: "Arguments after -- are disabled." };

  // SPI's top-level options are switches. The first positional argument is its command.
  const commandIndex = argv.findIndex((arg) => !arg.startsWith("-"));
  const command = argv[commandIndex];
  if (command !== undefined && off.commands.has(command))
    return { allowed: false, reason: `The spi command ${command} is disabled.` };

  for (const arg of argv) {
    const flag = arg.split("=", 1)[0] ?? "";
    if (off.flags.has(flag)) return { allowed: false, reason: `The spi flag ${flag} is disabled.` };
    if (/^-[^-]*w/u.test(flag)) return { allowed: false, reason: "The spi flag -w is disabled." };
  }

  if (command === "test") {
    const args = argv.slice(commandIndex + 1).values();
    let hasService = false;
    for (const arg of args) {
      if (testValueFlags.has(arg)) {
        args.next();
        continue;
      }
      if (arg !== "-" && arg.startsWith("-")) continue;
      if (hasService)
        return { allowed: false, reason: "Maven arguments to spi test are disabled." };
      hasService = true;
    }
  }
  return { allowed: true };
}
