// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect } from "vitest";

// One land run forks about 70 processes; on a machine loaded by parallel checks each can take
// over 100 ms. A hung land is still killed at the spawn budget and fails on result.error.
const landTimeout = 60_000;
export const testTimeout = landTimeout + 30_000;

export const id = "spicode-fixture";
export const branch = `bead/${id}`;
const assignee = "fixture-builder";
// Set this to a mutated copy of scripts/land to confirm a focused case notices the mutation.
const landSource =
  process.env.LAND_FIXTURE_SCRIPT ?? fileURLToPath(new URL("./land", import.meta.url));
const reviewHeadSource = fileURLToPath(new URL("./review-head", import.meta.url));
export const directories: string[] = [];
let template = "";
let base = "";
let behind = "";

// A fixture inherits only what bash and git need to start; everything else, exported bash
// functions and any git or bd setting included, comes from the fixture or not at all.
const inheritedNames =
  process.platform === "win32"
    ? ["SystemRoot", "SYSTEMDRIVE", "WINDIR", "ComSpec", "PATHEXT", "TEMP", "TMP"]
    : ["TMPDIR"];
const gitConfig = `[user]
\tname = Fixture Builder
\temail = fixture@example.test
[commit]
\tgpgsign = false
[maintenance]
\tauto = false
`;

// Gives a fixture directory its own home with the only git configuration the fixture reads.
function prepareHome(directory: string) {
  const home = join(directory, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".gitconfig"), gitConfig);
}

function hermeticEnv(directory: string): NodeJS.ProcessEnv {
  const home = join(directory, "home");
  const env: NodeJS.ProcessEnv = {};
  const inherited = (name: string) =>
    Object.keys(process.env).find((key) => key.toUpperCase() === name.toUpperCase());
  for (const name of inheritedNames) {
    const key = inherited(name);
    if (key !== undefined) env[key] = process.env[key];
  }
  const pathKey = inherited("PATH") ?? "PATH";
  env[pathKey] = [join(directory, "bin"), join(template, "bin"), process.env[pathKey]]
    .filter(Boolean)
    .join(delimiter);
  env.HOME = home;
  if (process.platform === "win32") env.USERPROFILE = home;
  env.XDG_CONFIG_HOME = join(home, ".config");
  env.GIT_CONFIG_GLOBAL = join(home, ".gitconfig");
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_ALLOW_PROTOCOL = "file";
  env.LAND_FIXTURE_STATE = toGitPath(join(directory, "state"));
  env.SPI_LAND_POLL = "0";
  return env;
}

const gitIn =
  (directory: string) =>
  (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      env: hermeticEnv(directory),
    }).trim();

// The commit a branch is at, read from its file where it has one: starting git is most of the cost
// of asking it.
function branchAt(gitDirectory: string, name: string) {
  const file = join(gitDirectory, "refs/heads", name);
  return existsSync(file)
    ? readFileSync(file, "utf8").trim()
    : gitIn(gitDirectory)(gitDirectory, "rev-parse", "--verify", `refs/heads/${name}`);
}

export function temporaryDirectory(prefix: string) {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

// Git for Windows writes long paths with forward slashes, while the temp directory can come back
// as an 8.3 short name with backslashes. Canonicalise with realpathSync.native, then write in
// git's form.
export function toGitPath(path: string, platform: NodeJS.Platform = process.platform) {
  return platform === "win32" ? path.replaceAll("\\", "/") : path;
}

export const pointers = [
  { file: ["bead", ".git"], suffix: "/main/.git/worktrees/bead" },
  { file: ["main", ".git", "worktrees", "bead", "gitdir"], suffix: "/bead/.git" },
] as const;

// Repoints a worktree pointer at a copy of the template. It keys on the suffix git wrote below
// the fixture directory, never on how the template's own path was spelled.
export function retarget(contents: string, suffix: string, directory: string) {
  const prefix = contents.startsWith("gitdir: ") ? "gitdir: " : "";
  const named = contents.slice(prefix.length).trimEnd();
  if (!named.replaceAll("\\", "/").endsWith(suffix)) {
    throw new Error(`pointer does not end in ${suffix}: ${contents}`);
  }
  return `${prefix}${directory}${suffix}${contents.slice(prefix.length + named.length)}`;
}

// Stand-ins read files and count calls with shell builtins only: on Windows every child
// process costs tens of milliseconds, and a landing calls bd and gh many times.
const stubPrelude = `set -eu
state=$LAND_FIXTURE_STATE
emit() { while IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < "$1"; }
count() { n=0; while IFS= read -r line; do case $line in "$1 "*) n=$((n + 1)) ;; esac; done < "$2"; }
`;

// The bd stand-in keeps its state in files under the fixture's state directory: bead.json, or
// beads/<id>.json for a queued bead, for show, update and close; list.json (or list.<n>.json for
// the nth list call) for list; slot, a directory, while a landing holds the merge slot; and
// slot-held, naming another holder, to make merge-slot acquire fail, until a check when
// slot-frees-on-check is there too. A command first runs the script named for it, such as
// during-close, once, and fails when that does. It logs every call.
const bdStub = `#!/bin/sh
${stubPrelude}printf '%s\\n' "$*" >> "$state/calls.log"
bead="$state/bead.json"
[ "$2" = ${id} ] || bead="$state/beads/$2.json"
rewrite() {
  filter=$1
  shift
  next=$(jq "$filter" "$bead" --args "$@")
  printf '%s\\n' "$next" > "$bead"
}
held() { IFS= read -r holder < "$state/slot-held" || :; }
if [ -e "$state/during-$1" ]; then
  sh "$state/during-$1"
  rm "$state/during-$1"
fi
case "$1" in
  show) emit "$bead" ;;
  list)
    count list "$state/calls.log"
    if [ -e "$state/list.$n.json" ]; then emit "$state/list.$n.json"; else emit "$state/list.json"; fi
    ;;
  merge-slot)
    if [ "$2" = check ]; then
      if [ -e "$state/slot-frees-on-check" ]; then rm "$state/slot-held" "$state/slot-frees-on-check"; fi
      if [ -e "$state/slot-held" ]; then
        held
        printf '{"available":false,"holder":"%s"}\\n' "$holder"
      elif [ -d "$state/slot" ]; then
        echo '{"available":false,"holder":"land"}'
      else
        echo '{"available":true,"holder":null}'
      fi
      exit 0
    fi
    if [ "$2" = acquire ] && [ -e "$state/slot-error" ]; then
      emit "$state/slot-error" >&2
      exit 1
    fi
    if [ "$2" = acquire ] && [ -e "$state/slot-frees-after" ]; then
      count "merge-slot acquire" "$state/calls.log"
      IFS= read -r frees < "$state/slot-frees-after" || :
      if [ "$n" -gt "$frees" ]; then exit 0; fi
    fi
    if [ "$2" = acquire ] && [ -e "$state/slot-held" ]; then
      held
      printf 'merge slot is held by %s\\n' "$holder" >&2
      exit 1
    fi
    if [ "$2" = acquire ]; then mkdir "$state/slot"; else rmdir "$state/slot" 2>/dev/null || :; fi
    ;;
  update)
    shift 2
    left=$#
    while [ "$left" -gt 0 ]; do
      [ "$1" = --set-metadata ] || { printf 'Unexpected bd update: %s\\n' "$*" >&2; exit 1; }
      pair=$2
      shift 2
      set -- "$@" "$pair"
      left=$((left - 2))
    done
    rewrite 'reduce $ARGS.positional[] as $pair (.;
      ($pair | index("=")) as $at | .metadata[$pair[:$at]] = $pair[$at + 1:])' "$@"
    ;;
  close) rewrite '.status = "closed"' ;;
  *) printf 'Unexpected bd command: %s\\n' "$*" >&2; exit 1 ;;
esac
`;

// The gh stand-in answers "run list" from gh.<n>.json for the nth such call, else gh.json, and
// logs every call. It knows nothing else, so any other use of gh fails the landing.
// With a ci directory it answers for the commit instead: from ci/<sha>.json, else with the run a
// pushed land branch started, which first runs ci/during once, and which fails when the commit
// holds every path in ci/red-with.
const ghStub = `#!/bin/sh
${stubPrelude}printf '%s\\n' "$*" >> "$state/gh.log"
landed_run() {
  commit="$*"
  commit=\${commit#*--commit }
  commit=\${commit%% *}
  if [ -e "$state/ci/$commit.json" ]; then emit "$state/ci/$commit.json"; return; fi
  started=
  while read -r ref at; do
    case "$ref $at" in "refs/heads/land/"*" $commit") started=\${ref#refs/heads/} ;; esac
  done < "$state/pushed.log"
  if [ -z "$started" ]; then echo '[]'; return; fi
  status=completed
  conclusion=success
  if [ -e "$state/ci/during" ]; then
    sh "$state/ci/during"
    rm "$state/ci/during"
    status=in_progress
    conclusion=
  elif [ -e "$state/ci/red-with" ]; then
    conclusion=failure
    while IFS= read -r path; do
      git --git-dir "$state/../origin" cat-file -e "$commit:$path" 2>/dev/null || conclusion=success
    done < "$state/ci/red-with"
  fi
  count "run rerun" "$state/gh.log"
  printf '[{"databaseId":7,"attempt":%s,"status":"%s","conclusion":"%s","headBranch":"%s","url":"https://ci.example.test/runs/7"}]\\n' \
    "$((n + 1))" "$status" "$conclusion" "$started"
}
case "$1 $2" in
  "run list")
    if [ -d "$state/ci" ]; then landed_run "$@"; exit 0; fi
    count "run list" "$state/gh.log"
    if [ -e "$state/gh.$n.json" ]; then emit "$state/gh.$n.json"; else emit "$state/gh.json"; fi
    ;;
  "run rerun") ;;
  *) printf 'Unexpected gh command: %s\\n' "$*" >&2; exit 1 ;;
esac
`;
export const run = (
  status: string,
  conclusion: string,
  headBranch = `land/${id}--abc-1-1`,
  attempt = 1,
) => ({
  databaseId: 7,
  attempt,
  status,
  conclusion,
  headBranch,
  url: "https://ci.example.test/runs/7",
});
const green = [run("completed", "success", branch)];

// Hooks for a fixture's origin. Each is linked in rather than copied, as the stand-ins are run from
// the template: macOS vets every new executable file at its first run, which takes longer than
// running it.
const hooks = {
  // Refuses every push to main.
  "pre-receive": `#!/bin/sh
while read -r _old _new ref; do
  [ "$ref" != refs/heads/main ] || { echo 'fixture origin rejects pushes to main' >&2; exit 1; }
done
`,
  // Records every ref origin receives, so a branch that came and went still shows.
  "post-receive": `#!/bin/sh
while read -r _old new ref; do echo "$ref $new" >> "$LAND_FIXTURE_STATE/pushed.log"; done
`,
};
function linkHook(remote: string, name: keyof typeof hooks) {
  const hook = join(remote, "hooks", name);
  rmSync(hook, { force: true });
  linkSync(join(template, "hooks", name), hook);
}

// A bare clone of the template's main, copied in as origin by the fixtures that have one.
const originSeed = "origin-seed";

function buildTemplate() {
  const directory = temporaryDirectory("spi-code-land-template-");
  const git = gitIn(directory);
  prepareHome(directory);
  const root = join(directory, "main");
  const bin = join(directory, "bin");
  const state = join(directory, "state");
  mkdirSync(root);
  mkdirSync(bin);
  mkdirSync(state);
  git(root, "init", "--quiet", "--template=", "-b", "main");
  mkdirSync(join(root, ".git/info"), { recursive: true });
  writeFileSync(join(root, ".git/info/exclude"), ".worktrees/\n");
  mkdirSync(join(root, "scripts"));
  copyFileSync(landSource, join(root, "scripts/land"));
  copyFileSync(reviewHeadSource, join(root, "scripts/review-head"));
  writeFileSync(
    join(root, "scripts/check"),
    `#!/bin/sh
echo "ran $*" >> "$LAND_FIXTURE_STATE/checks.log"
while [ -e "$LAND_FIXTURE_STATE/hold-checks" ]; do sleep 0.05; done
[ ! -e fails-check ]
`,
    { mode: 0o755 },
  );
  writeFileSync(join(root, "change.md"), "Initial content\n");
  git(root, "add", ".");
  git(
    root,
    "commit",
    "--quiet",
    "-m",
    "Historical commit\n\nCo-authored-by: Copilot <copilot@users.noreply.github.com>",
  );
  git(root, "worktree", "add", "--quiet", "-b", branch, join(directory, "bead"));
  const seed = join(directory, originSeed);
  git(directory, "clone", "--quiet", "--bare", "--template=", root, seed);
  mkdirSync(join(seed, "hooks"));
  writeFileSync(
    join(state, "bead.json"),
    JSON.stringify({
      id,
      status: "in_progress",
      assignee,
      labels: ["review:exempt"],
      metadata: {},
    }),
  );
  writeFileSync(join(state, "list.json"), "[]\n");
  writeFileSync(join(state, "calls.log"), "");
  writeFileSync(join(bin, "bd"), bdStub, { mode: 0o755 });
  writeFileSync(join(bin, "gh"), ghStub, { mode: 0o755 });
  mkdirSync(join(directory, "hooks"));
  for (const [name, script] of Object.entries(hooks))
    writeFileSync(join(directory, "hooks", name), script, { mode: 0o755 });
  writeFileSync(join(state, "gh.json"), JSON.stringify(green));
  writeFileSync(join(state, "gh.log"), "");
  base = git(root, "rev-parse", "main");
  return directory;
}

// Each test file builds its own template once and copies it for every case, so a case that
// lands, reviews or writes never sees another case's changes.
export function useLandFixtures() {
  beforeAll(() => {
    template = buildTemplate();
  }, testTimeout);

  afterAll(() => {
    for (const directory of [template, behind].filter(Boolean))
      rmSync(directory, { recursive: true, force: true });
    behind = "";
  });

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

export const templateDirectory = () => template;

export function relocate(directory: string) {
  for (const { file, suffix } of pointers) {
    const path = join(directory, ...file);
    const contents = retarget(readFileSync(path, "utf8"), suffix, toGitPath(directory));
    // Git for Windows marks the worktree's .git file hidden, and opening a hidden file for
    // overwrite fails with EPERM, so replace the file instead.
    unlinkSync(path);
    writeFileSync(path, contents);
  }
}

// What git itself makes of a relocated copy: the worktree's common directory and the
// worktrees the copy's main checkout lists.
export function resolved(directory: string) {
  const git = gitIn(directory);
  return {
    commonDir: realpathSync.native(
      git(join(directory, "bead"), "rev-parse", "--path-format=absolute", "--git-common-dir"),
    ),
    worktrees: git(join(directory, "main"), "worktree", "list", "--porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => realpathSync.native(line.slice("worktree ".length))),
  };
}

type Bead = {
  id: string;
  status: string;
  assignee: string;
  labels: string[];
  metadata: Record<string, string>;
};

export function fixture({ origin = false, from = template } = {}) {
  const directory = temporaryDirectory("spi-code-land-");
  directories.push(directory);
  const seed = join(template, originSeed);
  const shared = ["bin", "hooks", originSeed].map((name) => join(from, name));
  cpSync(from, directory, { recursive: true, filter: (source) => !shared.includes(source) });
  mkdirSync(join(directory, "bin"));
  const git = gitIn(directory);
  const root = join(directory, "main");
  const worktree = join(directory, "bead");
  const state = join(directory, "state");
  const remote = join(directory, "origin");
  const originUrl = toGitPath(remote);
  const config = join(root, ".git", "config");
  relocate(directory);
  if (from !== template) {
    const copied = toGitPath(join(from, "origin"));
    writeFileSync(config, readFileSync(config, "utf8").replace(copied, originUrl));
    linkHook(remote, "post-receive");
  } else if (origin) {
    cpSync(seed, remote, { recursive: true });
    appendFileSync(
      config,
      `[remote "origin"]\n\turl = ${originUrl}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
    );
  }
  const beadFile = join(state, "bead.json");
  const readBead = (): Bead => JSON.parse(readFileSync(beadFile, "utf8"));
  const writeBead = (bead: Bead) => writeFileSync(beadFile, JSON.stringify(bead));
  const tip = (where: "bead" | "main") =>
    branchAt(join(root, ".git"), where === "bead" ? branch : "main");
  let changes = 0;
  return {
    directory,
    base,
    branch,
    tip,
    originUrl,
    main: () => branchAt(join(root, ".git"), "main"),
    originMain: () => branchAt(remote, "main"),
    landedCommits: () => Number(git(root, "rev-list", "--count", `${base}..main`)),
    bead: readBead,
    // Records the review bead-review would: labels cleared and the given metadata merged in.
    review(metadata: Record<string, string>) {
      const bead = readBead();
      writeBead({ ...bead, labels: [], metadata: { ...bead.metadata, ...metadata } });
    },
    commit(message: string) {
      writeFileSync(join(worktree, "change.md"), `Change ${++changes}\n`);
      git(worktree, "commit", "--quiet", "--all", "-m", `${message}\nBead: ${id}`);
      return tip("bead");
    },
    // Commits one file on the bead branch, or on main when the neighbour is another landing.
    write(where: "bead" | "main", path: string, contents: string) {
      const cwd = where === "bead" ? worktree : root;
      mkdirSync(join(cwd, path, ".."), { recursive: true });
      writeFileSync(join(cwd, path), contents);
      git(cwd, "add", path);
      git(cwd, "commit", "--quiet", "-m", `docs: write ${path}\nBead: ${id}`);
      return tip(where);
    },
    rebase: () => git(worktree, "rebase", "--quiet", "main"),
    // What bead-review records, from the bead's worktree: pins and prints the reviewed commit.
    reviewHead: () =>
      execFileSync("bash", ["scripts/review-head", id], {
        cwd: worktree,
        encoding: "utf8",
        env: hermeticEnv(directory),
      }).trim(),
    amend(path: string, contents: string) {
      writeFileSync(join(worktree, path), contents);
      git(worktree, "commit", "--quiet", "--all", "--amend", "--no-edit");
      return tip("bead");
    },
    // Points a submodule entry at a commit, on main or on the bead, without a checkout.
    gitlink(where: "bead" | "main", path: string, commit: string) {
      const cwd = where === "bead" ? worktree : root;
      git(cwd, "update-index", "--add", "--cacheinfo", `160000,${commit},${path}`);
      git(cwd, "commit", "--quiet", "-m", `chore: point ${path}\nBead: ${id}`);
      return tip(where);
    },
    git: (...args: string[]) => git(root, ...args),
    // Runs a script once, just before the first git command whose arguments hold these words.
    beforeGit(words: string, script: string) {
      const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      const once = join(state, "before-git");
      writeFileSync(once, script);
      writeFileSync(
        join(directory, "bin/git"),
        `#!/bin/sh
case "$*" in
  *"${words}"*) if [ -e "${once}" ]; then mv "${once}" "${once}.ran"; sh "${once}.ran"; fi ;;
esac
exec "${real}" "$@"
`,
        { mode: 0o755 },
      );
    },
    refs: (pattern: string) => git(root, "for-each-ref", "--format=%(refname)", pattern),
    // The id reviews carried before scripts/review-head: the whole diff, context included.
    patchId() {
      const env = hermeticEnv(directory);
      const head = git(worktree, "rev-parse", "HEAD");
      const from = git(worktree, "merge-base", "main", head);
      const diff = execFileSync("git", ["-C", root, "diff", from, head], { env });
      const [patch = ""] = execFileSync("git", ["-C", root, "patch-id", "--verbatim"], {
        input: diff,
        encoding: "utf8",
        env,
      }).split(" ");
      return patch;
    },
    openMainBroken(ids: string[], call?: number) {
      const file = call === undefined ? "list.json" : `list.${call}.json`;
      writeFileSync(join(state, file), JSON.stringify(ids.map((bead) => ({ id: bead }))));
    },
    holdSlot: (holder: string) => writeFileSync(join(state, "slot-held"), holder),
    slotFreesOnCheck: () => writeFileSync(join(state, "slot-frees-on-check"), ""),
    slotHolder: () => readFileSync(join(state, "slot-held"), "utf8"),
    calls: (command: string) =>
      readFileSync(join(state, "calls.log"), "utf8")
        .split("\n")
        .filter((line) => line === command || line.startsWith(`${command} `)),
    checkRuns: () =>
      existsSync(join(state, "checks.log"))
        ? readFileSync(join(state, "checks.log"), "utf8").split("\n").filter(Boolean).length
        : 0,
    rejectPushes(reject: boolean) {
      if (reject) linkHook(remote, "pre-receive");
      else unlinkSync(join(remote, "hooks", "pre-receive"));
    },
    // What CI reports for the commit: on the nth "gh run list", or on every one without n.
    ci(runs: ReturnType<typeof run>[], call?: number) {
      writeFileSync(
        join(state, call === undefined ? "gh.json" : `gh.${call}.json`),
        JSON.stringify(runs),
      );
    },
    ghCalls: (command: string) =>
      readFileSync(join(state, "gh.log"), "utf8")
        .split("\n")
        .filter((line) => line.startsWith(command)),
    checks: () =>
      existsSync(join(state, "checks.log"))
        ? readFileSync(join(state, "checks.log"), "utf8").split("\n").filter(Boolean)
        : [],
    recordPushes() {
      writeFileSync(join(state, "pushed.log"), "");
      linkHook(remote, "post-receive");
    },
    pushed: () =>
      existsSync(join(state, "pushed.log"))
        ? readFileSync(join(state, "pushed.log"), "utf8").split("\n").filter(Boolean)
        : [],
    slotError: (message: string) => writeFileSync(join(state, "slot-error"), message),
    originRefs: () => git(directory, "--git-dir", remote, "for-each-ref", "--format=%(refname)"),
    slotFreesAfter: (attempts: number) =>
      writeFileSync(join(state, "slot-frees-after"), String(attempts)),
    land(env: Record<string, string> = {}, ...options: string[]) {
      return this.landBead(id, env, ...options);
    },
    landBead: (bead: string, env: Record<string, string> = {}, ...options: string[]) =>
      spawnSync("bash", ["scripts/land", ...options, bead], {
        cwd: root,
        encoding: "utf8",
        env: { ...hermeticEnv(directory), ...env },
        timeout: landTimeout,
      }),
    // Lands a bead beside others, without waiting for it.
    async startLanding(bead: string, cwd = root) {
      const child = spawn("bash", ["scripts/land", "--wait", bead], {
        cwd,
        env: { ...hermeticEnv(directory), SPI_LAND_POLL: "0.1", SPI_LAND_SLOT_TIMEOUT: "20" },
        timeout: landTimeout,
      });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      const [status] = await once(child, "close");
      return { status, output };
    },
    // From here CI answers for each commit: only those passed() names have a run, and those
    // pushed to a land branch, which fails when the commit holds every path in red.
    ciByCommit({ red = [], during = "" }: { red?: string[]; during?: string } = {}) {
      mkdirSync(join(state, "ci"), { recursive: true });
      if (red.length) writeFileSync(join(state, "ci/red-with"), `${red.join("\n")}\n`);
      if (during) writeFileSync(join(state, "ci/during"), during);
    },
    passed(commit: string, from = branch) {
      writeFileSync(
        join(state, "ci", `${commit}.json`),
        JSON.stringify([run("completed", "success", from)]),
      );
    },
    // Another reviewed, CI-passed bead whose landing waits its turn, unless told otherwise. A
    // landing removes the worktree of one kept in .worktrees.
    queue(
      name: string,
      {
        path = `${name}.md`,
        contents = `${name}\n`,
        message = `docs: write ${path}`,
        review = {},
        ci = true,
        polledAgo = 0,
        under = directory,
      }: {
        path?: string;
        contents?: string;
        message?: string;
        review?: Record<string, string>;
        ci?: boolean;
        polledAgo?: number;
        under?: string;
      } = {},
    ) {
      const bead = `spicode-${name}`;
      const cwd = join(under, name);
      const file = join(state, "beads", `${bead}.json`);
      const tickets = join(root, ".git/land-queue");
      const ticket = join(tickets, `${1_766_600_000_000_000 + readdir(tickets).length}-${bead}`);
      git(root, "worktree", "add", "--quiet", "-b", `bead/${bead}`, cwd, base);
      const commit = (to: string, text: string, subject: string) => {
        writeFileSync(join(cwd, to), text);
        git(cwd, "add", to);
        git(cwd, "commit", "--quiet", "-m", `${subject}\n\nBead: ${bead}`);
        return branchAt(join(root, ".git"), `bead/${bead}`);
      };
      const head = commit(path, contents, message);
      mkdirSync(join(state, "beads"), { recursive: true });
      const metadata = {
        "build.provider": "anthropic",
        "review.provider": "openai",
        "review.verdict": "pass",
        "review.head": head,
        ...review,
      };
      writeFileSync(
        file,
        JSON.stringify({ id: bead, status: "in_progress", assignee, labels: [], metadata }),
      );
      if (ci) this.passed(head, `bead/${bead}`);
      mkdirSync(tickets, { recursive: true });
      writeFileSync(ticket, "");
      backdate(ticket, polledAgo);
      return {
        id: bead,
        cwd,
        file,
        head,
        ticket,
        commit,
        waits: () => existsSync(ticket),
        bead: (): Bead => JSON.parse(readFileSync(file, "utf8")),
        update: (change: Partial<Bead>) =>
          writeFileSync(
            file,
            JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...change }),
          ),
        branch: () => branchAt(join(root, ".git"), `bead/${bead}`),
      };
    },
    // The files each commit of main added since the template, oldest first.
    history: () =>
      git(root, "log", "--reverse", "--format=", "--name-only", `${base}..main`)
        .split("\n")
        .filter(Boolean),
    state: (file: string) => join(state, file),
    root,
  };
}

const readdir = (path: string) => (existsSync(path) ? readdirSync(path) : []);

// Moves a file's time back, and returns it. Counted from the time the file has, because scripts
// read the machine's clock and the shifted pass moves only this process's.
export function backdate(file: string, milliseconds: number) {
  const time = statSync(file).mtimeMs - milliseconds;
  utimesSync(file, time / 1000, time / 1000);
  return time;
}

// A bare repository outside every fixture, which no land run may touch.
export function outsideCanary() {
  const path = temporaryDirectory("spi-code-land-canary-");
  directories.push(path);
  prepareHome(path);
  const git = gitIn(path);
  git(path, "init", "--quiet", "--bare", "--template=");
  return { path, url: toGitPath(path), refs: () => git(path, "--git-dir", path, "for-each-ref") };
}

// Runs with variables set in this process, as a caller's shell would hand them to the test.
export function withInheritedEnv<T>(variables: Record<string, string>, run: () => T): T {
  const saved = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]));
  Object.assign(process.env, variables);
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export type Fixture = ReturnType<typeof fixture>;
export type Rider = ReturnType<Fixture["queue"]>;

// Builds what behindMain copies, once for a test file that asks for it.
function buildBehind() {
  const repo = fixture({ origin: true });
  directories.splice(directories.indexOf(repo.directory), 1);
  repo.recordPushes();
  repo.write("main", "neighbour.md", "neighbour\n");
  repo.git("push", "--quiet", "origin", "main");
  repo.ciByCommit();
  const head = repo.write("bead", "self.md", "self\n");
  repo.passed(head);
  repo.review({
    "build.provider": "anthropic",
    "review.provider": "openai",
    "review.verdict": "pass",
    "review.head": head,
  });
  return repo.directory;
}

// A reviewed bead CI passed, now behind a neighbour's landing, so its rebase needs a new run.
export function behindMain(ci?: Parameters<Fixture["ciByCommit"]>[0]) {
  behind ||= buildBehind();
  const repo = fixture({ from: behind });
  repo.ciByCommit(ci);
  return { repo, head: repo.tip("bead") };
}

// Adds patterns to what git ignores in every checkout of the fixture.
export const ignore = (repo: Fixture, ...patterns: string[]) =>
  appendFileSync(join(repo.root, ".git/info/exclude"), `${patterns.join("\n")}\n`);
type Result = ReturnType<Fixture["land"]>;

// A refusal at the last look comes after the landing was written down on the bead.
export function expectRefused(repo: Fixture, result: Result, reason: string, written = false) {
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain(reason);
  expect(repo.main()).toBe(repo.base);
  expect(repo.calls("update")).toHaveLength(written ? 1 : 0);
  expect(repo.calls("close")).toEqual([]);
  expect(repo.bead().status).toBe("in_progress");
}

export function expectLanded(repo: Fixture, result: Result, head: string) {
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("landed as");
  expect(repo.main()).toBe(head);
  expect(repo.bead().status).toBe("closed");
  expect(repo.bead().metadata).toMatchObject({ "land.sha": head, "land.from": head });
  expect(repo.calls("close")).toEqual([
    expect.stringMatching(
      new RegExp(`^close ${id} --actor ${assignee} --reason Landed [0-9a-f]+$`),
    ),
  ]);
}
