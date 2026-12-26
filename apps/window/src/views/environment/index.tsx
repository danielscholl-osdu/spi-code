// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { Reading, RepoLine } from "@spi-code/contracts";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useStore } from "zustand";
import {
  navigate,
  type OpenSelection,
  openSelection,
  routeHash,
  routeLabel,
  setOpenSelection,
  takeReturnFocus,
  useOpenSelection,
} from "../../app/navigation.js";
import { treeServices } from "../../app/queue.js";
import { SectionEvidence } from "../../components/evidence/SectionEvidence.js";
import { Icon } from "../../components/icons/Icon.js";
import { LinkPill } from "../../components/kit/LinkPill.js";
import { Place, type PlaceProps } from "../../components/place/Place.js";
import { Popover } from "../../components/popover/Popover.js";
import { RepositoryMenu, RepositoryMenuLine } from "../../components/repository/RepositoryMenu.js";
import { watchStore } from "../../store/watch.js";
import { plainTitle } from "../../text.js";
import { WhenText, whenText } from "../../time.js";
import { ActivityLegend, ActivityRow, activityView } from "./activity.js";
import { BorrowDays, BorrowRows, DayCell } from "./borrows.js";
import { environmentOpening, STACK } from "./opening.js";
import { type Day, dayNames, daysOf, missedIn, rangeOf, WEEK, within } from "./range.js";
import {
  eventKey,
  eventText,
  eventWhen,
  fixed,
  hourTicks,
  LABEL_PX,
  pctOf,
  place,
  stateWord,
  TIER_PX,
  TRACK_MIN_PX,
} from "./timeline.js";
import "./environment.css";
import { StackTable, stackRowIds, stackRowOf } from "./stack-work.js";

const repositoryLinePointer = (repoIndex: number, sectionIndex: number, lineIndex: number) =>
  `/briefing/repositories/rows/${repoIndex}/sections/${sectionIndex}/lines/${lineIndex}`;

function LineReading({ line, upstream }: { line: RepoLine; upstream: string | undefined }) {
  return (
    <>
      <span className="env-repo-tag" data-tone={line.tone}>
        {line.tag}
      </span>
      <span>
        <span className="env-repo-line-text">{plainTitle(line.text)}</span>
        {line.sub && <small>{plainTitle(line.sub)}</small>}
        {line.upstream && upstream && <small>{upstream}</small>}
      </span>
    </>
  );
}

/** What takes focus once the next range draws: the way back into 7 days, or the day's heading. */
let pendingFocus: string | undefined;
const HEADING_PX = 72;

// A missed nightly is drawn about as long as a smoke run takes.
const MISSED_SLOT_MS = 30 * 60_000;

const NO_READING: Reading = { anchor: { kind: "environment" }, content: null };

const keyOf = ({ kind, id }: OpenSelection) => `${kind}~${id}`;

/** What the open selection hangs under: the control clicked for it, else the first one that opens it. */
function anchorOf(
  root: HTMLElement | null,
  key: string,
  clicked: { key: string; element: HTMLElement } | null,
): HTMLElement | null {
  if (!root) return null;
  if (clicked?.key === key && clicked.element.isConnected && root.contains(clicked.element))
    return clicked.element;
  const opens = [...root.querySelectorAll<HTMLElement>("[data-opens]")];
  const own = opens.find((element) => element.dataset.opens === key);
  if (own) return own;
  if (!key.startsWith("item~")) return null;
  const id = key.slice(5);
  if (tableRowOf(root, id)) return null;
  return (
    [...root.querySelectorAll<HTMLElement>("[data-inspect]")].find(
      (element) => element.dataset.inspect === id,
    ) ?? null
  );
}

/** The Stack table's row that opens an item in place, so no popover opens for it. */
const tableRowOf = (root: HTMLElement, id: string) =>
  [...root.querySelectorAll<HTMLElement>(".today-table .yours-row")].find(
    ({ dataset }) => dataset.itemId === id || dataset.memberIds?.split(" ").includes(id),
  );

export default function Environment({
  store = watchStore,
  range: routeRange,
}: {
  store?: typeof watchStore;
  range?: string | undefined;
}) {
  const dayHeading = useId();
  const snapshot = useStore(store, (state) => state.snapshot);
  const body = snapshot?.body;
  // A snapshot saved before core sent the place's words stays not read until the next projection.
  const env = body?.briefing.environment.words ? body.briefing.environment : undefined;
  const range = env ? rangeOf(env, routeRange) : undefined;
  const marked = useOpenSelection();
  const rline = marked?.kind === "rline" ? marked.id : undefined;
  const rlineFocus = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!body || rline === undefined) return;
    const row = stackRowOf(body, rline);
    rlineFocus.current = row?.kind === "item" ? keyOf(row) : undefined;
    setOpenSelection(row);
  }, [body, rline]);
  const opening = env ? environmentOpening(body, marked, range) : undefined;
  const markedKey = marked && keyOf(marked);
  const pane = useRef<HTMLDivElement>(null);
  const clicked = useRef<{ key: string; element: HTMLElement } | null>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [repositoryAnchor, setRepositoryAnchor] = useState<HTMLButtonElement | null>(null);
  const menuOpen = marked?.kind === "repository";
  const repositoryOpen = menuOpen || marked?.kind === "repository-line";
  const popoverAnchor = repositoryOpen ? repositoryAnchor : anchor;
  const opened = opening !== undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new snapshot redraws the anchors.
  useLayoutEffect(() => {
    setAnchor(
      markedKey && opened && !repositoryOpen
        ? anchorOf(pane.current, markedKey, clicked.current)
        : null,
    );
  }, [markedKey, opened, body, repositoryOpen]);
  // An old Repositories selection opens its action row as Backlog opens its row: focus on the row.
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new snapshot redraws the rows.
  useEffect(() => {
    if (!markedKey || rlineFocus.current !== markedKey) return;
    const row = pane.current && tableRowOf(pane.current, markedKey.slice("item~".length));
    const head = row?.querySelector<HTMLElement>(".yours-head-button");
    if (!head) return;
    rlineFocus.current = undefined;
    head.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: "nearest" });
  }, [markedKey, body]);
  const close = useCallback(() => setOpenSelection(null), []);
  const toggle = (selection: OpenSelection, element: HTMLElement) => {
    const key = keyOf(selection);
    clicked.current = { key, element };
    setOpenSelection(markedKey === key ? null : selection);
  };
  // Keep duration text deterministic for the snapshot rather than ticking on the renderer clock.
  const now = new Date(env ? Date.parse(env.to) : 0);
  const opener = (selection: OpenSelection) => ({
    "data-opens": keyOf(selection),
    "aria-haspopup": "dialog" as const,
    "aria-expanded": markedKey === keyOf(selection),
    onClick: (event: { currentTarget: HTMLElement }) => toggle(selection, event.currentTarget),
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: Focus moves once the new range has drawn.
  useEffect(() => {
    const returned = takeReturnFocus();
    if (pendingFocus) pane.current?.querySelector<HTMLElement>(pendingFocus)?.focus();
    else if (returned) pane.current?.querySelector<HTMLElement>(".env-section-label")?.focus();
    pendingFocus = undefined;
  }, [routeRange]);
  const openDay = (day: Day) => {
    pendingFocus = ".env-back";
    navigate({ kind: "environment", range: day.key });
  };
  const back = () => {
    pendingFocus = `.env-day-heading[data-day="${range?.day?.key}"]`;
    navigate({ kind: "environment", range: WEEK });
  };
  const reading =
    (env && body?.readings.find(({ anchor }) => anchor.kind === "environment")) || NO_READING;
  const { from, to } = range ?? { from: 0, to: 0 };
  const words = env?.words;
  const activity = env && activityView(env, from, to);
  const lanes =
    env?.lanes.flatMap((lane, index) =>
      activity && lane.id === "holds"
        ? []
        : [
            {
              lane,
              pointer: `/briefing/environment/lanes/${index}`,
              placed: place(
                lane.events.filter(
                  ({ start, end }) => range && within(range, start, end, now.getTime()),
                ),
                from,
                to,
                !range?.week,
              ),
            },
          ],
    ) ?? [];
  const repositories = body?.briefing.repositories.rows ?? [];
  const repositoryIndex = repositories.findIndex((row) => row.name === STACK);
  const repository = repositories[repositoryIndex];
  const repositoryPointer = `/briefing/repositories/rows/${repositoryIndex}`;
  const sections =
    repository?.sections.map((section, sectionIndex) => ({
      ...section,
      lines: section.lines.map((line, lineIndex) => ({
        line,
        pointer: repositoryLinePointer(repositoryIndex, sectionIndex, lineIndex),
      })),
    })) ?? [];
  const repositoryMenu = (
    <RepositoryMenu
      name={repository?.name ?? STACK}
      repo={repository?.repo}
      className="env-repository-name"
      title={words?.repository}
      triggerRef={setRepositoryAnchor}
      open={menuOpen}
      onOpenChange={(open) => {
        if (open && repository) setOpenSelection({ kind: "repository", id: repository.name });
        else if (!open && openSelection()?.kind === "repository") setOpenSelection(null);
      }}
      mark={
        (repository?.tone === "warn" || repository?.tone === "bad") && (
          <span className="env-repository-dot" data-tone={repository.tone} aria-hidden="true" />
        )
      }
    >
      {repository && (
        <div className="env-repository">
          {body && <SectionEvidence evidence={body} prefixes={[repositoryPointer]} />}
          {repository.title && (
            <p data-tone={repository.tone} data-pointer={`${repositoryPointer}/title`}>
              {plainTitle(repository.title)}
            </p>
          )}
          {repository.sub && <p className="env-muted">{plainTitle(repository.sub)}</p>}
          {sections.map((section) => (
            <div className="env-repo-section" key={section.title} data-weight={section.weight}>
              <h3>
                {section.title}{" "}
                <small>
                  {section.count}
                  {section.rest}
                </small>
              </h3>
              {section.lines.map(({ line, pointer }) => {
                const id = line.id;
                return id ? (
                  <RepositoryMenuLine
                    className="env-repo-line"
                    key={pointer}
                    data-pointer={pointer}
                    data-opens={keyOf({ kind: "repository-line", id })}
                    onOpen={() => setOpenSelection({ kind: "repository-line", id })}
                  >
                    <LineReading line={line} upstream={words?.upstream} />
                  </RepositoryMenuLine>
                ) : (
                  <div className="env-repo-line" key={pointer} data-pointer={pointer}>
                    <LineReading line={line} upstream={words?.upstream} />
                  </div>
                );
              })}
            </div>
          ))}
          {repository.note && <p className="env-muted">{repository.note}</p>}
        </div>
      )}
    </RepositoryMenu>
  );
  const status = env?.status;
  const statusGroup = env && (status || env.up || env.lastReset) && (
    <span className="env-status-group">
      {status && (
        <span className="env-state" data-state={status.state}>
          <i aria-hidden="true" />
          <span className="env-state-label">{status.label}</span>
          {status.length && <span className="env-state-length">{status.length}</span>}
          {(status.reason || status.live?.length) && (
            <span className="env-state-why">
              {" \u00b7 "}
              {status.reason && (
                <WhenText text={status.reason} parts={status.reasonParts} now={now.getTime()} />
              )}
              {status.live?.map(({ id, fork }, index) => {
                const open = opener({ kind: "borrow", id });
                return (
                  <span key={fork}>
                    {index > 0 && ", "}
                    <button
                      type="button"
                      {...open}
                      onClick={(event) => {
                        if (range?.week || range?.day) navigate({ kind: "environment" });
                        open.onClick(event);
                      }}
                    >
                      {fork}
                    </button>
                  </span>
                );
              })}
            </span>
          )}
        </span>
      )}
      {env.up && (
        <span
          className="env-up"
          title={env.up.title && whenText(env.up.title, now.getTime())}
          data-not-read={env.up.notRead}
        >
          {env.up.text}
          {env.up.notRead && <Icon name="alert" size={13} stroke={2} />}
        </span>
      )}
      {env.up && env.lastReset && (
        <span className="env-sep" aria-hidden="true">
          {"\u00b7"}
        </span>
      )}
      {env.lastReset && (
        <span
          className="env-last-reset"
          title={env.lastReset.title && whenText(env.lastReset.title, now.getTime())}
          data-tone={env.lastReset.tone}
        >
          {env.lastReset.text}
        </span>
      )}
    </span>
  );
  const title = (
    <>
      {repositoryMenu}
      {env?.version && <span className="env-version">{env.version}</span>}
      {statusGroup}
    </>
  );
  const placeOf = (
    extra: Pick<PlaceProps, "actions" | "tiles" | "belowTiles" | "readingLead"> = {},
  ) => (
    <Place
      {...extra}
      groups={[]}
      freshShown={body ? stackRowIds(body, reading) : undefined}
      name={words?.place ?? routeLabel({ kind: "environment" })}
      reading={
        reading.content ? { ...reading, content: { ...reading.content, folded: null } } : reading
      }
      snapshot={body}
      services={treeServices(body?.tree)}
      onNavigate={navigate}
    />
  );
  if (!body || !env || !range)
    return (
      <div className="environment" data-view-pane="environment" ref={pane}>
        {placeOf({ actions: title })}
        {body && <StackTable snapshot={body} reading={reading} placeUnread={!env} />}
      </div>
    );
  const days = daysOf(env);
  const ticks = range.week
    ? days.slice(1).map(({ start }) => ({ at: start, major: true, text: "" }))
    : hourTicks(from, to).map((tick) => ({
        ...tick,
        major: new Date(tick.at).getHours() % 2 === 0,
      }));
  const timeline = (activity || env.lanes.length > 0 || env.forksNote || env.borrows?.length) && (
    <section className="env-day" aria-labelledby={dayHeading}>
      <div className="env-range-head">
        <div className="env-range-title">
          {range.day && (
            <button type="button" className="env-back" onClick={back}>
              {`\u2039 ${words?.weekSwitch ?? ""}`}
            </button>
          )}
          <h3 className="env-section-label" id={dayHeading} tabIndex={-1}>
            {range.label}
          </h3>
        </div>
        <fieldset className="env-range" aria-label={words?.range}>
          <button
            type="button"
            aria-pressed={!range.week && !range.day}
            onClick={() => navigate({ kind: "environment" })}
          >
            {words?.daySwitch}
          </button>
          <button
            type="button"
            aria-pressed={!!range.week}
            onClick={() => navigate({ kind: "environment", range: WEEK })}
          >
            {words?.weekSwitch}
          </button>
        </fieldset>
      </div>
      <SectionEvidence evidence={body} prefixes={["/briefing/environment/lanes"]} />
      <div className="env-scroll">
        <div
          className="env-timeline"
          style={
            {
              minWidth: TRACK_MIN_PX,
              "--env-label-width": `${LABEL_PX}px`,
              "--env-after-label": `${LABEL_PX + 6}px`,
            } as CSSProperties
          }
        >
          <div className="env-grid" aria-hidden="true">
            {range.to === now.getTime() && <span className="env-now" />}
            {ticks.map((tick) => (
              <span
                key={tick.at}
                className={`env-tick${tick.major ? " major" : ""}`}
                style={{ left: `${fixed(pctOf(tick.at, from, to))}%` }}
              />
            ))}
          </div>
          <div className="env-row env-axis" aria-hidden={range.week ? undefined : true}>
            <div />
            <div className="env-track">
              {range.week
                ? days.map((day) => (
                    <DayCell key={day.key} day={day} from={from} to={to} px={HEADING_PX}>
                      <button
                        type="button"
                        className="env-day-heading"
                        data-day={day.key}
                        data-from={env.days?.find(({ day: key }) => key === day.key)?.from}
                        aria-label={dayNames(day).long}
                        onClick={() => openDay(day)}
                      >
                        {dayNames(day).short}
                      </button>
                    </DayCell>
                  ))
                : ticks
                    .filter((tick) => {
                      const left = pctOf(tick.at, from, to);
                      return left > 2 && left < 98 && tick.major;
                    })
                    .map((tick) => (
                      <span
                        className="env-hour"
                        key={tick.at}
                        style={{ left: `${fixed(pctOf(tick.at, from, to))}%` }}
                      >
                        {tick.text}
                      </span>
                    ))}
            </div>
          </div>
          {activity && (
            <ActivityRow view={activity} from={from} to={to} opener={opener} week={range.week} />
          )}
          {range.week && <BorrowDays env={env} days={days} from={from} to={to} onOpen={openDay} />}
          {lanes.map(({ lane, pointer, placed }) => {
            const tiers = Math.max(1, ...placed.map((p) => p.tier + 1));
            return (
              <div className="env-row" key={lane.id} data-lane={lane.id}>
                <div className="env-lane-label" data-pointer={pointer}>
                  {lane.label}
                  {lane.cadence && <small className="env-cadence">{lane.cadence}</small>}
                </div>
                <div className="env-track" style={{ height: tiers * TIER_PX + 10 }}>
                  {missedIn(lane, range, now.getTime()).map((at) => {
                    const left = pctOf(Date.parse(at), from, to);
                    const right = pctOf(Date.parse(at) + MISSED_SLOT_MS, from, to);
                    return (
                      <span
                        className="env-missed"
                        key={at}
                        data-missed={at}
                        aria-hidden="true"
                        style={{ left: `${fixed(left)}%`, width: `${fixed(right - left)}%` }}
                      />
                    );
                  })}
                  {placed.map((p) => {
                    const key = eventKey(lane, p.e);
                    const name = [
                      `${lane.label} ${p.e.label}`,
                      stateWord(words, p.e.state),
                      p.e.byHand ? env.activity?.words.byHand : undefined,
                      eventWhen(p.e, now, words),
                    ]
                      .filter(Boolean)
                      .join(", ");
                    return (
                      <button
                        type="button"
                        className={`env-event state-${p.e.state}${p.e.end ? "" : " open"}`}
                        key={key}
                        data-event={key}
                        data-by-hand={p.e.byHand}
                        data-inspect={p.e.inspect}
                        {...opener({ kind: "event", id: key })}
                        title={name}
                        aria-label={name}
                        style={{
                          left: `${fixed(p.left)}%`,
                          width: `${fixed(p.width)}%`,
                          top: p.tier * TIER_PX + 10,
                        }}
                      >
                        {p.e.byHand && (
                          <span className="env-by-hand" aria-hidden="true">
                            {"◆"}
                          </span>
                        )}
                        {!range.week && (
                          <span
                            className={`env-event-label${p.flip ? " flip" : ""}`}
                            style={
                              p.flip
                                ? {
                                    transform: `translateX(max(calc(-100% - 9px), -${fixed(p.left)}cqw))`,
                                  }
                                : undefined
                            }
                          >
                            {eventText(p.e)}
                          </span>
                        )}
                      </button>
                    );
                  })}
                  {lane.next && !range.day && (
                    <span className="env-next" data-pointer={`${pointer}/next`}>
                      <LinkPill
                        link={{ kind: "pr", label: lane.next.text, url: lane.next.pr.url }}
                        label={lane.next.text}
                      />
                    </span>
                  )}
                  {!lane.next && lane.pending && !range.day && (
                    <span className="env-next env-pending" data-pointer={`${pointer}/pending`}>
                      {lane.pending}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
          {!range.week && (
            <BorrowRows
              env={env}
              from={from}
              to={to}
              now={now.getTime()}
              opener={(id) => opener({ kind: "borrow", id })}
            />
          )}
        </div>
      </div>
      {activity && <ActivityLegend view={activity} />}
    </section>
  );
  return (
    <div className="environment" data-view-pane="environment" ref={pane}>
      {placeOf({
        actions: title,
        tiles: [],
        readingLead: <StackTable snapshot={body} reading={reading} />,
        belowTiles: timeline || undefined,
      })}
      {opening && marked && popoverAnchor?.isConnected && (
        <Popover
          key={repositoryOpen ? markedKey : undefined}
          anchor={popoverAnchor}
          selection={marked}
          content={opening.content}
          onClose={close}
          within={pane.current?.closest<HTMLElement>("main")}
        >
          {opening.trigger && <p className="env-trigger">{opening.trigger}</p>}
          {opening.fork && (
            <div className="popover-rows">
              <a
                className="kit-link kit-link--muted"
                href={routeHash({ kind: "service", id: opening.fork.id })}
              >
                {opening.fork.label}
              </a>
            </div>
          )}
          {opening.during.length > 0 && (
            <div className="popover-rows">
              {opening.during.map(({ key, text }) => (
                <button
                  type="button"
                  key={key}
                  onClick={() => setOpenSelection({ kind: "event", id: key })}
                >
                  {text}
                  {"\u00a0›"}
                </button>
              ))}
            </div>
          )}
        </Popover>
      )}
    </div>
  );
}
