// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { span } from "./components/evidence/words.js";
import { about, duration } from "./components/sweep/words.js";
import { clockTime, dayDateClock, monthDay, Time, TimedText } from "./time.js";

// 2026-11-06 09:04 in Chicago (UTC-6), 2026-11-07 00:04 in Tokyo (UTC+9).
const now = Date.parse("2026-11-06T15:04:00Z");
const chicago = { now, timeZone: "America/Chicago" };
const tokyo = { now, timeZone: "Asia/Tokyo" };

it.each([
  ["relative minutes", span(180_000), "3\u00a0min"],
  ["relative hours", span(3_600_000), "1\u00a0h"],
  ["relative days", span(172_800_000), "2\u00a0d"],
  ["elapsed seconds", duration(52_000), "52\u00a0s"],
  ["elapsed minutes and seconds", duration(82_000), "1\u00a0min 22\u00a0s"],
  ["elapsed hours and minutes", duration(3_720_000), "1\u00a0h 2\u00a0min"],
  ["usual seconds", about(39_600), "40\u00a0s"],
  ["usual minutes", about(120_000), "2\u00a0min"],
  [
    "future clock hints",
    clockTime("2026-11-06T17:19:00Z", chicago),
    "11:19 (in 2\u00a0h 15\u00a0min)",
  ],
])("keeps numbers and units inseparable in %s", (_, text, expected) => {
  expect(text).toBe(expected);
  expect(text).not.toMatch(/\d[ \t]+(?:s|min|h|d)\b/);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reads a past time today as a bare 24-hour clock time", () => {
  expect(clockTime("2026-11-06T14:02:00Z", chicago)).toBe("08:02");
  expect(
    clockTime("2026-11-06T22:30:00-06:00", { ...chicago, now: Date.parse("2026-11-07T05:00:00Z") }),
  ).toBe("22:30");
  expect(clockTime(now, chicago)).toBe("09:04");
});

it("adds a relative hint to a future time", () => {
  expect(clockTime("2026-11-06T15:36:00Z", chicago)).toBe("09:36 (in 32\u00a0min)");
  expect(clockTime("2026-11-06T15:04:20Z", chicago)).toBe("09:04 (in 1\u00a0min)");
  expect(clockTime("2026-11-06T17:04:00Z", chicago)).toBe("11:04 (in 2\u00a0h)");
  expect(clockTime("2026-11-06T17:19:00Z", chicago)).toBe("11:19 (in 2\u00a0h 15\u00a0min)");
  expect(clockTime("2026-11-10T15:04:00Z", chicago)).toBe("11-10 09:04 (in 4\u00a0d)");
});

it("dates a time across midnight, before and after", () => {
  const late = { ...chicago, now: Date.parse("2026-11-07T05:50:00Z") };
  expect(clockTime("2026-11-07T06:10:00Z", late)).toBe("11-07 00:10 (in 20\u00a0min)");
  const early = { ...chicago, now: Date.parse("2026-11-07T06:10:00Z") };
  expect(clockTime("2026-11-07T05:50:00Z", early)).toBe("11-06 23:50");
});

it("reads one instant in the window's zone, not UTC", () => {
  expect(clockTime("2026-11-06T14:02:00Z", chicago)).toBe("08:02");
  expect(clockTime("2026-11-06T14:02:00Z", tokyo)).toBe("11-06 23:02");
  expect(clockTime("2026-11-06T15:30:00Z", tokyo)).toBe("00:30 (in 26\u00a0min)");
});

it("reads a past moment as its weekday, date and clock in the window's zone", () => {
  expect(dayDateClock("2026-12-09T15:20:00Z", chicago)).toBe("Wed 9 Dec, 09:20");
  expect(dayDateClock("2026-12-09T15:20:00Z", tokyo)).toBe("Thu 10 Dec, 00:20");
  expect(dayDateClock(Date.parse("2026-12-15T17:40:00Z"), chicago)).toBe("Tue 15 Dec, 11:40");
});

it("passes through what it cannot read", () => {
  expect(clockTime("next sync", chicago)).toBe("next sync");
  expect(clockTime(Number.NaN, chicago)).toBe("");
});

it("renders a time element that keeps the ISO value in datetime", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const at = new Date(now + 32 * 60_000).toISOString();
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<Time at={at} />));
  const time = container.querySelector("time");
  expect(time?.getAttribute("datetime")).toBe(at);
  expect(time?.textContent).toBe(clockTime(at, { now }));
  expect(time?.textContent).toMatch(/^\d\d:\d\d \(in 32\u00a0min\)$/);
  await act(async () => root.unmount());
});

it("reads each ISO instant inside composed text as a time element", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const text = "2026-11-06T04:07:05.000Z to 2026-11-06T04:20:16+00:00 · held";
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<TimedText text={text} />));
  const times = [...container.querySelectorAll("time")];
  expect(times.map((time) => time.dateTime)).toEqual([
    "2026-11-06T04:07:05.000Z",
    "2026-11-06T04:20:16+00:00",
  ]);
  expect(container.textContent).toBe(
    `${clockTime("2026-11-06T04:07:05.000Z")} to ${clockTime("2026-11-06T04:20:16+00:00")} · held`,
  );
  await act(async () => root.render(<TimedText text="No time here" />));
  expect(container.innerHTML).toBe("No time here");
  await act(async () => root.unmount());
});

it.each([
  ["an identifier", "job-12026-11-06T04:07:05Z-tail failed"],
  ["an identifier suffix", "run_2026-11-06T04:07:05Z"],
  ["a URL", "see https://example.test/runs/2026-11-06T04:07:05Z/log"],
  ["a query string", "https://example.test/?at=2026-11-06T04:07:05Z"],
  ["a word after a full stop", "at 2026-11-06T04:07:05Z.tail"],
  ["a malformed date", "on 2026-02-30T10:00:00Z"],
  ["an out-of-range hour", "at 2026-11-06T25:00:00Z"],
  ["an out-of-range offset", "at 2026-11-06T04:07:05+24:00"],
])("leaves an ISO-looking string inside %s as text", async (_, text) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<TimedText text={text} />));
  expect(container.querySelector("time")).toBeNull();
  expect(container.textContent).toBe(text);
  await act(async () => root.unmount());
});

it("reads a standalone instant beside punctuation, brackets and the sentence's end", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const at = "2026-11-06T04:07:05Z";
  const text = `since ${at}. (${at}), "${at}"; ${at}`;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<TimedText text={text} />));
  expect([...container.querySelectorAll("time")].map((time) => time.dateTime)).toEqual([
    at,
    at,
    at,
    at,
  ]);
  const local = clockTime(at);
  expect(container.textContent).toBe(`since ${local}. (${local}), "${local}"; ${local}`);
  await act(async () => root.unmount());
});

it("reads a day alone as today or its date", () => {
  const now = new Date(2026, 11, 22, 18, 0).getTime();
  const at = (month: number, day: number) => new Date(2026, month, day, 1, 0).toISOString();
  expect([at(11, 22), at(11, 21), at(10, 24)].map((day) => monthDay(day, now))).toEqual([
    "today",
    "21 Dec",
    "24 Nov",
  ]);
});
