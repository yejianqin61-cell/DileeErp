"use client";

import { useContext, useEffect, useRef } from "react";
import { AgentSettingsContext } from "../../features/agent-chat/settings/settings";
import themeStyles from "../../features/agent-chat/settings/theme.module.css";
import {
  formatModuleLabel,
  MAX_TICKET_BRIEF_LENGTH,
  MAX_TICKET_TITLE_LENGTH,
  MODULE_FILTER_OPTIONS,
  type TicketActionName,
  type TicketRevertPreviewData,
} from "../../lib/agent-tickets";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import styles from "./agent-ticket-detail.module.css";

export type TicketEditDialogProps = {
  open: boolean;
  editInitial: {
    title: string;
    module: string | null;
    brief: string | null;
    originalText: string;
    redacted: boolean;
    canEditBrief: boolean;
  } | null;
  editTitle: string;
  editModule: string;
  editBrief: string;
  editError: string;
  editSaving: boolean;
  editBriefLocked: boolean;
  editBriefCopied: boolean;
  editLatest: { title: string; module: string | null; brief: string | null } | null;
  editCanEdit: boolean;
  editNeedsReload: boolean;
  editReloading: boolean;
  onClose: () => void;
  onTitleChange: (value: string) => void;
  onModuleChange: (value: string) => void;
  onBriefChange: (value: string) => void;
  onCopyBrief: () => void;
  onReload: () => void;
  onSave: () => void;
};

export function TicketEditDialog({
  open,
  editInitial,
  editTitle,
  editModule,
  editBrief,
  editError,
  editSaving,
  editBriefLocked,
  editBriefCopied,
  editLatest,
  editCanEdit,
  editNeedsReload,
  editReloading,
  onClose,
  onTitleChange,
  onModuleChange,
  onBriefChange,
  onCopyBrief,
  onReload,
  onSave,
}: TicketEditDialogProps) {
  const { theme } = useContext(AgentSettingsContext);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const conflictRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    if (!editError && !editLatest) return;
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0;
    }
    if (conflictRef.current && typeof conflictRef.current.scrollIntoView === "function") {
      conflictRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [open, editError, editLatest, editNeedsReload]);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !editSaving) onClose();
      }}
    >
      <DialogContent
        className={cn(themeStyles.root, styles.editDialog)}
        data-agent-theme={theme}
        data-testid="ticket-edit-dialog"
      >
        <DialogHeader>
          <DialogTitle>编辑工单</DialogTitle>
          <DialogDescription>只保存有改动的字段。</DialogDescription>
        </DialogHeader>
        {editInitial && (
          <div ref={bodyRef} className={styles.editDialogBody} data-testid="ticket-edit-body">
            {(editError || editLatest) && (
              <div ref={conflictRef} className={styles.editAlertStack}>
                {editError && (
                  <div
                    className={`${styles.banner} ${styles.bannerDanger} ${styles.editErrorBanner}`}
                  >
                    <p
                      className={styles.editErrorText}
                      role="alert"
                      aria-live="assertive"
                      data-testid="ticket-edit-error"
                    >
                      {editError}
                    </p>
                    {editNeedsReload && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={editReloading}
                        onClick={onReload}
                        data-testid="ticket-edit-reload"
                      >
                        {editReloading ? "获取中..." : "重新获取"}
                      </Button>
                    )}
                  </div>
                )}
                {editLatest && (
                  <div
                    className={`${styles.banner} ${styles.bannerWarning} ${styles.editConflictBanner}`}
                    data-testid="ticket-edit-conflict"
                  >
                    <div className={styles.editConflictBox}>
                      <strong>最新内容：</strong>
                      {!editInitial.redacted && <p>标题：{editLatest.title}</p>}
                      <p>模块：{formatModuleLabel(editLatest.module)}</p>
                      {!editInitial.redacted && <p>整理稿：{editLatest.brief ?? "—"}</p>}
                    </div>
                  </div>
                )}
              </div>
            )}

            {!editInitial.redacted && (
              <div className={styles.editField}>
                <label htmlFor="ticket-edit-title" className={styles.editLabel}>
                  标题
                </label>
                <Input
                  id="ticket-edit-title"
                  value={editTitle}
                  maxLength={MAX_TICKET_TITLE_LENGTH}
                  onChange={(event) => onTitleChange(event.target.value)}
                  disabled={editSaving}
                  data-testid="ticket-edit-title"
                />
              </div>
            )}

            <div className={styles.editField}>
              <label htmlFor="ticket-edit-module" className={styles.editLabel}>
                模块
              </label>
              <select
                id="ticket-edit-module"
                className={styles.editSelect}
                value={editModule}
                onChange={(event) => onModuleChange(event.target.value)}
                disabled={editSaving}
                data-testid="ticket-edit-module"
              >
                <option value="">未指定</option>
                {MODULE_FILTER_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              {editInitial.module !== "finance" && editModule === "finance" && (
                <div
                  className={`${styles.banner} ${styles.bannerWarning}`}
                  role="status"
                  data-testid="ticket-edit-finance-warning"
                >
                  <span>改为财务后，只有提单人和有财务权限的人能看到内容</span>
                </div>
              )}
            </div>

            {!editInitial.redacted && (
              <>
                <div className={styles.editField}>
                  <label htmlFor="ticket-edit-brief" className={styles.editLabel}>
                    整理稿
                  </label>
                  {editInitial.canEditBrief || editBriefLocked ? (
                    <>
                      <Textarea
                        id="ticket-edit-brief"
                        rows={8}
                        value={editBrief}
                        maxLength={MAX_TICKET_BRIEF_LENGTH}
                        readOnly={editBriefLocked}
                        onChange={(event) => onBriefChange(event.target.value)}
                        disabled={editSaving}
                        data-testid="ticket-edit-brief"
                      />
                      {editBriefLocked && (
                        <div className={styles.buttonRow}>
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={onCopyBrief}
                            data-testid="ticket-edit-copy-brief"
                          >
                            {editBriefCopied ? "已复制" : "复制整理稿"}
                          </Button>
                        </div>
                      )}
                    </>
                  ) : (
                    <p className={styles.mutedText} data-testid="ticket-edit-brief-readonly">
                      已开始处理，整理稿不能再改，请用补充说明
                    </p>
                  )}
                </div>

                <div className={styles.editField}>
                  <span className={styles.editLabel}>需求原话（只读）</span>
                  <p className={styles.say} data-testid="ticket-edit-original">
                    {editInitial.originalText}
                  </p>
                </div>
              </>
            )}
          </div>
        )}
        <DialogFooter className={styles.dialogFooter}>
          <button
            type="button"
            className={`${styles.secondaryBtn} ${styles.inlineActionBtn}`}
            disabled={editSaving}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className={`${styles.primaryBtn} ${styles.inlineActionBtn}`}
            disabled={editSaving || !editCanEdit || editNeedsReload}
            onClick={onSave}
            data-testid="ticket-edit-save"
          >
            {editSaving ? "保存中..." : "保存"}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function TicketConfirmDialog({
  confirmKind,
  submittingAction,
  onClose,
  onConfirm,
}: {
  confirmKind: "cancel" | "kill" | null;
  submittingAction: string | null;
  onClose: () => void;
  onConfirm: (kind: "cancel" | "kill") => void;
}) {
  const { theme } = useContext(AgentSettingsContext);
  return (
    <Dialog
      open={confirmKind !== null}
      onOpenChange={(open) => {
        if (!open && submittingAction === null) onClose();
      }}
    >
      <DialogContent
        role="alertdialog"
        className={cn(themeStyles.root, styles.confirmDialog)}
        data-agent-theme={theme}
      >
        <DialogHeader>
          <DialogTitle>{confirmKind === "kill" ? "确认终止执行" : "确认取消工单"}</DialogTitle>
          <DialogDescription>
            {confirmKind === "kill"
              ? "终止后当前修改将停止，未完成的部分不会上线。"
              : "取消后这张工单将不再继续处理。"}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="secondary"
            disabled={submittingAction !== null}
            onClick={onClose}
          >
            取消
          </Button>
          <button
            type="button"
            className={styles.dangerOutlineBtn}
            disabled={submittingAction !== null}
            onClick={() => {
              if (confirmKind) onConfirm(confirmKind);
            }}
          >
            {confirmKind === "kill" ? "确认终止" : "确认取消"}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function TicketRevertDialog({
  open,
  previewData,
  previewExpired,
  revertError,
  submittingAction,
  actions,
  onClose,
  onConfirm,
}: {
  open: boolean;
  previewData: TicketRevertPreviewData | null;
  previewExpired: boolean;
  revertError: string;
  submittingAction: string | null;
  actions: TicketActionName[];
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { theme } = useContext(AgentSettingsContext);
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && submittingAction === null) onClose();
      }}
    >
      <DialogContent
        role="alertdialog"
        className={cn(themeStyles.root, styles.confirmDialog)}
        data-agent-theme={theme}
        data-testid="ticket-revert-dialog"
      >
        <DialogHeader>
          <DialogTitle>确认撤销影响范围</DialogTitle>
          <DialogDescription>
            请核对以下影响范围，确认后将新建一张撤销单进行处理。
          </DialogDescription>
        </DialogHeader>
        {previewData && (
          <div className={styles.previewGrid}>
            {previewData.already_reverted_by && (
              <div className={`${styles.banner} ${styles.bannerWarning}`}>
                <span>该工单已被 {previewData.already_reverted_by} 撤销。</span>
              </div>
            )}
            {previewData.touches_database && (
              <div className={`${styles.banner} ${styles.bannerWarning}`}>
                <span>涉及数据库结构变动，请谨慎确认。</span>
              </div>
            )}
            {previewData.files && previewData.files.length > 0 && (
              <div>
                <strong>涉及文件（{previewData.files.length}）</strong>
                <ul className={styles.previewList}>
                  {previewData.files.map((file) => (
                    <li key={file}>{file}</li>
                  ))}
                </ul>
              </div>
            )}
            {previewData.later_overlaps && previewData.later_overlaps.length > 0 && (
              <div>
                <strong>后续重叠改动（{previewData.later_overlaps.length}）</strong>
                <ul className={styles.previewList}>
                  {previewData.later_overlaps.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
        {previewExpired && (
          <p className={styles.errorText} role="alert">
            撤销预览已过期，请重新预览
          </p>
        )}
        {revertError && (
          <p className={styles.errorText} role="alert">
            {revertError}
          </p>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="secondary"
            disabled={submittingAction !== null}
            onClick={onClose}
          >
            取消
          </Button>
          {actions.includes("revert_confirm") && !previewExpired && (
            <button
              type="button"
              className={styles.dangerOutlineBtn}
              disabled={submittingAction !== null}
              onClick={onConfirm}
            >
              {submittingAction === "revert_confirm" ? "提交中..." : "确认撤销"}
            </button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
