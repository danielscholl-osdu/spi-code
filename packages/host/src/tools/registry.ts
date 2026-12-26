// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  CreateSessionOptions,
  Tool,
  ToolHandler,
  ToolInvocation,
} from "@microsoft/copilot-sdk";
import { z } from "zod";
import { buildPermissionGate, buildSessionToolFilter } from "./permission-gate.js";
import { APPENDIX_A_TOOLS, type ToolMetadata } from "./tool-names.js";

export type PolicyDecision = { allowed: true } | { allowed: false; reason: string };
export type TierCheck = (
  call: ToolMetadata & { args: unknown; invocation: ToolInvocation },
) => PolicyDecision | Promise<PolicyDecision>;

const decisionSchema = z.discriminatedUnion("allowed", [
  z.strictObject({ allowed: z.literal(true) }),
  z.strictObject({ allowed: z.literal(false), reason: z.string().min(1) }),
]);

export class ToolRefusedError extends Error {
  override name = "ToolRefusedError";
}

export const checkStubTier: TierCheck = ({ tier }) => {
  switch (tier) {
    case "Read":
      return { allowed: true };
    case "Local":
      return { allowed: false, reason: "Worktree confinement is not in this session." };
    case "Command":
      return {
        allowed: false,
        reason: "Command cards and sandbox enforcement are not in this session.",
      };
    case "Change":
    case "Consequential":
      return { allowed: false, reason: "No operator approval exists in this session." };
  }
};

export type GatedTool = ToolMetadata & {
  tool: Tool & {
    defer: "never";
    skipPermission: true;
    handler: ToolHandler;
  };
};

export function buildGatedTool<S extends z.ZodType>(
  metadata: ToolMetadata,
  argsSchema: S,
  check: TierCheck = checkStubTier,
  effect: ToolHandler<z.output<S>>,
  description = `${metadata.tier} tool; not offered in this session.`,
): GatedTool {
  return {
    ...metadata,
    tool: {
      name: metadata.name,
      description,
      parameters: z.toJSONSchema(argsSchema),
      defer: "never",
      skipPermission: true,
      async handler(args, invocation) {
        const parsed = argsSchema.safeParse(args);
        if (!parsed.success) {
          throw new ToolRefusedError(
            `${metadata.name}: arguments refused: ${parsed.error.message}`,
          );
        }
        let decision: PolicyDecision;
        try {
          decision = decisionSchema.parse(
            await check({ ...metadata, args: parsed.data, invocation }),
          );
        } catch (cause) {
          throw new ToolRefusedError(`${metadata.name}: refused: policy check failed.`, { cause });
        }
        if (!decision.allowed) {
          throw new ToolRefusedError(`${metadata.name}: refused: ${decision.reason}`);
        }
        return effect(parsed.data, invocation);
      },
    },
  };
}

// The check is host-supplied, never taken from model arguments; M0 has no approval store.
export function createStubSessionConfig(
  check: TierCheck = checkStubTier,
  implemented: readonly GatedTool[] = [],
) {
  const registry = APPENDIX_A_TOOLS.map(
    (metadata) =>
      implemented.find(({ name }) => name === metadata.name) ??
      buildGatedTool(metadata, z.strictObject({}), check, () => "not offered in this session"),
  );
  const tools = registry.map(({ tool }) => tool);
  const config = {
    tools: {
      definitions: tools,
      ...buildSessionToolFilter(tools.map((tool) => tool.name)),
    },
    permissions: { onRequest: buildPermissionGate() },
  } satisfies Pick<CreateSessionOptions, "tools" | "permissions">;
  return { ...config, registry };
}
