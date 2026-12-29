// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/** True when the environment is the one this call must have: a send's own token, or none at all. */
function rightSignin(argv, env, { forbidden, token }) {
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

const [file, ...argv] = process.argv.slice(2);
const { cwd, log, replies, dispatch, forbidden, token, checkpoint } = JSON.parse(
  readFileSync(file, "utf8"),
);
appendFileSync(log, `${JSON.stringify({ argv, cwd: process.cwd() })}\n`);
if (
  resolve(process.cwd()) !== resolve(cwd) ||
  !rightSignin(argv, process.env, { forbidden, token })
) {
  process.stderr.write("unsafe fake gh process");
  process.exit(94);
}
const command = argv[0];
const key =
  command === "workflow"
    ? argv.join(" ")
    : argv[1] === "--hostname"
      ? argv[3] === "graphql"
        ? "graphql"
        : argv[3]
      : argv[1]?.includes("?status=")
        ? argv[1]
        : argv.join(" ");
const reply = command === "workflow" && Object.hasOwn(dispatch, key) ? dispatch[key] : replies[key];
if (reply === undefined) {
  process.stderr.write(`unexpected gh command ${JSON.stringify(argv)}`);
  process.exit(95);
}
if (command === "workflow" && checkpoint === "sent") {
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
