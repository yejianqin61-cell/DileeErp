"use client";

import { createContext, useContext } from "react";
import type { TicketSummary } from "./agent-tickets";

export type TicketSummaryContextValue = {
  summary: TicketSummary | null;
  loaded: boolean;
  error: string;
  refresh: () => Promise<void>;
};

export const TicketSummaryContext = createContext<TicketSummaryContextValue | null>(null);

export function useTicketSummary(): TicketSummaryContextValue | null {
  return useContext(TicketSummaryContext);
}
