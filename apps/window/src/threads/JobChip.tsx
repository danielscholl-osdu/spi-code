// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { chipParts, type JobSummary, runningWords } from "@spi-code/contracts";
import { useNow } from "../components/evidence/useNow.js";
import { Icon } from "../components/icons/Icon.js";
import { JobParts } from "./JobParts.js";
import { Spinner } from "./parts.js";

/** The jobs that run while nothing else on screen shows them; it opens the card. */
export function JobChip({ jobs, onCard }: { jobs: readonly JobSummary[]; onCard(): void }) {
  const now = useNow(1000);
  if (!jobs.length) return null;
  const parts = chipParts(jobs, now);
  return (
    <button
      type="button"
      className="job-chip"
      aria-label={`${parts.map(({ text }) => text).join("")} · show card`}
      title={runningWords(jobs)}
      onClick={onCard}
    >
      <Spinner />
      <span className="job-chip-words">
        <JobParts parts={parts} dots={false} /> ·
      </span>
      <span className="job-chip-show">Show card</span>
      <Icon name="chevR" size={12} />
    </button>
  );
}
