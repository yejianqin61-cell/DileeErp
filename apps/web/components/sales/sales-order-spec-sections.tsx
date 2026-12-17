"use client";

import { Fragment } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { currencyOptionsWithCurrent, type CurrencyOption } from "../../lib/currency-catalogue";
import type { MaterialImageSummary } from "../../lib/material-image";
import {
  emptySpecDetailRow,
  isBlankSpecDetail,
  SPEC_DETAIL_COLUMNS,
  SPEC_FABRIC_FIELDS,
  SPEC_HEADER_FIELDS,
  SPEC_PROCESS_FIELDS,
  type RowImages,
  type SpecDetailRow,
} from "../../lib/sales-order-spec";
import {
  appendRowImage,
  BASE_FIELDS,
  MUST_FILL_FIELDS,
  removeRowImageAt,
  replaceRowImageAt,
  rowImageOfSummary,
  SETTLEMENT_METHODS,
  type Customer,
  type Unit,
} from "../../lib/sales-order-editor-model";
import { ItemNoInput, type ItemNoSuggestion } from "./item-no-input";
import { SalesOrderRowImage } from "./sales-order-row-image";

export function SalesOrderBaseSection({
  base,
  onSetBaseField,
  customers,
  contacts,
  units,
  currencies,
  itemNoSuggestions,
  saving,
  reorderMode,
  copyMode,
  importMode,
}: {
  base: Record<string, string>;
  onSetBaseField: (key: string, value: string) => void;
  customers: Customer[];
  contacts: NonNullable<Customer["contacts"]>;
  units: Unit[];
  currencies: CurrencyOption[];
  itemNoSuggestions: ItemNoSuggestion[];
  saving: boolean;
  reorderMode: boolean;
  copyMode: boolean;
  importMode: boolean;
}) {
  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>基本信息</h2>
        <span className="panel-note">这些是原销售单就有的字段，口径没变</span>
      </div>
      <div className="panel-body form-grid">
        <label>
          客户
          <Select
            value={base.customer_id ?? ""}
            onValueChange={(value) => {
              onSetBaseField("customer_id", value);
              onSetBaseField("contact_id", "");
            }}
          >
            <SelectTrigger data-testid="sales-base-customer_id">
              <SelectValue placeholder="请选择客户" />
            </SelectTrigger>
            <SelectContent>
              {customers.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.customerCode ? `${item.customerCode} / ` : ""}
                  {item.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <label>
          联系人
          <Select
            value={base.contact_id ?? ""}
            onValueChange={(value) => onSetBaseField("contact_id", value)}
            disabled={!contacts.length}
          >
            <SelectTrigger data-testid="sales-base-contact_id">
              <SelectValue
                placeholder={contacts.length ? "请选择联系人" : "该客户没有联系人"}
              />
            </SelectTrigger>
            <SelectContent>
              {contacts.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.name}
                  {item.phone ? ` / ${item.phone}` : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <label>
          单位
          <Select
            value={base.unit ?? ""}
            onValueChange={(value) => onSetBaseField("unit", value)}
          >
            <SelectTrigger data-testid="sales-base-unit">
              <SelectValue placeholder="请选择单位" />
            </SelectTrigger>
            <SelectContent>
              {units.map((item) => (
                <SelectItem key={item.id} value={item.name}>
                  {item.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <label>
          币种
          <Select
            value={base.currency ?? ""}
            onValueChange={(value) => onSetBaseField("currency", value)}
          >
            <SelectTrigger data-testid="sales-base-currency">
              <SelectValue placeholder="请选择币种" />
            </SelectTrigger>
            <SelectContent>
              {currencyOptionsWithCurrent(currencies, base.currency).map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <label>
          结算方式
          <Select
            value={base.settlement_method ?? ""}
            onValueChange={(value) => onSetBaseField("settlement_method", value)}
          >
            <SelectTrigger data-testid="sales-base-settlement_method">
              <SelectValue placeholder="（不填）" />
            </SelectTrigger>
            <SelectContent>
              {SETTLEMENT_METHODS.filter(([value]) => value !== "").map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <label>
          货号
          <ItemNoInput
            value={base.item_no ?? ""}
            onChange={(value) => onSetBaseField("item_no", value)}
            suggestions={itemNoSuggestions}
            disabled={saving}
            testId="sales-base-item_no"
          />
        </label>
        {BASE_FIELDS.map((field) => (
          <label key={field.key}>
            {field.label}
            {reorderMode && MUST_FILL_FIELDS.has(field.key) ? (
              <span
                className="reorder-must-fill"
                data-testid={`reorder-must-fill-${field.key}`}
              >
                （返单必填）
              </span>
            ) : copyMode && MUST_FILL_FIELDS.has(field.key) ? (
              <span
                className="reorder-must-fill"
                data-testid={`copy-must-fill-${field.key}`}
              >
                （复制后必填）
              </span>
            ) : importMode && MUST_FILL_FIELDS.has(field.key) ? (
              <span
                className="reorder-must-fill"
                data-testid={`import-must-fill-${field.key}`}
              >
                （按表填好，请核对）
              </span>
            ) : field.required ? (
              "（必填）"
            ) : (
              ""
            )}
            {field.hint && (
              <span className="panel-note" data-testid={`sales-base-${field.key}-hint`}>
                {field.hint}
              </span>
            )}
            {field.type === "textarea" ? (
              <textarea
                className="ui-input"
                rows={2}
                data-testid={`sales-base-${field.key}`}
                value={base[field.key] ?? ""}
                onChange={(event) => onSetBaseField(field.key, event.target.value)}
              />
            ) : (
              <Input
                type={field.type === "number" ? "text" : (field.type ?? "text")}
                inputMode={field.type === "number" ? "decimal" : undefined}
                data-testid={`sales-base-${field.key}`}
                value={base[field.key] ?? ""}
                onChange={(event) => onSetBaseField(field.key, event.target.value)}
              />
            )}
          </label>
        ))}
      </div>
    </section>
  );
}

export function SalesOrderHeaderSection({
  spec,
  onSpecFieldChange,
}: {
  spec: Record<string, string>;
  onSpecFieldChange: (key: string, value: string) => void;
}) {
  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>工艺单表头</h2>
        <span className="panel-note">按模板：工厂 / 完工日期备注 / 注意事项 / 正唛 / 侧唛</span>
      </div>
      <div className="panel-body form-grid">
        {SPEC_HEADER_FIELDS.map(([key, label]) => (
          <label key={key}>
            {label}
            {key === "attention_note" ||
            key === "shipping_mark_front" ||
            key === "shipping_mark_side" ? (
              <textarea
                className="ui-input"
                rows={2}
                data-testid={`sales-spec-${key}`}
                value={spec[key] ?? ""}
                onChange={(event) => onSpecFieldChange(key, event.target.value)}
              />
            ) : (
              <Input
                data-testid={`sales-spec-${key}`}
                value={spec[key] ?? ""}
                onChange={(event) => onSpecFieldChange(key, event.target.value)}
              />
            )}
          </label>
        ))}
      </div>
    </section>
  );
}

export function SalesOrderProcessAndFabricSections({
  spec,
  onSpecFieldChange,
}: {
  spec: Record<string, string>;
  onSpecFieldChange: (key: string, value: string) => void;
}) {
  return (
    <>
      <section className="panel">
        <div className="panel-heading">
          <h2>工艺要求</h2>
          <span className="panel-note">导出时按填了的条目重新编号，不会出现断号</span>
        </div>
        <div className="panel-body form-grid">
          {SPEC_PROCESS_FIELDS.map(([key, label]) => (
            <label key={key}>
              {label}
              <textarea
                className="ui-input"
                rows={2}
                data-testid={`sales-spec-${key}`}
                value={spec[key] ?? ""}
                onChange={(event) => onSpecFieldChange(key, event.target.value)}
              />
            </label>
          ))}
        </div>
      </section>

      <section className="panel">
        <div className="panel-heading">
          <h2>布量（Y/DZ）</h2>
          <span className="panel-note">模板里的五个数值格；样本2 没有这一区，留空即可</span>
        </div>
        <div className="panel-body form-grid">
          {SPEC_FABRIC_FIELDS.map(([key, label]) => (
            <label key={key}>
              {label}
              <Input
                inputMode="decimal"
                data-testid={`sales-spec-${key}`}
                value={spec[key] ?? ""}
                onChange={(event) => onSpecFieldChange(key, event.target.value)}
              />
            </label>
          ))}
        </div>
      </section>
    </>
  );
}

export function SalesOrderSpecDetailsSection({
  details,
  detailLabels,
  quantityNotice,
  detailErrors,
  imageOwnerOrderId,
  canUploadRowImages,
  onOpenDetailLabels,
  onAddDetailRow,
  onSetDetailField,
  onRemoveDetailRow,
  onUpdateDetailImages,
  onNotifyRemovedRowImage,
}: {
  details: SpecDetailRow[];
  detailLabels: Record<string, string>;
  quantityNotice: string | null;
  detailErrors: Array<{ row: number; reason: string }>;
  imageOwnerOrderId: string | null;
  canUploadRowImages: boolean;
  onOpenDetailLabels: () => void;
  onAddDetailRow: () => void;
  onSetDetailField: (index: number, key: string, value: string) => void;
  onRemoveDetailRow: (index: number) => void;
  onUpdateDetailImages: (index: number, update: (images: RowImages) => RowImages) => void;
  onNotifyRemovedRowImage: (apply: () => void) => void;
}) {
  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>细分明细</h2>
        <span className="panel-note">
          一张通用表：用「分组名」区分（伞布明细 / 伞头配色 / 外层花色搭配…）。
          <strong>每一行可以传图，最多 3 张</strong>
          （在「品番/品名」右边的「图片」列，点缩略图换那一张），导出时印在该行的「图片」列。列名可以改成你们的叫法，导出件跟着这张单印；「图片」列是固定列，不参与改列名。
        </span>
        <Button
          size="sm"
          variant="secondary"
          data-testid="sales-detail-labels"
          onClick={onOpenDetailLabels}
        >
          修改列名
        </Button>
        <Button
          size="sm"
          variant="secondary"
          data-testid="sales-detail-add"
          onClick={onAddDetailRow}
        >
          加一行
        </Button>
      </div>
      {!canUploadRowImages ? (
        <p className="panel-note" data-testid="sales-detail-images-unsaved-hint">
          图片要挂在销售单上：<strong>先保存销售单，再上传图片</strong>（保存后回到编辑页即可补图）。
        </p>
      ) : null}
      <div className="panel-body">
        {quantityNotice && (
          <p className="status-warning" data-testid="sales-quantity-notice">
            {quantityNotice}
          </p>
        )}
        {detailErrors.length > 0 && (
          <div className="status-error" data-testid="sales-detail-errors">
            {detailErrors.map((item) => (
              <p key={`${item.row}-${item.reason}`}>
                第 {item.row} 行：{item.reason}
              </p>
            ))}
          </div>
        )}
        <div className="table-wrap">
          <table className="ui-table">
            <thead>
              <tr>
                {SPEC_DETAIL_COLUMNS.map(([key]) => (
                  <Fragment key={key}>
                    <th data-testid={`sales-detail-head-${key}`}>{detailLabels[key]}</th>
                    {key === "name" ? <th data-testid="sales-detail-head-image">图片</th> : null}
                  </Fragment>
                ))}
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {details.map((row, index) => (
                <tr key={index} data-testid={`sales-detail-row-${index}`}>
                  {SPEC_DETAIL_COLUMNS.map(([key]) => (
                    <Fragment key={key}>
                      <td>
                        <Input
                          aria-label={detailLabels[key]}
                          data-testid={`sales-detail-${index}-${key}`}
                          value={String(row[key as keyof SpecDetailRow] ?? "")}
                          onChange={(event) =>
                            onSetDetailField(index, key, event.target.value)
                          }
                        />
                      </td>
                      {key === "name" ? (
                        <td>
                          <SalesOrderRowImage
                            testId={`sales-detail-image-${index}`}
                            orderId={imageOwnerOrderId}
                            canUpload={canUploadRowImages}
                            images={row.images}
                            alt={`第 ${index + 1} 行的图片`}
                            onUploaded={(summary: MaterialImageSummary) =>
                              onUpdateDetailImages(index, (images) =>
                                appendRowImage(images, rowImageOfSummary(summary)),
                              )
                            }
                            onReplaced={(imageIndex: number, summary: MaterialImageSummary) =>
                              onUpdateDetailImages(index, (images) =>
                                replaceRowImageAt(images, imageIndex, rowImageOfSummary(summary)),
                              )
                            }
                            onRemove={(imageIndex: number) =>
                              onNotifyRemovedRowImage(() =>
                                onUpdateDetailImages(index, (images) =>
                                  removeRowImageAt(images, imageIndex),
                                ),
                              )
                            }
                          />
                        </td>
                      ) : null}
                    </Fragment>
                  ))}
                  <td>
                    <Button
                      size="sm"
                      variant="ghost"
                      data-testid={`sales-detail-remove-${index}`}
                      disabled={details.length === 1 && isBlankSpecDetail(row)}
                      onClick={() => onRemoveDetailRow(index)}
                    >
                      删除
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
