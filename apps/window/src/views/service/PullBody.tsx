// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServicePull } from "@spi-code/contracts";
import { Group } from "../upstream/Rows.js";

type OpenPull = Extract<ServicePull, { state: "open" }>;

function reviewersText({ reviewers, reviewersCut }: OpenPull): string {
  if (!reviewers || (reviewersCut && reviewers.length === 0)) return "not read";
  if (reviewers.length === 0) return "none";
  return `${reviewers.join(", ")}${reviewersCut ? " · partial" : ""}`;
}

function checksText({ state, passed, skipped, failed }: OpenPull["checks"]): string {
  const words = [
    failed.length > 0 && `${failed.join(", ")} failed`,
    passed > 0 && `${passed} passed`,
    state !== null && skipped && `${skipped} skipped`,
    state === "pending" && "pending",
    state === null &&
      (skipped === undefined
        ? "not read"
        : skipped > 0
          ? `${skipped} skipped`
          : "No checks reported"),
  ];
  return words.filter(Boolean).join(" · ");
}

/** One pull request's facts, as every tab's opened row shows them. */
export function PullBody({ pr, under }: { pr: OpenPull; under: boolean }) {
  const { companion } = pr;
  const lines: [lead: string, title: string][] = [
    ["Author", pr.author ?? "not read"],
    ["Branch", `${pr.head} into ${pr.base}`],
    ["Reviewers", reviewersText(pr)],
    ["Checks", checksText(pr.checks)],
    ...(pr.labels.length > 0 ? [["Labels", pr.labels.join(", ")] as [string, string]] : []),
  ];
  return (
    <Group
      what=""
      group={{
        id: "pull",
        ...(under ? { label: `PR #${pr.number}` } : {}),
        items: [
          ...lines.map(([lead, title]) => ({ id: lead, lead, title })),
          ...(companion
            ? [
                {
                  id: "issue",
                  title: "Tracking issue",
                  link: {
                    kind: "issue" as const,
                    label: `Issue #${companion.number}`,
                    url: companion.url,
                  },
                },
              ]
            : []),
        ],
      }}
    />
  );
}
