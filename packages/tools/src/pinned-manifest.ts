// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

// Keep in sync with ../manifest.json; manifest.test.ts checks the packaged copy.
export const pinnedManifest = {
  git: {
    version: "2.56.1-windows.2",
    portable: {
      url: "https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/PortableGit-2.56.1.2-64-bit.7z.exe",
      sha256: "61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391",
    },
    minimal: {
      url: "https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip",
      sha256: "e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28",
    },
  },
  tools: [
    {
      tool: "gh",
      version: "2.107.0",
      platforms: {
        "darwin-arm64": {
          url: "https://github.com/cli/cli/releases/download/v2.107.0/gh_2.107.0_macOS_arm64.zip",
          sha256: "91e143fc21df77ec3130b7e68711f71075dd6aae330296f25fc8819a2f574fbe",
        },
        "win32-x64": {
          url: "https://github.com/cli/cli/releases/download/v2.107.0/gh_2.107.0_windows_amd64.zip",
          sha256: "c3614688f33174151507c695fecdcf6cb66455106a6c6bcd765d6b1ef71c2135",
        },
      },
    },
    {
      tool: "glab",
      version: "1.139.0",
      platforms: {
        "darwin-arm64": {
          url: "https://gitlab.com/gitlab-org/cli/-/releases/v1.139.0/downloads/glab_1.139.0_darwin_arm64.tar.gz",
          sha256: "29d99245accde3b4d20db2ca4cff3f5cb52fa53dde7622ea1582475fc6efee84",
        },
        "win32-x64": {
          url: "https://gitlab.com/gitlab-org/cli/-/releases/v1.139.0/downloads/glab_1.139.0_windows_amd64.zip",
          sha256: "6668911d0648885488a1d3dbd3a5324e8ac55a993c55013bb498b6feb9e3d4a8",
        },
      },
    },
  ],
};
