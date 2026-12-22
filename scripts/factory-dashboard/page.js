// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

const DAY = 864e5;
const $ = (selector) => document.querySelector(selector);
const view = $("#view");
const drawer = $("#drawer");
let data;
let now;

/** Text always goes in as text nodes, so nothing a bead holds is read as markup. */
function h(tag, attributes, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (value == null || value === false) continue;
    if (key.startsWith("on")) element.addEventListener(key.slice(2), value);
    else element.setAttribute(key, value === true ? "" : value);
  }
  element.append(...children.flat(Infinity).filter((child) => child != null && child !== false));
  return element;
}

const plural = (count, word, many = `${word}s`) =>
  `${count.toLocaleString("en-US")} ${count === 1 ? word : many}`;
const day = (value) =>
  value
    ? new Date(value).toLocaleDateString("en-US", { month: "short", day: "numeric" })
    : "no date";
const stamp = (value) =>
  value
    ? new Date(value).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "no date";
function span(ms) {
  const minutes = Math.round(ms / 6e4);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 6) / 10}h`;
  return plural(Math.round(ms / DAY), "day");
}
const since = (value) => (value ? span(Math.max(0, now - Date.parse(value))) : "unknown");
const ago = (value) => (value ? `${since(value)} ago` : "no date");
const hours = (value) => (value === null ? "—" : span(value * 36e5));
const percent = (value) => (value === null ? "—" : `${Math.round(value * 100)}%`);
const bead = (id) => data.beads[id];
const epic = (id) => data.epics.find((item) => item.id === id);

const STATES = {
  landed: "Merged",
  closed: "Closed without merging",
  flight: "In progress",
  you: "Waiting on you",
  ready: "Ready",
  waiting: "Waiting on other beads",
  held: "On hold",
  plan: "Epic not broken down",
  unlisted: "Open, not ready",
};
function tally(count, state) {
  if (state === "you") return `${count} waiting on you`;
  if (state === "plan") return `${count} drafted`;
  return `${count} ${STATES[state].toLowerCase()}`;
}
const STAGES = { build: "Building", review: "In review", fix: "Fixing", ready: "Waiting to land" };
const stateText = (item) =>
  item.state === "flight" ? (STAGES[item.stage] ?? "Started") : STATES[item.state];
const EPICS = {
  building: "Building",
  allclosed: "Every bead closed",
  unplanned: "Not broken down yet",
  closed: "Closed",
};

function modelName(id) {
  const names = { gpt: "GPT", mai: "MAI" };
  const [family, ...rest] = id.split("-");
  const words = rest.map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
  if (family === "gpt") return `GPT-${words}`;
  const name = names[family] ?? family.charAt(0).toUpperCase() + family.slice(1);
  return `${name} ${words}`.replace(/(\d) (\d)/, "$1.$2");
}
/** An epic's own page does not repeat its name on every row. */
const elsewhere = (item) =>
  item.epic && location.hash !== `#epic=${item.epic}` ? epic(item.epic) : undefined;
const modelNames = (ids) => ids.map(modelName).join(", ");

// ---------- shared pieces
const beadLink = (id, label) =>
  h(
    "button",
    { type: "button", class: "title", onclick: () => openBead(id) },
    label ?? bead(id).title,
  );
const epicLink = (id) => h("a", { class: "title", href: `#epic=${id}` }, epic(id).title);
function beadRow(id, details, end, tone) {
  return h(
    "div",
    { class: "row" },
    h("span", { class: "code" }, bead(id).code),
    h("span", { class: "grow" }, beadLink(id), h("small", {}, details.filter(Boolean).join(" · "))),
    end && h("span", { class: `end ${tone ?? ""}` }, end),
  );
}
const counted = (counts) => Object.keys(STATES).filter((state) => counts[state]);
const parts = (counts) =>
  h(
    "div",
    { class: "parts", "aria-hidden": "true" },
    counted(counts).map((state) =>
      h("i", { class: `s-${state}`, style: `flex-grow:${counts[state]}` }),
    ),
  );
const legend = (counts) =>
  h(
    "div",
    { class: "legend" },
    counted(counts).map((state) =>
      h("span", {}, h("i", { class: `s-${state}` }), `${STATES[state]} ${counts[state]}`),
    ),
  );
function shown(items, limit, draw) {
  const box = h("div", {});
  let count = 0;
  const more = h("button", { type: "button", class: "more", onclick: () => add(limit * 2) });
  function add(size) {
    more.before(...items.slice(count, count + size).map(draw));
    count = Math.min(items.length, count + size);
    more.hidden = count === items.length;
    more.textContent = `Show more, ${items.length - count} left`;
  }
  box.append(more);
  add(limit);
  return box;
}

// ---------- work
const OLD = 14 * DAY;
function holdsText(item) {
  const held = item.holds.length ? plural(item.holds.length, "bead") : null;
  const gates = item.holdsEpics.map((id) => epic(id)?.code ?? id).join(", ");
  if (!held && !gates) return null;
  return `Holds up ${[held, gates && `epic ${gates}`].filter(Boolean).join(" and ")}`;
}
const holding = (item) => item.holds.length + item.holdsEpics.length > 0;
/** "blocks 2 beads", "blocks 1 in M2" and "blocks epic M5": inside an epic, its own beads go unnamed. */
function holdsShort(item, within) {
  const here = item.holds.filter((id) => within && bead(id)?.epic === within).length;
  const there = item.holds.filter((id) => !within || bead(id)?.epic !== within);
  const codes = [...new Set(there.map((id) => epic(bead(id)?.epic)?.code ?? "no epic"))];
  const gates = item.holdsEpics.filter((id) => id !== within).map((id) => epic(id)?.code ?? id);
  return [
    (here || item.holdsEpics.includes(within)) &&
      (here ? `blocks ${plural(here, "bead")}` : "blocks the epic"),
    there.length && `blocks ${there.length} in ${codes.join(", ")}`,
    gates.length && `blocks epic ${gates.join(", ")}`,
  ]
    .filter(Boolean)
    .join(" · ");
}
const age = (value) => (value ? now - Date.parse(value) : 0);
const KINDS = /^(checkpoint|decide|decision)\s*:\s*/i;
const capital = (words) => words.charAt(0).toUpperCase() + words.slice(1);
/** A question to answer is to decide; anything to try, look at or sign off is to check. */
function askKind(item) {
  const named = KINDS.exec(item.title);
  const title = named ? capital(item.title.slice(named[0].length)) : item.title;
  const decide = named
    ? named[1].toLowerCase() !== "checkpoint"
    : /^decid(e|ing)\b|\?\s*$|\bopen questions?\b/i.test(item.title);
  return [decide ? "decide" : "check", title];
}
const ICONS = {
  check: [
    "M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8Z",
    "M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z",
  ],
  decide: [
    "M8 14.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13Z",
    "M6.2 6.2a1.9 1.9 0 0 1 3.7.6c0 1.3-1.9 1.7-1.9 2.9",
    "M8 11.6v.1",
  ],
};
const icon = (name) => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "icon-line");
  for (const d of ICONS[name]) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
};
function askRow(id, within) {
  const item = bead(id);
  const [, title] = askKind(item);
  const old = age(item.created) >= OLD;
  return h(
    "button",
    { type: "button", class: "row ask", onclick: () => openBead(id) },
    h(
      "span",
      { class: "grow" },
      h("span", { class: "name" }, icon(askKind(item)[0]), title),
      h(
        "small",
        {},
        h("span", { class: "code" }, item.code),
        " · ",
        h(
          "span",
          { class: old ? "old" : "" },
          `asked ${plural(Math.round(age(item.created) / DAY), "day")} ago`,
        ),
      ),
    ),
    holding(item) && h("span", { class: "end held" }, holdsShort(item, within)),
  );
}
const askList = (ids, within) =>
  h(
    "div",
    { class: "asks" },
    ids.map((id) => askRow(id, within)),
  );
function flightRow(id) {
  const item = bead(id);
  return h(
    "button",
    { type: "button", class: "row claim", onclick: () => openBead(id) },
    h(
      "span",
      { class: "top" },
      h("span", { class: "code" }, item.code),
      item.quiet
        ? h(
            "span",
            { class: "quiet" },
            `idle ${plural(Math.round(age(item.lastEvent) / DAY), "day")}`,
          )
        : h("span", { class: "go" }, stateText(item)),
    ),
    h("span", { class: "name" }, item.title),
    h(
      "small",
      {},
      [
        item.quiet && STAGES[item.stage],
        elsewhere(item)?.code,
        item.builders.length > 0 && modelNames(item.builders),
        !item.quiet && `active ${ago(item.lastEvent)}`,
      ]
        .filter(Boolean)
        .join(" · "),
    ),
  );
}
// The order squares and bars read in, and the words of the one legend.
const KEY = ["landed", "closed", "flight", "you", "ready", "waiting", "unlisted", "plan", "held"];
const KEYS = {
  landed: "Merged",
  closed: "Closed without merging",
  flight: "In progress",
  you: "Waiting on you",
  ready: "Ready",
  waiting: "Waiting on other beads",
  held: "On hold",
};
const keyState = (state) => (state === "unlisted" || state === "plan" ? "waiting" : state);
const keyLegend = () =>
  h(
    "span",
    { class: "legend key" },
    Object.entries(KEYS).map(([state, name]) =>
      h("span", {}, h("i", { class: `s-${state}` }), name),
    ),
  );
const SQUARES = 80;
function squares(item) {
  const own = item.beads
    .map(bead)
    .sort(
      (a, b) =>
        KEY.indexOf(a.state) - KEY.indexOf(b.state) ||
        Date.parse(a.closed ?? 0) - Date.parse(b.closed ?? 0),
    );
  if (own.length > SQUARES) return h("div", { class: "parts tall" }, parts(item.counts).childNodes);
  return h(
    "div",
    { class: "strip" },
    own.map((one) =>
      h("button", {
        type: "button",
        class: `sq s-${keyState(one.state)}`,
        title: `${one.title} · ${stateText(one)}`,
        "aria-label": `${one.title}, ${stateText(one)}`,
        onclick: () => openBead(one.id),
      }),
    ),
  );
}
const closedOf = (item) => (item.counts.landed ?? 0) + (item.counts.closed ?? 0);
function countsLine(item, states) {
  return states
    .filter((state) => item.counts[state])
    .map((state) =>
      state === "closed"
        ? `${item.counts.closed} closed without merging`
        : tally(item.counts[state], state),
    )
    .join(" · ");
}
function openReady(epicId) {
  filter.state = "ready";
  filter.epic = epicId;
  location.hash = "backlog";
}
const idleFor = (value) => plural(Math.round(age(value) / DAY), "day");
const openOf = (item) =>
  item.beads.map(bead).filter((one) => one.state !== "landed" && one.state !== "closed");
const box = (kind, name, rows) =>
  rows.length > 0 && h("div", { class: `inbox in-${kind}` }, h("h4", {}, name), rows);
/** The asks an epic waits on: those that block its beads and its own, which it cannot close without. */
const epicAsks = (item) => [
  ...new Set([...item.heldBy, ...data.needsYou.filter((id) => bead(id).epic === item.id)]),
];
/** What an epic's card holds besides its bar: what waits on you, what sits claimed, what runs. */
function epicWork(item) {
  const started = data.flight.filter((id) => bead(id).epic === item.id);
  return [
    box(
      "you",
      "Waiting on you",
      epicAsks(item).map((id) => askRow(id, item.id)),
    ),
    box("left", "Claimed, no activity", started.filter((id) => bead(id).quiet).map(flightRow)),
    box("going", "In progress", started.filter((id) => !bead(id).quiet).map(flightRow)),
  ];
}
function bandCard(item) {
  const ready = item.beads
    .map(bead)
    .filter((one) => one.state === "ready")
    .sort((a, b) => b.holds.length - a.holds.length || (a.priority ?? 9) - (b.priority ?? 9));
  return h(
    "article",
    { class: "card band" },
    h(
      "div",
      { class: "band-top" },
      h(
        "div",
        { class: "tagblock" },
        h("b", {}, item.code),
        item.landedThisWeek
          ? [h("span", {}, `${item.landedThisWeek} merged`), h("small", {}, "this week")]
          : h("span", {}, "Most recent"),
      ),
      h(
        "div",
        { class: "band-name" },
        h("a", { href: `#epic=${item.id}`, class: "name" }, item.title),
        h("a", { href: `#epic=${item.id}`, class: "details" }, "Details ›"),
      ),
    ),
    h(
      "div",
      { class: "band-body" },
      h(
        "div",
        { class: "count" },
        h("b", {}, closedOf(item)),
        h("span", {}, ` of ${plural(item.beads.length, "bead")} closed`),
        h("span", { class: "grow" }),
        item.lastEvent && h("small", { class: "muted" }, `active ${ago(item.lastEvent)}`),
      ),
      squares(item),
      h(
        "p",
        { class: "line" },
        h(
          "span",
          {},
          countsLine(item, [
            "landed",
            "closed",
            "flight",
            "you",
            "ready",
            "waiting",
            "unlisted",
            "held",
            "plan",
          ]),
        ),
      ),
      epicWork(item),
      ready.length > 0 &&
        h(
          "div",
          { class: "ready" },
          h("h3", {}, "Ready to start"),
          ready
            .slice(0, 2)
            .map((one) =>
              h(
                "div",
                { class: "row" },
                h("span", { class: "code" }, one.code),
                h(
                  "span",
                  { class: "grow" },
                  beadLink(one.id),
                  one.holds.length > 0 &&
                    h("small", {}, `Unblocks ${plural(one.holds.length, "bead")}`),
                ),
              ),
            ),
          ready.length > 2 &&
            h(
              "button",
              { type: "button", class: "more", onclick: () => openReady(item.id) },
              `${ready.length - 2} more ready in Backlog ›`,
            ),
        ),
    ),
  );
}
function epicCard(item) {
  const total = item.beads.length;
  return h(
    "article",
    { class: "card small" },
    h(
      "a",
      { class: "tagblock", href: `#epic=${item.id}` },
      h("b", {}, item.code),
      h("span", {}, total ? `${closedOf(item)} / ${total}` : "no beads"),
    ),
    h(
      "div",
      { class: "card-body" },
      h(
        "div",
        { class: "card-top" },
        h("a", { class: "name", href: `#epic=${item.id}` }, item.title),
        item.lastEvent && h("small", { class: "muted" }, ago(item.lastEvent)),
      ),
      total > 0 && parts(item.counts),
      h(
        "p",
        { class: "line" },
        h(
          "span",
          {},
          countsLine(item, ["flight", "you", "ready", "waiting", "unlisted", "held", "plan"]),
        ),
      ),
      epicWork(item),
    ),
  );
}
function moving(items) {
  if (!items.length) return [];
  const [first, ...others] = [...items].sort(
    (a, b) =>
      b.landedThisWeek - a.landedThisWeek ||
      Date.parse(b.lastEvent ?? 0) - Date.parse(a.lastEvent ?? 0),
  );
  return h(
    "section",
    { id: "moving" },
    h(
      "div",
      { class: "headline" },
      h(
        "h2",
        {},
        "Moving this week",
        h("small", {}, `${plural(items.length, "epic")} with an event in the last 7 days`),
      ),
      keyLegend(),
    ),
    bandCard(first),
    others.map(epicCard),
  );
}
function table(head, rows, widths) {
  return h(
    "table",
    { class: "t" },
    h(
      "thead",
      {},
      h(
        "tr",
        {},
        head.map((name, index) =>
          h(
            "th",
            {
              scope: "col",
              class: widths[index]?.num ? "num" : null,
              style: `width:${widths[index]?.w}`,
            },
            name,
          ),
        ),
      ),
    ),
    h("tbody", {}, rows),
  );
}
function shownTable(items, limit, head, widths, draw) {
  let count = 0;
  const body = table(head, [], widths);
  const tbody = body.querySelector("tbody");
  const more = h("button", { type: "button", class: "more", onclick: () => add(limit * 2) });
  function add(size) {
    tbody.append(...items.slice(count, count + size).map(draw));
    count = Math.min(items.length, count + size);
    more.hidden = count === items.length;
    more.textContent = `Show ${Math.min(limit * 2, items.length - count)} more`;
  }
  add(limit);
  return [body, more];
}
function landedLine(id) {
  const item = bead(id);
  const took =
    item.started && item.closed ? Date.parse(item.closed) - Date.parse(item.started) : null;
  return h(
    "tr",
    {},
    h("td", { class: "code" }, item.code),
    h("td", { class: "clip", title: item.title }, beadLink(id)),
    h("td", { class: "code" }, epic(item.epic)?.code ?? "none"),
    h(
      "td",
      { class: "clip" },
      modelNames(item.builders) || "—",
      item.review === "back" && h("span", { class: "chip back" }, "sent back"),
    ),
    h("td", { class: "num" }, took > 0 ? span(took) : "—"),
    h("td", { class: "num muted" }, ago(item.closed)),
  );
}
const newestClosed = (items) =>
  items
    .sort((a, b) => Date.parse(b.closed ?? 0) - Date.parse(a.closed ?? 0))
    .map((item) => item.id);
function landedRow(id) {
  const item = bead(id);
  const took =
    item.started && item.closed ? Date.parse(item.closed) - Date.parse(item.started) : null;
  return beadRow(
    id,
    [
      elsewhere(item)?.code,
      item.builders.length > 0 && `built by ${modelNames(item.builders)}`,
      took > 0 && `${span(took)} from claim`,
      item.review === "back" && "sent back at review",
    ],
    ago(item.closed),
  );
}
const LEFT = {
  you: () => "waits on you",
  ready: () => "ready",
  flight: (one) => (one.quiet ? `claimed, idle ${idleFor(one.lastEvent)}` : "in progress"),
};
function epicHead(item, note) {
  return h(
    "div",
    { class: "epic-head" },
    h("a", { class: "code", href: `#epic=${item.id}` }, item.code),
    h("a", { class: "name", href: `#epic=${item.id}` }, item.title),
    h("small", { class: "muted" }, note),
  );
}
const progress = (item) =>
  item.state === "unplanned"
    ? "not broken down"
    : `${closedOf(item)} of ${plural(item.beads.length, "bead")} closed`;
const idleNote = (item) => (item.lastEvent ? `idle ${idleFor(item.lastEvent)}` : "no activity yet");
function stoppedOn(items) {
  return h(
    "section",
    { id: "stopped" },
    h(
      "h2",
      { class: "you" },
      "Stopped on you",
      h("small", {}, "nothing else can move in these epics until you act"),
    ),
    items.map((item) =>
      h(
        "div",
        { class: "stop" },
        epicHead(item, `${progress(item)} · ${idleNote(item)}`),
        askList(epicAsks(item), item.id),
        box(
          "left",
          "Claimed, no activity",
          data.flight.filter((id) => bead(id).epic === item.id).map(flightRow),
        ),
      ),
    ),
  );
}
function nearlyDone(items) {
  return h(
    "section",
    { id: "nearly" },
    h("h2", {}, "Nearly done", h("small", {}, "idle epics with one or two beads left")),
    h(
      "div",
      { class: "nearly" },
      items.map((item) => {
        const left = openOf(item);
        return h(
          "div",
          { class: "row" },
          h("a", { class: "code", href: `#epic=${item.id}` }, item.code),
          h(
            "span",
            { class: "grow" },
            h("a", { class: "title", href: `#epic=${item.id}` }, item.title),
            h(
              "small",
              {},
              left.length
                ? left.map((one, index) => [
                    index > 0 && h("br"),
                    h(
                      "button",
                      { type: "button", class: "left-link", onclick: () => openBead(one.id) },
                      one.title,
                    ),
                    ` · ${LEFT[one.state](one)}`,
                  ])
                : h("b", { class: "go" }, "All beads done: close the epic"),
            ),
          ),
          h("span", { class: "end" }, idleNote(item)),
        );
      }),
    ),
  );
}
function looseEnds(shown, rest, asked, openAsks) {
  const left = data.flight.filter((id) => bead(id).quiet && !shown.has(bead(id).epic));
  const elsewhere = data.flight.filter((id) => !bead(id).quiet && !shown.has(bead(id).epic));
  const blocking = asked.filter((id) => holding(bead(id)));
  const idle = asked.filter((id) => !holding(bead(id)));
  const loose = Object.values(data.beads).filter(
    (item) => !item.epic && !["landed", "closed"].includes(item.state),
  );
  const ready = loose.filter((item) => item.state === "ready").length;
  const part = (name, note, body, open = false) =>
    h(
      "details",
      { open },
      h("summary", {}, name, h("small", {}, note)),
      h("div", { class: "box" }, body),
    );
  const asks = (count) => (count === 1 ? "1 check or decision" : `${count} checks and decisions`);
  return h(
    "div",
    { id: "loose", class: "well" },
    h("h2", {}, "Loose ends"),
    blocking.length > 0 &&
      part(
        "Waiting on you, outside these epics",
        asks(blocking.length),
        askList(blocking),
        openAsks,
      ),
    elsewhere.length > 0 &&
      part(
        "In progress outside these epics",
        plural(elsewhere.length, "bead"),
        elsewhere.map(flightRow),
      ),
    left.length > 0 &&
      part(
        "Claimed, no activity",
        `${plural(left.length, "bead")} with nothing recorded for over a day`,
        left.map(flightRow),
      ),
    idle.length > 0 &&
      part(
        "Other checks and decisions",
        `${asks(idle.length)} that block nothing`,
        askList(idle),
        openAsks && !blocking.length,
      ),
    rest.length > 0 &&
      part(
        "Other idle epics",
        rest.map((item) => item.code).join(", "),
        rest.map((item) =>
          h(
            "div",
            { class: "row" },
            h("a", { class: "code", href: `#epic=${item.id}` }, item.code),
            h(
              "span",
              { class: "grow" },
              h("a", { class: "title", href: `#epic=${item.id}` }, item.title),
              h(
                "small",
                {},
                [
                  progress(item),
                  countsLine(item, [
                    "flight",
                    "you",
                    "ready",
                    "waiting",
                    "unlisted",
                    "held",
                    "plan",
                  ]),
                ]
                  .filter(Boolean)
                  .join(" · "),
              ),
            ),
            h("span", { class: "end" }, idleNote(item)),
          ),
        ),
      ),
    loose.length > 0 &&
      h(
        "p",
        { class: "muted loose" },
        `${plural(loose.length, "open bead")} in no epic. `,
        h(
          "a",
          {
            href: "#backlog",
            onclick: () => {
              filter.state = "ready";
              filter.epic = "none";
            },
          },
          `See the ${ready} ready in Backlog ›`,
        ),
      ),
  );
}
function work() {
  const open = data.epics.filter((item) => item.state !== "closed");
  const going = open.filter((item) => item.state === "building" && item.moving);
  const idle = open.filter((item) => !going.includes(item));
  const moves = (item) =>
    openOf(item).some((one) => one.state === "ready" || (one.state === "flight" && !one.quiet));
  const byOldestAsk = (item) => Math.max(...epicAsks(item).map((id) => age(bead(id).created)));
  const stopped = idle
    .filter((item) => epicAsks(item).length > 0 && !moves(item))
    .sort((a, b) => byOldestAsk(b) - byOldestAsk(a));
  const near = idle.filter((item) => {
    const left = openOf(item);
    return (
      !epicAsks(item).length &&
      item.lastEvent &&
      closedOf(item) > 0 &&
      left.length <= 2 &&
      left.every((one) => one.state === "ready" || one.state === "flight")
    );
  });
  const rest = idle.filter((item) => !stopped.includes(item) && !near.includes(item));
  const shown = new Set([...going, ...stopped].map((item) => item.id));
  const inBoxes = new Set([...going, ...stopped].flatMap(epicAsks));
  const asked = data.needsYou.filter((id) => !inBoxes.has(id));
  const waiting = data.needsYou.length;
  const firstAsks = going.some((item) => epicAsks(item).length)
    ? "moving"
    : stopped.length
      ? "stopped"
      : "loose";
  const merged = data.insights.weeks.at(-1).landed ?? 0;
  const jump = [
    [waiting, "waiting on you", firstAsks, "you"],
    [going.length, "moving", "moving"],
    [near.length, "nearly done", "nearly"],
    [merged, "merged this week", "landed"],
  ].filter(([count]) => count > 0);
  const landed = Object.values(data.beads).filter((item) => item.state === "landed");
  return [
    data.mainBroken.map((id) =>
      h(
        "button",
        { type: "button", class: "alarm", onclick: () => openBead(id) },
        `Main is broken, landings are paused: ${bead(id).title}`,
      ),
    ),
    jump.length > 0 &&
      h(
        "p",
        { class: "jump" },
        jump.map(([count, words, id, tone], index) => [
          index > 0 && h("span", { class: "dot" }, "·"),
          h("a", { href: `#${id}`, class: tone ?? "" }, h("b", {}, count), ` ${words}`),
        ]),
      ),
    moving(going),
    stopped.length > 0 && stoppedOn(stopped),
    near.length > 0 && nearlyDone(near),
    h(
      "section",
      { id: "landed" },
      h("h2", {}, "Merged lately"),
      landed.length
        ? shownTable(
            newestClosed(landed),
            5,
            ["Bead", "Title", "Epic", "Built by", "Start to merge", "Merged"],
            [
              { w: "9%" },
              { w: "41%" },
              { w: "8%" },
              { w: "22%" },
              { w: "10%", num: true },
              { w: "10%", num: true },
            ],
            landedLine,
          )
        : h("p", { class: "muted" }, "Nothing has landed yet."),
    ),
    looseEnds(shown, rest, asked, firstAsks === "loose"),
  ];
}

// ---------- backlog
const filter = { state: "ready", epic: "", sort: "priority" };
const SORTS = {
  priority: ["Priority", (a, b) => (a.priority ?? 9) - (b.priority ?? 9)],
  oldest: ["Oldest first", () => 0],
  newest: ["Newest first", (a, b) => Date.parse(b.created ?? 0) - Date.parse(a.created ?? 0)],
  holds: ["Holds up the most", (a, b) => b.holds.length - a.holds.length],
};
function backlog() {
  const open = Object.values(data.beads).filter(
    (item) => !["landed", "closed", "flight"].includes(item.state),
  );
  const { backlog: totals } = data.insights;
  const inEpic = open.filter((item) => !filter.epic || (item.epic ?? "none") === filter.epic);
  const count = (state) => inEpic.filter((item) => state === "all" || item.state === state).length;
  const rows = inEpic
    .filter((item) => filter.state === "all" || item.state === filter.state)
    .sort((a, b) => Date.parse(a.created ?? 0) - Date.parse(b.created ?? 0))
    .sort(SORTS[filter.sort][1]);
  const set = (key, value) => {
    filter[key] = value;
    draw();
  };
  const select = (key, label, options) =>
    h(
      "select",
      { "aria-label": label, onchange: (event) => set(key, event.target.value) },
      options.map(([value, name]) => h("option", { value, selected: filter[key] === value }, name)),
    );
  const states = ["ready", "waiting", "you", "held", "plan", "unlisted"].filter((state) =>
    open.some((item) => item.state === state),
  );
  return [
    h(
      "p",
      { class: "muted" },
      `${plural(open.length, "open bead")} besides the ${data.flight.length} in flight · ${totals.ready} ready to claim · ${totals.outsideEpics} of all ${totals.open} outside any epic · half of all are older than ${totals.medianAgeDays === null ? "unknown" : plural(Math.round(totals.medianAgeDays), "day")}`,
    ),
    h(
      "div",
      { class: "filters" },
      h(
        "div",
        { class: "chips" },
        [...states, "all"].map((state) =>
          h(
            "button",
            {
              type: "button",
              "aria-pressed": String(filter.state === state),
              onclick: () => set("state", state),
            },
            `${STATES[state] ?? "All"} ${count(state)}`,
          ),
        ),
      ),
      select("epic", "Epic", [
        ["", "Every epic"],
        ["none", "Outside any epic"],
        ...data.epics
          .filter((item) => open.some((b) => b.epic === item.id))
          .map((item) => [item.id, `${item.code} · ${item.title}`]),
      ]),
      select(
        "sort",
        "Order",
        Object.entries(SORTS).map(([key, [name]]) => [key, name]),
      ),
    ),
    rows.length
      ? shown(rows, 40, (item) =>
          beadRow(
            item.id,
            [
              item.priority !== null && `P${item.priority}`,
              item.type,
              item.epic ? epic(item.epic).title : "outside any epic",
              filter.state === "all" && STATES[item.state].toLowerCase(),
              holdsText(item)?.replace(/^H/, "h"),
            ],
            since(item.created),
          ),
        )
      : h("p", { class: "muted" }, "No bead matches."),
  ];
}

// ---------- insights
/** A week with nothing to measure has no bar; a measured zero has a stub and its number. */
function chart(series, label, wide) {
  const top = Math.max(0, ...series.flatMap((one) => one.values.map((value) => value ?? 0))) || 1;
  const height = wide ? 92 : 56;
  return h(
    "div",
    { class: `chart${wide ? " wide" : ""}`, role: "img", "aria-label": label },
    data.insights.weeks.map((week, index) =>
      h(
        "div",
        { class: "week", title: `Seven days from ${stamp(week.from)}` },
        h(
          "div",
          { class: "plot" },
          series.map(({ name, values, text }) =>
            h(
              "div",
              { class: `column ${name ?? ""}` },
              values[index] !== null && [
                text(values[index]),
                h("i", { style: `height:${(values[index] / top) * height}px` }),
              ],
            ),
          ),
        ),
        h("div", { class: "when" }, (wide || index % 3 === 0) && day(week.from)),
      ),
    ),
  );
}
function figure(title, big, key, text, note) {
  const values = data.insights.weeks.map((week) => week[key]);
  return h(
    "div",
    { class: "figure" },
    h("h3", {}, title),
    h("div", { class: "big" }, big),
    chart(
      [{ values, text }],
      `${title}, by week: ${values.map((value) => (value === null ? "none" : text(value))).join(", ")}`,
    ),
    h("p", {}, note),
  );
}
function measures(rows, first, extra) {
  return h(
    "table",
    {},
    h(
      "tr",
      {},
      h("th", {}, first),
      ["Landed", "Sent back", "Claim to landing"].map((name) => h("th", { class: "num" }, name)),
      extra && h("th", { class: "num" }, "Reviewed"),
    ),
    rows.map((row) =>
      h(
        "tr",
        {},
        h("td", {}, row.name),
        h("td", { class: "num" }, row.landed || "—"),
        h(
          "td",
          { class: "num", title: `${row.sentBack} of ${row.reviewsRead} with a readable verdict` },
          percent(row.sentBackShare),
        ),
        h(
          "td",
          { class: "num", title: `${plural(row.timed, "bead")} with both times` },
          hours(row.medianHours),
        ),
        extra && h("td", { class: "num" }, row.reviewed || "—"),
      ),
    ),
  );
}
function landingDays() {
  const rows = data.epics.filter((item) => Object.keys(item.landings).length);
  if (!rows.length) return [];
  const midnight = (value) => new Date(value).setHours(0, 0, 0, 0);
  const days = [];
  for (
    let at = new Date(
      Math.min(...rows.flatMap((item) => Object.keys(item.landings).map(midnight))),
    );
    at <= now;
    at.setDate(at.getDate() + 1)
  ) {
    days.push(at.getTime());
  }
  return [
    h(
      "h3",
      {},
      "When each epic landed work",
      h("small", {}, "one square a day, stronger for more beads"),
    ),
    h(
      "div",
      { class: "days" },
      h("span", {}),
      h("span", { class: "axis" }, h("span", {}, day(days[0])), h("span", {}, "today")),
      rows.map((item) => {
        const landings = Object.fromEntries(
          Object.entries(item.landings).map(([key, value]) => [midnight(key), value]),
        );
        return [
          h(
            "a",
            { class: "name", href: `#epic=${item.id}`, title: item.title },
            h("b", {}, item.code),
            ` ${item.title}`,
          ),
          h(
            "span",
            { class: "track" },
            days.map((at) => {
              const count = landings[at] ?? 0;
              return h("i", {
                class: count > 0 && "on",
                style: count > 0 && `--level:${Math.min(100, 30 + count * 10)}%`,
                title: `${day(at)}: ${count} landed`,
              });
            }),
          ),
        ];
      }),
    ),
  ];
}
function insights() {
  const { all, weeks, models, risk, backlog: totals, mainBreaks } = data.insights;
  const last = weeks.at(-1);
  const unread = all.landed - all.reviewsRead;
  const flow = ["opened", "closed"].map((name) => ({
    name,
    values: weeks.map((week) => week[name]),
    text: String,
  }));
  const grown = last.opened - last.closed;
  return [
    h(
      "div",
      { class: "figures" },
      figure(
        "Landed in the last 7 days",
        last.landed,
        "landed",
        String,
        `${all.landed.toLocaleString("en-US")} in all`,
      ),
      figure(
        "Claim to landing, median",
        hours(last.medianHours),
        "medianHours",
        (value) => (value < 9.95 ? value.toFixed(1) : String(Math.round(value))),
        `hours each week · ${hours(all.medianHours)} over ${plural(all.timed, "bead")}`,
      ),
      figure(
        "Sent back at review",
        percent(last.sentBackShare),
        "sentBackShare",
        (value) => String(Math.round(value * 100)),
        `percent each week · ${percent(all.sentBackShare)} of ${all.reviewsRead} in all`,
      ),
    ),
    h("h3", {}, "Opened and closed", h("small", {}, "beads each week")),
    chart(
      flow,
      `Opened and closed by week: ${weeks.map((week) => `${week.opened ?? "none"} and ${week.closed ?? "none"}`).join(", ")}`,
      true,
    ),
    h(
      "p",
      { class: "legend" },
      h("span", {}, h("i", { style: "background:var(--grey)" }), "Opened"),
      h("span", {}, h("i", { style: "background:var(--teal)" }), "Closed"),
      h(
        "span",
        {},
        `The backlog ${grown > 0 ? `grew by ${grown}` : grown < 0 ? `shrank by ${-grown}` : "held level"} in the last 7 days, to ${totals.open}.`,
      ),
      h(
        "span",
        {},
        `${last.foundWhileWorking} of the ${last.opened} opened were found while working on another bead.`,
      ),
    ),
    h(
      "h3",
      {},
      "Models",
      h("small", {}, "landed, sent back and time are for the beads each model built"),
    ),
    measures(
      models.map((model) => ({
        ...model,
        name: [
          h("i", { class: `vendor v-${model.vendor}` }),
          h("b", {}, modelName(model.id)),
          h("span", { class: "muted small" }, `  ${model.vendor ?? "vendor unknown"}`),
        ],
      })),
      "Model",
      true,
    ),
    h("h3", {}, "Risk"),
    measures(
      risk.map((row) => ({ ...row, name: row.label === "risk:high" ? "High" : "Standard" })),
      "Tier",
    ),
    h(
      "p",
      { class: "muted small" },
      `Sent back means review asked for a change before the bead passed. It is read from how the comments open, so take it as close, not exact. ${plural(unread, "landed bead")} had no review or no verdict that could be read and ${unread === 1 ? "is" : "are"} left out. Models were given different work, so compare them with care.`,
    ),
    landingDays(),
    h("h3", {}, "Main"),
    h(
      "p",
      {},
      mainBreaks.times
        ? `Broke ${plural(mainBreaks.times, "time")}, last on ${day(mainBreaks.last)}. Half were fixed within ${hours(mainBreaks.medianHoursToFix)}.`
        : "No break is recorded.",
    ),
    h(
      "h3",
      {},
      "Records to tidy",
      h("small", {}, "gaps in the beads for an agent to fix; none stops work"),
    ),
    data.records.length
      ? shown(data.records, 10, ({ id, note }) =>
          h(
            "div",
            { class: "row" },
            h("span", { class: "code" }, bead(id)?.code ?? epic(id).code),
            h(
              "span",
              { class: "grow" },
              bead(id) ? beadLink(id) : epicLink(id),
              h("small", {}, note),
            ),
          ),
        )
      : h("p", { class: "muted" }, "Nothing to tidy."),
  ];
}

// ---------- one epic
function epicPage(id) {
  const item = epic(id);
  if (!item) return [h("p", { class: "muted" }, "That epic is not in this read.")];
  const own = item.beads.map(bead);
  const having = (...states) => own.filter((one) => states.includes(one.state));
  const order = Object.keys(STATES);
  const open = having("ready", "waiting", "held", "plan", "unlisted");
  const landed = having("landed", "closed");
  return [
    h("a", { class: "muted small", href: "#work" }, "‹ Work"),
    h("h2", {}, item.title, h("small", {}, item.id)),
    h(
      "p",
      { class: "muted" },
      `${EPICS[item.state]}${item.closed ? ` ${day(item.closed)}` : ""} · ${landed.length} of ${plural(own.length, "bead")} closed · opened ${day(item.created)}`,
    ),
    h(
      "div",
      { class: "squares" },
      [...own]
        .sort(
          (a, b) =>
            order.indexOf(a.state) - order.indexOf(b.state) ||
            Date.parse(a.closed ?? 0) - Date.parse(b.closed ?? 0),
        )
        .map((one) =>
          h("button", {
            type: "button",
            class: `s-${one.state}`,
            title: `${one.title} · ${stateText(one)}`,
            "aria-label": `${one.title}, ${stateText(one)}`,
            onclick: () => openBead(one.id),
          }),
        ),
    ),
    legend(item.counts),
    (() => {
      const held = data.needsYou.filter(
        (ask) => bead(ask).epic === id || item.heldBy.includes(ask),
      );
      return held.length > 0 && [h("h2", { class: "you" }, "Needs you"), askList(held)];
    })(),
    having("flight").length > 0 && [
      h("h2", {}, "In progress"),
      data.flight.filter((one) => bead(one).epic === id).map(flightRow),
    ],
    open.length > 0 && [
      h("h2", {}, "Open"),
      shown(open, 20, (one) =>
        beadRow(
          one.id,
          [one.priority !== null && `P${one.priority}`, one.type, holdsText(one)],
          STATES[one.state],
          one.state === "ready" ? "go" : "",
        ),
      ),
    ],
    landed.length > 0 && [
      h("h2", {}, "Closed"),
      shown(newestClosed(landed), 12, (one) =>
        bead(one).state === "landed"
          ? landedRow(one)
          : beadRow(
              one,
              ["without landing", bead(one).closeReason.slice(0, 120)],
              ago(bead(one).closed),
            ),
      ),
    ],
  ];
}

// ---------- one bead
const trail = [];
function related(title, ids) {
  if (!ids.length) return null;
  return [
    h("h3", {}, title),
    ids.map((id) => {
      const item = bead(id);
      if (item) return beadRow(id, [], stateText(item));
      return h(
        "div",
        { class: "row" },
        h("span", { class: "grow" }, epic(id) ? epicLink(id) : `${id}, not found`),
      );
    }),
  ];
}
function story(item) {
  const events = [
    { at: item.created, text: "Opened" },
    {
      at: item.started,
      text: item.builders.length ? `Claimed, built by ${modelNames(item.builders)}` : "Claimed",
    },
    ...item.comments.map((comment) => ({ at: comment.at, comment })),
    { at: item.closed, text: item.closeReason ? `Closed: ${item.closeReason}` : "Closed" },
  ].filter((event) => event.at || event.comment);
  events.sort((a, b) => Date.parse(a.at ?? 0) - Date.parse(b.at ?? 0));
  return h(
    "ol",
    { class: "story" },
    events.map(({ at, text, comment }) => {
      const opening = comment?.text.split("\n")[0].slice(0, 140);
      return h(
        "li",
        {},
        h("div", { class: "who" }, [stamp(at), comment?.author].filter(Boolean).join(" · ")),
        comment
          ? comment.text === opening
            ? opening
            : h(
                "details",
                {},
                h("summary", {}, `${opening}…`),
                h("div", { class: "text" }, comment.text),
              )
          : text,
      );
    }),
  );
}
function back() {
  return (
    trail.length > 1 &&
    h(
      "button",
      {
        type: "button",
        class: "button",
        onclick: () => {
          trail.pop();
          const previous = trail.pop();
          if (typeof previous === "string") openBead(previous);
          else openList(previous);
        },
      },
      "‹ Back",
    )
  );
}
function show(children) {
  drawer.replaceChildren(...children.flat(Infinity).filter(Boolean));
  drawer.scrollTop = 0;
  if (!drawer.open) drawer.showModal();
}
function openList(list) {
  trail.push(list);
  show([
    h(
      "div",
      { class: "head" },
      back(),
      h("span", { class: "grow" }),
      h("button", { type: "button", class: "button", onclick: () => drawer.close() }, "Close"),
    ),
    h("h2", { id: "drawer-title" }, list.title),
    askList(list.ids),
  ]);
}
function openBead(id) {
  const item = bead(id);
  trail.push(id);
  const facts = [
    ["Epic", item.epic && epicLink(item.epic)],
    ["Assignee", item.assignee],
    ["Built by", modelNames(item.builders)],
    ["Reviewed by", modelNames(item.reviewers)],
    ["Holds up", holdsText(item)?.replace("Holds up ", "")],
    ...Object.entries(item.metadata)
      .filter(([key]) => !/^(?:build|review)\.(?:model|provider)$/.test(key))
      .map(([key, value]) => [
        h("span", { class: "code" }, key),
        h("span", { class: "code" }, value),
      ]),
  ].filter(([, value]) => value);
  show([
    h(
      "div",
      { class: "head" },
      back(),
      h("span", { class: "code grow" }, item.id),
      h("button", { type: "button", class: "button", onclick: () => drawer.close() }, "Close"),
    ),
    h("h2", { id: "drawer-title" }, item.title),
    h(
      "div",
      { class: "pills" },
      [stateText(item), item.priority !== null && `P${item.priority}`, item.type, ...item.labels]
        .filter(Boolean)
        .map((label) => h("span", {}, label)),
    ),
    facts.length > 0 &&
      h(
        "dl",
        { class: "facts" },
        facts.map(([key, value]) => [h("dt", {}, key), h("dd", {}, value)]),
      ),
    related("Waits on", item.waitsOn),
    related("Others wait on this", item.blocks),
    related("Found while working on", item.foundFrom),
    item.links.map(({ title, ids }) => related(title, ids)),
    [
      ["Description", item.description],
      ["Acceptance", item.acceptance],
      ["Design", item.design],
      ["Notes", item.notes],
    ]
      .filter(([, value]) => value)
      .map(([title, value]) => [h("h3", {}, title), h("div", { class: "text" }, value)]),
    h("h3", {}, "Story"),
    story(item),
  ]);
}
drawer.addEventListener("close", () => {
  trail.length = 0;
});
drawer.addEventListener("click", (event) => {
  if (event.target === drawer && event.clientX < drawer.getBoundingClientRect().left)
    drawer.close();
});

// ---------- find
const find = $("#find");
const hits = $("#hits");
function search() {
  if (!data) return;
  const words = find.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  hits.hidden = !words.length;
  if (!words.length) return;
  const open = (item) => !["landed", "closed"].includes(item.state);
  const found = [
    ...data.epics.map((item) => ({ ...item, isEpic: true })),
    ...Object.values(data.beads),
  ]
    .filter((item) => {
      const text =
        `${item.id} ${item.code} ${item.title} ${item.labels?.join(" ") ?? ""}`.toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .sort(
      (a, b) =>
        Number(b.code === words[0]) - Number(a.code === words[0]) ||
        Number(open(b)) - Number(open(a)),
    )
    .slice(0, 14);
  const pick = (item) => {
    find.value = "";
    hits.hidden = true;
    if (item.isEpic) location.hash = `epic=${item.id}`;
    else openBead(item.id);
  };
  hits.replaceChildren(
    ...found.map((item) =>
      h(
        "li",
        {},
        h(
          "button",
          { type: "button", onclick: () => pick(item) },
          h("span", { class: "code" }, item.code),
          h("span", { class: "grow" }, item.title),
          h("small", { class: "muted" }, item.isEpic ? "Epic" : stateText(item)),
        ),
      ),
    ),
    ...(found.length ? [] : [h("li", { class: "muted" }, "No bead or epic matches.")]),
  );
}
find.addEventListener("input", search);
find.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !hits.hidden) hits.querySelector("button")?.click();
  if (event.key === "Escape") hits.hidden = true;
});
document.addEventListener("pointerdown", (event) => {
  if (!event.target.closest(".find")) hits.hidden = true;
});

// ---------- routes and reads
function draw() {
  const route = decodeURIComponent(location.hash.slice(1));
  const id = route.startsWith("epic=") ? route.slice(5) : null;
  const tab = id !== null ? "work" : ["backlog", "insights"].includes(route) ? route : "work";
  const page = id !== null ? epicPage(id) : { work, backlog, insights }[tab]();
  view.replaceChildren(...page.flat(Infinity).filter(Boolean));
  for (const link of document.querySelectorAll("nav a")) {
    if (link.hash === `#${tab}`) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}
/** The summary's tiles link to sections of Work, which scroll rather than redraw. */
const SECTIONS = ["moving", "stopped", "nearly", "landed", "loose"];
const section = () => {
  const route = decodeURIComponent(location.hash.slice(1));
  return SECTIONS.includes(route) ? route : null;
};
addEventListener("hashchange", () => {
  if (!data) return;
  drawer.close();
  const target = section();
  if (target && document.getElementById(target)) {
    document.getElementById(target).scrollIntoView();
    return;
  }
  draw();
  if (target) document.getElementById(target)?.scrollIntoView();
  else scrollTo(0, 0);
});

const refresh = $("#refresh");
async function read(path, options) {
  const response = await fetch(path, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  data = body;
  now = Date.parse(data.readAt);
  refresh.title = `Read ${stamp(data.readAt)} from this machine's beads. Run bd sync first if the other machine moved work.`;
  const broken = data.mainBroken.length > 0;
  $("#main").className = broken ? "main bad" : "main go";
  $("#main").textContent = broken ? "Main broken" : "Main green";
  draw();
  if (section()) document.getElementById(section())?.scrollIntoView();
}
async function attempt(path, options) {
  refresh.disabled = true;
  $("#error").hidden = true;
  try {
    await read(path, options);
  } catch (error) {
    $("#error").textContent =
      `The read failed: ${error.message.replace(/\.?\s*$/, ".")}${data ? " This is the previous read." : ""}`;
    $("#error").hidden = false;
  }
  refresh.disabled = false;
}
refresh.addEventListener("click", () => attempt("refresh", { method: "POST" }));
attempt("data.json");
