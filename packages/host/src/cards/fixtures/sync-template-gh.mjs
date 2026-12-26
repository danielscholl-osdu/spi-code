// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export function replyTo(argv, { replies, dispatch }) {
  const [command, first, , endpoint] = argv;
  if (command === "workflow") return dispatch[argv.join(" ")];
  if (first === "--hostname") return replies[endpoint];
  return replies[first?.includes("?status=") ? first : argv.join(" ")];
}

if (import.meta.main) {
  const [file, ...argv] = process.argv.slice(2);
  const { cwd, log, forbidden, checkpoint, ...answers } = JSON.parse(readFileSync(file, "utf8"));
  appendFileSync(log, `${JSON.stringify({ argv, cwd: process.cwd() })}\n`);
  if (
    resolve(process.cwd()) !== resolve(cwd) ||
    Object.keys(process.env).some((key) => forbidden.includes(key.toUpperCase()))
  ) {
    process.stderr.write("unsafe fake gh process");
    process.exit(94);
  }
  const reply = replyTo(argv, answers);
  if (reply === undefined) {
    process.stderr.write(`unexpected gh command ${JSON.stringify(argv)}`);
    process.exit(95);
  }
  if (argv[0] === "workflow" && checkpoint === "sent") {
    const marker = `${file}.sent`;
    writeFileSync(`${marker}.tmp`, String(process.pid));
    renameSync(`${marker}.tmp`, marker);
    await new Promise(() => {
      setInterval(() => {}, 1000);
    });
  }
  if (reply.wait) await new Promise((resolve) => setTimeout(resolve, reply.wait));
  if (reply.kill) process.kill(process.pid, "SIGTERM");
  if (reply.json !== undefined) process.stdout.write(JSON.stringify(reply.json));
  if (reply.stdout) process.stdout.write(reply.stdout);
  if (reply.stderr) process.stderr.write(reply.stderr);
  process.exitCode = reply.exit ?? 0;
}
