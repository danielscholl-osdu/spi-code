// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import type { UpstreamInput } from "./classify.js";
import type { UpstreamLens, UpstreamStageId } from "./contract.js";

export function byChange(_input: UpstreamInput, _stage: UpstreamStageId): UpstreamLens {
  return { calm: "partial", sections: [] };
}
