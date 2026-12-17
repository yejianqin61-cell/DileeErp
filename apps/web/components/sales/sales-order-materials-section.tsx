"use client";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SearchableSelect } from "../ui/searchable-select";
import type { MaterialImageSummary } from "../../lib/material-image";
import {
  emptyMaterialExtraRow,
  freeMaterialExtras,
  MATERIAL_EXTRA_LIMIT,
  materialExtrasOfCategory,
  SPEC_MATERIAL_FIELDS,
  type MaterialExtraRow,
  type MaterialOption,
  type MaterialRefState,
  type RowImages,
  type SlotImages,
} from "../../lib/sales-order-spec";
import {
  appendRowImage,
  removeRowImageAt,
  replaceRowImageAt,
  rowImageOfSummary,
} from "../../lib/sales-order-editor-model";
import { SalesOrderRowImage } from "./sales-order-row-image";

export function SalesOrderMaterialsSection({
  spec,
  onSpecFieldChange,
  refs,
  slotImages,
  extras,
  extraErrors,
  materialOptions,
  imageOwnerOrderId,
  canUploadRowImages,
  onPickMaterial,
  onClearMaterialRef,
  onAddExtraForCategory,
  onAddFreeExtra,
  onSetExtraField,
  onPickExtraMaterial,
  onClearExtraRef,
  onRemoveExtra,
  onUpdateSlotImages,
  onUpdateExtraImages,
  onAskWriteMaterialImage,
  onNotifyRemovedRowImage,
}: {
  spec: Record<string, string>;
  onSpecFieldChange: (key: string, value: string) => void;
  refs: MaterialRefState;
  slotImages: SlotImages;
  extras: MaterialExtraRow[];
  extraErrors: Array<{ row: number; reason: string }>;
  materialOptions: Array<{ value: string; label: string }>;
  imageOwnerOrderId: string | null;
  canUploadRowImages: boolean;
  onPickMaterial: (key: string, materialId: string) => void;
  onClearMaterialRef: (key: string) => void;
  onAddExtraForCategory: (key: string) => void;
  onAddFreeExtra: (emptyRow: MaterialExtraRow) => void;
  onSetExtraField: (index: number, key: "label" | "content", value: string) => void;
  onPickExtraMaterial: (index: number, materialId: string) => void;
  onClearExtraRef: (index: number) => void;
  onRemoveExtra: (index: number) => void;
  onUpdateSlotImages: (key: string, update: (images: RowImages) => RowImages) => void;
  onUpdateExtraImages: (index: number, update: (images: RowImages) => RowImages) => void;
  onAskWriteMaterialImage: (
    file: File,
    material: MaterialOption | null,
    first: boolean,
  ) => void;
  onNotifyRemovedRowImage: (apply: () => void) => void;
}) {
  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>材料明细</h2>
        <span className="panel-note">
          两张样本的并集共 18 项；留空的项导出时不印该行。每一格
          <strong>既可以手打文字，也可以从物料清单里引用一个物料</strong>
          （选中会把名称/规格/颜色填进格子，并带上它的图片）；
          <strong>每一格还可以单独传图，最多 3 张</strong>
          （有物料引用时物料图作兜底，行上的图优先；点缩略图换那一张）。
          <strong>一个类目要填好几款</strong>
          （比如这一单有 3 款伞头、2 款伞布）时，点该类目下面的「再加一款」——导出时同一类目的几款会连在一起印。模板以外的物料写在下面的「其它」里。
        </span>
      </div>
      {!canUploadRowImages ? (
        <p className="panel-note" data-testid="sales-material-images-unsaved-hint">
          图片要挂在销售单上：<strong>先保存销售单，再上传图片</strong>（保存后回到编辑页即可补图）。
        </p>
      ) : null}
      {extraErrors.length > 0 && (
        <div
          className="status-error material-extra-errors"
          data-testid="sales-material-extra-errors"
        >
          {extraErrors.map((item) => (
            <p key={`${item.row}-${item.reason}`}>
              第 {item.row} 行：{item.reason}
            </p>
          ))}
        </div>
      )}
      <div className="panel-body form-grid">
        {SPEC_MATERIAL_FIELDS.map(([key, label]) => {
          const ref = refs[key] ?? null;
          const categoryRows = materialExtrasOfCategory(extras, key);
          return (
            <div key={key} className="material-ref-field">
              <label>
                {label}
                <textarea
                  className="ui-input"
                  rows={2}
                  data-testid={`sales-spec-${key}`}
                  value={spec[key] ?? ""}
                  onChange={(event) => onSpecFieldChange(key, event.target.value)}
                />
              </label>
              <div className="action-row">
                <SearchableSelect
                  testId={`sales-material-ref-${key}`}
                  value={ref?.id ?? ""}
                  options={materialOptions}
                  onChange={(value) => onPickMaterial(key, value)}
                  placeholder="从物料清单引用…"
                  label={`${label}：从物料清单引用`}
                  searchPlaceholder="输入物料编码 / 名称 / 规格 / 颜色搜索"
                  noResultsText="没有匹配的物料（可到【采购 → 物料清单】新建）"
                />
                {ref && (
                  <Button
                    size="sm"
                    variant="ghost"
                    data-testid={`sales-material-ref-clear-${key}`}
                    onClick={() => onClearMaterialRef(key)}
                  >
                    清除引用
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid={`sales-material-category-add-${key}`}
                  title={`${label}再加一款（第 ${categoryRows.length + 2} 款）`}
                  disabled={extras.length >= MATERIAL_EXTRA_LIMIT}
                  onClick={() => onAddExtraForCategory(key)}
                >
                  再加一款
                </Button>
                <SalesOrderRowImage
                  testId={`sales-material-image-${key}`}
                  orderId={imageOwnerOrderId}
                  canUpload={canUploadRowImages}
                  images={slotImages[key] ?? []}
                  fallbackMaterial={ref}
                  alt={`${label}的图片`}
                  onUploaded={(summary: MaterialImageSummary, file: File, info) => {
                    onUpdateSlotImages(key, (images) =>
                      appendRowImage(images, rowImageOfSummary(summary)),
                    );
                    onAskWriteMaterialImage(file, refs[key] ?? null, info.first);
                  }}
                  onReplaced={(index: number, summary: MaterialImageSummary) =>
                    onUpdateSlotImages(key, (images) =>
                      replaceRowImageAt(images, index, rowImageOfSummary(summary)),
                    )
                  }
                  onRemove={(index: number) =>
                    onNotifyRemovedRowImage(() =>
                      onUpdateSlotImages(key, (images) => removeRowImageAt(images, index)),
                    )
                  }
                />
              </div>
              {ref && !ref.image && (slotImages[key]?.length ?? 0) === 0 && (
                <span className="panel-note" data-testid={`sales-material-ref-no-image-${key}`}>
                  该物料还没有图片（可到【采购 → 物料清单】上传，也可以在右边直接给这一格传一张）
                </span>
              )}
              {categoryRows.map(({ row, index }, position) => (
                <div
                  key={index}
                  className="material-extra-row"
                  data-testid={`sales-material-category-row-${key}-${position}`}
                >
                  <label>
                    {label} · 第 {position + 2} 款
                    <textarea
                      className="ui-input"
                      rows={2}
                      data-testid={`sales-material-category-content-${key}-${position}`}
                      value={row.content}
                      placeholder="规格说明；引用了物料之后可以留空（导出会用物料摘要印出来）"
                      onChange={(event) => onSetExtraField(index, "content", event.target.value)}
                    />
                  </label>
                  <div className="action-row">
                    <SearchableSelect
                      testId={`sales-material-category-ref-${key}-${position}`}
                      value={row.material?.id ?? ""}
                      options={materialOptions}
                      onChange={(value) => onPickExtraMaterial(index, value)}
                      placeholder="从物料清单引用…"
                      label={`${label} 第 ${position + 2} 款：从物料清单引用`}
                      searchPlaceholder="输入物料编码 / 名称 / 规格 / 颜色搜索"
                      noResultsText="没有匹配的物料（可到【采购 → 物料清单】新建）"
                    />
                    {row.material && (
                      <Button
                        size="sm"
                        variant="ghost"
                        data-testid={`sales-material-category-ref-clear-${key}-${position}`}
                        onClick={() => onClearExtraRef(index)}
                      >
                        清除引用
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      data-testid={`sales-material-category-remove-${key}-${position}`}
                      onClick={() => onRemoveExtra(index)}
                    >
                      删除这一款
                    </Button>
                    <SalesOrderRowImage
                      testId={`sales-material-category-image-${key}-${position}`}
                      orderId={imageOwnerOrderId}
                      canUpload={canUploadRowImages}
                      images={row.images}
                      fallbackMaterial={row.material}
                      alt={`${label}第 ${position + 2} 款的图片`}
                      onUploaded={(summary: MaterialImageSummary, file: File, info) => {
                        onUpdateExtraImages(index, (images) =>
                          appendRowImage(images, rowImageOfSummary(summary)),
                        );
                        onAskWriteMaterialImage(file, row.material, info.first);
                      }}
                      onReplaced={(imageIndex: number, summary: MaterialImageSummary) =>
                        onUpdateExtraImages(index, (images) =>
                          replaceRowImageAt(images, imageIndex, rowImageOfSummary(summary)),
                        )
                      }
                      onRemove={(imageIndex: number) =>
                        onNotifyRemovedRowImage(() =>
                          onUpdateExtraImages(index, (images) =>
                            removeRowImageAt(images, imageIndex),
                          ),
                        )
                      }
                    />
                  </div>
                  {row.material && !row.material.image && row.images.length === 0 && (
                    <span
                      className="panel-note"
                      data-testid={`sales-material-category-no-image-${key}-${position}`}
                    >
                      该物料还没有图片（可到【采购 → 物料清单】上传，也可以给这一款单独传一张）
                    </span>
                  )}
                </div>
              ))}
            </div>
          );
        })}
      </div>

      <div className="panel-body material-extra-block">
        <div className="panel-heading">
          <h3>其它</h3>
          <span className="panel-note">
            模板上那 18 项以外的物料写在这里：类目名自己起（弹簧 / 螺丝 / 胶袋…），内容可以手打，也可以像上面一样从物料清单引用（带缩略图，导出时能勾选把图带上）。类目与内容都空的行不会被保存，导出也不印。
          </span>
          <Button
            size="sm"
            variant="secondary"
            data-testid="sales-material-extra-add"
            disabled={extras.length >= MATERIAL_EXTRA_LIMIT}
            onClick={() => onAddFreeExtra(emptyMaterialExtraRow())}
          >
            加一行
          </Button>
        </div>
        {freeMaterialExtras(extras).length === 0 && (
          <p className="panel-note" data-testid="sales-material-extra-empty">
            还没有自定义类目 —— 只在需要模板 18 项以外的物料时才点右上角的「加一行」。
          </p>
        )}
        {freeMaterialExtras(extras).map(({ row, index }, position) => {
          const material = row.material;
          return (
            <div
              key={index}
              className="material-extra-row form-grid"
              data-testid={`sales-material-extra-row-${position}`}
            >
              <label>
                类目
                <Input
                  data-testid={`sales-material-extra-label-${position}`}
                  value={row.label}
                  placeholder="例如：弹簧"
                  onChange={(event) => onSetExtraField(index, "label", event.target.value)}
                />
              </label>
              <label>
                内容
                <textarea
                  className="ui-input"
                  rows={2}
                  data-testid={`sales-material-extra-content-${position}`}
                  value={row.content}
                  placeholder="规格说明；引用了物料之后可以留空（导出会用物料摘要印出来）"
                  onChange={(event) => onSetExtraField(index, "content", event.target.value)}
                />
              </label>
              <div className="action-row">
                <SearchableSelect
                  testId={`sales-material-extra-ref-${position}`}
                  value={material?.id ?? ""}
                  options={materialOptions}
                  onChange={(value) => onPickExtraMaterial(index, value)}
                  placeholder="从物料清单引用…"
                  label={`其它第 ${position + 1} 行（${row.label || "未填类目"}）：从物料清单引用`}
                  searchPlaceholder="输入物料编码 / 名称 / 规格 / 颜色搜索"
                  noResultsText="没有匹配的物料（可到【采购 → 物料清单】新建）"
                />
                {material && (
                  <Button
                    size="sm"
                    variant="ghost"
                    data-testid={`sales-material-extra-ref-clear-${position}`}
                    onClick={() => onClearExtraRef(index)}
                  >
                    清除引用
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid={`sales-material-extra-remove-${position}`}
                  onClick={() => onRemoveExtra(index)}
                >
                  删除这一行
                </Button>
                <SalesOrderRowImage
                  testId={`sales-material-extra-image-${position}`}
                  orderId={imageOwnerOrderId}
                  canUpload={canUploadRowImages}
                  images={row.images}
                  fallbackMaterial={material}
                  alt={`${row.label || "其它"}的图片`}
                  onUploaded={(summary: MaterialImageSummary, file: File, info) => {
                    onUpdateExtraImages(index, (images) =>
                      appendRowImage(images, rowImageOfSummary(summary)),
                    );
                    onAskWriteMaterialImage(file, row.material, info.first);
                  }}
                  onReplaced={(imageIndex: number, summary: MaterialImageSummary) =>
                    onUpdateExtraImages(index, (images) =>
                      replaceRowImageAt(images, imageIndex, rowImageOfSummary(summary)),
                    )
                  }
                  onRemove={(imageIndex: number) =>
                    onNotifyRemovedRowImage(() =>
                      onUpdateExtraImages(index, (images) =>
                        removeRowImageAt(images, imageIndex),
                      ),
                    )
                  }
                />
              </div>
              {material && !material.image && row.images.length === 0 && (
                <span
                  className="panel-note"
                  data-testid={`sales-material-extra-no-image-${position}`}
                >
                  该物料还没有图片（可到【采购 → 物料清单】上传，也可以给这一行单独传一张）
                </span>
              )}
            </div>
          );
        })}
        {extras.length >= MATERIAL_EXTRA_LIMIT && (
          <p className="panel-note" data-testid="sales-material-extra-limit">
            已经 {extras.length} 行（含各固定类目的追加款），到上限 {MATERIAL_EXTRA_LIMIT}{" "}
            行了（工艺单是一张 A4 纸，再多就印不下）。
          </p>
        )}
      </div>
    </section>
  );
}
