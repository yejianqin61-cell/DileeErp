"use client";

import { AlertTriangle, Paperclip } from "lucide-react";
import {
  formatMessageAuthor,
  formatRequester,
  formatTicketRelativeTime,
  MESSAGE_KIND_LABELS,
  type TicketDetail,
} from "../../lib/agent-tickets";
import { formatBeijing } from "../../lib/audit-time";
import styles from "./agent-ticket-detail.module.css";

function splitFirstLine(text: string): { headline: string; rest: string } {
  const normalized = text.replace(/\r\n/g, "\n");
  const idx = normalized.indexOf("\n");
  if (idx === -1) return { headline: normalized, rest: "" };
  return {
    headline: normalized.slice(0, idx),
    rest: normalized.slice(idx + 1).replace(/^\n+/, ""),
  };
}

function readNoticeText(data: Record<string, unknown> | null): string {
  if (!data) return "";
  if (typeof data.text === "string") return data.text;
  return "";
}

export type TimelineEntry =
  | {
      kind: "message";
      key: string;
      sortTime: number | null;
      typeOrder: 1;
      originalIndex: number;
      message: TicketDetail["messages"][number];
    }
  | {
      kind: "notice";
      key: string;
      sortTime: number | null;
      typeOrder: 0;
      originalIndex: number;
      notice: TicketDetail["notices"][number];
    }
  | {
      kind: "result";
      key: string;
      sortTime: number | null;
      typeOrder: 0;
      originalIndex: number;
      summary: string;
      at: string | null;
      untimedAtTop: boolean;
    };

function parseTimelineTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const hasZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed);
  const normalized =
    /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmed) && !hasZone
      ? `${trimmed.replace(" ", "T")}Z`
      : trimmed;
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? null : parsed;
}

export function buildTimelineEntries(
  messages: TicketDetail["messages"],
  notices: TicketDetail["notices"],
  result?: { summary?: string | null; at?: string | null } | null,
): TimelineEntry[] {
  const entries: TimelineEntry[] = [
    ...messages.map((message, index) => ({
      kind: "message" as const,
      key: message.id,
      sortTime: parseTimelineTime(message.created_at),
      typeOrder: 1 as const,
      originalIndex: index,
      message,
    })),
    ...notices.map((notice, index) => ({
      kind: "notice" as const,
      key: `notice-${notice.seq}`,
      sortTime: parseTimelineTime(notice.at),
      typeOrder: 0 as const,
      originalIndex: index,
      notice,
    })),
  ];

  const resultSummary = result?.summary?.trim();
  if (resultSummary) {
    const parsedAt = parseTimelineTime(result?.at);
    entries.push({
      kind: "result",
      key: "exec-result",
      sortTime: parsedAt,
      typeOrder: 0,
      originalIndex: -1,
      summary: resultSummary,
      at: result?.at ?? null,
      untimedAtTop: parsedAt === null,
    });
  }

  entries.sort((a, b) => {
    const aTop = a.kind === "result" && a.untimedAtTop;
    const bTop = b.kind === "result" && b.untimedAtTop;
    if (aTop !== bTop) return aTop ? -1 : 1;

    if (a.sortTime === null && b.sortTime !== null) return 1;
    if (a.sortTime !== null && b.sortTime === null) return -1;
    if (a.sortTime !== null && b.sortTime !== null && a.sortTime !== b.sortTime) {
      return b.sortTime - a.sortTime;
    }
    if (a.typeOrder !== b.typeOrder) return a.typeOrder - b.typeOrder;
    return a.originalIndex - b.originalIndex;
  });

  return entries;
}

export function TicketDetailTimeline({
  detail,
  currentUserId,
}: {
  detail: TicketDetail;
  currentUserId?: string;
}) {
  if (detail.redacted) {
    return (
      <section className={styles.section} data-testid="ticket-redacted-notice">
        <p className={styles.say}>正文仅提单人、老板和财务可见</p>
      </section>
    );
  }

  const snapshot = detail.exec_snapshot;
  const brief = detail.brief?.trim() ?? "";
  const originalText = detail.original_text ?? "";
  const timelineEntries = buildTimelineEntries(
    detail.messages,
    detail.notices,
    snapshot?.result,
  );
  const hasWatchAlert = Boolean(snapshot?.watch?.detail && snapshot.watch.decided == null);
  const hasDeployFailure = Boolean(snapshot?.deploy?.failure);
  const hasDeployWarning = Boolean(snapshot?.deploy?.warning);
  const showProgress =
    timelineEntries.length > 0 || hasWatchAlert || hasDeployFailure || hasDeployWarning;
  const isOwnTicket = Boolean(
    currentUserId && detail.requester_id && detail.requester_id === currentUserId,
  );
  const submitOriginText = isOwnTicket
    ? "你提交了需求"
    : `${formatRequester(detail.source, detail.requester_id, currentUserId, detail.requester_name)}提交了需求`;

  return (
    <>
      {brief.length > 0 && (
        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>要改成什么样</h2>
          <p className={styles.preText}>{brief}</p>
        </section>
      )}

      {originalText.trim().length > 0 && (
        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>{isOwnTicket ? "你的原话" : "需求原话"}</h2>
          <p className={styles.say}>{originalText}</p>
        </section>
      )}

      {showProgress && (
        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>进展</h2>
          {hasWatchAlert && (
            <div className={`${styles.banner} ${styles.bannerWarning}`} style={{ marginBottom: 12 }}>
              <AlertTriangle size={15} aria-hidden="true" />
              <span>{snapshot?.watch?.detail}</span>
            </div>
          )}
          {hasDeployFailure && (
            <div className={`${styles.banner} ${styles.bannerDanger}`} style={{ marginBottom: 12 }}>
              <AlertTriangle size={15} aria-hidden="true" />
              <span>上线未成功：{snapshot?.deploy?.failure}</span>
            </div>
          )}
          {hasDeployWarning && (
            <div className={`${styles.banner} ${styles.bannerWarning}`} style={{ marginBottom: 12 }}>
              <AlertTriangle size={15} aria-hidden="true" />
              <span>{snapshot?.deploy?.warning}</span>
            </div>
          )}
          {timelineEntries.length > 0 && (
            <ul className={styles.timeline}>
              {timelineEntries.map((entry) => {
                if (entry.kind === "message") {
                  if (entry.message.kind === "question") {
                    const { headline, rest } = splitFirstLine(entry.message.body);
                    return (
                      <li key={entry.key} className={styles.timelineItem}>
                        <div className={styles.timelineBody}>
                          <span className={styles.timelineHeadline}>
                            <span className={styles.srOnly}>系统提问：</span>
                            {headline}
                          </span>
                          {rest && <p className={styles.timelineText}>{rest}</p>}
                          {entry.message.attachments.length > 0 && (
                            <ul className={styles.attachmentList}>
                              {entry.message.attachments.map((att) => (
                                <li key={att.id}>
                                  <a
                                    href={`/api/v1/business-query/tickets/${encodeURIComponent(detail.id)}/attachments/${encodeURIComponent(att.id)}`}
                                    className={styles.attachmentLink}
                                  >
                                    <Paperclip size={13} aria-hidden="true" />
                                    <span>{att.file_name}</span>
                                  </a>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                        {entry.message.created_at && (
                          <time
                            className={styles.timelineTime}
                            dateTime={entry.message.created_at}
                            title={formatBeijing(entry.message.created_at)}
                          >
                            {formatTicketRelativeTime(entry.message.created_at)}
                          </time>
                        )}
                      </li>
                    );
                  }
                  const author = formatMessageAuthor(
                    detail.source,
                    entry.message.author_id,
                    entry.message.author_name,
                    currentUserId,
                  );
                  const knownKindLabel = MESSAGE_KIND_LABELS[entry.message.kind];
                  if (!knownKindLabel && !entry.message.author_id) {
                    const { headline, rest } = splitFirstLine(entry.message.body);
                    return (
                      <li key={entry.key} className={styles.timelineItem}>
                        <div className={styles.timelineBody}>
                          <span className={styles.timelineHeadline}>
                            <span className={styles.srOnly}>系统提示：</span>
                            {headline}
                          </span>
                          {rest && <p className={styles.timelineText}>{rest}</p>}
                        </div>
                        {entry.message.created_at && (
                          <time
                            className={styles.timelineTime}
                            dateTime={entry.message.created_at}
                            title={formatBeijing(entry.message.created_at)}
                          >
                            {formatTicketRelativeTime(entry.message.created_at)}
                          </time>
                        )}
                      </li>
                    );
                  }
                  const kindLabel = knownKindLabel ?? "消息";
                  return (
                    <li key={entry.key} className={styles.timelineItem}>
                      <div className={styles.timelineBody}>
                        <span className={styles.timelineHeadline}>
                          <span>{kindLabel}</span>
                          <span aria-hidden="true"> · </span>
                          <span>{author}</span>
                        </span>
                        <p className={styles.timelineText}>{entry.message.body}</p>
                        {entry.message.attachments.length > 0 && (
                          <ul className={styles.attachmentList}>
                            {entry.message.attachments.map((att) => (
                              <li key={att.id}>
                                <a
                                  href={`/api/v1/business-query/tickets/${encodeURIComponent(detail.id)}/attachments/${encodeURIComponent(att.id)}`}
                                  className={styles.attachmentLink}
                                >
                                  <Paperclip size={13} aria-hidden="true" />
                                  <span>{att.file_name}</span>
                                </a>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      {entry.message.created_at && (
                        <time
                          className={styles.timelineTime}
                          dateTime={entry.message.created_at}
                          title={formatBeijing(entry.message.created_at)}
                        >
                          {formatTicketRelativeTime(entry.message.created_at)}
                        </time>
                      )}
                    </li>
                  );
                }
                if (entry.kind === "notice") {
                  const rawText = readNoticeText(entry.notice.data);
                  if (!rawText.trim()) return null;
                  const { headline, rest } = splitFirstLine(rawText);
                  const isQuestionNotice = entry.notice.data?.kind === "question";
                  return (
                    <li key={entry.key} className={styles.timelineItem}>
                      <div className={styles.timelineBody}>
                        <span className={styles.timelineHeadline}>
                          <span className={styles.srOnly}>
                            {isQuestionNotice ? "系统提问：" : "系统提示："}
                          </span>
                          {headline}
                        </span>
                        {rest && <p className={styles.timelineText}>{rest}</p>}
                      </div>
                      {entry.notice.at && (
                        <time
                          className={styles.timelineTime}
                          dateTime={entry.notice.at}
                          title={formatBeijing(entry.notice.at)}
                        >
                          {formatTicketRelativeTime(entry.notice.at)}
                        </time>
                      )}
                    </li>
                  );
                }
                const { headline, rest } = splitFirstLine(entry.summary);
                return (
                  <li key={entry.key} className={styles.timelineItem}>
                    <div className={styles.timelineBody}>
                      <span className={styles.timelineHeadline}>
                        <span className={styles.srOnly}>执行结果：</span>
                        {headline}
                      </span>
                      {rest && <p className={styles.timelineText}>{rest}</p>}
                    </div>
                    {entry.at && (
                      <time
                        className={styles.timelineTime}
                        dateTime={entry.at}
                        title={formatBeijing(entry.at)}
                      >
                        {formatTicketRelativeTime(entry.at)}
                      </time>
                    )}
                  </li>
                );
              })}
              <li key="origin-submit" className={styles.timelineItem}>
                <div className={styles.timelineBody}>
                  <span className={styles.timelineHeadline}>{submitOriginText}</span>
                </div>
                {detail.created_at && (
                  <time
                    className={styles.timelineTime}
                    dateTime={detail.created_at}
                    title={formatBeijing(detail.created_at)}
                  >
                    {formatTicketRelativeTime(detail.created_at)}
                  </time>
                )}
              </li>
            </ul>
          )}
        </section>
      )}
    </>
  );
}
