// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

export type DisabledReason = "smoke" | "proof" | "switch" | "unpackaged" | "dev" | "missing-config";

export type UpdateState =
  | { status: "disabled"; reason: DisabledReason }
  | { status: "idle" | "checking" }
  | { status: "up-to-date"; checkedAt: string }
  | { status: "available" | "downloaded"; updateVersion: string }
  | { status: "downloading"; updateVersion: string; percent: number }
  | { status: "error"; reason: string; updateVersion?: string };

export type BuildInfo = { version: string; commit: string; dev: boolean };
export type UpdateSnapshot = BuildInfo & UpdateState;

export type RestartUpdateRequest = { confirmed: false } | { confirmed: true; version: string };
export type RestartUpdateResult =
  | { status: "refused" | "restarting" }
  | { status: "needs-confirmation"; version: string; count: number | null };

export function disabledReason(options: {
  smoke: boolean;
  proof: boolean;
  disable: string | undefined;
  packaged: boolean;
  version: string;
  hasConfig(): boolean;
}): DisabledReason | undefined {
  if (options.smoke) return "smoke";
  if (options.proof) return "proof";
  if (options.disable) return "switch";
  if (!options.packaged) return "unpackaged";
  if (options.version === "0.0.0") return "dev";
  if (!options.hasConfig()) return "missing-config";
  return undefined;
}
