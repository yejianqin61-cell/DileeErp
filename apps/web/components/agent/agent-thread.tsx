"use client";

import { useTranslate } from "../../features/agent-chat/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import type { MessageVersions } from "../../features/agent-chat/chat/branches";
import type { AgentTurn } from "../../lib/agent-chat";
import type { TicketDraftTicketInfo } from "../../lib/business-query-state";
import { AgentAssistantMessage, AgentUserMessage } from "./agent-message";
import { AgentWelcome } from "./agent-welcome";

/**
 * 对话滚动区。
 *
 * 滚动策略（用户要求「新消息到达时智能滚到底部，但用户主动看历史时不要强制拉回」）：
 *   * 距底部 80px 内 → 认为在「跟随最新」，内容变化时自动贴底；
 *   * 一旦用户往上翻出 80px → 立刻停止自动贴底，只在右下角给一个「回到底部」；
 *   * 用户自己发消息时（scrollSignal 变化）强制恢复跟随并贴底。
 * 滚动写在 rAF 里：同一次回答可能一帧内收到多个 answer_delta，
 * 合并成一次 scrollTop 赋值，避免滚动动画抖动。
 */
export function AgentThread({
  turns,
  onPickSuggestion,
  onRetryTurn,
  scrollSignal,
  versions,
  locked,
  onEditTurn,
  onSelectVersion,
  ticketEnabled = false,
  draftContextByRunId,
  submittedTickets,
  ticketUpdates,
  onDraftSubmitted,
}: {
  turns: AgentTurn[];
  versions: ReadonlyMap<string, MessageVersions>;
  locked: boolean;
  onEditTurn: (runId: string, question: string) => void;
  onSelectVersion: (runId: string) => void;
  onPickSuggestion: (question: string) => void;
  onRetryTurn: (question: string) => void;
  /** 每次用户发问自增：强制贴底（即使他刚才在看历史）。 */
  scrollSignal: number;
  ticketEnabled?: boolean;
  draftContextByRunId?: ReadonlyMap<string, string[]>;
  submittedTickets?: Readonly<Record<string, TicketDraftTicketInfo>>;
  ticketUpdates?: Readonly<Record<string, { ticket_no: string | null; display_status: string }>>;
  onDraftSubmitted?: (runId: string, ticket: TicketDraftTicketInfo) => void;
}) {
  const t = useTranslate();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [following, setFollowing] = useState(true);
  const empty = turns.length === 0;

  const stickToBottom = useCallback(() => {
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, []);

  function handleScroll() {
    const element = scrollRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    setFollowing(distance <= 80);
  }

  // 内容变化：跟随中才贴底。
  useEffect(() => {
    if (!following) return;
    const timer = setTimeout(stickToBottom, 0);
    return () => clearTimeout(timer);
  }, [turns, following, stickToBottom]);

  // 用户发问：无论如何恢复跟随。
  useEffect(() => {
    if (scrollSignal === 0) return;
    setFollowing(true);
    const timer = setTimeout(stickToBottom, 0);
    return () => clearTimeout(timer);
  }, [scrollSignal, stickToBottom]);

  const latestDraftIndex = turns.reduce(
    (latest, turn, idx) => (turn.ticketDraft ? idx : latest),
    -1,
  );

  return <div className="agent-thread-wrap">
    <div ref={scrollRef} className={`agent-scroll${empty ? " agent-scroll-empty" : ""}`} onScroll={handleScroll} data-testid="agent-scroll">
      {empty
        ? <AgentWelcome onPickSuggestion={onPickSuggestion} />
        : <div className="agent-thread" data-testid="agent-thread">
          {turns.map((turn, index) => {
            const ticketId = turn.ticketDraft?.ticket?.id ?? submittedTickets?.[turn.runId]?.id ?? null;
            const liveTicket = ticketId && ticketUpdates ? ticketUpdates[ticketId] ?? null : null;
            const draftHasNewerInBranch = Boolean(turn.ticketDraft) && index < latestDraftIndex;
            const draftSuperseded = draftHasNewerInBranch && turn.ticketDraft?.status !== "submitted";
            return <div className="agent-turn" key={turn.runId}>
              <AgentUserMessage text={turn.question} versions={versions.get(turn.runId)} disabled={locked} onEdit={(question) => onEditTurn(turn.runId, question)} onSelectVersion={onSelectVersion} />
              <AgentAssistantMessage
                turn={turn}
                onRetry={onRetryTurn}
                ticketEnabled={ticketEnabled}
                draftSuperseded={draftSuperseded}
                draftHasNewerInBranch={draftHasNewerInBranch}
                draftContextRunIds={draftContextByRunId?.get(turn.runId) ?? []}
                draftLiveTicket={liveTicket}
                onDraftSubmitted={onDraftSubmitted}
              />
            </div>;
          })}
        </div>}
    </div>
    {!empty && (
      <div className="agent-scroll-bottom-band">
        {!following && (
          <button
            type="button"
            className="agent-scroll-bottom"
            onClick={() => { setFollowing(true); stickToBottom(); }}
            title={t("scrollToBottom")}
            aria-label={t("scrollToBottom")}
            data-testid="agent-scroll-bottom"
          >
            <ArrowDown size={15} />
          </button>
        )}
      </div>
    )}
  </div>;
}
