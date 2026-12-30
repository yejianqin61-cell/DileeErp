import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  HelpCircle,
  LoaderCircle,
  MessageSquarePlus,
  Rocket,
  XCircle,
} from "lucide-react";
import { formatDisplayStatus } from "../../lib/agent-tickets";
import styles from "./agent-tickets.module.css";

function badgeMeta(status: string | null | undefined) {
  switch (status) {
    case "queued":
      return { className: styles.statusNeutral, Icon: Clock };
    case "needs_info":
      return { className: styles.statusWarning, Icon: MessageSquarePlus };
    case "building":
      return { className: styles.statusInfo, Icon: LoaderCircle };
    case "deploying":
      return { className: styles.statusInfo, Icon: Rocket };
    case "not_live":
      return { className: styles.statusDanger, Icon: AlertTriangle };
    case "awaiting_acceptance":
      return { className: styles.statusWarning, Icon: Clock };
    case "completed":
      return { className: styles.statusSuccess, Icon: CheckCircle2 };
    case "failed":
      return { className: styles.statusDanger, Icon: XCircle };
    case "cancelled":
      return { className: styles.statusNeutral, Icon: Ban };
    default:
      return { className: styles.statusNeutral, Icon: HelpCircle };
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
  const { className, Icon } = badgeMeta(status);
  return (
    <span className={`${styles.statusBadge} ${className}`} data-testid={testId}>
      <Icon size={13} aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}
