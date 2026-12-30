"use client";

import { useParams } from "next/navigation";
import { AgentTicketDetail } from "../../../../components/agent/agent-ticket-detail";

export default function AgentTicketDetailPage() {
  const params = useParams<{ id: string }>();
  const id = typeof params?.id === "string" ? params.id : "";
  return (
    <div data-testid="page-agent-tickets-detail">
      <AgentTicketDetail ticketId={id} />
    </div>
  );
}
