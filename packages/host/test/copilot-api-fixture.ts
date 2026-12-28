// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";

type Call = { readonly token: string; readonly path: string; readonly status: number };
type Refusal = { status: number; message: string };
type Reply = { tool: string } | { text: string };

/** Asked by each session as it opens, and waited for by nothing: it can arrive at any later time. */
export const BACKGROUND = "/copilot_internal/team_customizations";

const limits = {
  max_context_window_tokens: 100_000,
  max_output_tokens: 1000,
  max_prompt_tokens: 90_000,
};

function catalog(socket: boolean) {
  const model = {
    id: "fake-model",
    name: "Fake model",
    object: "model",
    vendor: "Fake",
    version: "fake-model",
    preview: false,
    model_picker_enabled: true,
    is_chat_default: false,
    is_chat_fallback: false,
    policy: { state: "enabled", terms: "" },
    supported_endpoints: socket ? ["/responses", "ws:/responses"] : ["/chat/completions"],
    capabilities: {
      family: "fake",
      object: "model_capabilities",
      tokenizer: "o200k_base",
      type: "chat",
      limits,
      supports: { parallel_tool_calls: true, streaming: true, tool_calls: true },
    },
  };
  const tiers = ["efficiency", "balance", "intelligence"].map((id) => ({
    id,
    type: "auto",
    tier_level: "standard",
    display_name: id,
    description: id,
    provider_id: "copilot",
    tier_picker_enabled: true,
    status: { tier_picker_enabled: true, enabled: true, state: "enabled" },
  }));
  const auto = { default_tier: "balance", provider_id: "copilot", tiers };
  const listed = { object: "list", data: [model], auto };
  return { ...listed, models: listed, dynamic_auto_tiers: auto };
}

function bearer(request: IncomingMessage) {
  return (request.headers.authorization ?? "").replace(/^(?:bearer|token)\s+/iu, "");
}

function responseEvents(id: number, reply: Reply) {
  const item =
    "tool" in reply
      ? {
          type: "function_call",
          id: `item${id}`,
          call_id: `call${id}`,
          name: reply.tool,
          arguments: "{}",
          status: "completed",
        }
      : {
          type: "message",
          id: `item${id}`,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: reply.text, annotations: [] }],
        };
  const response = {
    id: `response${id}`,
    object: "response",
    created_at: 1,
    model: "fake-model",
    status: "in_progress",
    output: [] as unknown[],
  };
  const usage = {
    input_tokens: 1,
    output_tokens: 1,
    total_tokens: 2,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  };
  return [
    { type: "response.created", sequence_number: 0, response },
    { type: "response.output_item.added", output_index: 0, sequence_number: 1, item },
    { type: "response.output_item.done", output_index: 0, sequence_number: 2, item },
    {
      type: "response.completed",
      sequence_number: 3,
      response: { ...response, status: "completed", output: [item], usage },
    },
  ];
}

function frame(text: string) {
  const body = Buffer.from(text);
  const head = Buffer.from([0x81, 126, 0, 0]);
  if (body.length < 126) return Buffer.concat([Buffer.from([0x81, body.length]), body]);
  head.writeUInt16BE(body.length, 2);
  return Buffer.concat([head, body]);
}

/** Calls `message` for each whole message a client sends. */
function readFrames(socket: Duplex, message: (text: string) => void) {
  let buffer = Buffer.alloc(0);
  let parts: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const [first = 0, second = 0] = buffer;
      const short = second & 127;
      const start = short === 127 ? 10 : short === 126 ? 4 : 2;
      if (buffer.length < start + 4) return;
      const length =
        short === 127
          ? Number(buffer.readBigUInt64BE(2))
          : short === 126
            ? buffer.readUInt16BE(2)
            : short;
      const end = start + 4 + length;
      if (buffer.length < end) return;
      const mask = buffer.subarray(start, start + 4);
      const data = Buffer.from(buffer.subarray(start + 4, end));
      for (let index = 0; index < data.length; index++)
        data[index] = (data[index] ?? 0) ^ (mask[index % 4] ?? 0);
      buffer = buffer.subarray(end);
      const opcode = first & 15;
      if (opcode === 8) socket.end();
      if (opcode > 2) continue;
      parts.push(data);
      if (!(first & 0x80)) continue;
      message(Buffer.concat(parts).toString());
      parts = [];
    }
  });
}

/** GitHub and the Copilot API on this machine, for the shipped runtime. Every token is made up. */
export async function copilotApi(accounts: Record<string, string>) {
  const calls: Call[] = [];
  const revoked = new Set<string>();
  const sockets = new Set<Socket>();
  let count = 0;
  const api = {
    url: "",
    calls,
    revoked,
    /** Offers the model over a WebSocket only. */
    socket: false,
    /** What GitHub answers when asked whose token it is. */
    account: async (_token: string): Promise<number> => 200,
    /** Holds a session's background request on its way to GitHub. */
    background: async () => {},
    /** Runs once GitHub's answer to a call is on its way. */
    answered: (_call: Call) => {},
    reply: async (_prompt: string): Promise<Reply | Refusal> => ({ text: "Done." }),
    modelCalls: () => calls.filter(({ path }) => path === "model").map(({ token }) => token),
    async [Symbol.asyncDispose]() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  const known = (token: string) => !revoked.has(token) && accounts[token] !== undefined;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      const body = Buffer.concat(chunks).toString();
      const token = bearer(request);
      const path = request.url?.split("?")[0] ?? "";
      if (path === BACKGROUND) await api.background();
      const model = path === "/chat/completions" || path === "/responses";
      const send = (status: number, value: unknown) => {
        calls.push({ token, path: model ? "model" : path, status });
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
        api.answered({ token, path, status });
      };
      if (!known(token)) return send(401, { message: "Bad credentials" });
      if (path === "/copilot_internal/user") {
        const status = await api.account(token);
        if (status !== 200) return send(status, { message: `Unavailable ${token}` });
        return send(200, {
          login: accounts[token],
          copilot_plan: "business",
          chat_enabled: true,
          organization_list: [],
          endpoints: { api: api.url },
        });
      }
      if (path === "/meta" || path === "/models") return send(200, catalog(api.socket));
      if (path.startsWith("/auto") || path.startsWith("/models/session"))
        return send(200, {
          available_models: ["fake-model"],
          selected_model: { id: "fake-model" },
          model: { id: "fake-model" },
          session_token: `made-up-auto-${++count}`,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          discounted_costs: {},
        });
      if (!model) return send(404, { message: "Not Found" });
      const reply = await api.reply(body);
      if ("status" in reply) return send(reply.status, { error: { message: reply.message } });
      calls.push({ token, path: "model", status: 200 });
      const id = ++count;
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (path === "/responses") {
        for (const event of responseEvents(id, reply))
          response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        return response.end();
      }
      const delta =
        "tool" in reply
          ? {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  index: 0,
                  id: `call${id}`,
                  type: "function",
                  function: { name: reply.tool, arguments: "{}" },
                },
              ],
            }
          : { role: "assistant", content: reply.text };
      for (const [part, finish_reason] of [
        [delta, null],
        [{}, "tool" in reply ? "tool_calls" : "stop"],
      ])
        response.write(
          `data: ${JSON.stringify({
            id: `chunk${id}`,
            object: "chat.completion.chunk",
            created: 1,
            model: "fake-model",
            choices: [{ index: 0, delta: part, finish_reason }],
          })}\n\n`,
        );
      response.end("data: [DONE]\n\n");
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (request: IncomingMessage, socket: Duplex) => {
    socket.on("error", () => {});
    const token = bearer(request);
    if (!known(token)) return socket.end("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n");
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    readFrames(socket, async (body) => {
      const status = known(token) ? 200 : 401;
      calls.push({ token, path: "model", status });
      if (status === 401) {
        const error = { type: "authentication_error", code: "unauthorized", message: "Refused" };
        return socket.write(frame(JSON.stringify({ type: "error", status, error })));
      }
      const reply = await api.reply(body);
      if ("status" in reply)
        return socket.write(frame(JSON.stringify({ type: "error", ...reply })));
      for (const event of responseEvents(++count, reply))
        socket.write(frame(JSON.stringify(event)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  api.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return api;
}
