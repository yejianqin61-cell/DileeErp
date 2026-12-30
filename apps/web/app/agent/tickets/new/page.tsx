import { Suspense } from "react";
import { AgentTicketNewForm } from "../../../../components/agent/agent-ticket-new-form";

export default function AgentTicketNewPage() {
  return (
    <div data-testid="page-agent-tickets-new">
      <Suspense fallback={null}>
        <AgentTicketNewForm />
      </Suspense>
    </div>
  );
}
