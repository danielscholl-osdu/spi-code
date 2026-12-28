// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import { RecordingExec, ReplayExec, type ExecOptions, type ExecOutput } from "./index.js";
import { execOutputDelivery, execRedactor } from "./port.js";

describe("exec recording and replay", () => {
  it.each([
    "Authorization:\nopaque-credential",
    'Bearer "opaque-credential"',
    "line\nAuthorization: opaque-credential",
    "line\tBearer opaque-credential",
  ])("records parseable JSON and replays a redacted %j", async (body) => {
    let log = "";
    const stdout = JSON.stringify({ body, unchanged: "kept" });
    const recording = new RecordingExec(async () => ({ stdout, stderr: "", exit: 0 }),
      (line) => { log += line; });
    expect(await recording.runJSON("gh", ["api"])).toMatchObject({
      ok: true, data: { body, unchanged: "kept" },
    });
    expect(log).not.toContain("opaque-credential");
    const replay = new ReplayExec(log);
    expect(await replay.runJSON("gh", ["api"])).toMatchObject({
      ok: true, data: { body: expect.stringContaining("<redacted>"), unchanged: "kept" },
    });
    replay.assertExhausted();
  });

  it("replays a call recorded twice with the same answer exactly twice", async () => {
    const args = ["api", "rate_limit"];
    const entry = JSON.stringify({ cmd: "gh", args, stdin: null, stdout: "{}", stderr: "", exit: 0, ms: 1 });
    const once = new ReplayExec(`${entry}\n`);
    await once.runText("gh", args);
    once.assertExhausted();
    const replay = new ReplayExec(`${entry}\n${entry}\n`);
    await replay.runText("gh", args);
    expect(() => replay.assertExhausted()).toThrow(/Unconsumed exec entry/);
    await replay.runText("gh", args);
    replay.assertExhausted();
    await expect(replay.runText("gh", args)).rejects.toThrow("expected end of log");
  });

  it.each([
    ["Authorization\n", ": opaque-value"],
    ["Bearer\n", "opaque-value"],
    ["Authorization:\r\n", "opaque-value"],
    ["Authorization:\n\n", "opaque-value"],
    ["bEaReR \r\n ", "opaque-value"],
    ["Authorization\n:", "opaque-value"],
    ["Authorization \r\n = ", "opaque-value"],
  ])("holds the split introducer %j before any credential can stream", (header, value) => {
    const chunks: string[] = [];
    const delivery = execOutputDelivery({ onOutput: (_stream, text) => chunks.push(text) });
    delivery.push("stderr", header);
    expect(chunks).toEqual([]);
    delivery.push("stderr", value);
    expect(chunks).toEqual([]);
    delivery.push("stderr", "\nDone!\n");
    delivery.finish();
    expect(chunks.join("")).toBe(execRedactor({})(`${header}${value}\nDone!\n`));
    expect(chunks.join("")).not.toContain("opaque-value");
  });

  it.each(["Bearer\n", "Authorization:\r\n", "Authorization:\n\n", "bEaReR \r\n ",
    "Authorization\n:", "Authorization \r\n = ",
  ])(
    "holds a multiline credential introducer %j until its value is redacted",
    (header) => {
      const chunks: string[] = [];
      const delivery = execOutputDelivery({ onOutput: (_stream, text) => chunks.push(text) });
      delivery.push("stderr", header);
      expect(chunks).toEqual([]);
      delivery.push("stderr", "opaque-value");
      delivery.push("stderr", "\nDone!\n");
      delivery.finish();
      expect(chunks.join("")).toBe(execRedactor({})(`${header}opaque-value\nDone!\n`));
      expect(chunks.join("")).not.toContain("opaque-value");
    },
  );

  it.each([
    "line\nbearer\topaque-credential\\ tail",
    "line\nAuthorization: opaque-credential\\ tail",
    '"Authorization": "opaque-credential\\ tail',
    "line\vAuthorization:\vopaque-credential\\ tail",
    "line\nbearer\vopaque-credential\\ tail",
    "line\nAuthorization:\nopaque-credential",
  ])("streams double-encoded %j split at every offset as whole-buffer redaction", (body) => {
    const inner = JSON.stringify({ body });
    const full = `${JSON.stringify({ body: inner })}\n${JSON.stringify(inner).replaceAll("\\\\n", "\\\\u000a")}\n`;
    const expected = execRedactor({})(full);
    expect(expected).not.toContain("opaque-credential");
    for (let offset = 0; offset <= full.length; offset++) {
      const chunks: string[] = [];
      const delivery = execOutputDelivery({ onOutput: (_stream, text) => chunks.push(text) });
      delivery.push("stdout", full.slice(0, offset));
      delivery.push("stdout", full.slice(offset));
      delivery.finish();
      expect(chunks.join("")).toBe(expected);
      for (const chunk of chunks) expect(chunk).not.toMatch(/opaque|credential/);
    }
  });

  it.each([
    ["opaque.g", "opaque.gh", { stdin: "opaque.g\n" }],
    ["opaque.gh", "opaque.ghp_", { stdin: "opaque.gh" }],
    ["opaque.b", "opaque.bear", { env: { SERVICE_TOKEN: "opaque.b" } }],
    ["opaque.credential", "opaque.credentialX", {
      stdin: "opaque.credential", env: { SERVICE_TOKEN: "credentialXYZ" },
    }],
  ] satisfies [string, string, ExecOptions][])(
    "keeps overlapping secret %s intact during redaction",
    (secret, first, opts) => {
      const chunks: string[] = [];
      const delivery = execOutputDelivery({
        ...opts, onOutput: (_stream, text) => chunks.push(text),
      });
      delivery.push("stdout", first);
      expect(chunks).toEqual([]);
      delivery.push("stdout", "!\n");
      delivery.finish();
      expect(chunks.join("")).toBe(execRedactor(opts)(`${first}!\n`));
      expect(chunks.join("")).not.toContain(secret);
      expect(chunks.join("")).not.toContain("opaque.");
    },
  );

  it.each([
    ["opaque.gh", { stdin: "opaque.gh\n" }],
    ["environment.credential", { env: { SERVICE_TOKEN: "environment.credential" } }],
    ["ghp_planted", {}],
  ] satisfies [string, ExecOptions][])("protects %s split across three or more chunks", (secret, opts) => {
    for (let first = 1; first < secret.length - 1; first++) {
      for (let second = first + 1; second < secret.length; second++) {
        const chunks: string[] = [];
        const delivery = execOutputDelivery({
          ...opts, onOutput: (_stream, text) => chunks.push(text),
        });
        for (const chunk of [
          secret.slice(0, first), secret.slice(first, second), secret.slice(second), "!\n",
        ]) delivery.push("stderr", chunk);
        delivery.finish();
        expect(chunks.join("")).toBe("<redacted>!\n");
      }
    }
  });

  it.each([
    ["y\n", "my repository error", "my repository error"],
    ["1234567\n", "input 1234567 failed", "input 1234567 failed"],
    ["12345678\n", "input 12345678 failed", "input <redacted> failed"],
  ])("redacts stdin only at the minimum secret length: %j", (stdin, text, expected) => {
    const opts = { stdin };
    expect(execRedactor(opts)(text)).toBe(expected);
    const chunks: string[] = [];
    const delivery = execOutputDelivery({
      ...opts, onOutput: (_stream, chunk) => chunks.push(chunk),
    });
    for (const character of text) delivery.push("stdout", character);
    delivery.finish();
    expect(chunks.join("")).toBe(expected);
  });

  it.each([
    ["ghp_planted", {}],
    ["github_pat_planted", {}],
    ["glpat-planted", {}],
    ["Authorization: Basic credential", {}],
    ["Bearer credential", {}],
    ["Authorization:\r\nBasic credential", {}],
    ["Authorization:\n\ncredential", {}],
    ["Bearer\ncredential", {}],
    ["Authorization\n: credential", {}],
    ["Bearer\n opaque-value", {}],
    [JSON.stringify({ body: "Authorization:\nopaque-credential" }), {}],
    [JSON.stringify({ body: 'Bearer "opaque-credential"' }), {}],
    [JSON.stringify({ body: "Authorization:\nBearer \"opaque-credential\"" }), {}],
    [JSON.stringify({ body: "Authorization: opaque\\credential" }), {}],
    [JSON.stringify({ body: "Bearer opaque\\credential" }), {}],
    [JSON.stringify({ body: "line\nAuthorization: opaque-credential" }), {}],
    [JSON.stringify({ body: "line\tAuthorization: opaque-credential" }), {}],
    [JSON.stringify({ body: "line\r\nAuthorization: opaque-credential" }), {}],
    [JSON.stringify({ body: "line\bAuthorization: opaque-credential" }), {}],
    [JSON.stringify({ body: "line\nBearer opaque-credential" }), {}],
    [JSON.stringify({ body: "line\tBearer opaque-credential" }), {}],
    [JSON.stringify({ body: "line\r\nBearer opaque-credential" }), {}],
    [JSON.stringify({ body: "line\bBearer opaque-credential" }), {}],
    [JSON.stringify({ body: JSON.stringify({ Authorization: "opaque-credential", count: 1 }) }), {}],
    [JSON.stringify('curl -H "Authorization: Bearer opaque-credential" https://x'), {}],
    ["opaque.credential", { stdin: "opaque.credential\n" }],
    ["environment.credential", { env: { SERVICE_TOKEN: "environment.credential" } }],
  ] satisfies [string, ExecOptions][])("redacts %s across every chunk boundary", (secret, opts) => {
    for (let split = 1; split < secret.length; split++) {
      const chunks: string[] = [];
      const delivery = execOutputDelivery({
        ...opts, onOutput: (_stream, text) => chunks.push(text),
      });
      delivery.push("stdout", secret.slice(0, split));
      delivery.push("stdout", secret.slice(split));
      delivery.push("stdout", "\n");
      delivery.finish();
      const text = chunks.join("");
      expect(text, `split ${split}`).toBe(execRedactor(opts)(`${secret}\n`));
      expect(text).not.toContain(secret);
      expect(text).not.toContain("credential");
      expect(text).toContain("<redacted>");
    }
  });

  it("delivers plain chunks without a newline and redacts buffered-runner output on replay", async () => {
    const chunks: string[] = [];
    execOutputDelivery({ onOutput: (_stream, text) => chunks.push(text) }).push("stdout", "ready");
    expect(chunks).toEqual(["ready"]);
    let log = "";
    const recording = new RecordingExec(async () => ({
      stdout: "ghp_planted", stderr: "warning", exit: 0,
    }), (line) => { log += line; });
    const streamed = { stdout: "", stderr: "" };
    const opts: ExecOptions = { onOutput: (stream, text) => { streamed[stream] += text; } };
    await recording.runText("gh", [], opts);
    expect(streamed).toEqual({ stdout: "<redacted>", stderr: "warning" });
    streamed.stdout = "";
    streamed.stderr = "";
    await new ReplayExec(log).runText("gh", [], opts);
    expect(streamed).toEqual({ stdout: "<redacted>", stderr: "warning" });
  });

  it.each([
    ["payload", "dummyvalue1234567890", "payloa", "payload"],
    ["done", "done-not-a-real-token", "", "<redacted>"],
  ])(
    "cancellation preserves short overlaps in %j and marks four-character secret prefixes; normal exit keeps both",
    (text, token, live, terminal) => {
      for (const stream of ["stdout", "stderr"] as const) {
        const controller = new AbortController();
        const chunks: string[] = [];
        const delivery = execOutputDelivery({
          env: { REVIEW_TOKEN: token },
          signal: controller.signal,
          onOutput: (_stream, chunk) => chunks.push(chunk),
        });
        for (const byte of `useful output\n${text}`) delivery.push(stream, byte);
        expect(chunks.join("")).toBe(`useful output\n${live}`);
        const count = chunks.length;
        controller.abort();
        delivery.push(stream, "late output");
        expect(chunks).toHaveLength(count);
        delivery.finish();
        expect(chunks.join("")).toBe(`useful output\n${terminal}`);
        expect(chunks).toHaveLength(count + 1);
        const snapshot = [...chunks];
        delivery.push(stream, token);
        delivery.finish();
        expect(chunks).toEqual(snapshot);

        const normal: string[] = [];
        const completed = execOutputDelivery({
          env: { REVIEW_TOKEN: token },
          onOutput: (_stream, chunk) => normal.push(chunk),
        });
        for (const byte of text) completed.push(stream, byte);
        completed.finish();
        expect(normal.join("")).toBe(text);
        completed.push(stream, "late output");
        completed.finish();
        expect(normal.join("")).toBe(text);
      }
    },
  );

  it.each([
    ["environment.cre", { env: { REVIEW_TOKEN: "environment.credential" } }, "<redacted>"],
    ["environment.credential", { env: { REVIEW_TOKEN: "environment.credential" } }, "<redacted>"],
    ["opaque.cre", { stdin: "opaque.credential\n" }, "<redacted>"],
    ["Processing", {}, "Processing"],
    ["gh", {}, "gh"],
    ["github_pat_", {}, "github_pat_"],
    ["bEaReR", {}, "bEaReR"],
    ["Authorization:", {}, "Authorization:"],
    ["ghp_planted", {}, "<redacted>"],
    ["Authorization: opaque-credential", {}, "Authorization: <redacted>"],
    ["opaque.ghp_", { stdin: "opaque.gh" }, "<redacted>p_"],
    ["<reda.gh", { stdin: "<reda.gh" }, "<redacted>"],
    ["opaque.credentialX", {
      stdin: "opaque.credential", env: { REVIEW_TOKEN: "credentialXYZ" },
    }, "<redacted>"],
    ["A<re-sec-XYZ1-more", {
      env: { REVIEW_TOKEN: "<re-sec-XYZ1", OTHER_TOKEN: "XYZ1-more-stuff" },
    }, "A<redacted>"],
  ] satisfies [string, ExecOptions, string][])(
    "cancellation preserves keyword-only holds in %j while redacting real secrets and complete patterns",
    (text, opts, expected) => {
      const controller = new AbortController();
      const chunks: string[] = [];
      const delivery = execOutputDelivery({
        ...opts, signal: controller.signal, onOutput: (_stream, chunk) => chunks.push(chunk),
      });
      for (const byte of `useful output\n${text}`) delivery.push("stderr", byte);
      expect(`useful output\n${expected}`.startsWith(chunks.join(""))).toBe(true);
      controller.abort();
      delivery.finish();
      expect(chunks.join("")).toBe(`useful output\n${expected}`);
    },
  );

  it.each([
    ["d", "dummyvalue1234567890", "d"],
    ["du", "dummyvalue1234567890", "du"],
    ["dum", "dummyvalue1234567890", "dum"],
    ["dumm", "dummyvalue1234567890", "<redacted>"],
  ])(
    "cancellation preserves fewer than four real secret-prefix characters in %j and masks four or more",
    (text, secret, expected) => {
      for (const opts of [{ env: { REVIEW_TOKEN: secret } }, { stdin: `${secret}\n` }]) {
        const controller = new AbortController();
        const chunks: string[] = [];
        const delivery = execOutputDelivery({
          ...opts, signal: controller.signal, onOutput: (_stream, chunk) => chunks.push(chunk),
        });
        for (const byte of text) delivery.push("stdout", byte);
        controller.abort();
        delivery.finish();
        expect(chunks.join("")).toBe(expected);
      }
    },
  );

  it.each([
    ["parallel=false", { env: { TOKENIZERS_PARALLELISM: "false" } }],
    ["Ready", { stdin: "y\n" }],
  ] satisfies [string, ExecOptions][])(
    "cancellation does not invent a secret for short environment or stdin values in %j",
    (text, opts) => {
      const controller = new AbortController();
      const chunks: string[] = [];
      const delivery = execOutputDelivery({
        ...opts, signal: controller.signal, onOutput: (_stream, chunk) => chunks.push(chunk),
      });
      for (const byte of text) delivery.push("stdout", byte);
      controller.abort();
      delivery.finish();
      expect(chunks.join("")).toBe(text);
    },
  );

  it("cancellation preserves hello world when only its last character matches a real secret prefix", () => {
    const controller = new AbortController();
    const chunks: string[] = [];
    const delivery = execOutputDelivery({
      env: { REVIEW_TOKEN: "dummyvalue1234567890" },
      signal: controller.signal,
      onOutput: (_stream, chunk) => chunks.push(chunk),
    });
    for (const byte of "hello world") delivery.push("stdout", byte);
    controller.abort();
    delivery.finish();
    expect(chunks.join("")).toBe("hello world");
  });

  it.each([
    ["d", { env: { REVIEW_TOKEN: "dummyvalue1234567890" } }, "d"],
    ["du", { env: { REVIEW_TOKEN: "dummyvalue1234567890" } }, "du"],
    ["dum", { env: { REVIEW_TOKEN: "dummyvalue1234567890" } }, "dum"],
    ["dumm", { env: { REVIEW_TOKEN: "dummyvalue1234567890" } }, "<redacted>"],
    ["environment.cre", { env: { REVIEW_TOKEN: "environment.credential" } }, "<redacted>"],
    ["environment.credential", { env: { REVIEW_TOKEN: "environment.credential" } }, "<redacted>"],
    ["d", { stdin: "dummyvalue1234567890\n" }, "d"],
    ["du", { stdin: "dummyvalue1234567890\n" }, "du"],
    ["dum", { stdin: "dummyvalue1234567890\n" }, "dum"],
    ["dumm", { stdin: "dummyvalue1234567890\n" }, "<redacted>"],
    ["Processing", {}, "Processing"],
    ["gh", {}, "gh"],
    ["github_pat_", {}, "github_pat_"],
    ["bEaReR", {}, "bEaReR"],
    ["Authorization:", {}, "Authorization:"],
    ["ghp_planted", {}, "<redacted>"],
    ["parallel=false", { env: { TOKENIZERS_PARALLELISM: "false" } }, "parallel=false"],
    ["Ready", { stdin: "y\n" }, "Ready"],
    ["A<re-sec-XYZ1-more", {
      env: { REVIEW_TOKEN: "<re-sec-XYZ1", OTHER_TOKEN: "XYZ1-more-stuff" },
    }, "A<redacted>"],
  ] satisfies [string, ExecOptions, string][])(
    "timeout snapshots preserve safe text and mask only real secret prefixes of four or more characters in %j",
    (text, opts, expected) => {
      for (const stream of ["stdout", "stderr"] as const) {
        const chunks: string[] = [];
        const delivery = execOutputDelivery({
          ...opts, onOutput: (_stream, chunk, phase) => {
            chunks.push(chunk);
            if (phase === "terminal") {
              delivery.push("stdout", "reentrant output");
              delivery.push("stderr", "reentrant output");
              delivery.finish();
            }
          },
        });
        for (const byte of `useful output!\n${text}`) delivery.push(stream, byte);
        delivery.finish("timeout");
        expect(chunks.join("")).toBe(`useful output!\n${expected}`);
        const snapshot = [...chunks];
        delivery.push("stdout", "late output");
        delivery.push("stderr", "late output");
        delivery.finish("timeout");
        expect(chunks).toEqual(snapshot);
      }
    },
  );

  it.each(["normal", "cancellation", "timeout"] as const)(
    "terminal delivery drains stderr after stdout throws, then rethrows the first failure (%s)",
    (reason) => {
      const controller = new AbortController();
      const chunks: [string, string][] = [];
      const first = new Error("stdout listener failed");
      const second = new Error("stderr listener failed");
      const delivery = execOutputDelivery({
        env: { REVIEW_TOKEN: "done-not-a-real-token" },
        signal: controller.signal,
        onOutput: (stream, text) => {
          chunks.push([stream, text]);
          throw stream === "stdout" ? first : second;
        },
      });
      delivery.push("stdout", "done");
      delivery.push("stderr", "done");
      if (reason === "cancellation") controller.abort();
      expect(() => delivery.finish(reason === "timeout" ? "timeout" : undefined)).toThrow(first);
      const text = reason === "normal" ? "done" : "<redacted>";
      expect(chunks).toEqual([["stdout", text], ["stderr", text]]);
      expect(() => delivery.finish()).not.toThrow();
      delivery.push("stderr", "late output");
      expect(chunks).toHaveLength(2);
    },
  );

  it("cancellation preserves held non-secret escapes and seals both streams before terminal callbacks", () => {
    const controller = new AbortController();
    const chunks: [string, string][] = [];
    const delivery = execOutputDelivery({
      signal: controller.signal,
      onOutput: (stream, text) => {
        chunks.push([stream, text]);
        if (controller.signal.aborted) {
          delivery.push("stderr", "reentrant output");
          delivery.finish();
        }
      },
    });
    delivery.push("stdout", "useful\\");
    delivery.push("stderr", String.raw`\u00`);
    controller.abort();
    delivery.finish();
    expect(chunks).toEqual([
      ["stdout", "useful"], ["stdout", "\\"], ["stderr", String.raw`\u00`],
    ]);
    delivery.push("stdout", "late output");
    delivery.push("stderr", "late output");
    delivery.finish();
    expect(chunks).toHaveLength(3);
  });

  it("forwards the signal to the recording runner and stops replay progress on abort", async () => {
    const controller = new AbortController();
    let log = "";
    const recording = new RecordingExec(async (_cmd, _args, opts) => {
      expect(opts.signal).toBe(controller.signal);
      controller.abort();
      return { stdout: "ready", stderr: "waiting", exit: 0 };
    }, (line) => { log += line; });
    expect(await recording.runText("gh", [], { signal: controller.signal })).toMatchObject({
      ok: false, error: "Command aborted.",
    });
    const replayController = new AbortController();
    const chunks: string[] = [];
    expect(await new ReplayExec(log).runText("gh", [], {
      signal: replayController.signal,
      onOutput: (_stream, text) => { chunks.push(text); replayController.abort(); },
    })).toMatchObject({ ok: false, error: "Command aborted." });
    expect(chunks).toEqual(["ready"]);
  });

  it("recording forwards native terminal output once and rejects late native callbacks", async () => {
    const controller = new AbortController();
    const chunks: string[] = [];
    let captured: ExecOptions | undefined;
    const recording = new RecordingExec(async (_cmd, _args, opts) => {
      captured = opts;
      const delivery = execOutputDelivery(opts);
      delivery.push("stdout", "done");
      controller.abort();
      delivery.finish();
      opts.onOutput?.("stdout", "duplicate terminal", "terminal");
      opts.onOutput?.("stderr", "late live output", "live");
      return { stdout: "done", stderr: "", exit: null };
    }, () => {});
    expect(await recording.runText("fixture", [], {
      env: { REVIEW_TOKEN: "done-not-a-real-token" },
      signal: controller.signal,
      onOutput: (_stream, text) => chunks.push(text),
    })).toMatchObject({ ok: false, error: "Command aborted." });
    captured?.onOutput?.("stderr", "late terminal", "terminal");
    expect(chunks).toEqual(["<redacted>"]);
  });

  it.each([
    ["gh", ["auth", "token", "--hostname", "github.com"]],
    ["glab", ["auth", "git-credential", "get"]],
  ])("runs %s's read of a stored sign-in without recording it", async (cmd, args) => {
    let log = "";
    const recording = new RecordingExec(
      async () => ({ stdout: "made-up-stored-sign-in\n", stderr: "", exit: 0 }),
      (line) => { log += line; },
    );
    expect(await recording.runText(cmd, args)).toEqual({
      ok: true, data: "made-up-stored-sign-in\n", exitCode: 0,
    });
    expect(log).toBe("");
    await recording.runText(cmd, ["auth", "status"]);
    expect(log).not.toBe("");
  });

  it("records a send without the sign-in it carries, wherever the command repeats it", async () => {
    let log = "";
    const token = "made-up-sent-sign-in";
    const recording = new RecordingExec(
      async () => ({ stdout: `sent ${token}\n`, stderr: `with ${token}\n`, exit: 0 }),
      (line) => { log += line; },
    );
    await recording.runText("gh", ["pr", "create", "--body", token], {
      credential: { env: () => ({ GH_TOKEN: token }) },
    });
    expect(log).not.toContain(token);
    expect(JSON.parse(log)).toMatchObject({ stdout: "sent <redacted>\n", stderr: "with <redacted>\n" });
  });

  it.each(["timeout", "cancel"] as const)(
    "recording a buffered runner's %s masks a held secret prefix in delivery and the JSONL",
    async (path) => {
      const controller = new AbortController();
      const chunks = { stdout: "", stderr: "" };
      let log = "";
      const recording = new RecordingExec(async () => {
        if (path === "cancel") controller.abort();
        return {
          stdout: "useful output!\ndone", stderr: "warning!\ndone", exit: null,
          ...(path === "timeout" ? { error: "Command timed out after 1000ms." } : {}),
        };
      }, (line) => { log += line; });
      const result = await recording.runText("fixture", [], {
        env: { REVIEW_TOKEN: "done-not-a-real-token" },
        signal: controller.signal,
        onOutput: (stream, text) => { chunks[stream] += text; },
      });
      expect(result).toMatchObject({ ok: false });
      expect(JSON.parse(log)).toMatchObject({
        stdout: "useful output!\n<redacted>", stderr: "warning!\n<redacted>",
      });
      expect(chunks).toEqual(path === "timeout"
        ? { stdout: "useful output!\n<redacted>", stderr: "warning!\n<redacted>" }
        : { stdout: "", stderr: "" });
    },
  );

  it("delivers live and replay output redacted, without recording transient stdin", async () => {
    let log = "";
    const chunks: [string, string][] = [];
    const secret = "opaque.credential";
    const recording = new RecordingExec(async (_cmd, _args, opts) => {
      opts.onOutput?.("stderr", "gh");
      opts.onOutput?.("stderr", `p_planted ${secret}\n`);
      opts.onOutput?.("stdout", "ready\n");
      expect(chunks).toEqual([["stderr", "<redacted> <redacted>\n"], ["stdout", "ready\n"]]);
      return { stdout: "ready\n", stderr: `ghp_planted ${secret}\n`, exit: 0 };
    }, (line) => { log += line; });
    const opts: ExecOptions = {
      stdin: `${secret}\n`,
      onOutput: (stream, text) => chunks.push([stream, text]),
    };
    expect(await recording.runText("glab", [], opts)).toMatchObject({ ok: true });
    expect(log).not.toContain(secret);
    expect(log).not.toContain("ghp_planted");
    const live = [...chunks];
    chunks.length = 0;
    await new ReplayExec(log).runText("glab", [], opts);
    expect(chunks).toEqual([live[1], live[0]]);
  });

  it("redacts stdin echoed by a failing runner and rejects pre-aborted replay without consuming it", async () => {
    const secret = "opaque.credential";
    let log = "";
    const recording = new RecordingExec(async () => { throw new Error(secret); },
      (line) => { log += line; });
    expect(await recording.runText("glab", [], { stdin: secret })).toEqual({
      ok: false, error: "<redacted>", code: null,
    });
    const replay = new ReplayExec(log);
    expect(await replay.runText("glab", [], {
      stdin: secret, signal: AbortSignal.abort(secret),
    })).toEqual({ ok: false, error: "Command aborted.", code: null });
    await replay.runText("glab", [], { stdin: secret });
    replay.assertExhausted();
  });

  it("reproduces text, JSON, nonzero exits, parse failures and runner errors", async () => {
    let log = "";
    const outputs: ExecOutput[] = [
      { stdout: "hello\n", stderr: "warning", exit: 0 },
      { stdout: 'warning\n{"value":42}', stderr: "", exit: 0 },
      { stdout: "logical failure", stderr: "bad\nmore", exit: 2 },
      { stdout: '{"accepted":true}', stderr: "warning", exit: 3 },
      { stdout: "not JSON", stderr: "", exit: 0 },
      { stdout: "{invalid", stderr: "", exit: 0 },
    ];
    const recording = new RecordingExec(async () => {
      const output = outputs.shift();
      if (!output) throw new Error("runner unavailable");
      return output;
    }, (line) => { log += line; });
    const options = [{}, {}, {}, { acceptNonZeroExit: true }, {}, {}, {}];
    const expected = [];
    for (const [i, opts] of options.entries()) {
      expected.push(await (i === 0 || i === 2 || i === 6
        ? recording.runText("gh", [String(i)], opts)
        : recording.runJSON("gh", [String(i)], opts)));
    }
    expect(expected.slice(0, 4)).toEqual([
      { ok: true, data: "hello\n", exitCode: 0 },
      { ok: true, data: { value: 42 }, exitCode: 0 },
      { ok: false, error: "bad", code: 2 },
      { ok: true, data: { accepted: true }, exitCode: 3 },
    ]);
    expect(expected[4]).toEqual({ ok: false, error: "no JSON found in output", code: null });
    expect(expected[5]).toMatchObject({ ok: false, error: expect.stringContaining("invalid JSON:") });
    expect(expected[6]).toEqual({ ok: false, error: "runner unavailable", code: null });
    const replay = new ReplayExec(log);
    for (const [i, opts] of options.entries()) {
      const actual = await (i === 0 || i === 2 || i === 6
        ? replay.runText("gh", [String(i)], opts)
        : replay.runJSON("gh", [String(i)], opts));
      expect(actual).toEqual(expected[i]);
    }
    replay.assertExhausted();
    expect(JSON.parse(log.split("\n")[0] ?? "")).toMatchObject({
      cmd: "gh", args: ["0"], stdin: null, stdout: "hello\n", stderr: "warning", exit: 0,
      ms: expect.any(Number),
    });
  });

  it("names unexpected commands and arguments without consuming the entry", async () => {
    const replay = new ReplayExec('{"cmd":"gh","args":["api"],"stdin":null,"stdout":"","stderr":"","exit":0,"ms":1}\n');
    await expect(replay.runText("git", ["status"])).rejects.toThrow('git ["status"]');
    expect(() => replay.assertExhausted()).toThrow('gh ["api"]');
    await replay.runText("gh", ["api"]);
    replay.assertExhausted();
    await expect(replay.runText("glab", ["api"])).rejects.toThrow('glab ["api"]');
  });

  it.each([
    "gho_oauth123", "ghp_personal123", "ghs_install123", "github_pat_fine123", "glpat-gitlab123",
    "Authorization: Basic credential123", "Bearer bearer123", "custom-secret123",
    "ghu_user123", "ghr_refresh123",
  ])("strips %s from all written fields, including thrown error text", async (secret) => {
    let log = "";
    const env = { CUSTOM_TOKEN_VALUE: "custom-secret123" };
    const recording = new RecordingExec(async () => ({
      stdout: secret, stderr: secret, exit: 0,
    }), (line) => { log += line; }, env);
    await recording.runText(secret, [secret], { stdin: secret });
    const throwing = new RecordingExec(async () => { throw new Error(secret); }, (line) => {
      log += line;
    }, env);
    const result = await throwing.runText("gh", [secret]);
    expect(result.ok).toBe(false);
    expect(log).not.toContain(secret);
    expect(log).not.toContain("credential123");
    expect(log).not.toContain("bearer123");
    const replay = new ReplayExec(log, env);
    await replay.runText(secret, [secret], { stdin: secret });
    expect(await replay.runText("gh", [secret])).toMatchObject({ ok: false });
    replay.assertExhausted();
  });

  it("forwards options and redacts call-specific token environment values", async () => {
    let log = "";
    const options: ExecOptions = {
      cwd: "/work", timeoutMs: 1, env: { MY_TOKEN: "secret.with+regex" }, stdin: "input",
    };
    const recording = new RecordingExec(async (cmd, args, opts) => {
      expect([cmd, args, opts]).toEqual(["gh", ["secret.with+regex"], options]);
      return { stdout: "secret.with+regex", stderr: "", exit: 0 };
    }, (line) => { log += line; });
    await recording.runText("gh", ["secret.with+regex"], options);
    expect(log).not.toContain("secret.with+regex");
    const replay = new ReplayExec(log);
    await replay.runText("gh", ["secret.with+regex"], options);
    replay.assertExhausted();
  });

  it("writes concurrent calls in invocation order, not completion order", async () => {
    let log = "";
    let release: ((output: ExecOutput) => void) | undefined;
    const recording = new RecordingExec(async (_cmd, args) => {
      if (args[0] === "first") return new Promise<ExecOutput>((resolve) => { release = resolve; });
      return { stdout: "second", stderr: "", exit: 0 };
    }, (line) => { log += line; });
    const first = recording.runText("gh", ["first"]);
    const second = recording.runText("gh", ["second"]);
    release?.({ stdout: "first", stderr: "", exit: 0 });
    await Promise.all([first, second]);
    const replay = new ReplayExec(log);
    expect(await replay.runText("gh", ["first"])).toMatchObject({ data: "first" });
    expect(await replay.runText("gh", ["second"])).toMatchObject({ data: "second" });
    replay.assertExhausted();
  });

  it("rejects malformed logs and surfaces sink failures", async () => {
    expect(() => new ReplayExec("{}\n")).toThrow();
    expect(() => new ReplayExec("not json\n")).toThrow();
    const recording = new RecordingExec(async () => ({ stdout: "", stderr: "", exit: 0 }), () => {
      throw new Error("disk full");
    });
    await expect(recording.runText("gh", [])).rejects.toThrow("disk full");
  });

  it("records again after a sink failure", async () => {
    let log = "";
    let fail = true;
    const recording = new RecordingExec(async (_cmd, args) => ({
      stdout: args[0] ?? "", stderr: "", exit: 0,
    }), (line) => {
      if (fail) { fail = false; throw new Error("disk full"); }
      log += line;
    });
    await expect(recording.runText("gh", ["lost"])).rejects.toThrow("disk full");
    expect(await recording.runText("gh", ["kept"])).toMatchObject({ ok: true, data: "kept" });
    const replay = new ReplayExec(log);
    await replay.runText("gh", ["kept"]);
    replay.assertExhausted();
  });

  it("replays JSON unchanged when a redaction precedes the payload or a short token flag is set", async () => {
    let log = "";
    const env = { TOKENIZERS_PARALLELISM: "false" };
    const outputs: ExecOutput[] = [
      { stdout: 'warning: ghp_fakeSecret123\n{"value":42}', stderr: "", exit: 0 },
      { stdout: '{"draft":false}', stderr: "", exit: 0 },
    ];
    const recording = new RecordingExec(async () => outputs.shift() ?? {
      stdout: "", stderr: "", exit: 0,
    }, (line) => { log += line; }, env);
    const live = [await recording.runJSON("gh", ["a"]), await recording.runJSON("gh", ["b"])];
    expect(live).toEqual([
      { ok: true, data: { value: 42 }, exitCode: 0 },
      { ok: true, data: { draft: false }, exitCode: 0 },
    ]);
    expect(log).not.toContain("ghp_fakeSecret123");
    const replay = new ReplayExec(log, env);
    expect([await replay.runJSON("gh", ["a"]), await replay.runJSON("gh", ["b"])]).toEqual(live);
    replay.assertExhausted();
  });

  it.each([
    ["HTTP_AUTHORIZATION=httpauth123", "httpauth123"],
    ['{\\"Authorization\\": \\"token escaped123\\"}', "escaped123"],
  ])("strips the credential from %s", async (text, credential) => {
    let log = "";
    const recording = new RecordingExec(async () => ({ stdout: text, stderr: "", exit: 0 }),
      (line) => { log += line; });
    await recording.runText("env", []);
    expect(log).not.toContain(credential);
  });
});
