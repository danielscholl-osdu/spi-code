// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Model } from "./model.ts";

const file = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
const FILES: Record<string, [type: string, body: string]> = {
  "": ["text/html", file("page.html")],
  "page.css": ["text/css", file("page.css")],
  "page.js": ["text/javascript", file("page.js")],
};
const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

/** Serves the page on loopback only, under a path other local users cannot guess. */
export async function serve(first: Model, load: () => Promise<Model>) {
  const prefix = `/${randomBytes(16).toString("hex")}/`;
  let model = first;
  let reading: Promise<Model> | null = null;
  let origin = "";
  const refresh = () => {
    reading ??= load().finally(() => {
      reading = null;
    });
    return reading;
  };
  const server = createServer(async (request, response) => {
    const send = (status: number, type: string, body: string) => {
      response.writeHead(status, { ...HEADERS, "Content-Type": `${type}; charset=utf-8` });
      response.end(body);
    };
    const from = request.headers.origin;
    if (`http://${request.headers.host}` !== origin || (from !== undefined && from !== origin)) {
      return send(403, "text/plain", "Forbidden");
    }
    const path = (request.url ?? "").split("?")[0] ?? "";
    const name = path.startsWith(prefix) ? path.slice(prefix.length) : null;
    const page = name === null || !Object.hasOwn(FILES, name) ? undefined : FILES[name];
    if (request.method === "GET" && page) return send(200, ...page);
    if (request.method === "GET" && name === "data.json") {
      return send(200, "application/json", JSON.stringify(model));
    }
    if (request.method === "POST" && name === "refresh") {
      try {
        model = await refresh();
        return send(200, "application/json", JSON.stringify(model));
      } catch (error) {
        const message = error instanceof Error ? error.message : "The read failed";
        return send(500, "application/json", JSON.stringify({ error: message }));
      }
    }
    return send(404, "text/plain", "Not found");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `${origin}${prefix}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
