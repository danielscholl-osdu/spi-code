// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export function replyTo(argv, { replies }) {
  const endpoint = argv[1] === "--hostname" ? argv[3] : argv[1];
  const query = argv.find((value) => value.startsWith("query=")) ?? "";
  const graph = /\b(r_fork\d+|r_template|fork): repository\(/u.exec(query)?.[1];
  if (argv[0] !== "api") return replies[argv.join(" ")];
  if (endpoint !== "graphql") return replies[endpoint];
  return replies[
    graph ?? (query.includes("pullRequest(number: $number)") ? "lookup" : "currentness")
  ];
}

if (import.meta.main) {
  const [config, ...argv] = process.argv.slice(2);
  const { cwd, log, forbidden, waitAtSend, ...answers } = JSON.parse(readFileSync(config, "utf8"));
  appendFileSync(log, `${JSON.stringify(argv)}\n`);
  if (
    resolve(process.cwd()) !== resolve(cwd) ||
    Object.keys(process.env).some((key) => forbidden.includes(key.toUpperCase()))
  ) {
    process.stderr.write("unsafe fixture gh process");
    process.exit(94);
  }
  const reply = replyTo(argv, answers);
  if (!reply) {
    process.stderr.write(`unexpected fixture gh command ${JSON.stringify(argv)}`);
    process.exit(95);
  }
  if (argv[0] === "pr") {
    if (process.env.GH_FORCE_TTY !== "true" || process.env.GH_PROMPT_DISABLED !== "1") {
      process.stderr.write("merge did not use a non-prompting terminal");
      process.exit(96);
    }
    if (waitAtSend) {
      const marker = `${config}.sent`;
      writeFileSync(`${marker}.tmp`, String(process.pid));
      renameSync(`${marker}.tmp`, marker);
      await new Promise(() => setInterval(() => {}, 1000));
    }
  }
  if (reply.wait) await new Promise((resolveWait) => setTimeout(resolveWait, reply.wait));
  if (reply.kill) process.kill(process.pid, "SIGTERM");
  if (reply.json !== undefined) process.stdout.write(JSON.stringify(reply.json));
  if (reply.stdout) process.stdout.write(reply.stdout);
  if (reply.stderr) process.stderr.write(reply.stderr);
  process.exitCode = reply.exit ?? 0;
}
