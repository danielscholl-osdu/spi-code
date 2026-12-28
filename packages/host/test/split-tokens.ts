// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { remember } from "../src/exec/live-redactor.js";

const value = "QZ".repeat(20);
/** Has no shape of its own: it is masked only because the host was told of it. */
export const knownValue = `QQ7${"QQZZ".repeat(10)}`;
remember(knownValue);

/** Made-up credentials, joined here so the source holds none. */
export const credentials = {
  github: ["gh", "p_", value].join(""),
  gitlab: ["gl", "pat-", value].join(""),
  signature: ["sig", value].join("="),
  "account key": ["AccountKey", value].join("="),
  "private token": ["PRIVATE-TOKEN", value].join(": "),
  bearer: ["Authorization", `Bearer ${value}`].join(": "),
  "private key": [`-----BEGIN ${"PRIVATE KEY"}-----`, value, `-----END ${"PRIVATE KEY"}-----`].join(
    String.raw`\n`,
  ),
  "runner token": ["gl", "rt-", value].join(""),
  JWT: ["eyJ", value, ".", value].join(""),
  "AWS key": ["AK", "IA", value.slice(0, 16)].join(""),
  "URL sign-in": ["https://", value, "@example.invalid"].join(""),
  "client key data": ["client-key-data", value].join(": "),
  "functions key": ["x-functions-key", value].join(": "),
  "value the host knows": knownValue,
};
export type CredentialKind = keyof typeof credentials;
export const credentialKinds = Object.keys(credentials) as CredentialKind[];

/** Whether text shows any part of a made-up credential's value. */
export const showsCredential = (text: unknown) => /Q|Z/u.test(JSON.stringify(text) ?? "");

/** Texts whose character at `cut` is each one of the credential in turn. */
export function splitAt(cut: number, kind: CredentialKind, start = ""): string[] {
  const credential = credentials[kind];
  return Array.from(credential, (_, at) => {
    const pad = `${start}${"x".repeat(cut - at - start.length - 1)} `;
    return `${pad}${credential} ${"y".repeat(50)}`;
  });
}

/** Texts whose last `kept` characters start at each one of the credential in turn. */
export function splitFromEnd(kept: number, kind: CredentialKind): string[] {
  const credential = credentials[kind];
  return Array.from(credential, (_, at) => {
    const rest = credential.length - at;
    return `started ${credential} ${"y".repeat(kept - rest - 1)}`;
  });
}
