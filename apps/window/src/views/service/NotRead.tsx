// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { navigate, routeHash } from "../../app/navigation.js";
import { When } from "../../time.js";
import "./lists.css";

/** The not-read line: what was not read, when the rows shown were read, and the Evidence link. */
export function NotRead({ id, what, at }: { id: string; what: string; at?: string | undefined }) {
  return (
    <p className="service-list-unread" data-unread="">
      ⌀ {what} not read
      {at ? (
        <>
          . Showing the read from <When at={at} />
        </>
      ) : null}
      .{" "}
      <a
        href={routeHash({ kind: "evidence", from: { kind: "service", id } })}
        onClick={(event) => {
          event.preventDefault();
          navigate({ kind: "evidence", from: { kind: "service", id } });
        }}
      >
        Evidence ›
      </a>
    </p>
  );
}
