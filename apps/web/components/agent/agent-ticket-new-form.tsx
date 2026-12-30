"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type FormEvent, type KeyboardEvent, useContext, useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft } from "lucide-react";
import {
  clearTicketDraft,
  getTicketErrorMessage,
  isIdempotencyConflict,
  loadTicketDraft,
  MAX_TICKET_PAGE_PATH_LENGTH,
  MODULE_FILTER_OPTIONS,
  RequestIdTracker,
  sanitizeFromPath,
  saveTicketDraft,
} from "../../lib/agent-tickets";
import { AgentSettingsContext } from "../../features/agent-chat/settings/settings";
import themeStyles from "../../features/agent-chat/settings/theme.module.css";
import { apiPost } from "../../lib/api-client";
import { SessionContext } from "../../lib/session-context";
import { useTicketSummary } from "../../lib/ticket-summary-context";
import { cn } from "../../lib/utils";
import { ErrorState, LoadingState } from "../feedback/states";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import {
  TicketAttachmentsUploader,
  type TicketUploadItem,
} from "./ticket-attachments-uploader";
import styles from "./agent-tickets.module.css";
import listStyles from "./agent-tickets-list.module.css";

const MODULE_NONE = "__none__";

export function AgentTicketNewForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const session = useContext(SessionContext);
  const { theme } = useContext(AgentSettingsContext);
  const ticketSummaryCtx = useTicketSummary();
  const userId = session?.id ?? null;
  const fromParam = sanitizeFromPath(searchParams.get("from"));

  const summary = ticketSummaryCtx?.summary ?? null;
  const loading = ticketSummaryCtx ? !ticketSummaryCtx.loaded && !ticketSummaryCtx.summary : false;
  const loadError = ticketSummaryCtx && !ticketSummaryCtx.summary ? ticketSummaryCtx.error : "";

  const [text, setText] = useState("");
  const [moduleKey, setModuleKey] = useState("");
  const [pagePath, setPagePath] = useState(fromParam);
  const [financeRelated, setFinanceRelated] = useState(false);
  const [uploads, setUploads] = useState<TicketUploadItem[]>([]);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [conflictPending, setConflictPending] = useState(false);

  const mountedRef = useRef(true);
  const draftLoadedForRef = useRef<string | null>(null);
  const submitLockRef = useRef(false);
  const requestIdTrackerRef = useRef(new RequestIdTracker());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (draftLoadedForRef.current === userId) return;
    draftLoadedForRef.current = userId;
    requestIdTrackerRef.current.clear();
    setSubmitError("");
    setConflictPending(false);
    setUploads([]);
    const draft = loadTicketDraft(userId);
    if (draft) {
      setText(draft.text);
      setModuleKey(draft.module);
      setPagePath(draft.pagePath || fromParam);
      setFinanceRelated(draft.financeRelated);
    } else {
      setText("");
      setModuleKey("");
      setPagePath(fromParam);
      setFinanceRelated(false);
    }
  }, [userId, fromParam]);

  useEffect(() => {
    if (!userId || draftLoadedForRef.current !== userId) return;
    saveTicketDraft(userId, {
      text,
      module: moduleKey,
      pagePath,
      financeRelated,
    });
  }, [userId, text, moduleKey, pagePath, financeRelated]);

  const uploading = uploads.some((item) => item.status === "uploading");
  const isFinanceTicket =
    financeRelated || moduleKey === "finance" || pagePath.trim().startsWith("/finance");
  const uploadedIds = uploads
    .filter((item) => item.status === "uploaded" && item.attachmentId)
    .map((item) => item.attachmentId as string);

  async function submitTicket(forceRotateKey: boolean) {
    if (submitLockRef.current || uploading) return;
    const trimmedText = text.trim();
    if (!trimmedText) {
      setSubmitError("请填写需求描述");
      return;
    }
    const cleanPath = pagePath.trim() ? sanitizeFromPath(pagePath) : "";
    if (pagePath.trim() && !cleanPath) {
      setSubmitError("相关页面只能填写站内路径（以单个 / 开头）");
      return;
    }
    const payload = {
      text: trimmedText,
      ...(moduleKey ? { module: moduleKey } : {}),
      ...(cleanPath ? { page_path: cleanPath } : {}),
      ...(financeRelated ? { finance_related: true } : {}),
      ...(uploadedIds.length > 0 ? { attachment_ids: uploadedIds } : {}),
    };
    const requestId = forceRotateKey
      ? requestIdTrackerRef.current.rotate("submit", payload)
      : requestIdTrackerRef.current.get("submit", payload);

    submitLockRef.current = true;
    setSubmitting(true);
    setSubmitError("");
    try {
      const response = await apiPost<{ id: string }>("/business-query/tickets", {
        client_request_id: requestId,
        ...payload,
      });
      if (!mountedRef.current) return;
      requestIdTrackerRef.current.clear("submit");
      clearTicketDraft(userId);
      setConflictPending(false);
      router.push(`/agent/tickets/${encodeURIComponent(response.data.id)}`);
    } catch (err) {
      if (!mountedRef.current) return;
      if (isIdempotencyConflict(err)) {
        setConflictPending(true);
        setSubmitError("上一次提交可能已经生效，请先去「我的」工单核对后再决定是否换键重发");
      } else {
        setConflictPending(false);
        setSubmitError(getTicketErrorMessage(err, "提单失败，请重试"));
      }
    } finally {
      submitLockRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    void submitTicket(conflictPending);
  }

  function handleFormKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) {
      event.preventDefault();
    }
  }

  if (loading) {
    return (
      <main className={listStyles.page}>
        <div className={`${listStyles.inner} ${listStyles.innerForm}`}>
          <LoadingState label="正在加载提单表单" />
        </div>
      </main>
    );
  }

  if (loadError) {
    return (
      <main className={listStyles.page}>
        <div className={`${listStyles.inner} ${listStyles.innerForm}`}>
          <Link href="/agent/tickets" className={listStyles.backLink}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>返回工单列表</span>
          </Link>
          <ErrorState message={loadError} onRetry={() => void ticketSummaryCtx?.refresh()} />
        </div>
      </main>
    );
  }

  if (!summary?.enabled || !summary?.can_create) {
    return (
      <main className={listStyles.page}>
        <div className={`${listStyles.inner} ${listStyles.innerForm}`}>
          <header className={listStyles.header}>
            <div className={listStyles.headerTitleGroup}>
              <Link href="/agent/tickets" className={listStyles.backLink}>
                <ArrowLeft size={14} aria-hidden="true" />
                <span>返回工单列表</span>
              </Link>
              <h1 className={listStyles.title}>提需求</h1>
            </div>
          </header>
          <section className={listStyles.formCard} data-testid="ticket-create-disabled">
            <p className={styles.nextStep}>提单功能暂未开放</p>
          </section>
        </div>
      </main>
    );
  }

  return (
    <main className={listStyles.page}>
      <div className={`${listStyles.inner} ${listStyles.innerForm}`}>
        <header className={listStyles.header}>
          <div className={listStyles.headerTitleGroup}>
            <Link href="/agent/tickets" className={listStyles.backLink}>
              <ArrowLeft size={14} aria-hidden="true" />
              <span>返回工单列表</span>
            </Link>
            <h1 className={listStyles.title}>提需求</h1>
          </div>
        </header>

        <div className={`${listStyles.banner} ${listStyles.bannerInfo}`} role="status">
          <span>建议先和 AI 说清楚，AI 会帮你整理</span>
        </div>

        {!summary.worker.online && (
          <div className={`${listStyles.banner} ${listStyles.bannerWarning}`} role="status">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>执行服务离线，需求已保存，恢复后会自动开始</span>
          </div>
        )}

        <form className={listStyles.formCard} onSubmit={handleSubmit} onKeyDown={handleFormKeyDown}>
          <div className={listStyles.field}>
            <label htmlFor="ticket-new-text" className={listStyles.fieldLabel}>
              需求描述
            </label>
            <Textarea
              id="ticket-new-text"
              required
              rows={5}
              maxLength={5000}
              placeholder="请描述遇到的问题或想要的功能调整"
              value={text}
              disabled={submitting}
              onChange={(event) => {
                setText(event.target.value);
                setConflictPending(false);
              }}
            />
          </div>

          <div className={listStyles.fieldGrid}>
            <div className={listStyles.field}>
              <label htmlFor="ticket-new-module" className={listStyles.fieldLabel}>
                模块
              </label>
              <Select
                value={moduleKey || MODULE_NONE}
                disabled={submitting}
                onValueChange={(value) => {
                  setModuleKey(value === MODULE_NONE ? "" : value);
                  setConflictPending(false);
                }}
              >
                <SelectTrigger
                  id="ticket-new-module"
                  className={listStyles.formSelectTrigger}
                  aria-label="模块"
                >
                  <SelectValue placeholder="不指定" />
                </SelectTrigger>
                <SelectContent
                  className={cn(themeStyles.root, listStyles.selectContent)}
                  data-agent-theme={theme}
                >
                  <SelectItem value={MODULE_NONE}>不指定</SelectItem>
                  {MODULE_FILTER_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className={listStyles.field}>
              <label htmlFor="ticket-new-page-path" className={listStyles.fieldLabel}>
                相关页面
              </label>
              <Input
                id="ticket-new-page-path"
                maxLength={MAX_TICKET_PAGE_PATH_LENGTH}
                placeholder="例如 /sales/orders"
                value={pagePath}
                disabled={submitting}
                onChange={(event) => {
                  setPagePath(event.target.value);
                  setConflictPending(false);
                }}
              />
            </div>
          </div>

          <label className={listStyles.checkboxRow}>
            <input
              type="checkbox"
              checked={financeRelated}
              disabled={submitting}
              onChange={(event) => {
                setFinanceRelated(event.target.checked);
                setConflictPending(false);
              }}
            />
            <span>涉及金额或财务数据</span>
          </label>

          {isFinanceTicket && (
            <div className={`${listStyles.banner} ${listStyles.bannerInfo}`} role="status">
              <span>将按财务工单处理，正文只有你、老板和财务能看到</span>
            </div>
          )}

          <div className={listStyles.field}>
            <span className={listStyles.fieldLabel}>附件</span>
            <TicketAttachmentsUploader
              items={uploads}
              onChange={setUploads}
              disabled={submitting}
            />
          </div>

          {submitError && (
            <div className={styles.errorText} role="alert">
              <p className={styles.errorText}>{submitError}</p>
              {conflictPending && (
                <Link href="/agent/tickets" className={styles.inlineLink}>
                  去「我的」工单核对
                </Link>
              )}
            </div>
          )}

          <div className={listStyles.submitBar}>
            <Button
              type="submit"
              className={listStyles.primaryBtn}
              disabled={submitting || uploading}
              data-testid="ticket-submit-btn"
            >
              {submitting
                ? "提交中..."
                : uploading
                  ? "附件上传中..."
                  : conflictPending
                    ? "换键重发"
                    : "提交需求"}
            </Button>
          </div>
        </form>
      </div>
    </main>
  );
}
