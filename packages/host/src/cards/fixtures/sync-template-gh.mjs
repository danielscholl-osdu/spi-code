// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { rightSignin } from "./merge-pr-gh.mjs";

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
