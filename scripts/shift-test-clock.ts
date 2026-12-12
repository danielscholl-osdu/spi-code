// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { beforeEach } from "vitest";

// Git Bash drops TZ before it starts a Windows program, so scripts/check names its zone here.
if (process.env.SPI_TEST_ZONE) process.env.TZ = process.env.SPI_TEST_ZONE;

const RealDate = globalThis.Date;
const offset = 400 * 24 * 60 * 60 * 1_000;

// Keep real timers and a ticking clock without a Proxy trap on every Date call.
function ShiftedDate(this: unknown, ...args: unknown[]): Date | string {
  if (!new.target) return new RealDate(RealDate.now() + offset).toString();
  if (new.target === ShiftedDate) {
    if (args.length === 0) return new RealDate(RealDate.now() + offset);
    if (args.length === 1) return new RealDate(args[0] as string | number | Date);
  }
  return Reflect.construct(
    RealDate,
    args.length ? args : [RealDate.now() + offset],
    new.target === ShiftedDate ? RealDate : new.target,
  );
}
Object.setPrototypeOf(ShiftedDate, RealDate);
ShiftedDate.prototype = RealDate.prototype;
ShiftedDate.now = () => RealDate.now() + offset;

globalThis.Date = ShiftedDate as unknown as DateConstructor;
beforeEach(() => {
  // Vitest's useRealTimers/unstubAllGlobals can restore the original Date between tests.
  if (globalThis.Date === RealDate) globalThis.Date = ShiftedDate as unknown as DateConstructor;
});
