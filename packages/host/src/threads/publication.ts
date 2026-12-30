// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Message } from "@spi-code/contracts";
import type { Exec, ExecResult } from "@spi-code/core";
import type { ThreadDefinition, ThreadLanding, ThreadPush, ThreadRequest } from "@spi-code/threads";
import type { SendExec } from "../exec/send-credential.js";
import type { CommitIdentity, GitTarget, PrivilegedGit, WorktreeTarget } from "../scopes/git.js";
import type { RepositoryScope, Scope } from "../scopes/registry.js";
import { type CommitGit, commitChanges, parseStatusPaths, readChanges } from "./changes.js";

export type PublicationGit = CommitGit &
  Pick<PrivilegedGit, "addRemote" | "changedPaths" | "isAncestor" | "push" | "remoteHead">;

type Publication = Extract<
  Message,
  { type: "thread.publication.result" }
>["payload"]["publication"];
export type PublicationOutcome = Extract<
  Message,
  { type: "thread.published" }
>["payload"]["publication"];
type ReadyPublication = Extract<Publication, { state: "ready" }>;

export type PreparedPublication =
  | { ok: false; publication: Exclude<Publication, ReadyPublication> }
  | {
      ok: true;
      publication: ReadyPublication;
      /** What a push of the thread's own branch may open; absent when it started from a request. */
      creates?: "pull-request" | "merge-request";
      remoteUrl?: string;
      repository: string;
      repositoryUrl: string;
      sourceRepository: string;
      sourceProjectId?: number | string;
      base: string;
      forgeHost: string;
      previousHead?: string;
      request?: ThreadRequest;
    };

type Prepared = Extract<PreparedPublication, { ok: true }>;

type GitLabProject = {
  id?: unknown;
  default_branch?: unknown;
  path_with_namespace?: unknown;
  web_url?: unknown;
  http_url_to_repo?: unknown;
  permissions?: {
    project_access?: { access_level?: unknown };
    group_access?: { access_level?: unknown };
  };
  forked_from_project?: { path_with_namespace?: unknown };
};

type GitLabRequest = {
  source_branch?: unknown;
  source_project_id?: unknown;
};

const sha = (value: unknown): value is string =>
  typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value);

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function resultError(result: ExecResult<unknown>, fallback: string): string {
  return result.ok ? fallback : result.error;
}

function protectedBranch(branch: string, upstreamDefault?: string): boolean {
  return ["main", "fork_integration", upstreamDefault].some(
    (protectedBranch) => protectedBranch && branch === protectedBranch,
  );
}

function isGitHubPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower === ".github" || lower.startsWith(".github/");
}

function githubConfirmationFor(
  prepared: Prepared,
): NonNullable<ReadyPublication["githubConfirmation"]> {
  if (prepared.request) {
    return { kind: "request", value: String(prepared.request.requestNumber) };
  }
  return { kind: "branch", value: prepared.base };
}

function githubConfirmationReason(
  expected: NonNullable<ReadyPublication["githubConfirmation"]>,
): string {
  return expected.kind === "request"
    ? `This push changes .github/. Type request number ${expected.value} to confirm.`
    : `This push changes .github/. New requests have no number yet; type target branch ${expected.value} to confirm.`;
}

/** The first `.github/` path the worktree changes and no commit holds yet. */
async function uncommittedGitHubPath(
  git: Pick<PublicationGit, "statusAll">,
  target: WorktreeTarget,
): Promise<ExecResult<string | undefined>> {
  const status = await git.statusAll(target);
  return status.ok ? { ok: true, data: parseStatusPaths(status.data).find(isGitHubPath) } : status;
}

export function requestFromLanding(
  landing: Extract<ThreadLanding, { target: "request" }>,
  scope: RepositoryScope,
): ThreadRequest | undefined {
  const url =
    landing.forge === "github"
      ? scope.origin.url.replace(/\.git$/u, "")
      : scope.upstream?.url.replace(/\.git$/u, "");
  if (!url) return undefined;
  return {
    forge: landing.forge,
    repository: landing.repository,
    requestNumber: landing.requestNumber,
    url:
      landing.forge === "github"
        ? `${url}/pull/${landing.requestNumber}`
        : `${url}/-/merge_requests/${landing.requestNumber}`,
  };
}

function unavailable(reason: string, url?: string, base?: string): PreparedPublication {
  return {
    ok: false,
    publication: {
      state: "unavailable",
      reason,
      ...(url ? { url } : {}),
      ...(base ? { base } : {}),
    },
  };
}

const accessLevel = (project: GitLabProject): number => {
  const levels = [
    project.permissions?.project_access?.access_level,
    project.permissions?.group_access?.access_level,
  ];
  return Math.max(0, ...levels.map((level) => (typeof level === "number" ? level : 0)));
};

function httpsProject(value: unknown, host: string): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === host && !url.username && !url.password;
  } catch {
    return false;
  }
}

function validFork(
  value: unknown,
  upstream: string,
  host: string,
): value is GitLabProject & { path_with_namespace: string; web_url: string } {
  return (
    object(value) &&
    typeof value.path_with_namespace === "string" &&
    typeof value.web_url === "string" &&
    httpsProject(value.web_url, host) &&
    object(value.forked_from_project) &&
    value.forked_from_project.path_with_namespace === upstream
  );
}

async function upstreamPublication(
  exec: Exec,
  scope: RepositoryScope,
  forgeCwd?: string,
): Promise<PreparedPublication> {
  const upstream = scope.upstream;
  if (!upstream) return unavailable("This scope has no upstream project.");
  const projectUrl = upstream.url.replace(/\.git$/u, "");
  const host = new URL(projectUrl).hostname;
  const project = await exec.runJSON<GitLabProject>(
    "glab",
    ["api", `projects/${encodeURIComponent(upstream.repo)}`, "--hostname", host],
    forgeCwd ? { cwd: forgeCwd } : {},
  );
  if (!project.ok)
    return {
      ok: false,
      publication: {
        state: "not read",
        reason: `The upstream project was not read. ${project.error}`,
      },
    };
  const value = project.data;
  const defaultBranch =
    typeof value.default_branch === "string" && value.default_branch ? value.default_branch : "";
  if (!defaultBranch)
    return {
      ok: false,
      publication: {
        state: "not read",
        reason: "The upstream project's default branch was not read.",
      },
    };
  if (accessLevel(value) >= 30) {
    const sourceProjectId = value.id;
    if (typeof sourceProjectId !== "number" && typeof sourceProjectId !== "string")
      return {
        ok: false,
        publication: {
          state: "not read",
          reason: "The upstream project's identity was not read.",
        },
      };
    return {
      ok: true,
      publication: {
        state: "ready",
        remote: "upstream",
        branch: "",
        base: defaultBranch,
        opens: "merge-request",
      },
      creates: "merge-request",
      repository: upstream.repo,
      repositoryUrl: projectUrl,
      sourceRepository: upstream.repo,
      sourceProjectId,
      base: defaultBranch,
      forgeHost: new URL(projectUrl).host,
    };
  }
  const repository = upstream.repo.split("/").at(-1) ?? upstream.repo;
  const forks = await exec.runJSON<unknown>(
    "glab",
    [
      "api",
      `projects?owned=true&search=${encodeURIComponent(repository)}&per_page=100`,
      "--hostname",
      host,
    ],
    forgeCwd ? { cwd: forgeCwd } : {},
  );
  if (!forks.ok)
    return {
      ok: false,
      publication: {
        state: "not read",
        reason: `The operator's GitLab forks were not read. ${forks.error}`,
      },
    };
  if (!Array.isArray(forks.data))
    return {
      ok: false,
      publication: { state: "not read", reason: "The operator's GitLab forks were not read." },
    };
  const fork = forks.data.find((entry) => validFork(entry, upstream.repo, host)) as
    | (GitLabProject & { path_with_namespace: string; web_url: string })
    | undefined;
  if (!fork)
    return unavailable(
      "You cannot push to upstream, and your sign-in has no fork of it. SPI Code did not create one.",
      projectUrl,
      defaultBranch,
    );
  const sourceProjectId = fork.id;
  if (typeof sourceProjectId !== "number" && typeof sourceProjectId !== "string")
    return {
      ok: false,
      publication: {
        state: "not read",
        reason: "The operator's GitLab fork identity was not read.",
      },
    };
  return {
    ok: true,
    publication: {
      state: "ready",
      remote: "operator",
      branch: "",
      base: defaultBranch,
      opens: "merge-request",
    },
    creates: "merge-request",
    remoteUrl: `${fork.web_url}.git`,
    repository: upstream.repo,
    repositoryUrl: projectUrl,
    sourceRepository: fork.path_with_namespace,
    sourceProjectId,
    base: defaultBranch,
    forgeHost: new URL(projectUrl).host,
  };
}

async function existingGitLabRequest(
  exec: Exec,
  scope: RepositoryScope,
  landing: Extract<ThreadLanding, { target: "request" }>,
  forgeCwd?: string,
): Promise<PreparedPublication> {
  const upstream = scope.upstream;
  if (!upstream) return unavailable("This scope has no upstream project.");
  const projectUrl = upstream.url.replace(/\.git$/u, "");
  const host = new URL(projectUrl).hostname;
  const details = await exec.runJSON<GitLabRequest>(
    "glab",
    [
      "api",
      `projects/${encodeURIComponent(upstream.repo)}/merge_requests/${landing.requestNumber}`,
      "--hostname",
      host,
    ],
    forgeCwd ? { cwd: forgeCwd } : {},
  );
  if (!details.ok)
    return {
      ok: false,
      publication: {
        state: "not read",
        reason: `The existing merge request was not read. ${details.error}`,
      },
    };
  if (details.data.source_branch !== landing.sourceBranch)
    return unavailable("The existing merge request no longer names this source branch.");
  const sourceProjectId = details.data.source_project_id;
  if (typeof sourceProjectId !== "number" && typeof sourceProjectId !== "string")
    return {
      ok: false,
      publication: {
        state: "not read",
        reason: "The existing merge request's source project was not read.",
      },
    };
  const source = await exec.runJSON<GitLabProject>(
    "glab",
    ["api", `projects/${encodeURIComponent(String(sourceProjectId))}`, "--hostname", host],
    forgeCwd ? { cwd: forgeCwd } : {},
  );
  if (!source.ok)
    return {
      ok: false,
      publication: {
        state: "not read",
        reason: `The merge request's source project was not read. ${source.error}`,
      },
    };
  const sourcePath = source.data.path_with_namespace;
  if (typeof sourcePath !== "string")
    return {
      ok: false,
      publication: {
        state: "not read",
        reason: "The merge request's source project was not read.",
      },
    };
  if (sourcePath === upstream.repo) {
    const destination = await upstreamPublication(exec, scope, forgeCwd);
    if (!destination.ok) return destination;
    if (destination.publication.remote !== "upstream")
      return unavailable(
        "The merge request's source branch is in upstream, but this sign-in cannot push there.",
      );
    return { ...destination, previousHead: landing.head };
  }
  if (!validFork(source.data, upstream.repo, host) || accessLevel(source.data) < 30) {
    return unavailable("The merge request's source project is not a fork this sign-in can push.");
  }
  const project = await exec.runJSON<GitLabProject>(
    "glab",
    ["api", `projects/${encodeURIComponent(upstream.repo)}`, "--hostname", host],
    forgeCwd ? { cwd: forgeCwd } : {},
  );
  if (!project.ok)
    return {
      ok: false,
      publication: {
        state: "not read",
        reason: `The upstream project was not read. ${project.error}`,
      },
    };
  const base =
    typeof project.data.default_branch === "string" && project.data.default_branch
      ? project.data.default_branch
      : "";
  if (!base)
    return {
      ok: false,
      publication: {
        state: "not read",
        reason: "The upstream project's default branch was not read.",
      },
    };
  return {
    ok: true,
    publication: {
      state: "ready",
      remote: "operator",
      branch: landing.branch,
      base,
      opens: "none",
    },
    remoteUrl: `${source.data.web_url}.git`,
    repository: upstream.repo,
    repositoryUrl: projectUrl,
    sourceRepository: sourcePath,
    sourceProjectId,
    base,
    forgeHost: new URL(projectUrl).host,
    previousHead: landing.head,
  };
}

/** Reads the destination without touching a repository; used before the Thread tab's button. */
export async function preparePublication(
  exec: Exec,
  scope: Scope,
  thread: Readonly<ThreadDefinition>,
  forgeCwd?: string,
  /** The remote the journal names for the thread's last push. */
  pushedTo?: ThreadPush["remote"],
): Promise<PreparedPublication> {
  const landing = thread.landsIn;
  if (!landing || landing.target === "asking")
    return { ok: false, publication: { state: "asking" } };
  if (scope.kind === "program") return unavailable("Program threads have no repository to push.");
  if (protectedBranch(landing.branch))
    return unavailable(`Refusing to push protected branch ${landing.branch}.`);
  if (landing.target === "fork-main") {
    return {
      ok: true,
      publication: {
        state: "ready",
        remote: "origin",
        branch: landing.branch,
        base: "main",
        opens: thread.request ? "none" : "pull-request",
        ...(thread.request ? { request: thread.request } : {}),
      },
      creates: "pull-request",
      repository: scope.origin.repo,
      repositoryUrl: scope.origin.url.replace(/\.git$/u, ""),
      sourceRepository: scope.origin.repo,
      base: "main",
      forgeHost: new URL(scope.origin.url).host,
      ...(thread.pushedHead ? { previousHead: thread.pushedHead } : {}),
      ...(thread.request ? { request: thread.request } : {}),
    };
  }
  if (landing.target === "fork-integration") {
    return {
      ok: true,
      publication: {
        state: "ready",
        remote: "origin",
        branch: landing.branch,
        base: "fork_integration",
        opens: thread.request ? "none" : "pull-request",
        ...(thread.request ? { request: thread.request } : {}),
      },
      creates: "pull-request",
      repository: scope.origin.repo,
      repositoryUrl: scope.origin.url.replace(/\.git$/u, ""),
      sourceRepository: scope.origin.repo,
      base: "fork_integration",
      forgeHost: new URL(scope.origin.url).host,
      ...(thread.pushedHead ? { previousHead: thread.pushedHead } : {}),
      ...(thread.request ? { request: thread.request } : {}),
    };
  }
  if (landing.target === "request") {
    const request = thread.request ?? requestFromLanding(landing, scope);
    if (!request)
      return {
        ok: false,
        publication: { state: "not read", reason: "The request URL was not read." },
      };
    let destination = undefined as Prepared | undefined;
    if (landing.forge === "gitlab") {
      const upstream = await existingGitLabRequest(exec, scope, landing, forgeCwd);
      if (!upstream.ok) return upstream;
      destination = upstream;
    }
    const upstreamDefault = destination?.base;
    if (protectedBranch(landing.branch, upstreamDefault))
      return unavailable(`Refusing to push protected branch ${landing.branch}.`, request.url);
    return {
      ok: true,
      publication: {
        state: "ready",
        remote:
          landing.forge === "github" ? "origin" : (destination?.publication.remote ?? "upstream"),
        branch: landing.branch,
        opens: "none",
        request,
      },
      repository: landing.repository,
      repositoryUrl:
        landing.forge === "github"
          ? scope.origin.url.replace(/\.git$/u, "")
          : (destination?.repositoryUrl ?? ""),
      sourceRepository:
        landing.forge === "github"
          ? landing.repository
          : (destination?.sourceRepository ?? landing.repository),
      ...(destination?.sourceProjectId !== undefined
        ? { sourceProjectId: destination.sourceProjectId }
        : {}),
      ...(destination?.remoteUrl ? { remoteUrl: destination.remoteUrl } : {}),
      base: upstreamDefault ?? "main",
      forgeHost:
        landing.forge === "github"
          ? new URL(scope.origin.url).host
          : (destination?.forgeHost ?? ""),
      previousHead: thread.pushedHead ?? destination?.previousHead ?? landing.head,
      request,
    };
  }
  const upstream = await upstreamPublication(exec, scope, forgeCwd);
  if (!upstream.ok) return upstream;
  if (protectedBranch(landing.branch, upstream.base))
    return unavailable(`Refusing to push protected branch ${landing.branch}.`);
  // Access can change after a push to the operator's fork, and upstream may hold the name too.
  const pushedHere = pushedTo !== "operator-fork" || upstream.publication.remote === "operator";
  return {
    ...upstream,
    publication: {
      ...upstream.publication,
      branch: landing.branch,
      opens: thread.request ? "none" : upstream.publication.opens,
      ...(thread.request ? { request: thread.request } : {}),
    },
    ...(thread.pushedHead && pushedHere ? { previousHead: thread.pushedHead } : {}),
    ...(thread.request ? { request: thread.request } : {}),
  };
}

/** A branch on the remote that neither the journal nor the thread's own request accounts for. */
const taken = ({ publication, sourceRepository }: Prepared) =>
  `${publication.branch} is already on ${sourceRepository}, and this thread has no record of pushing it. Nothing was sent. Publish this work from a new thread.`;

const notOurs = ({ creates, publication }: Prepared, { requestNumber }: ThreadRequest) =>
  `${nameOf(creates, requestNumber)} is already open from ${publication.branch}, and this thread did not open it.`;

function parsedRequest(
  text: string,
  forge: ReadyPublication["opens"],
  prepared: Prepared,
): ThreadRequest | undefined {
  const urls = text.match(/https:\/\/[^\s"'<>]+/gu) ?? [];
  for (const candidate of urls) {
    try {
      const url = new URL(candidate);
      if (
        url.protocol !== "https:" ||
        url.host !== prepared.forgeHost ||
        url.username ||
        url.password
      )
        continue;
      const escaped = prepared.repository.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const match =
        forge === "pull-request"
          ? new RegExp(`^/${escaped}/pull/(\\d+)/?$`, "u").exec(url.pathname)
          : new RegExp(`^/${escaped}/-/merge_requests/(\\d+)/?$`, "u").exec(url.pathname);
      const number = Number(match?.[1]);
      if (!Number.isSafeInteger(number) || number <= 0) continue;
      return {
        forge: forge === "pull-request" ? "github" : "gitlab",
        repository: prepared.repository,
        requestNumber: number,
        url: url.toString(),
      };
    } catch {
      // Try the next URL; command output is not a trusted URL source.
    }
  }
  return undefined;
}

const nameOf = (creates: Prepared["creates"], requestNumber: number) =>
  `${creates === "merge-request" ? "MR !" : "PR #"}${requestNumber}`;

type NoRequest = {
  ok: false;
  reason: string;
  /** The branch's request is open, into another base. */
  elsewhere?: { base: string; request: ThreadRequest };
};

async function existingRequest(
  exec: Exec,
  prepared: Prepared,
  creates: NonNullable<Prepared["creates"]>,
  forgeCwd: string,
): Promise<{ ok: true; request?: ThreadRequest } | NoRequest> {
  const { publication } = prepared;
  const listed = await exec.runJSON<unknown>(
    creates === "pull-request" ? "gh" : "glab",
    creates === "pull-request"
      ? [
          "pr",
          "list",
          "--repo",
          prepared.repository,
          "--head",
          publication.branch,
          "--state",
          "open",
          "--json",
          "url,number,baseRefName,isCrossRepository,headRepositoryOwner,isDraft",
        ]
      : [
          "mr",
          "list",
          "--repo",
          prepared.repositoryUrl,
          "--source-branch",
          publication.branch,
          "--output",
          "json",
        ],
    { cwd: forgeCwd },
  );
  if (!listed.ok)
    return { ok: false, reason: `The branch's request was not read. ${listed.error}` };
  const unread = { ok: false, reason: "The branch's open request was not read." } as const;
  if (!Array.isArray(listed.data)) return unread;
  let foundStranger = false;
  let found: ThreadRequest | undefined;
  for (const entry of listed.data) {
    if (!object(entry)) return unread;
    const url = entry.url ?? entry.web_url;
    const into = entry.baseRefName ?? entry.target_branch;
    if (typeof url !== "string" || typeof into !== "string") return unread;
    const parsed = parsedRequest(url, creates, prepared);
    if (!parsed) return unread;
    const reportedDraft = creates === "pull-request" ? entry.isDraft : entry.draft;
    const draft =
      typeof reportedDraft === "boolean"
        ? reportedDraft
        : prepared.request?.url === parsed.url
          ? prepared.request.draft
          : undefined;
    const request = draft === undefined ? parsed : { ...parsed, draft };
    if (creates === "pull-request") {
      const owner = entry.headRepositoryOwner;
      const expectedOwner = prepared.sourceRepository.split("/")[0]?.toLowerCase();
      const expectedCrossRepository =
        prepared.sourceRepository.toLowerCase() !== prepared.repository.toLowerCase();
      if (
        !object(owner) ||
        typeof owner.login !== "string" ||
        typeof entry.isCrossRepository !== "boolean" ||
        owner.login.toLowerCase() !== expectedOwner ||
        entry.isCrossRepository !== expectedCrossRepository
      ) {
        foundStranger = true;
        continue;
      }
    } else {
      const sourceProjectId = entry.source_project_id;
      if (
        (typeof sourceProjectId !== "number" && typeof sourceProjectId !== "string") ||
        prepared.sourceProjectId === undefined ||
        String(sourceProjectId) !== String(prepared.sourceProjectId)
      ) {
        foundStranger = true;
        continue;
      }
    }
    if (into !== prepared.base) {
      const name = nameOf(creates, request.requestNumber);
      return {
        ok: false,
        reason: `${name} is open from ${publication.branch} into ${into}.`,
        elsewhere: { base: into, request },
      };
    }
    found ??= request;
  }
  if (found) return { ok: true, request: found };
  if (foundStranger)
    return {
      ok: false,
      reason: "The branch's request did not match this push's source.",
    };
  return { ok: true };
}

/** Takes what is open on the forge for a branch already on its remote over what the thread recorded. */
async function withOpenRequest(
  exec: Exec,
  prepared: Prepared,
  forgeCwd: string,
): Promise<{ ok: true; prepared: Prepared } | NoRequest> {
  if (!prepared.creates) return { ok: true, prepared };
  const open = await existingRequest(exec, prepared, prepared.creates, forgeCwd);
  if (!open.ok) return open;
  const { request: _, publication, ...rest } = prepared;
  const { request: __, ...destination } = publication;
  const found = open.request ? { request: open.request } : {};
  return {
    ok: true,
    prepared: {
      ...rest,
      publication: { ...destination, opens: open.request ? "none" : prepared.creates, ...found },
      ...found,
    },
  };
}

/** Reads the remote head, the open request and the pushed range into what the Thread tab shows. */
export async function observePublication(
  exec: Exec,
  git: Pick<PublicationGit, "changedPaths" | "head" | "isAncestor" | "remoteHead" | "statusAll">,
  target: WorktreeTarget,
  recorded: PreparedPublication,
  baseHead: string,
  forgeCwd: string,
): Promise<Publication> {
  if (!recorded.ok) return recorded.publication;
  const observed = await git.remoteHead(
    target,
    recorded.publication.remote,
    recorded.publication.branch,
  );
  if (!observed.ok)
    return {
      state: "not read",
      reason: `The remote branch was not read. ${resultError(observed, "Git failed.")}`,
    };
  const { previousHead } = recorded;
  if (previousHead === undefined && observed.data !== null)
    return { state: "unavailable", reason: taken(recorded), base: recorded.base };
  const asked =
    previousHead === undefined
      ? { ok: true as const, prepared: recorded }
      : await withOpenRequest(exec, recorded, forgeCwd);
  const older =
    observed.data && previousHead && observed.data !== previousHead
      ? await git.isAncestor(target, observed.data, previousHead)
      : undefined;
  const place = {
    observedHead: observed.data,
    ...(older?.ok && older.data ? { movedBack: true as const } : {}),
    repository: recorded.repository,
    ...(recorded.publication.remote === "operator"
      ? { pushRepository: recorded.sourceRepository }
      : {}),
  };
  if (!asked.ok) {
    const { reason, elsewhere } = asked;
    if (!elsewhere) return { state: "not read", reason };
    const { base, request } = elsewhere;
    return {
      ...recorded.publication,
      ...place,
      opens: "none",
      request,
      elsewhere: { base, reason },
    };
  }
  const { prepared } = asked;
  const finished = recorded.request !== undefined && prepared.request === undefined;
  if (observed.data === null && prepared.previousHead !== undefined && !finished) {
    return {
      state: "unavailable",
      reason: "The remote branch was deleted. Update the thread's landing before pushing.",
      gone: true,
    };
  }
  const head = await git.head(target);
  if (!head.ok)
    return {
      state: "not read",
      reason: `The branch head was not read. ${resultError(head, "Git failed.")}`,
    };
  const currentHead = head.data.trim();
  const rangeBase = observed.data ?? baseHead;
  if (!sha(currentHead) || !sha(rangeBase))
    return {
      state: "not read",
      reason: "The pushed range was not read.",
    };
  const changed = await git.changedPaths(target, rangeBase, currentHead);
  if (!changed.ok)
    return {
      state: "not read",
      reason: `The pushed range was not read. ${resultError(changed, "Git failed.")}`,
    };
  const uncommitted = await uncommittedGitHubPath(git, target);
  if (!uncommitted.ok)
    return { state: "not read", reason: `The worktree was not read. ${uncommitted.error}` };
  const guardedPath = changed.data.find(isGitHubPath) ?? uncommitted.data;
  return {
    ...prepared.publication,
    ...place,
    ...(guardedPath ? { githubConfirmation: githubConfirmationFor(prepared), guardedPath } : {}),
  };
}

/** Why a branch the thread recorded no push of may still not be discarded: a push can land unrecorded. */
export async function pushedUnrecorded(
  git: Pick<PrivilegedGit, "remoteHead" | "remoteUrl">,
  target: GitTarget,
  landing: Exclude<ThreadLanding, { target: "asking" }>,
): Promise<string | undefined> {
  if (landing.target === "request") return undefined;
  for (const remote of landing.target === "upstream" ? ["upstream", "operator"] : ["origin"]) {
    if (remote === "operator") {
      // Only a push adds this remote; Git says 2 for one that is not there.
      const url = await git.remoteUrl(target, remote);
      if (!url.ok && url.code === 2) continue;
    }
    const read = await git.remoteHead(target, remote, landing.branch);
    if (!read.ok) return `The remote branch was not read. ${resultError(read, "Git failed.")}`;
    if (read.data) return PUSHED;
  }
  return undefined;
}

export const PUSHED = "The branch was pushed. Close its request on its forge instead.";

function gitOutcome(
  result: ExecResult<unknown>,
  operation: string,
): Extract<PublicationOutcome, { outcome: "failed" | "not known" }> {
  // A command that exited 0 and still failed was ended while something held its output.
  return !result.ok && !result.code && !result.notStarted
    ? {
        outcome: "not known",
        reason: `${operation} may still have run. Read the branch before trying again.`,
      }
    : { outcome: "failed", reason: resultError(result, `${operation} did not finish.`) };
}

/** Pushes the thread's branch, then opens a request if the branch has none. */
export async function publishChanges(
  exec: SendExec,
  git: PublicationGit,
  target: WorktreeTarget,
  threadId: string,
  title: string | undefined,
  baseHead: string,
  displayedHead: string | undefined,
  displayedRemoteHead: string | null | undefined,
  recorded: Prepared,
  forgeCwd: string,
  githubConfirmation?: string,
  commit?: { message: string; identity: () => Promise<CommitIdentity | undefined> },
  /** The request the pressed button updates; absent when it updates none. */
  updates?: number,
  copilot?: { body: string; signal: AbortSignal; approve: (detail: string) => Promise<boolean> },
): Promise<{
  publication: PublicationOutcome;
  request?: ThreadRequest;
  pushedHead?: string;
  opened?: true;
}> {
  let prepared = recorded;
  let { publication } = prepared;
  if (protectedBranch(publication.branch, prepared.base))
    return {
      publication: {
        outcome: "refused",
        reason: `Refusing to push protected branch ${publication.branch}.`,
      },
    };
  if (!copilot && !sha(displayedHead))
    return {
      publication: { outcome: "refused", reason: "The displayed commit is not a full head." },
    };
  const changes = await readChanges(git, target, baseHead);
  if (changes.state !== "read")
    return {
      publication: {
        outcome: "refused",
        reason: changes.state === "not read" ? changes.reason : "The worktree is still being read.",
      },
    };
  const currentHead = copilot ? changes.head : displayedHead;
  if (!sha(currentHead) || changes.head !== currentHead)
    return {
      publication: {
        outcome: "refused",
        reason: "The branch head moved since the Thread tab read it. Refresh before publishing.",
      },
    };
  if (changes.uncommitted && !commit)
    return {
      publication: {
        outcome: "refused",
        reason: "Commit the worktree before pushing it.",
      },
    };
  if (changes.ahead === 0 && !changes.uncommitted)
    return { publication: { outcome: "refused", reason: "There is no commit to push." } };
  if (prepared.remoteUrl) {
    const added = await git.addRemote(target, publication.remote, prepared.remoteUrl);
    if (!added.ok) return { publication: gitOutcome(added, "Adding the GitLab fork") };
  }
  const observed = await git.remoteHead(target, publication.remote, publication.branch);
  if (!observed.ok) return { publication: gitOutcome(observed, "Reading the remote branch") };
  if (!copilot && observed.data !== displayedRemoteHead) {
    return {
      publication: {
        outcome: "refused",
        code: "moved",
        reason:
          displayedRemoteHead !== null && observed.data === null
            ? "The remote branch was deleted since the Thread tab read it. Update it before pushing."
            : "The remote branch moved since the Thread tab read it. Update it before pushing.",
      },
    };
  }
  const first = prepared.previousHead === undefined;
  if (first && observed.data !== null)
    return { publication: { outcome: "refused", reason: taken(prepared) } };
  const asked = await withOpenRequest(exec, prepared, forgeCwd);
  if (!asked.ok) return { publication: { outcome: "refused", reason: asked.reason } };
  prepared = asked.prepared;
  publication = prepared.publication;
  if (first && prepared.request)
    return { publication: { outcome: "refused", reason: notOurs(prepared, prepared.request) } };
  if (updates !== undefined && prepared.request?.requestNumber !== updates)
    return {
      publication: {
        outcome: "refused",
        reason: `${nameOf(prepared.creates, updates)} is no longer open from ${publication.branch} into ${prepared.base}.`,
      },
    };
  const rangeBase = observed.data ?? baseHead;
  if (!sha(rangeBase))
    return {
      publication: { outcome: "refused", reason: "The base commit is not a full head." },
    };
  const changed = await git.changedPaths(target, rangeBase, currentHead);
  if (!changed.ok) return { publication: gitOutcome(changed, "Reading the pushed range") };
  const uncommitted = await uncommittedGitHubPath(git, target);
  if (!uncommitted.ok) return { publication: gitOutcome(uncommitted, "Reading the worktree") };
  const githubRefusal = {
    outcome: "refused",
    reason: "This push changes .github/. Use the changes bar and type its confirmation.",
  } as const;
  if (changed.data.some(isGitHubPath) || uncommitted.data) {
    if (copilot) return { publication: githubRefusal };
    const expected = githubConfirmationFor(prepared);
    if (githubConfirmation?.trim() !== expected.value) {
      return {
        publication: {
          outcome: "refused",
          code: "confirm",
          reason: githubConfirmationReason(expected),
        },
      };
    }
  }
  const signIn = await exec.sendCredential(prepared.forgeHost);
  if (!signIn.ok) {
    const forge = publication.remote === "origin" ? "GitHub" : "GitLab";
    const unread = `The ${forge} sign-in was not read. ${signIn.error.replace(/[\s.]*$/u, ".")}`;
    const onlyRequest =
      publication.opens !== "none" && !changes.uncommitted && observed.data === currentHead;
    return {
      publication: onlyRequest
        ? { outcome: "failed", reason: unread, pushed: true }
        : { outcome: "refused", reason: `${unread} Nothing was pushed.` },
    };
  }
  const credential = signIn.data;
  const requestTitle = title?.trim() || `SPI Code thread ${threadId}`;
  if (copilot) {
    copilot.signal.throwIfAborted();
    const send = `${changes.uncommitted ? "commit and push" : "push"} ${publication.branch} to ${prepared.sourceRepository}`;
    const open =
      publication.opens === "none" ? "" : ` and open “${requestTitle}” into ${prepared.base}`;
    if (!(await copilot.approve(send + open)))
      return {
        publication: { outcome: "refused", reason: "The operator did not approve publication." },
      };
    copilot.signal.throwIfAborted();
  }
  let head = currentHead;
  if (changes.uncommitted && commit) {
    const operator = await commit.identity();
    if (!operator)
      return {
        publication: {
          outcome: "refused",
          reason: "Set user.name and user.email in your git config to commit.",
        },
      };
    copilot?.signal.throwIfAborted();
    const committed = await commitChanges(
      git,
      target,
      commit.message,
      operator,
      copilot &&
        (async () => {
          copilot.signal.throwIfAborted();
          const guarded = await uncommittedGitHubPath(git, target);
          if (!guarded.ok) return { outcome: "refused", reason: guarded.error };
          return guarded.data ? githubRefusal : undefined;
        }),
    );
    if (committed.outcome !== "committed") return { publication: committed };
    head = committed.head;
    const guarded = await git.changedPaths(target, rangeBase, head);
    if (!guarded.ok) return { publication: gitOutcome(guarded, "Reading the pushed range") };
    const expected = githubConfirmationFor(prepared);
    if (
      guarded.data.some(isGitHubPath) &&
      (copilot || githubConfirmation?.trim() !== expected.value)
    )
      return {
        publication: copilot
          ? githubRefusal
          : {
              outcome: "refused",
              code: "confirm",
              reason: githubConfirmationReason(expected),
            },
      };
  }
  copilot?.signal.throwIfAborted();
  const pushed = await git.push(
    target,
    {
      remote: publication.remote,
      source: head,
      destination: `refs/heads/${publication.branch}`,
      expectedHead: observed.data,
    },
    { credential },
  );
  if (!pushed.ok)
    return {
      publication:
        "ancestryRefused" in pushed
          ? { outcome: "refused", reason: pushed.error }
          : gitOutcome(pushed, "Pushing the branch"),
    };
  if (publication.opens === "none") {
    const updated =
      prepared.request && (prepared.creates || updates !== undefined)
        ? { request: prepared.request }
        : {};
    return {
      publication: { outcome: "pushed", head, ...updated },
      pushedHead: head,
      ...updated,
    };
  }
  const body = copilot?.body ?? `Draft request for SPI Code thread ${threadId}.`;
  const draft = !copilot || publication.opens === "merge-request";
  const existing = await existingRequest(exec, prepared, publication.opens, forgeCwd);
  if (!existing.ok)
    return {
      publication: {
        outcome: "not known",
        reason: existing.reason,
        pushed: true,
      },
      pushedHead: head,
    };
  if (existing.request && first)
    return {
      publication: {
        outcome: "not known",
        reason: notOurs(prepared, existing.request),
        pushed: true,
      },
      pushedHead: head,
    };
  if (existing.request)
    return {
      publication: {
        outcome: "published",
        head,
        request: existing.request,
      },
      request: existing.request,
      pushedHead: head,
    };
  if (copilot?.signal.aborted)
    return {
      publication: {
        outcome: "failed",
        reason: "The turn stopped after pushing the branch.",
        pushed: true,
      },
      pushedHead: head,
    };
  const created =
    publication.opens === "pull-request"
      ? await exec.runText(
          "gh",
          [
            "pr",
            "create",
            "--repo",
            prepared.repository,
            "--head",
            publication.branch,
            "--base",
            prepared.base,
            ...(draft ? ["--draft"] : []),
            "--title",
            requestTitle,
            "--body",
            body,
          ],
          { cwd: forgeCwd, credential },
        )
      : await exec.runText(
          "glab",
          [
            "mr",
            "create",
            "--repo",
            prepared.repositoryUrl,
            "--head",
            prepared.sourceRepository,
            "--source-branch",
            publication.branch,
            "--target-branch",
            prepared.base,
            "--draft",
            "--title",
            requestTitle,
            "--description",
            body,
            "--yes",
          ],
          { cwd: forgeCwd },
        );
  if (!created.ok)
    return {
      publication: {
        ...gitOutcome(created, draft ? "Opening the draft request" : "Opening the request"),
        pushed: true,
      },
      pushedHead: head,
    };
  const parsed = parsedRequest(created.data, publication.opens, prepared);
  if (!parsed)
    return {
      publication: {
        outcome: "not known",
        reason:
          "The branch was pushed, but the request URL was not returned. Read the forge before opening another request.",
        pushed: true,
      },
      pushedHead: head,
    };
  const request = copilot ? { ...parsed, draft } : parsed;
  return {
    publication: { outcome: "published", head, request },
    request,
    pushedHead: head,
    opened: true,
  };
}
