"use client";

import { useEffect, useId, useRef, useState } from "react";
import { LoaderCircle, Paperclip, RotateCcw, X } from "lucide-react";
import {
  MAX_TICKET_ATTACHMENTS,
  TICKET_ATTACHMENT_ACCEPT,
  TICKET_ATTACHMENT_HINT,
  validateTicketAttachmentFile,
} from "../../lib/agent-tickets";
import { ApiClientError } from "../../lib/api-client";
import { Button } from "../ui/button";
import styles from "./agent-tickets.module.css";
import listStyles from "./agent-tickets-list.module.css";

export type TicketUploadItem = {
  localId: string;
  file: File;
  name: string;
  size: number;
  status: "uploading" | "uploaded" | "failed";
  attachmentId?: string;
  error?: string;
};

async function uploadTicketAttachment(file: File, signal: AbortSignal): Promise<string> {
  const body = new FormData();
  body.append("file", file);
  const response = await fetch("/api/v1/attachments", {
    method: "POST",
    body,
    credentials: "include",
    signal,
  });
  const result = (await response.json().catch(() => null)) as {
    data?: { id?: string };
    error?: { code?: string; message?: string };
  } | null;
  if (!response.ok || !result?.data?.id) {
    throw new ApiClientError(
      result?.error?.code ?? "REQUEST_ERROR",
      result?.error?.message ?? `附件上传失败（状态码 ${response.status}）`,
    );
  }
  return result.data.id;
}

export function TicketAttachmentsUploader({
  items,
  onChange,
  disabled = false,
  inputTestId = "ticket-attachment-input",
  compact = false,
}: {
  items: TicketUploadItem[];
  onChange: (updater: (prev: TicketUploadItem[]) => TicketUploadItem[]) => void;
  disabled?: boolean;
  inputTestId?: string;
  compact?: boolean;
}) {
  const hintId = useId();
  const [validationError, setValidationError] = useState("");
  const seqRef = useRef(0);
  const controllersRef = useRef(new Map<string, AbortController>());

  useEffect(() => {
    const controllers = controllersRef.current;
    return () => {
      for (const controller of controllers.values()) {
        controller.abort();
      }
      controllers.clear();
    };
  }, []);

  async function runUpload(localId: string, file: File) {
    controllersRef.current.get(localId)?.abort();
    const controller = new AbortController();
    controllersRef.current.set(localId, controller);
    const timer = setTimeout(() => controller.abort(), 120000);
    try {
      const attachmentId = await uploadTicketAttachment(file, controller.signal);
      if (controller.signal.aborted) return;
      onChange((prev) =>
        prev.map((item) =>
          item.localId === localId
            ? { ...item, status: "uploaded", attachmentId, error: undefined }
            : item,
        ),
      );
    } catch (cause) {
      if (controller.signal.aborted) return;
      const message =
        cause instanceof ApiClientError ? cause.message : "上传失败，请重试";
      onChange((prev) =>
        prev.map((item) =>
          item.localId === localId
            ? { ...item, status: "failed", error: message }
            : item,
        ),
      );
    } finally {
      clearTimeout(timer);
      if (controllersRef.current.get(localId) === controller) {
        controllersRef.current.delete(localId);
      }
    }
  }

  function handleSelectFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    setValidationError("");
    const errors: string[] = [];
    const accepted: TicketUploadItem[] = [];
    let currentCount = items.length;

    for (const file of Array.from(files)) {
      if (currentCount >= MAX_TICKET_ATTACHMENTS) {
        errors.push(`最多上传 ${MAX_TICKET_ATTACHMENTS} 个附件`);
        break;
      }
      const fileError = validateTicketAttachmentFile(file);
      if (fileError) {
        errors.push(fileError);
        continue;
      }
      seqRef.current += 1;
      const localId = `att-${Date.now().toString(36)}-${seqRef.current}`;
      accepted.push({
        localId,
        file,
        name: file.name,
        size: file.size,
        status: "uploading",
      });
      currentCount += 1;
    }

    if (errors.length > 0) {
      setValidationError(errors.join("；"));
    }
    if (accepted.length === 0) return;
    onChange((prev) => [...prev, ...accepted]);
    for (const item of accepted) {
      void runUpload(item.localId, item.file);
    }
  }

  function handleRetry(item: TicketUploadItem) {
    setValidationError("");
    onChange((prev) =>
      prev.map((entry) =>
        entry.localId === item.localId
          ? { ...entry, status: "uploading", error: undefined }
          : entry,
      ),
    );
    void runUpload(item.localId, item.file);
  }

  function handleRemove(localId: string) {
    const controller = controllersRef.current.get(localId);
    if (controller) {
      controller.abort();
      controllersRef.current.delete(localId);
    }
    onChange((prev) => prev.filter((item) => item.localId !== localId));
  }

  const fullHint = `PDF、JPG、PNG、Excel，最多 ${MAX_TICKET_ATTACHMENTS} 个，单个不超过 20 MB。${TICKET_ATTACHMENT_HINT}`;
  return (
    <div className={styles.uploader}>
      <div className={listStyles.attachRow}>
        <label
          className={`${listStyles.attachButton} ${disabled ? listStyles.attachButtonDisabled : ""}`}
          title={compact ? fullHint : undefined}
        >
          <Paperclip size={15} aria-hidden="true" />
          <span>添加附件</span>
          <input
            type="file"
            className={listStyles.srOnlyInput}
            multiple
            accept={TICKET_ATTACHMENT_ACCEPT}
            disabled={disabled}
            aria-label="上传附件"
            aria-describedby={compact ? hintId : undefined}
            data-testid={inputTestId}
            onChange={(event) => {
              handleSelectFiles(event.target.files);
              event.target.value = "";
            }}
          />
        </label>
        {compact ? (
          <span id={hintId} className={listStyles.srOnlyInput}>
            {fullHint}
          </span>
        ) : (
          <span className={styles.mutedText}>
            PDF、JPG、PNG、Excel，最多 {MAX_TICKET_ATTACHMENTS} 个，单个不超过 20 MB
          </span>
        )}
      </div>
      {!compact && <p className={styles.uploaderHint}>{TICKET_ATTACHMENT_HINT}</p>}
      {validationError && (
        <p className={styles.errorText} role="alert">
          {validationError}
        </p>
      )}
      {items.length > 0 && (
        <ul className={styles.uploadList}>
          {items.map((item) => (
            <li key={item.localId} className={styles.uploadItem}>
              <div className={styles.uploadItemMain}>
                <Paperclip size={13} aria-hidden="true" />
                <span className={styles.uploadFileName}>{item.name}</span>
                {item.status === "uploading" && (
                  <span className={styles.mutedText} role="status">
                    <LoaderCircle size={12} className="spin" aria-hidden="true" /> 上传中
                  </span>
                )}
                {item.status === "uploaded" && (
                  <span className={styles.uploadOk} role="status">已上传</span>
                )}
                {item.status === "failed" && (
                  <span className={styles.uploadFail} role="alert">
                    {item.error || "上传失败"}
                  </span>
                )}
              </div>
              <div className={styles.uploadItemActions}>
                {item.status === "failed" && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={disabled}
                    aria-label={`重试 ${item.name}`}
                    onClick={() => handleRetry(item)}
                  >
                    <RotateCcw size={13} aria-hidden="true" />
                    <span>重试</span>
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  aria-label={`移除 ${item.name}`}
                  onClick={() => handleRemove(item.localId)}
                >
                  <X size={13} aria-hidden="true" />
                  <span>移除</span>
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
