"use client";

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { AgentSessionSidebar } from "../../components/agent/agent-session-sidebar";
import { AgentSessionsProvider } from "../../features/agent-chat/sessions/agent-sessions-context";
import { cn } from "../../lib/utils";

export default function AgentLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  return (
    <AgentSessionsProvider>
      <div className="agent-layout">
        <AgentSessionSidebar />
        <div className={cn("agent-layout-main", pathname === "/agent" && "agent-layout-main-agent")}>
          {children}
        </div>
      </div>
    </AgentSessionsProvider>
  );
}
