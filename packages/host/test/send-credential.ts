// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Exec } from "@spi-code/core";
import { SendCredential, type SendExec } from "../src/exec/send-credential.js";

export const sendToken = "made-up-send-token-0001";
export const sendCredential = new SendCredential("github.com", "x-access-token", sendToken);

/** Gives a fixture's forge tools a made-up sign-in to send with. */
export const withSendCredential = <E extends Exec>(exec: E): E & SendExec =>
  Object.assign(exec, {
    sendCredential: async () => ({ ok: true as const, data: sendCredential }),
  });
