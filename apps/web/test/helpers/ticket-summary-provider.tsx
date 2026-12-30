import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getTicketErrorMessage,
  normalizeTicketSummary,
  type TicketSummary,
} from "../../lib/agent-tickets";
import { apiGet } from "../../lib/api-client";
import { TicketSummaryContext } from "../../lib/ticket-summary-context";

export function TestTicketSummaryProvider({ children }: { children: ReactNode }) {
  const [summary, setSummary] = useState<TicketSummary | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const response = await apiGet<TicketSummary>("/business-query/tickets/summary");
      if (!mountedRef.current) return;
      setSummary(normalizeTicketSummary(response.data));
      setError("");
      setLoaded(true);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(getTicketErrorMessage(err, "加载提单状态失败"));
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value = useMemo(
    () => ({ summary, loaded, error, refresh }),
    [summary, loaded, error, refresh],
  );

  return (
    <TicketSummaryContext.Provider value={value}>
      {children}
    </TicketSummaryContext.Provider>
  );
}
