// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

/** The places scripts/verify-window.mjs opens, as `parseRoute` in apps/window/src/app/navigation.tsx reads them. */
export const PLACE =
  /^(today(\/(yours|forks)(\/(upstream|sync|integration|template|main|release|dependabot|other))?|\/template|\/stack(\/(7-days|\d{4}-\d\d-\d\d))?|\/releases(\/[\w-]+)?|\/security)?|upstream(\/(open|queued|synced))?|rollout|evidence(\?.*)?|service\/[a-z0-9-]+(\/[a-z-]+(\/[^/]+)?)?)$/;
