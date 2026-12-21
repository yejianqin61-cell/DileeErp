"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";
import { cn } from "../../lib/utils";

export type SearchableSelectOption = { value: string; label: string };

type SearchableSelectProps = {
  /** id of the visible control; a form <Label htmlFor> may point here. */
  id?: string;
  /** Currently selected option value ("" = none). Fully controlled. */
  value: string;
  /** { value, label } options; may be updated dynamically while open. */
  options: SearchableSelectOption[];
  onChange: (value: string) => void;
  /**
   * 这些 value 仍然**显示**，但选不中（点击 / Enter 都不生效，且标 aria-disabled）。
   *
   * 为什么要它（2026-11-13）：采购计划明细的物料下拉里有一条「这一行自己那个值」——
   * 物料被停用/软删之后就不再出现在物料池里，可计划上明明记着它，那一格不能显示成空的。
   * 做法是把它补进选项（名字才显示得出来）并**禁掉**：能看见，但不能被选到别的行上
   * （真选了服务端会以「物料不存在或已停用」拒绝整份计划）。
   * 与 `MultiCheckboxSelect` 的 `disabledValues` 同一套语义，两个原语不要各写一份。
   */
  disabledValues?: string[];
  onSearch?: (query: string) => void;
  disabled?: boolean;
  /** Text shown by the collapsed trigger when nothing is selected. */
  placeholder?: string;
  /** Accessible name of the control (usually the visible field label). */
  label?: string;
  /** Placeholder shown inside the search box once the list opens. */
  searchPlaceholder?: string;
  noResultsText?: string;
  className?: string;
  /**
   * 把弹层 portal 到 `document.body` 并用 `position: fixed` 定位。
   *
   * 默认 false：弹层贴着触发器渲染，行为与以前完全一致。表格单元格里必须传 true ——
   * `.material-slip-editor` 的 `td` 有 `overflow: hidden`，外层 `.table-wrap` 又是横向滚动容器，
   * 贴着的弹层会被裁在单元格/表格边界内：用户能看到搜索框，却看不到（也点不到）任何选项。
   * portal 后弹层不受任何祖先 overflow 裁切，坐标仍按触发器实时测量。
   */
  popoverPortal?: boolean;
  /**
   * 收起态控件的 `title`（鼠标悬停时显示的全文）。
   *
   * 用途只有一个：**触发器里的文字被 CSS 省略号吃掉之后，hover 要有地方看全文**
   * （第一个用它是 BOM 表的物料名称列，那一列 20% 宽、物料名可以很长，见
   * `globals.css` 的 `.bom-table .bom-col-material`）。
   *
   * 为什么不写在根 div 上：省略号发生在**触发器**里，title 必须与眼睛看到的那个控件重合；
   * 而且展开后根 div 里是搜索框，挂 title 会弹出一个与当前内容无关的气泡。
   * 调用方负责传"触发器正在显示的那串字"（不是行上存的原始值）—— 传错了 hover 出来是另一份东西。
   */
  title?: string;
  /**
   * 根元素上的 `data-testid`。默认 `"searchable-select"`。
   *
   * 为什么要可覆盖：把某个 Radix `Select` 换成它时，原来长在 trigger 上的 testid（如
   * `cash-flow-subject-filter`）必须还能按同一个名字找到控件，否则每一个用到那个筛选器的用例
   * 都会因为「DOM 结构变了」而重写一遍。注意 testid 落在**根 div** 上：它是 Radix 那种
   * 「testid 就在按钮上」的替身，点击根 div 不会展开 —— 用例要点它里面的 `button`。
   */
  testId?: string;
}

/** Case-insensitive substring filter over option label or value. */
function matchesQuery(option: SearchableSelectOption, query: string) {
  return option.label.toLocaleLowerCase().includes(query) || option.value.toLocaleLowerCase().includes(query);
}

/** 弹层首选高度，与 globals.css 的 `.ui-searchable-select-popover { max-height: 288px }` 保持一致。 */
export const SEARCHABLE_POPOVER_MAX_HEIGHT = 288;
/** 触发点与弹层之间的间距，对应 CSS 的 `calc(100% + 4px)`。 */
const POPOVER_GAP = 4;

/**
 * 决定弹层朝上还是朝下，并给出该侧可用高度（用于内联 max-height）。
 *
 * 原实现只判断"下方空间是否 ≥288"，不够就朝上，**而没有检查上方是否够**。
 * 弹层绝对定位在触发点所在的裁切盒（宿主对话框 `.ui-dialog-content` 有 overflow:auto）内，
 * 因此触发点靠近对话框顶部时，朝上的弹层会伸出上边缘被裁掉 —— 顶部若干选项鼠标点不到
 * （键盘仍可达，所以测试与真实用户表现不一致）。
 *
 * 现在：能整高容纳的一侧优先；都容纳不下就选空间更大的一侧；并把高度限制在该侧可用高度内，
 * 保证弹层整体落在裁切盒内、每个选项都可点击。
 */
export function choosePopoverPlacement({
  spaceAbove,
  spaceBelow,
  preferred = SEARCHABLE_POPOVER_MAX_HEIGHT,
}: {
  spaceAbove: number;
  spaceBelow: number;
  preferred?: number;
}): { placement: "up" | "down"; maxHeight: number } {
  const placement = spaceBelow >= preferred ? "down" : spaceAbove >= preferred ? "up" : spaceBelow >= spaceAbove ? "down" : "up";
  const available = placement === "down" ? spaceBelow : spaceAbove;
  // 下限 24px 只为避免退化成 0 高；容器正常时 available 远大于此，弹层不会被裁切。
  return { maxHeight: Math.max(24, Math.min(preferred, Math.floor(available))), placement };
}

export function SearchableSelect({
  id,
  value,
  options,
  onChange,
  onSearch,
  disabled = false,
  disabledValues,
  placeholder = "请选择",
  label,
  searchPlaceholder,
  noResultsText = "无匹配项",
  className,
  popoverPortal = false,
  testId = "searchable-select",
  title,
}: SearchableSelectProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusRef = useRef(false);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [placement, setPlacement] = useState<"down" | "up">("down");
  // 打开时按裁切盒内该侧的可用高度收敛，保证弹层不被裁掉（见 choosePopoverPlacement）。
  const [popoverMaxHeight, setPopoverMaxHeight] = useState(SEARCHABLE_POPOVER_MAX_HEIGHT);
  // portal 模式下弹层的 fixed 坐标；当前没有测量结果时先隐藏，避免在错误位置闪一下。
  const [portalStyle, setPortalStyle] = useState<CSSProperties | null>(null);

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filtered = useMemo(
    () => (normalizedQuery ? options.filter((option) => matchesQuery(option, normalizedQuery)) : options),
    [options, normalizedQuery]
  );
  const selectedOption = useMemo(() => options.find((option) => option.value === value), [options, value]);
  const listboxId = `ui-searchable-select-list-${uid}`;
  const optionIdPrefix = `ui-searchable-select-option-${uid}`;
  const searchPlaceholderText = searchPlaceholder ?? (label ? `搜索${label}` : "搜索…");

  const close = useCallback((restoreFocus: boolean) => {
    restoreFocusRef.current = restoreFocus;
    setOpen(false);
    setQuery("");
    setActiveIndex(-1);
  }, []);

  const openWith = useCallback((initialQuery = "") => {
    restoreFocusRef.current = false;
    setQuery(initialQuery);
    setActiveIndex(-1);
    setPortalStyle(null);
    setOpen(true);
  }, []);

  // 收起后把焦点同步归还给刚重新挂载的触发按钮。
  // 不用 requestAnimationFrame：延后一帧（~16ms）会在相邻两个下拉连续操作时
  // 抢走第二个下拉刚拿到的焦点，触发第二个搜索框 onBlur 导致弹层瞬间关闭。
  useEffect(() => {
    if (open || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const active = document.activeElement;
    const movedElsewhere =
      active instanceof HTMLElement &&
      active !== document.body &&
      !rootRef.current?.contains(active) &&
      active.getAttribute("role") !== "dialog";
    if (!movedElsewhere) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [open]);

  /** 逐项禁用集合（见 `disabledValues` 的注释）：显示得出来，但点不中。 */
  const disabledSet = useMemo(() => new Set(disabledValues ?? []), [disabledValues]);

  const selectOption = useCallback(
    (nextValue: string) => {
      // 禁用项点了不生效：不静默选中，也不关弹层 —— 关掉会让人以为"选中了但没显示"。
      if (disabledSet.has(nextValue)) return;
      onChange(nextValue);
      close(true);
    },
    [onChange, close, disabledSet]
  );

  // On open: focus the search box, pre-select the current value, and flip the
  // panel upward when there is not enough room below inside the scroll parent.
  useEffect(() => {
    if (!open) return;
    const input = inputRef.current;
    if (input) {
      input.focus({ preventScroll: true });
      const end = input.value.length;
      input.setSelectionRange(end, end);
    }
    if (!normalizedQuery) {
      const index = options.findIndex((option) => option.value === value);
      setActiveIndex(index);
    }
    const rootEl = rootRef.current;
    if (rootEl) {
      const rect = rootEl.getBoundingClientRect();
      if (popoverPortal) {
        // portal 到 body 后不再受祖先 overflow 裁切，按视口四边决定朝向即可。
        const chosen = choosePopoverPlacement({
          spaceAbove: rect.top - POPOVER_GAP,
          spaceBelow: window.innerHeight - rect.bottom - POPOVER_GAP,
        });
        setPlacement(chosen.placement);
        setPopoverMaxHeight(chosen.maxHeight);
        const viewportWidth = window.innerWidth;
        // jsdom / 首帧测不到宽度时给一个可用下限；真实表格里 rect.width 来自物料列（≥260px）。
        const width = Math.min(rect.width > 0 ? rect.width : 240, Math.max(180, viewportWidth - 16));
        setPortalStyle({
          position: "fixed",
          left: Math.max(8, Math.min(rect.left, viewportWidth - width - 8)),
          width,
          // 用视口坐标而不是百分比：弹层已脱离触发器所在单元格。
          top: chosen.placement === "down" ? rect.bottom + POPOVER_GAP : "auto",
          bottom: chosen.placement === "up" ? window.innerHeight - rect.top + POPOVER_GAP : "auto",
          right: "auto",
          maxHeight: chosen.maxHeight,
          // Radix 模态 Dialog 打开时会给 body 设 pointer-events: none，只对 DialogContent 子树恢复；
          // portal 到 body 的弹层必须自己恢复指针事件，否则选项看得见却点不中。
          pointerEvents: "auto",
        });
      } else {
        setPortalStyle(null);
        let scrollParent: HTMLElement | null = null;
        for (let node = rootEl.parentElement; node && node !== document.documentElement; node = node.parentElement) {
          if (node.scrollHeight > node.clientHeight && /(auto|scroll|overlay)/.test(getComputedStyle(node).overflowY)) {
            scrollParent = node;
            break;
          }
        }
        const bottomLimit = scrollParent ? scrollParent.getBoundingClientRect().bottom : window.innerHeight;
        const topLimit = scrollParent ? scrollParent.getBoundingClientRect().top : 0;
        const chosen = choosePopoverPlacement({
          spaceAbove: rect.top - topLimit - POPOVER_GAP,
          spaceBelow: bottomLimit - rect.bottom - POPOVER_GAP,
        });
        setPlacement(chosen.placement);
        setPopoverMaxHeight(chosen.maxHeight);
      }
    }
    // Run only when the panel opens; values above are read from that render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Keep the highlighted option valid while filtering / updating options.
  useEffect(() => {
    if (!open || activeIndex < filtered.length) return;
    setActiveIndex(filtered.length - 1);
  }, [open, activeIndex, filtered.length]);

  // Scroll the highlighted option into view inside the option list.
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const el = listRef.current?.querySelector(`[data-option-index="${activeIndex}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  // While open: close on outside pointer-down / container scroll / Escape,
  // without letting Escape reach the host dialog (kept open until 2nd press).
  useEffect(() => {
    if (!open) return;
    /** 触发器与弹层都算「内部」：portal 模式下弹层已经不在 rootRef 的 DOM 子树里。 */
    function containsTarget(target: EventTarget | null) {
      if (!(target instanceof Node)) return false;
      return Boolean(rootRef.current?.contains(target) || popoverRef.current?.contains(target));
    }
    function onPointerDown(event: globalThis.PointerEvent) {
      if (!containsTarget(event.target)) close(false);
    }
    function onScroll(event: globalThis.Event) {
      if (containsTarget(event.target)) return; // internal list scroll
      close(false);
    }
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        event.stopPropagation();
        close(true);
      }
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, close]);

  function handleTriggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      openWith();
    } else if (event.key.length === 1) {
      // Typing directly on the collapsed control starts a search.
      event.preventDefault();
      openWith(event.key);
    }
  }

  function handleInputKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) => (current < filtered.length - 1 ? current + 1 : filtered.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) => (current <= 0 ? (filtered.length ? filtered.length - 1 : -1) : current - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const candidate = activeIndex >= 0 ? filtered[activeIndex] : filtered.length === 1 ? filtered[0] : undefined;
      // 禁用项 Enter 也不选中（与点击同一口径，见 `disabledValues`）。
      const target = candidate && !disabledSet.has(candidate.value) ? candidate : undefined;
      if (target) selectOption(target.value);
    } else if (event.key === "Tab") {
      close(false);
    }
  }

  /** 弹层本身：列表与「无匹配项」共用同一套定位。 */
  const popover = filtered.length === 0 ? (
    <div
      ref={popoverRef}
      className={cn("ui-searchable-select-popover", "ui-searchable-select-popover-down", popoverPortal && "ui-searchable-select-popover-portal")}
      // portal 坐标还没测出来时先隐藏，避免在单元格里闪一下再跳走。
      style={popoverPortal ? portalStyle ?? { display: "none" } : { maxHeight: popoverMaxHeight }}
      role="status"
    >
      {noResultsText}
    </div>
  ) : (
    <div
      ref={popoverRef}
      className={cn(
        "ui-searchable-select-popover",
        placement === "up" ? "ui-searchable-select-popover-up" : "ui-searchable-select-popover-down",
        popoverPortal && "ui-searchable-select-popover-portal"
      )}
      style={popoverPortal ? portalStyle ?? { display: "none" } : { maxHeight: popoverMaxHeight }}
    >
      <div
        ref={listRef}
        id={listboxId}
        role="listbox"
        aria-label={label ?? placeholder}
        className="ui-searchable-select-list"
      >
        {filtered.map((option, index) => {
          const selected = option.value === value;
          const active = activeIndex === index;
          const optionDisabled = disabledSet.has(option.value);
          return (
            <div
              key={option.value}
              id={`${optionIdPrefix}-${index}`}
              role="option"
              aria-selected={selected}
              aria-disabled={optionDisabled ? true : undefined}
              data-option-index={index}
              data-active={active ? "true" : undefined}
              data-disabled={optionDisabled ? "true" : undefined}
              data-testid="searchable-select-option"
              className={cn("ui-select-item", "ui-searchable-select-option", optionDisabled && "ui-searchable-select-option-disabled")}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => selectOption(option.value)}
              onMouseEnter={() => setActiveIndex(index)}
            >
              <span className="ui-select-item-indicator">{selected && <Check size={14} aria-hidden="true" />}</span>
              <span className="ui-searchable-select-option-text">{option.label}</span>
            </div>
          );
        })}
      </div>
    </div>
  );

  return (
    <div ref={rootRef} className={cn("ui-searchable-select", className)} data-testid={testId}>
      {open ? (
        <>
          <div className="ui-searchable-select-searchbox">
            <input
              ref={inputRef}
              id={id}
              type="text"
              className="ui-input"
              data-testid="searchable-select-search"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded="true"
              aria-haspopup="listbox"
              aria-controls={filtered.length ? listboxId : undefined}
              aria-activedescendant={activeIndex >= 0 ? `${optionIdPrefix}-${activeIndex}` : undefined}
              aria-label={label ?? placeholder}
              placeholder={searchPlaceholderText}
              value={query}
              disabled={disabled}
              autoComplete="off"
              onChange={(event) => {
                setQuery(event.target.value);
                onSearch?.(event.target.value);
                setActiveIndex(-1);
              }}
              onKeyDown={handleInputKeyDown}
              onBlur={(event) => {
                // portal 弹层不在 rootRef 子树里，必须一并检查，否则点选项会先被当成「失焦」关掉。
                const next = event.relatedTarget as Node | null;
                if (!rootRef.current?.contains(next) && !popoverRef.current?.contains(next)) close(false);
              }}
            />
            <Search size={14} aria-hidden="true" className="ui-searchable-select-search-icon" />
          </div>
          {popoverPortal && typeof document !== "undefined" ? createPortal(popover, document.body) : popover}
        </>
      ) : (
        <button
          ref={triggerRef}
          id={id}
          type="button"
          className={cn("ui-select-trigger", "ui-searchable-select-trigger", !selectedOption && !value && "ui-searchable-select-placeholder")}
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={false}
          aria-label={label ?? placeholder}
          title={title}
          disabled={disabled}
          onClick={() => openWith()}
          onKeyDown={handleTriggerKeyDown}
        >
          <span className="ui-searchable-select-trigger-text">{selectedOption ? selectedOption.label : value || placeholder}</span>
          <ChevronDown size={15} aria-hidden="true" className="ui-searchable-select-chevron" />
        </button>
      )}
    </div>
  );
}
