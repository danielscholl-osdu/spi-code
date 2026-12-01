// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type {
  PermissionHandler,
  PermissionRequest,
  Tool,
  ToolInvocation,
} from "@microsoft/copilot-sdk";
import { buildSessionOptions, type SessionToolSource } from "../copilot/runtime.js";

type FakeSessionConfig = {
  tools: { definitions?: Tool[]; availableTools: string[] };
  permissions: { onRequest: PermissionHandler };
};

export type FakeSessionStep =
  | { kind: "tool"; name: string; args: unknown }
  | { kind: "permission"; request: PermissionRequest; effect: () => unknown };

export class FakeSession {
  readonly sessionId = "fake-session";
  private callId = 0;
  private readonly config: FakeSessionConfig;

  constructor(config: FakeSessionConfig | SessionToolSource) {
    this.config = "permissions" in config ? config : buildSessionOptions(config);
  }

  async callTool(name: string, args: unknown): Promise<unknown> {
    if (!this.config.tools.availableTools.includes(`custom:${name}`)) {
      throw new Error(`${name}: not available in this session.`);
    }
    const tool = this.config.tools.definitions?.find((candidate) => candidate.name === name);
    if (!tool?.handler) {
      throw new Error(`${name}: no registered handler.`);
    }
    const invocation: ToolInvocation = {
      sessionId: this.sessionId,
      toolCallId: `fake-${++this.callId}`,
      toolName: name,
      arguments: args,
    };
    return tool.handler(args, invocation);
  }

  async requestPermission(request: PermissionRequest, effect: () => unknown): Promise<unknown> {
    const result = await this.config.permissions.onRequest(request, { sessionId: this.sessionId });
    const decision = result.kind === "attributed" ? result.result : result;
    if (
      decision.kind === "reject" ||
      decision.kind.startsWith("denied-") ||
      decision.kind === "user-not-available" ||
      decision.kind === "cancelled"
    ) {
      throw new Error(`${request.kind}: permission refused (${decision.kind}).`);
    }
    return effect();
  }

  async run(script: readonly FakeSessionStep[]): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const step of script) {
      results.push(
        await (step.kind === "tool"
          ? this.callTool(step.name, step.args)
          : this.requestPermission(step.request, step.effect)),
      );
    }
    return results;
  }
}
