// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { z } from "zod";
import type { CoreContext } from "../context.js";
import type { ReadCompleteness, ReadRecord } from "../evidence/index.js";
import type {
  RepoFact,
  TemplateBorrowEvidence,
  TemplateFacts,
  TemplateProofFact,
  ValidationRules,
} from "../facts.js";
import { changedPath, validationRules } from "../facts-schema.js";
import type { Gh } from "../forge.js";
import { changedFiles, forkBorrow, parseValidation, touchesValidation } from "../model/borrow.js";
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
const COMMIT_JQ =
  "{parents: [.parents[].sha], files: [.files[]? | {path: .filename, status, previous: .previous_filename}]}";
const TAG_JQ = "{sha: .object.sha, type: .object.type}";
const TAG_DEPTH = 3;
const COMMIT_FILES = 300;

export const rulesValueSchema = validationRules.nullable();
export const mergeDeltaSchema = z.object({
  parents: z.array(z.string()),
  files: z.array(changedPath),
});
export const releaseMarkerSchema = z.object({ marker: z.string().nullable() });
const tagSchema = z.object({ sha: z.string(), type: z.string() });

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

export async function readMergePrediction(gh: Gh, read: Reader, proof: TemplateProofFact | undefined) {
  if (!proof?.delta) return forkBorrow(undefined, undefined);
  const files = changedFiles(proof.delta);
  const workflow = await rules(read, gh, proof.repo, touchesValidation(files) ? proof.headSha : proof.baseSha);
  return forkBorrow(undefined, { rules: workflow ?? undefined, files });
}

/** The commit a release tag points at, peeled through annotated tags; undefined when the tag cannot be resolved. */
async function tagCommit(gh: Gh, repo: string, tag: string): Promise<string | undefined> {
  try {
    let target = tagSchema.parse(await gh.rest(`repos/${repo}/git/ref/tags/${tag}`, TAG_JQ));
    for (let depth = 0; target.type === "tag" && depth < TAG_DEPTH; depth++) {
      target = tagSchema.parse(await gh.rest(`repos/${repo}/git/tags/${target.sha}`, TAG_JQ));
    }
    return target.type === "commit" ? target.sha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The marker each fork's latest release tag carries. The tag is resolved afresh on every read, so a
 * deleted or moved one is seen; the marker is cached by the commit it was read at. A tag or marker
 * that cannot be read leaves no evidence, and the count takes a plus.
 */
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
    const commit = await tagCommit(gh, repo, release.tag);
    if (!commit) continue;
    const object = releaseObject(repo, release.tag);
    const found = await read(object, releaseMarkerSchema, async () => {
      const text = contentSchema.parse(
        await gh.rest(`repos/${repo}/contents/.github/.template-sync-commit?ref=${commit}`, CONTENT_JQ),
      ).text.trim().split(/\s+/)[0];
      return { value: { marker: text || null } };
    }, undefined, `${object}@${commit}`);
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
          files: z.array(
            z.object({ path: z.string(), status: z.string(), previous: z.string().nullish() }),
          ),
        }).parse(await gh.rest(`repos/${repo}/commits/${sha}`, COMMIT_JQ));
        return {
          value: {
            parents: raw.parents,
            files: raw.files.flatMap(({ path, status, previous }) => {
              if (status === "renamed" && !previous) {
                throw new Error(`GitHub did not name where ${path} was renamed from`);
              }
              return [
                { path, ...(status === "removed" ? { removed: true } : {}) },
                ...(previous ? [{ path: previous, removed: true }] : []),
              ];
            }),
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
