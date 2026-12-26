// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { AlertSource, CodeAlertFact, DependencyAlertFact, PastPrFact } from "../../facts.js";
import { forkPaths, openedAt, SEVERITY_ORDER } from "../../model/repos.js";
import { plainText } from "../../readings/index.js";
import { readOf } from "../read-of.js";
import { type AlertRow, alertRows } from "../service-security.js";
import type { ServicePart, ServiceRow, ServiceSection, ServiceView } from "@spi-code/contracts";
import type { ViewInput } from "./index.js";
import { oldestOf, type TabSection } from "./request-rows.js";

type Page = NonNullable<ServiceView["security"]>;
type Source = AlertRow["source"];
type Alert = AlertRow["alerts"][number];
type Read<T> = { read: boolean; at?: string | undefined; rows?: T[] | undefined };

const NAMES: Readonly<Record<Source, string>> = Object.freeze({ dependabot: "Dependabot alerts", code: "Code scanning alerts" });
const SOURCES = Object.freeze(Object.keys(NAMES)) as readonly Source[];
const GROUPS = Object.freeze([
  { id: "spi", label: "Shipped SPI code" },
  { id: "upstream", label: "Shipped upstream code" },
  { id: "tests", label: "Tests" },
] as const);
const FILES = 3;

const word = (text: string | undefined) => (text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}` : "");
const note = (text: string | undefined): ServicePart[] => (text ? [{ text }] : []);
const nameOf = ({ tool, number }: Alert) => `${tool} #${number}`;
const linkOf = (alert: Alert): NonNullable<ServiceRow["link"]> => ({ kind: "other", label: nameOf(alert), url: alert.url });

/** Each list's own read; a store saved before they were kept apart has the repository's one read for both. */
function alertReads({ facts, reads, line }: ViewInput): { dependabot: Read<DependencyAlertFact>; code: Read<CodeAlertFact> } {
  const { repo } = line.fork;
  const own = facts.securitySources?.[repo];
  const list = <T>(source: AlertSource<T> | undefined, rows: T[] | undefined): Read<T> =>
    source
      ? { read: !source.hidden && source.read.failure === undefined, at: source.read.retainedFrom, rows: source.rows }
      : { ...readOf(facts.security, reads.security, (r) => r.source === repo && r.object === "security", !!rows), rows };
  const alerts = facts.security.data?.[repo];
  return { dependabot: list(own?.dependabot, alerts?.dependabot), code: list(own?.code, alerts?.code) };
}

/** The severities of a row that has more than one, the alerts with none said so. */
function splitOf(alerts: readonly Alert[]): string | undefined {
  const pairs = [...SEVERITY_ORDER, undefined].flatMap((severity) => {
    const n = alerts.filter((alert) => alert.severity === severity).length;
    return n ? [`${n} ${severity ?? "no severity"}`] : [];
  });
  return pairs.length > 1 ? pairs.join(", ") : undefined;
}

/** One path whole; files under one module by name. */
function whereOf(alerts: readonly Alert[]): ServicePart[] {
  const paths = [...new Set(alerts.flatMap(({ path }) => path ?? []))];
  const [only] = paths;
  const at = (path: string) => (path.includes("/src/") ? path.indexOf("/src/") : path.lastIndexOf("/"));
  const modules = new Set(paths.map((path) => path.slice(0, Math.max(0, at(path)))));
  const [module] = modules;
  if (paths.length === 1 && !only?.includes("/src/")) return note(only);
  if (paths.length > FILES || modules.size > 1 || !module)
    return note(paths.length === 2 ? paths.join(", ") : paths.length ? `${paths.length} files` : undefined);
  return [{ text: module }, { text: paths.map((path) => path.slice(path.lastIndexOf("/") + 1)).join(", ") }];
}

const item = (lead: string, title: string | undefined) => (title ? [{ id: lead, lead, title }] : []);

/** A dependency alert's rule is its advisory; a rule's own severity stays apart from the alert's. */
function ruleOf({ summary, rule, ruleSeverity }: Alert) {
  if (summary) return [{ id: "Advisory", lead: "Advisory", title: plainText(summary), ...(rule ? { detail: rule } : {}) }];
  return [...item("Rule", rule), ...item("Rule severity", word(ruleSeverity))];
}

/** One alert opens to its rule and path; several open to each. */
function groupsOf({ alerts, detail, source }: AlertRow): NonNullable<ServiceRow["groups"]> {
  const [first] = alerts;
  if (!first) return [];
  const rule = source === "code" || detail ? ruleOf(first) : [];
  if (alerts.length === 1) return [{ id: "alert", items: [...rule, ...item("Path", first.path)] }];
  return [
    ...(rule.length ? [{ id: "rule", items: rule }] : []),
    {
      id: "alerts", items: alerts.map((alert) => {
        const at = openedAt(alert);
        return {
          id: nameOf(alert), link: linkOf(alert),
          title: [word(alert.severity), alert.path].filter(Boolean).join(" · "),
          ...(!detail && alert.summary
            ? { detail: [plainText(alert.summary), alert.rule].filter(Boolean).join(" · ") } : {}),
          ...(at ? { at } : {}),
        };
      }),
    },
  ];
}

function rowOf(row: AlertRow, held: boolean): ServiceRow {
  const { alerts, source, fix } = row;
  const [first] = alerts;
  const closed = new Map(alerts.flatMap(({ closedPr }) => (closedPr ? [[closedPr.url, closedPr] as const] : [])));
  const opened = alerts.map(openedAt);
  const at = opened.every(Boolean) ? oldestOf(opened) : undefined;
  const name = plainText(source === "code" ? row.title.replaceAll("`", "") : row.title.split(":").at(-1) ?? row.title);
  const notes = [
    ...note(splitOf(alerts)), ...note(row.detail && plainText(row.detail)), ...whereOf(alerts),
    ...note(fix === null ? "no fixed version" : undefined),
  ];
  return {
    id: row.id, part: word(row.severity), icon: "shield", what: fix ? `${name} → ${fix}` : name,
    ...(notes.length ? { notes } : {}),
    ...(closed.size ? { closed: [...closed.values()].map(({ number, url }) => ({ kind: "pr" as const, label: `PR #${number} closed`, url })) } : {}),
    status: [{ count: { n: alerts.length, atLeast: false }, word: "open" }],
    ...(first && alerts.length === 1 ? { link: linkOf(first) } : {}),
    ...(at ? { at } : {}),
    groups: groupsOf(row),
    ...(held ? { held: true as const } : {}),
  };
}

/** Security: every open alert by package or rule, shipped SPI code first, each list on its own read. */
export function securityPage(input: ViewInput, needs: readonly ServiceSection[]): Page {
  const { fork, facts, line, requests } = input;
  const lists = alertReads(input);
  const past = requests.past.rows.flatMap(({ fact }): PastPrFact[] => ("head" in fact ? [fact] : []));
  const paths = forkPaths(line.fork, facts.radar.data?.filters, facts.template.data?.synced);
  const rows = alertRows(
    { ...(lists.dependabot.rows ? { dependabot: lists.dependabot.rows } : {}), ...(lists.code.rows ? { code: lists.code.rows } : {}) },
    paths, past,
  );
  const claimed = new Set<string>();
  let tone: "bad" | "warn" | undefined;
  /** A critical shipped SPI row whose list was read tones the chip; it is Overview's where Overview's row is current. */
  const drawn = (row: AlertRow): ServiceRow => {
    const own = rowOf(row, !lists[row.source].read);
    if (row.group !== "spi" || row.severity !== "critical" || own.held) return own;
    const id = `security:${row.source}:${row.title.toLowerCase()}`;
    const section = needs.find((need) => need.rows.some((need) => need.id === id && !need.held));
    const shown = section?.id === "blocked" ? "bad" as const : "warn" as const;
    if (tone !== "bad") tone = shown;
    if (!section || claimed.has(id)) return own;
    claimed.add(id);
    return { ...own, id, ids: [own.id], tone: shown, item: id, tabs: ["overview"] };
  };
  const sections = GROUPS.flatMap(({ id, label }): TabSection[] => {
    const members = rows.filter((row) => row.group === id);
    if (!members.length) return [];
    const current = members.filter((row) => lists[row.source].read);
    const kept = members.filter((row) => !lists[row.source].read);
    const leads = (row: AlertRow) => id === "spi" && row.severity === "critical";
    const after = current.filter(leads).length;
    const leading = after < current.length ? kept.filter(leads) : [];
    const bands = (band: readonly AlertRow[]) => SOURCES.flatMap((source) => {
      const own = band.filter((row) => row.source === source).map(drawn);
      const { at } = lists[source];
      return own.length ? [{ text: `${NAMES[source]} not read`, ...(at ? { at } : {}), rows: own }] : [];
    });
    const held = [
      ...bands(leading).map((band) => ({ ...band, after })),
      ...bands(kept.filter((row) => !leading.includes(row))),
    ];
    return [{
      id, label: members.some(({ tooling }) => tooling) ? `${label} and tooling` : label,
      rows: current.map(drawn),
      ...(held.length ? { held } : {}),
    }];
  });
  const unread = SOURCES.filter((source) => !lists[source].read && !lists[source].rows?.length)
    .map((source): TabSection => ({ id: source, label: NAMES[source], gap: `${fork}'s ${NAMES[source]}`, rows: [] }));
  const n = rows.filter((row) => row.group !== "tests" && lists[row.source].read).reduce((sum, row) => sum + row.alerts.length, 0);
  return {
    chip: { open: { n, atLeast: SOURCES.some((source) => !lists[source].read) }, ...(tone ? { tone } : {}) },
    sections: [...sections, ...unread],
  };
}
