// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { notReadSection, type UpstreamSectionResult } from "./cells.js";
import type { UpstreamInput } from "./classify.js";

export function queuedSection(_input: UpstreamInput): UpstreamSectionResult {
  return notReadSection({ id: "upstream:queued", text: "Queued" });
}
