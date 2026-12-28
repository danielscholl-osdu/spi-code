// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

const value = "QZ".repeat(20);

/** Made-up credentials, joined here so the source holds none. */
const credentials = {
  github: ["gh", "p_", value].join(""),
  gitlab: ["gl", "pat-", value].join(""),
  signature: ["sig", value].join("="),
  "account key": ["AccountKey", value].join("="),
  "private token": ["PRIVATE-TOKEN", value].join(": "),
  bearer: ["Authorization", `Bearer ${value}`].join(": "),
  "private key": [`-----BEGIN ${"PRIVATE KEY"}-----`, value, `-----END ${"PRIVATE KEY"}-----`].join(
    String.raw`\n`,
  ),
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
