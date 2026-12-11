// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import type { CoreContext } from "../context.js";
import type { ReadCompleteness, ReadRecord } from "../evidence/index.js";
import type {
  RepoFact,
  TemplateBorrowEvidence,
  TemplateFacts,
  ValidationRules,
} from "../facts.js";
import { changedPath, validationRules } from "../facts-schema.js";
import { ForgeError, type Gh } from "../forge.js";
import { changedFiles, parseValidation, touchesValidation } from "../model/borrow.js";
import { latestTemplateMerge } from "../model/verified.js";

type Loaded<T> = { value: T; completeness?: ReadCompleteness };
export type Reader = <T>(
  object: string,
  schema: z.ZodType<T>,
  load: () => Promise<Loaded<T>>,
  retained?: ReadRecord,
  cacheKey?: string,
  reuseCut?: boolean,
  fresh?: boolean,
) => Promise<T | undefined>;

const CONTENT_JQ = '{text: (.content | gsub("\\n"; "") | @base64d)}';
const contentSchema = z.object({ text: z.string() });
const VALIDATE_PATH = ".github/workflows/validate.yml";
const COMMIT_JQ = "{parents: [.parents[].sha], files: [.files[]? | {path: .filename, status}]}";
const COMMIT_FILES = 300;

export const rulesValueSchema = validationRules.nullable();
export const mergeDeltaSchema = z.object({
  parents: z.array(z.string()),
  files: z.array(changedPath),
});
export const releaseMarkerSchema = z.object({ marker: z.string().nullable() });

export const rulesObject = (repo: string, sha: string) => `borrow:${repo}:rules:${sha}`;
export const mergeObject = (repo: string, sha: string) => `borrow:${repo}:merge:${sha}`;
export const releaseObject = (repo: string, tag: string) => `borrow:${repo}:release:${tag}`;

function rules(read: Reader, gh: Gh, repo: string, sha: string): Promise<ValidationRules | null | undefined> {
  const object = rulesObject(repo, sha);
  return read(object, rulesValueSchema, async () => {
    const text = contentSchema.parse(
      await gh.rest(`repos/${repo}/contents/${VALIDATE_PATH}?ref=${sha}`, CONTENT_JQ),
    ).text;
    return { value: parseValidation(text) ?? null };
  });
}

/** The marker each fork's latest release tag carries; a tag with no marker file reads as proved absent. */
export async function readReleaseEvidence(
  gh: Gh,
  repos: Record<string, RepoFact>,
  forks: CoreContext["fleet"]["forks"],
  read: Reader,
): Promise<Record<string, NonNullable<TemplateBorrowEvidence["release"]>>> {
  const out: Record<string, NonNullable<TemplateBorrowEvidence["release"]>> = {};
  for (const { repo } of forks) {
    const release = repos[repo]?.release;
    if (!release) continue;
    const object = releaseObject(repo, release.tag);
    const found = await read(object, releaseMarkerSchema, async () => {
      try {
        const text = contentSchema.parse(
          await gh.rest(`repos/${repo}/contents/.github/.template-sync-commit?ref=${release.tag}`, CONTENT_JQ),
        ).text.trim().split(/\s+/)[0];
        return { value: { marker: text || null } };
      } catch (error) {
        if (error instanceof ForgeError && (error.code === 404 || /HTTP 404|not found/i.test(error.message))) {
          return { value: { marker: null } };
        }
        throw error;
      }
    }, undefined, `${object}@${release.at}`);
    if (found) out[repo] = { tag: release.tag, marker: found.marker, read: object };
  }
  return out;
}

/** Each fork's validate.yml at its main and at its latest campaign merge, and the push that merge made. */
export async function readBorrowEvidence(
  ctx: CoreContext,
  gh: Gh,
  repos: Record<string, RepoFact>,
  facts: TemplateFacts,
  releases: Record<string, NonNullable<TemplateBorrowEvidence["release"]>>,
  read: Reader,
  since: number,
): Promise<Record<string, TemplateBorrowEvidence>> {
  const out: Record<string, TemplateBorrowEvidence> = {};
  for (const { repo } of ctx.fleet.forks) {
    const fact = repos[repo];
    const head = fact?.head?.sha;
    if (!fact || !head) continue;
    const evidence: TemplateBorrowEvidence = {
      forkHead: head,
      ...(releases[repo] ? { release: releases[repo] } : {}),
    };
    const main = await rules(read, gh, repo, head);
    evidence.main = { ...(main ? { rules: main } : {}), read: rulesObject(repo, head) };

    const pr = fact.prs.find((candidate) => candidate.base === "main" && candidate.labels.includes("template-sync"));
    const delta = pr ? facts.proofs?.[`${repo}#${pr.number}`]?.delta : undefined;
    if (pr && delta && touchesValidation(changedFiles(delta))) {
      const own = await rules(read, gh, repo, pr.headSha);
      evidence.pr = {
        number: pr.number,
        headSha: pr.headSha,
        ...(own ? { rules: own } : {}),
        read: rulesObject(repo, pr.headSha),
      };
    }

    const merged = latestTemplateMerge(fact.pastPrs, since);
    if (merged?.mergeSha) {
      const sha = merged.mergeSha;
      const own = await rules(read, gh, repo, sha);
      const object = mergeObject(repo, sha);
      const push = await read(object, mergeDeltaSchema, async () => {
        const raw = z.object({
          parents: z.array(z.string()),
          files: z.array(z.object({ path: z.string(), status: z.string() })),
        }).parse(await gh.rest(`repos/${repo}/commits/${sha}`, COMMIT_JQ));
        return {
          value: {
            parents: raw.parents,
            files: raw.files.map(({ path, status }) => ({ path, ...(status === "removed" ? { removed: true } : {}) })),
          },
          ...(raw.files.length >= COMMIT_FILES
            ? {
                completeness: {
                  kind: "cut" as const,
                  reason: "GitHub commit file limit",
                  read: raw.files.length,
                  total: raw.files.length,
                },
              }
            : {}),
        };
      });
      evidence.merge = {
        number: merged.number,
        sha,
        ...(push && push.parents.length > 0 ? { files: push.files } : {}),
        ...(own ? { rules: own } : {}),
        reads: { rules: rulesObject(repo, sha), delta: object },
      };
    }
    out[repo] = evidence;
  }
  return out;
}
