// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

export const windowsConfinementSwitch = "SPI_CODE_WINDOWS_CONFINEMENT";

export function windowsConfinementEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[windowsConfinementSwitch] === "1";
}
