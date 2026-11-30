// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { ServiceHome, ServiceView, ViewSnapshot } from "@spi-code/contracts";
import { useId, useState } from "react";
import { useStore } from "zustand";
import { navigate } from "../../app/navigation.js";
import { type createWatchStore, watchStore } from "../../store/watch.js";
import { threadStore } from "../../threads/store.js";
import { Calm } from "../today/calm.js";
import { todayRead } from "../today/read.js";
import { ServiceFlow } from "./flow.js";
import { Header } from "./Header.js";
import { TabBar } from "./TabBar.js";
import { TABS } from "./tabs.js";
import "../today/today.css";
import "./service.css";

type WatchStore = ReturnType<typeof createWatchStore>;

export default function ServicePage({
  id,
  tab,
  row,
  store = watchStore,
}: {
  id: string;
  tab?: string | undefined;
  row?: string | undefined;
  store?: WatchStore;
}) {
  const snapshot = useStore(store, (state) => state.snapshot?.body);
  const progress = useStore(store, (state) => state.progress);
  const requested = useStore(store, (state) => state.sweepRequest !== null);
  const service = snapshot?.services?.find((entry) => entry.service === id);
  const { home, view } = service ?? {};
  const read = todayRead(snapshot ?? null, progress, requested);
  const [first] = TABS;
  const active = TABS.find((entry) => entry.id === tab) ?? first;
  const readAgain = async () => {
    const state = store.getState();
    if (state.sweepRequest !== null || state.progress?.outcome === "running") return;
    return state.requestReadAgain();
  };
  return (
    <section className="service-page today" data-view-pane="service" aria-label={id}>
      <Header
        id={id}
        home={home}
        view={view}
        tab={active?.id ?? ""}
        read={read}
        onReadAgain={() => void readAgain().catch(() => undefined)}
      />
      {snapshot && home ? (
        <Home
          id={id}
          home={home}
          view={view}
          snapshot={snapshot}
          tab={tab}
          row={row}
          reading={read.reading}
        />
      ) : !snapshot && read.reading ? (
        <Calm line={{ text: `Reading ${id}.` }} />
      ) : (
        <p className="service-quiet" data-quiet="unread">
          ⌀ This fork was not read.
        </p>
      )}
    </section>
  );
}

function Home({
  id,
  home,
  view,
  snapshot,
  tab,
  row,
  reading,
}: {
  id: string;
  home: ServiceHome;
  view: ServiceView | undefined;
  snapshot: ViewSnapshot;
  tab: string | undefined;
  row: string | undefined;
  reading: boolean;
}) {
  const ids = useId();
  const threads = useStore(threadStore, (state) => state.threads);
  const [focus, setFocus] = useState(0);
  const [first] = TABS;
  const active = TABS.find((entry) => entry.id === tab) ?? first;
  if (!active) return null;
  const props = { id, home, view, snapshot, threads, reading };
  return (
    <div className="service-home">
      {view && (
        <ServiceFlow
          id={id}
          cells={view.cells}
          fleet={snapshot.briefing.today?.fleet}
          onRow={() => setFocus((count) => count + 1)}
        />
      )}
      <TabBar
        ids={ids}
        active={active}
        props={props}
        onTab={(next) =>
          navigate({ kind: "service", id, ...(next === first?.id ? {} : { tab: next }) })
        }
      />
      <div role="tabpanel" id={`${ids}-panel`} aria-labelledby={`${ids}-${active.id}`}>
        <active.Panel {...props} row={tab === active.id ? row : undefined} focus={focus} />
      </div>
    </div>
  );
}
