"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type FormEvent, useContext, useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft } from "lucide-react";
import {
  clearTicketDraft,
  getTicketErrorMessage,
  isIdempotencyConflict,
  loadTicketDraft,
  MODULE_FILTER_OPTIONS,
  normalizeTicketSummary,
  RequestIdTracker,
  sanitizeFromPath,
  saveTicketDraft,
  type TicketSummary,
} from "../../lib/agent-tickets";
import { apiGet, apiPost } from "../../lib/api-client";
import { SessionContext } from "../../lib/session-context";
import { ErrorState, LoadingState } from "../feedback/states";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import {
  TicketAttachmentsUploader,
  type TicketUploadItem,
} from "./ticket-attachments-uploader";
import styles from "./agent-tickets.module.css";

export function AgentTicketNewForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const session = useContext(SessionContext);
  const userId = session?.id ?? null;
  const fromParam = sanitizeFromPath(searchParams.get("from"));

  const [summary, setSummary] = useState<TicketSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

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
    let cancelled = false;
    setLoading(true);
    setLoadError("");
    apiGet<TicketSummary>("/business-query/tickets/summary")
      .then((response) => {
        if (cancelled || !mountedRef.current) return;
        setSummary(normalizeTicketSummary(response.data));
      })
      .catch((err) => {
        if (cancelled || !mountedRef.current) return;
        setLoadError(getTicketErrorMessage(err, "加载提单状态失败"));
      })
      .finally(() => {
        if (!cancelled && mountedRef.current) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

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

  if (loading) {
    return (
      <main className={styles.page}>
        <LoadingState label="正在加载提单表单" />
      </main>
    );
  }

  if (loadError) {
    return (
      <main className={styles.page}>
        <Link href="/agent/tickets" className={styles.backLink}>
          <ArrowLeft size={14} aria-hidden="true" />
          <span>返回工单列表</span>
        </Link>
        <ErrorState message={loadError} onRetry={() => window.location.reload()} />
      </main>
    );
  }

  if (!summary?.enabled || !summary?.can_create) {
    return (
      <main className={styles.page}>
        <header className={styles.header}>
          <div className={styles.headerMain}>
            <Link href="/agent/tickets" className={styles.backLink}>
              <ArrowLeft size={14} aria-hidden="true" />
              <span>返回工单列表</span>
            </Link>
            <h1 className={styles.title}>提需求</h1>
          </div>
        </header>
        <section className={styles.card} data-testid="ticket-create-disabled">
          <p className={styles.nextStep}>提单功能暂未开放</p>
        </section>
      </main>
    );
  }

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerMain}>
          <Link href="/agent/tickets" className={styles.backLink}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>返回工单列表</span>
          </Link>
          <h1 className={styles.title}>提需求</h1>
        </div>
      </header>

      {!summary.worker.online && (
        <div className={`${styles.banner} ${styles.bannerWarning}`} role="status">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>执行服务离线，需求已保存，恢复后会自动开始</span>
        </div>
      )}

      <form className={styles.formCard} onSubmit={handleSubmit}>
        <div className={styles.field}>
          <label htmlFor="ticket-new-text" className="ui-label">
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

        <div className={styles.fieldGrid}>
          <div className={styles.field}>
            <label htmlFor="ticket-new-module" className="ui-label">
              模块
            </label>
            <select
              id="ticket-new-module"
              className={styles.filterSelect}
              value={moduleKey}
              disabled={submitting}
              onChange={(event) => {
                setModuleKey(event.target.value);
                setConflictPending(false);
              }}
            >
              <option value="">不指定</option>
              {MODULE_FILTER_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          <div className={styles.field}>
            <label htmlFor="ticket-new-page-path" className="ui-label">
              相关页面
            </label>
            <Input
              id="ticket-new-page-path"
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

        <label className={styles.checkboxRow}>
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

        <div className={styles.field}>
          <span className="ui-label">附件</span>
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

        <div className={styles.submitBar}>
          <Button
            type="submit"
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
    </main>
  );
}
