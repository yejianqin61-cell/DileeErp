import { formatDisplayStatus } from "../../lib/agent-tickets";
import styles from "./agent-tickets-list.module.css";

function dotClassName(status: string | null | undefined) {
  switch (status) {
    case "needs_info":
    case "awaiting_acceptance":
      return styles.statusPending;
    case "building":
    case "deploying":
      return styles.statusInfo;
    case "completed":
      return styles.statusSuccess;
    case "failed":
    case "not_live":
      return styles.statusDanger;
    default:
      return styles.statusQueue;
  }
}

export function TicketStatusBadge({
  status,
  testId,
}: {
  status: string | null | undefined;
  testId?: string;
}) {
  const label = formatDisplayStatus(status);
  return (
    <span className={styles.statusBadge} data-testid={testId}>
      <span className={`${styles.statusDot} ${dotClassName(status)}`} aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}
