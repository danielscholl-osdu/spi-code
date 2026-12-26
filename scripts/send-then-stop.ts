// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

/** Sends, waits until the reply streams or the time is up, then stops it. A failed send rejects here. */
export async function sendThenStop<Sent, Stopped>(turn: {
  send: () => Promise<Sent>;
  streaming: () => boolean;
  stop: () => Promise<Stopped>;
  timeoutMs: number;
}): Promise<{ sent: Sent; stopped: Stopped }> {
  const sending = turn.send();
  // The send can fail while this still waits to stop it; unhandled, that would end the process.
  sending.catch(() => {});
  const deadline = Date.now() + turn.timeoutMs;
  while (!turn.streaming() && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
  const stopped = await turn.stop();
  return { sent: await sending, stopped };
}
