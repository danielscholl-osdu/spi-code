// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import type { ServiceRow, ServiceView, ViewSnapshot } from "@spi-code/contracts";

export const LISTS_SERVICE = "storage";

const repo = `https://github.com/Azure/osdu-spi-${LISTS_SERVICE}`;
const AT = "2026-10-05T14:01:00.000Z";
const alert = (number: number, dependabot: boolean) => ({
  kind: "other" as const,
  label: `${dependabot ? "Dependabot" : "CodeQL"} #${number}`,
  url: `${repo}/security/${dependabot ? "dependabot" : "code-scanning"}/${number}`,
});
function row(
  id: string,
  part: string,
  what: string,
  notes: string,
  alerts: readonly [number: number, path: string][],
  closed?: number,
): ServiceRow {
  const dependabot = id.includes(":dep:");
  const [only, ...more] = alerts;
  return {
    id,
    part,
    icon: "shield",
    what,
    notes: [{ text: notes }],
    status: [{ count: { n: alerts.length, atLeast: false }, word: "open" }],
    ...(only && !more.length ? { link: alert(only[0], dependabot) } : {}),
    ...(closed
      ? { closed: [{ kind: "pr", label: `PR #${closed} closed`, url: `${repo}/pull/${closed}` }] }
      : {}),
    at: AT,
    groups: [
      {
        id: "alerts",
        items: alerts.map(([number, path]) => ({
          id: `${number}`,
          link: alert(number, dependabot),
          title: `${part} · ${path}`,
          at: AT,
        })),
      },
    ],
  };
}
const provider = "provider/storage-azure";
const GROUP = "spi:code:CodeQL:java/spring-disabled-csrf-protection";
export const SECURITY_GROUP = { id: GROUP, links: [3, 2].map((n) => alert(n, false).url) };

/** The Nov 6 sweep read no alerts, so the Security capture gets one fork with alerts in all three groups. */
const SECURITY: NonNullable<ServiceView["security"]> = {
  chip: { open: { n: 4, atLeast: false } },
  sections: [
    {
      id: "spi",
      label: "Shipped SPI code",
      rows: [
        row(
          GROUP,
          "High",
          "Disabled Spring CSRF protection",
          `${provider} · AADSecurityConfig.java, AzureIstioSecurityConfig.java`,
          [
            [3, `${provider}/src/main/java/AADSecurityConfig.java`],
            [2, `${provider}/src/main/java/AzureIstioSecurityConfig.java`],
          ],
        ),
        row(
          "spi:code:CodeQL:java/tainted-arithmetic",
          "High",
          "User-controlled data in arithmetic expression",
          `${provider} · QueryRepository.java`,
          [[5, `${provider}/src/main/java/QueryRepository.java`]],
        ),
      ],
    },
    {
      id: "upstream",
      label: "Shipped upstream code",
      rows: [
        row(
          "upstream:code:CodeQL:java/log-injection",
          "Medium",
          "Log Injection",
          "storage-core · ReplayService.java",
          [[6, "storage-core/src/main/java/ReplayService.java"]],
        ),
      ],
    },
    {
      id: "tests",
      label: "Tests",
      rows: [
        row(
          "tests:dep:org.apache.commons:commons-lang3",
          "Medium",
          "commons-lang3 → 3.18.0",
          "Uncontrolled recursion on long inputs · testing/storage-test-core/pom.xml",
          [[22, "testing/storage-test-core/pom.xml"]],
          54,
        ),
      ],
    },
  ],
};

export function withServiceLists(snapshot: ViewSnapshot): ViewSnapshot {
  const services = snapshot.services?.map((entry) =>
    entry.service === LISTS_SERVICE && entry.view
      ? { ...entry, view: { ...entry.view, security: SECURITY } }
      : entry,
  );
  assert(
    services?.some((entry) => entry.view?.security === SECURITY),
    `The Nov 6 projection must carry ${LISTS_SERVICE}'s lists`,
  );
  return { ...snapshot, services };
}
