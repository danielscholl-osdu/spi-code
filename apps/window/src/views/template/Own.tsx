// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { TemplateRuns, ViewSnapshot } from "@spi-code/contracts";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { Relative, Row, Section, Status } from "../today/parts.js";
import { TodayTable } from "../today/Table.js";

const tone = (result: string) =>
  /^(failure|timed out|startup failure)$/.test(result)
    ? ("bad" as const)
    : result === "success"
      ? ("ok" as const)
      : /^(in progress|queued|pending|waiting)$/.test(result)
        ? ("work" as const)
        : undefined;

/** osdu-spi's own runs as core read them; a list core did not read says so, never "no runs". */
function Runs({ runs }: { runs: TemplateRuns | undefined }) {
  const state = runs?.state ?? "not-read";
  return (
    <section className="template-runs" aria-label="osdu-spi runs" data-state={state}>
      <h3>Runs</h3>
      {state === "not-read" ? (
        <p className="template-runs-quiet">⌀ osdu-spi's runs were not read.</p>
      ) : state === "empty" ? (
        <p className="template-runs-quiet">No runs on osdu-spi.</p>
      ) : (
        <div className="today-table">
          <Section id="runs">
            {runs?.rows.map((run) => (
              <Row
                key={run.id}
                data={{ "data-run": String(run.id) }}
                icon="refresh"
                tone={tone(run.result)}
                where={run.workflow}
                strong
                what={run.title ?? run.workflow}
                status={<Status pairs={[{ n: "", word: run.result, tone: tone(run.result) }]} />}
                open={<LinkPill link={{ kind: "run", label: "Run", url: run.url }} />}
                when={<Relative at={run.at} />}
              />
            ))}
          </Section>
        </div>
      )}
      {state === "partial" && <p className="template-runs-quiet">⌀ Older runs were not read.</p>}
    </section>
  );
}

/** osdu-spi's own pull requests and issues in the sections core gave them, then its runs. */
export function OwnWork({ snapshot }: { snapshot: ViewSnapshot }) {
  const visual = snapshot.briefing.places?.find(({ place }) => place === "engineering")?.visual;
  const runs = visual?.kind === "rollout" ? visual.runs : undefined;
  return (
    <section className="template-own" aria-label="osdu-spi">
      <h2>osdu-spi</h2>
      <TodayTable snapshot={snapshot} home="engineering" calm={null} />
      <Runs runs={runs} />
    </section>
  );
}
