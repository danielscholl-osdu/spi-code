// Copyright 2026, Daniel Scholl
// SPDX-License-Identifier: MIT

import { createContext, useContext } from "react";

/**
 * True inside one of Today's tabs: a place drawn there leaves the title row to Today, draws no
 * place section of its own, and puts its title-row states on its first line.
 */
export const InTodayTab = createContext(false);

export const useInTodayTab = () => useContext(InTodayTab);
