"use client";

import { useTranslate } from "../../features/agent-chat/i18n";
import { ClipboardList, Factory, MessageSquarePlus, PackageSearch, ShoppingCart, Sparkles } from "lucide-react";
import { useTicketSummary } from "../../lib/ticket-summary-context";

const SUGGESTION_ICONS = [ShoppingCart, Factory, PackageSearch, ClipboardList, MessageSquarePlus];

const SUGGESTION_KEYS = ["suggestionOrders", "suggestionDelays", "suggestionStock", "suggestionPurchasing"] as const;

export function AgentWelcomeHeading() {
  const t = useTranslate();
  const ticketSummary = useTicketSummary();
  const canCreateTicket = Boolean(ticketSummary?.summary?.enabled && ticketSummary?.summary?.can_create);
  return <h1 className="agent-empty-title" data-testid="agent-welcome-heading">
    {canCreateTicket ? t("welcomeTitle") : t("welcomeTitleNoTicket")}
  </h1>;
}

export function AgentWelcomeSuggestions({ onPickSuggestion }: { onPickSuggestion: (question: string) => void }) {
  const t = useTranslate();
  const ticketSummary = useTicketSummary();
  const canCreateTicket = Boolean(ticketSummary?.summary?.enabled && ticketSummary?.summary?.can_create);
  const keys = canCreateTicket ? [...SUGGESTION_KEYS, "suggestionTicket" as const] : [...SUGGESTION_KEYS];
  return <ul className="agent-suggestions" aria-label={t("suggestionsLabel")}>
    {keys.map((key, index) => {
      const question = t(key);
      const Icon = SUGGESTION_ICONS[index] ?? Sparkles;
      return <li key={question}>
        <button type="button" className="agent-suggestion" onClick={() => onPickSuggestion(question)} data-testid="agent-suggestion" data-question={question}>
          <Icon size={16} strokeWidth={1.6} aria-hidden="true" />
          <span>{question}</span>
        </button>
      </li>;
    })}
  </ul>;
}

export function AgentWelcome({ onPickSuggestion }: { onPickSuggestion: (question: string) => void }) {
  return <div className="agent-empty" data-testid="agent-welcome">
    <AgentWelcomeHeading />
    <AgentWelcomeSuggestions onPickSuggestion={onPickSuggestion} />
  </div>;
}
