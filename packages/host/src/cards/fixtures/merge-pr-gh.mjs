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

/** True when the environment is the one this call must have: a send's own token, or none at all. */
export function rightSignin(argv, env, { forbidden, token }) {
  const endpoint = argv[1] === "--hostname" ? argv[3] : argv[1];
  if (argv[0] !== "pr" && argv[0] !== "workflow" && endpoint !== "user")
    return !Object.keys(env).some((key) => forbidden.includes(key.toUpperCase()));
  const traces = ["GIT_TRACE2", "GIT_TRACE2_PERF", "GIT_TRACE2_EVENT"];
  return (
    env.GH_TOKEN === token &&
    env.GH_HOST === "github.com" &&
    traces.every((name) => env[name] === "0") &&
    !Object.keys(env).some(
      (key) => !["GH_TOKEN", "GH_HOST"].includes(key) && forbidden.includes(key.toUpperCase()),
    )
  );
}

if (import.meta.main) {
  const [config, ...argv] = process.argv.slice(2);
  const { cwd, log, forbidden, token, waitAtSend, ...answers } = JSON.parse(
    readFileSync(config, "utf8"),
  );
  appendFileSync(log, `${JSON.stringify(argv)}\n`);
  if (
    resolve(process.cwd()) !== resolve(cwd) ||
    !rightSignin(argv, process.env, { forbidden, token })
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
