import { Prisma } from "@prisma/client";
import { isOutsourcedExecutionMode } from "@dilee/shared";
import type { CurrentUser } from "../../platform/auth/auth.service";
import type { PrismaService } from "../../platform/database/prisma.service";
import { beijingDateTime } from "../../platform/time/beijing-time";
import {
  byCodeUnit,
  EXECUTION_MODE_LABELS,
  hoursOrBlank,
  MONTHLY_OPERATION_SUMMARY_SHEET,
  MONTHLY_REPORT_SHEET,
  num,
  ROW_TOTAL_LABEL,
  UNIT_MIXED_MARKER,
  type ReportRow,
} from "./production-payroll-format.helper";

/**
 * 生产月报表（总表）的工序列顺序 —— 照抄用户手工台账 `example/财务/2026.6月同安.xlsx` 的 Sheet1。
 * 只决定列序，不写死列集合；运行时字典新增/停用工序或历史改名工序均通过三层兜底保留。
 */
export const MONTHLY_TEMPLATE_COLUMNS: Array<{
  label: string;
  aliases?: string[];
  splitByExecutionMode?: boolean;
}> = [
  { label: "大裁" },
  { label: "拉边", splitByExecutionMode: true },
  { label: "小裁" },
  { label: "合片" },
  { label: "验片", aliases: ["验伞面"] },
  { label: "打顶打带" },
  { label: "打珠尾" },
  { label: "缝伞" },
  { label: "品检", aliases: ["品验"] },
  { label: "包装" },
];

export type MonthlyTemplateResolvedColumn = {
  label: string;
  names: string[];
  executionMode?: "in_house" | "outsourced";
};

export type MonthlyProductionCell = {
  orderNo: string;
  operationName: string;
  unit: string;
  executionMode: "in_house" | "outsourced";
  quantity: Prisma.Decimal;
  mismatch: boolean;
};

/** 工序月度汇总 sheet 的行构造（一行一道工序 × 全月跨所有订单汇总）。 */
export function buildMonthlyOperationSummaryRows(input: {
  cells: Iterable<{
    orderNo: string;
    operationName: string;
    unit: string;
    executionMode: string;
    quantity: Prisma.Decimal;
  }>;
  columns: MonthlyTemplateResolvedColumn[];
  employeeRows: ReportRow[];
  metaOf: (operationId: string) => { unit: string; executionMode: "in_house" | "outsourced" };
  month: string;
  user: CurrentUser;
}): Array<Array<string | number | null>> {
  const { columns, employeeRows, metaOf, month } = input;
  const cells = [...input.cells];
  const labelOf = new Map<string, string>();
  for (const column of columns) {
    for (const name of column.names) {
      if (!labelOf.has(name)) labelOf.set(name, column.label);
    }
  }
  const labelFor = (operationName: string) => labelOf.get(operationName) ?? operationName;

  const keyOfParts = (label: string, unit: string, executionMode: string) =>
    JSON.stringify([label, unit, executionMode]);
  type Group = {
    label: string;
    unit: string;
    executionMode: string;
    amount: Prisma.Decimal;
    durationMinutes: Prisma.Decimal;
  };
  const groups = new Map<string, Group>();
  const cellsOfGroup = new Map<
    string,
    Array<{ orderNo: string; operationName: string; unit: string; executionMode: string; quantity: Prisma.Decimal }>
  >();
  const seed = (operationName: string, unit: string, executionMode: string): Group => {
    const label = labelFor(operationName);
    const key = keyOfParts(label, unit, executionMode);
    const existing = groups.get(key);
    if (existing) return existing;
    const created: Group = {
      label,
      unit,
      executionMode,
      amount: new Prisma.Decimal(0),
      durationMinutes: new Prisma.Decimal(0),
    };
    groups.set(key, created);
    return created;
  };
  for (const cell of cells) {
    seed(cell.operationName, cell.unit, cell.executionMode);
    const key = keyOfParts(labelFor(cell.operationName), cell.unit, cell.executionMode);
    const bucket = cellsOfGroup.get(key) ?? [];
    bucket.push(cell);
    cellsOfGroup.set(key, bucket);
  }
  for (const row of employeeRows) {
    const meta = metaOf(row.productionOrderOperationId);
    const group = seed(row.operationNameSnapshot, meta.unit, meta.executionMode);
    group.amount = group.amount.plus(row.calculatedAmount);
    if (row.wageMode === "time_rate") {
      group.durationMinutes = group.durationMinutes.plus(row.durationMinutes ?? 0);
    }
  }

  const orderOf = new Map<string, number>();
  columns.forEach((column, index) => {
    if (!orderOf.has(column.label)) orderOf.set(column.label, index);
    column.names.forEach((name) => {
      if (!orderOf.has(name)) orderOf.set(name, index);
    });
  });
  const sorted = [...groups.values()].sort((left, right) => {
    const leftOrder = orderOf.get(left.label) ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = orderOf.get(right.label) ?? Number.MAX_SAFE_INTEGER;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    return (
      byCodeUnit(left.label, right.label) ||
      byCodeUnit(left.unit, right.unit) ||
      byCodeUnit(left.executionMode, right.executionMode)
    );
  });

  const quantityOf = (group: Group): number | null => {
    const bucket = cellsOfGroup.get(keyOfParts(group.label, group.unit, group.executionMode));
    if (!bucket?.length) return null;
    return num(bucket.reduce((sum, cell) => sum.plus(cell.quantity), new Prisma.Decimal(0)));
  };

  const body = sorted.map(
    (group) =>
      [
        group.label,
        Object.prototype.hasOwnProperty.call(EXECUTION_MODE_LABELS, group.executionMode)
          ? EXECUTION_MODE_LABELS[group.executionMode]
          : group.executionMode,
        group.unit,
        quantityOf(group),
        num(group.amount),
        hoursOrBlank(group.durationMinutes),
      ] as Array<string | number | null>,
  );
  const amountTotal = sorted.reduce((sum, group) => sum.plus(group.amount), new Prisma.Decimal(0));
  const durationTotal = sorted.reduce((sum, group) => sum.plus(group.durationMinutes), new Prisma.Decimal(0));
  const totalRow: Array<string | number | null> = [
    "合计",
    null,
    null,
    null,
    num(amountTotal),
    hoursOrBlank(durationTotal),
  ];
  if (!body.length) body.push(["（本月无生产日报数据）", null, null, null, null, null]);

  return [
    ["工序月度汇总表"],
    ["统计月份", month],
    [
      "数据范围",
      "当月（按生产日期划分）全部订单的工序产量与计件金额，**一行一个工序**；工序列取总表的列名（客户叫法 验伞面 并到字典名 验片 那一行）。同一道工序出现多个单位或多个生产单执行方式（本厂/外发）时分行列出，绝不相加。",
    ],
    [
      "口径说明",
      "数量＝max(工序日报日合计, 员工日报日合计) 逐日取大后累加，与总表 sheet「生产月报表」用的是同一份结果；本表按 (工序, 单位, 执行方式) 切成明细行，所以**同一道工序各行相加 = 总表该工序列各订单格子相加**，单看一行可能小于总表那一格（总表会把验片/验伞面、本厂/外发并进同一格）。金额与工时只来自员工日报（只有它有员工维度与计薪方式），因此「有金额而数量更小甚至为 0」可能成立（那天只有员工面报了数、被逐日取大取掉了），两列不做等值假设。金额是员工日报的金额快照合计（元）。工时只统计**计时**行（元/小时那一档），计件行不产生工时，无计时工时的行该格留空而不是 0。合计行的数量留空：一行一个单位，跨行相加会跨单位。这张表是**全月跨所有订单**的汇总；按订单看请读总表 sheet。",
    ],
    ["生成时间", beijingDateTime(new Date(), { seconds: true })],
    ["导出人", input.user.username],
    [],
    ["工序", "执行方式", "单位", "数量", "计件金额（元）", "工时（小时，仅计时）"],
    ...body,
    totalRow,
  ];
}

/** 生产月报表多工作表构造（总表 + 工序月度汇总 + 每道工序一张明细 sheet）。 */
export async function buildMonthlyProductionSheets(input: {
  prisma: PrismaService;
  employeeRows: ReportRow[];
  from: Date;
  to: Date;
  month: string;
  user: CurrentUser;
}): Promise<{
  sheets: Array<{ name: string; rows: Array<Array<string | number | null>> }>;
  rowCount: number;
  operationCount: number;
}> {
  const { prisma, employeeRows, from, to, month, user } = input;
  const [operationDaily, catalog] = await Promise.all([
    prisma.operationDailyReport.groupBy({
      by: ["orderNo", "operationNameSnapshot", "productionOrderOperationId", "reportDate"],
      where: { deletedAt: null, reportDate: { gte: from, lt: to } },
      _sum: { completedQuantity: true },
    }),
    prisma.operationCatalog.findMany({
      where: { deletedAt: null },
      select: { operationName: true },
      orderBy: { operationName: "asc" },
    }),
  ]);
  const operationIds = [
    ...new Set([
      ...employeeRows.map((row) => row.productionOrderOperationId),
      ...operationDaily.map((row) => row.productionOrderOperationId),
    ]),
  ];
  const operationMeta = new Map<string, { unit: string; executionMode: "in_house" | "outsourced" }>();
  if (operationIds.length) {
    const operations = await prisma.productionOrderOperation.findMany({
      where: { id: { in: operationIds } },
      select: { id: true, unit: { select: { name: true } }, productionOrder: { select: { executionMode: true } } },
    });
    for (const operation of operations) {
      operationMeta.set(operation.id, {
        unit: operation.unit.name,
        executionMode: isOutsourcedExecutionMode(operation.productionOrder.executionMode) ? "outsourced" : "in_house",
      });
    }
  }
  const metaOf = (operationId: string) =>
    operationMeta.get(operationId) ?? { unit: "", executionMode: "in_house" as const };

  const keyOf = (parts: readonly string[]) => JSON.stringify(parts);
  const cellKeyOf = (orderNo: string, operationName: string, unit: string, executionMode: string) =>
    keyOf([orderNo, operationName, unit, executionMode]);

  const dayTotals = new Map<
    string,
    {
      orderNo: string;
      operationName: string;
      unit: string;
      executionMode: "in_house" | "outsourced";
      operation: Prisma.Decimal;
      employee: Prisma.Decimal;
    }
  >();
  const addDayTotal = (
    identity: {
      orderNo: string;
      operationName: string;
      unit: string;
      executionMode: "in_house" | "outsourced";
      date: string;
    },
    surface: "operation" | "employee",
    quantity: Prisma.Decimal,
  ) => {
    const key = keyOf([
      identity.orderNo,
      identity.operationName,
      identity.unit,
      identity.executionMode,
      identity.date,
    ]);
    const current = dayTotals.get(key) ?? {
      orderNo: identity.orderNo,
      operationName: identity.operationName,
      unit: identity.unit,
      executionMode: identity.executionMode,
      operation: new Prisma.Decimal(0),
      employee: new Prisma.Decimal(0),
    };
    current[surface] = current[surface].plus(quantity);
    dayTotals.set(key, current);
  };
  for (const row of employeeRows) {
    const meta = metaOf(row.productionOrderOperationId);
    addDayTotal(
      {
        orderNo: row.orderNo,
        operationName: row.operationNameSnapshot,
        unit: meta.unit,
        executionMode: meta.executionMode,
        date: row.reportDate.toISOString().slice(0, 10),
      },
      "employee",
      new Prisma.Decimal(row.quantity),
    );
  }
  for (const row of operationDaily) {
    const meta = metaOf(row.productionOrderOperationId);
    addDayTotal(
      {
        orderNo: row.orderNo,
        operationName: row.operationNameSnapshot,
        unit: meta.unit,
        executionMode: meta.executionMode,
        date: row.reportDate.toISOString().slice(0, 10),
      },
      "operation",
      new Prisma.Decimal(row._sum.completedQuantity ?? 0),
    );
  }
  const cells = new Map<string, MonthlyProductionCell>();
  for (const totals of dayTotals.values()) {
    const { orderNo, operationName, unit, executionMode } = totals;
    const dayQuantity = totals.operation.gte(totals.employee) ? totals.operation : totals.employee;
    const cellKey = cellKeyOf(orderNo, operationName, unit, executionMode);
    const cell = cells.get(cellKey) ?? {
      orderNo,
      operationName,
      unit,
      executionMode,
      quantity: new Prisma.Decimal(0),
      mismatch: false,
    };
    cell.quantity = cell.quantity.plus(dayQuantity);
    if (totals.operation.gt(0) && totals.employee.gt(0) && !totals.operation.eq(totals.employee)) {
      cell.mismatch = true;
    }
    cells.set(cellKey, cell);
  }

  const catalogNames = catalog.map((row) => row.operationName);
  const catalogNameSet = new Set(catalogNames);
  const dataNames = [...new Set([...cells.values()].map((cell) => cell.operationName))];
  const columns: MonthlyTemplateResolvedColumn[] = [];
  const consumed = new Set<string>();
  for (const slot of MONTHLY_TEMPLATE_COLUMNS) {
    const resolved = [slot.label, ...(slot.aliases ?? [])].find((name) => catalogNameSet.has(name));
    if (!resolved) continue;
    const names = [
      resolved,
      ...(slot.aliases ?? []).filter((alias) => !catalogNameSet.has(alias) && dataNames.includes(alias)),
    ];
    names.forEach((name) => consumed.add(name));
    if (slot.splitByExecutionMode) {
      columns.push(
        { label: `${resolved}-本厂`, names, executionMode: "in_house" },
        { label: `${resolved}-外发`, names, executionMode: "outsourced" },
      );
    } else {
      columns.push({ label: resolved, names });
    }
  }
  for (const name of catalogNames) {
    if (!consumed.has(name) && dataNames.includes(name)) {
      consumed.add(name);
      columns.push({ label: name, names: [name] });
    }
  }
  for (const name of dataNames) {
    if (!consumed.has(name)) {
      consumed.add(name);
      columns.push({ label: name, names: [name] });
    }
  }

  const cellsOf = (column: MonthlyTemplateResolvedColumn, orderNo: string) =>
    [...cells.values()]
      .filter(
        (cell) =>
          cell.orderNo === orderNo &&
          column.names.includes(cell.operationName) &&
          (!column.executionMode || cell.executionMode === column.executionMode),
      )
      .sort((left, right) => byCodeUnit(left.unit, right.unit) || byCodeUnit(left.executionMode, right.executionMode));

  const cellValue = (column: MonthlyTemplateResolvedColumn, orderNo: string): string | number | null => {
    const matched = cellsOf(column, orderNo);
    if (!matched.length) return null;
    const units = [...new Set(matched.map((cell) => cell.unit))];
    if (units.length === 1) return num(matched.reduce((sum, cell) => sum.plus(cell.quantity), new Prisma.Decimal(0)));
    return matched.map((cell) => `${num(cell.quantity) ?? 0} ${cell.unit || "无单位"}`).join(" + ");
  };

  const rowTotalValue = (orderNo: string): string | number | null => {
    const matched = columns.flatMap((column) => cellsOf(column, orderNo));
    if (!matched.length) return null;
    if (new Set(matched.map((cell) => cell.unit)).size > 1) return UNIT_MIXED_MARKER;
    return num(matched.reduce((sum, cell) => sum.plus(cell.quantity), new Prisma.Decimal(0)));
  };

  const orderNos = [...new Set([...cells.values()].map((cell) => cell.orderNo))].sort((left, right) =>
    byCodeUnit(left, right),
  );
  const salesOrders = orderNos.length
    ? await prisma.salesOrder.findMany({
        where: { orderNo: { in: orderNos }, deletedAt: null },
        select: { orderNo: true, quantity: true, productSpec: true },
      })
    : [];
  const salesByOrderNo = new Map(salesOrders.map((order) => [order.orderNo, order]));

  const summaryHeader: Array<string | number | null> = [
    "月份",
    "订单号",
    "订单数量",
    "规格",
    ...columns.map((column) => column.label),
    ROW_TOTAL_LABEL,
  ];
  const summaryRows: Array<Array<string | number | null>> = orderNos.map((orderNo) => {
    const sales = salesByOrderNo.get(orderNo);
    return [
      month,
      orderNo,
      num(sales?.quantity),
      sales?.productSpec ?? "",
      ...columns.map((column) => cellValue(column, orderNo)),
      rowTotalValue(orderNo),
    ];
  });
  if (!summaryRows.length) {
    summaryRows.push([month, "（本月无生产日报数据）", null, "", ...columns.map(() => null), null]);
  }
  const summarySheetRows: Array<Array<string | number | null>> = [
    ["生产月报表"],
    ["统计月份", month],
    [
      "数据范围",
      "当月所有订单的工序产量，一个订单一行。列＝工序字典 operation_catalogs 中当前有效的工序：模板的工序列在前（客户叫法 验伞面/品验 按字典名 验片/品检 列出；拉边按生产单执行方式分 本厂/外发），其余「当月有数据」的工序按字典顺序追加，最后补上已不在字典里的历史工序名（保证没有数量被丢掉）。模板里的大裁 布/伞带/布套、计时 列与 房补 行在系统里**没有数据源**，故不出现。",
    ],
    [
      "口径说明",
      "数量＝max(工序日报日合计, 员工日报日合计) 逐日取大后累加（与生产进度页同一口径：两个面是同一事实的两次人工登记，相加会双重计数、只取一面会低估）；取大的键为 (订单号, 工序, 单位, 生产单执行方式, 日期)。同一(订单, 工序)当月出现多个单位时该格**不合计**，按单位分行列出（全站纪律：数量不跨单位合计），此时末列写「单位不一致，不合计」。末列「各工序合计（非完工量）」＝本行各工序横向相加，同一件产品经过多道工序会被**重复计入**（缝伞 218 打 + 包装 218 打 = 436 打，而订单只有 218 打），**不是订单完成量**，只为量级核对；要看完工量请读「包装」列。总表的各工序列与对应工序明细 sheet 的「汇总数量」同源，两处永远相等。",
    ],
    ["生成时间", beijingDateTime(new Date(), { seconds: true })],
    ["导出人", user.username],
    [],
    summaryHeader,
    ...summaryRows,
  ];

  const detailSheets = columns.flatMap((column) => {
    const matched = [...cells.values()].filter(
      (cell) =>
        column.names.includes(cell.operationName) &&
        (!column.executionMode || cell.executionMode === column.executionMode),
    );
    if (!matched.length) return [];
    const workers: string[] = [];
    type WorkerTotals = {
      byUnit: Map<string, Prisma.Decimal>;
      amount: Prisma.Decimal;
      piecePrices: Set<string>;
      timePrices: Set<string>;
    };
    const perOrder = new Map<string, Map<string, WorkerTotals>>();
    for (const row of employeeRows) {
      if (!column.names.includes(row.operationNameSnapshot)) continue;
      const meta = metaOf(row.productionOrderOperationId);
      if (column.executionMode && meta.executionMode !== column.executionMode) continue;
      if (!workers.includes(row.employeeNameSnapshot)) workers.push(row.employeeNameSnapshot);
      const byWorker = perOrder.get(row.orderNo) ?? new Map<string, WorkerTotals>();
      const totals = byWorker.get(row.employeeNameSnapshot) ?? {
        byUnit: new Map<string, Prisma.Decimal>(),
        amount: new Prisma.Decimal(0),
        piecePrices: new Set<string>(),
        timePrices: new Set<string>(),
      };
      totals.byUnit.set(meta.unit, (totals.byUnit.get(meta.unit) ?? new Prisma.Decimal(0)).plus(row.quantity));
      totals.amount = totals.amount.plus(row.calculatedAmount);
      (row.wageMode === "time_rate" ? totals.timePrices : totals.piecePrices).add(
        new Prisma.Decimal(row.unitPrice).toString(),
      );
      byWorker.set(row.employeeNameSnapshot, totals);
      perOrder.set(row.orderNo, byWorker);
    }
    const orderList = [...new Set(matched.map((cell) => cell.orderNo))].sort((left, right) =>
      byCodeUnit(left, right),
    );
    const quantityCell = (byUnit: Map<string, Prisma.Decimal>): string | number | null => {
      if (!byUnit.size) return null;
      const entries = [...byUnit.entries()].sort((left, right) => byCodeUnit(left[0], right[0]));
      if (entries.length === 1) return num(entries[0][1]);
      return entries.map(([unit, value]) => `${num(value) ?? 0} ${unit || "无单位"}`).join(" + ");
    };
    const amountCell = (value: Prisma.Decimal) => num(value);
    const priceCell = (piecePrices: string[], timePrices: string[]) => {
      if (piecePrices.length === 1) return num(piecePrices[0]);
      if (piecePrices.length > 1) return piecePrices.join("、");
      if (!timePrices.length) return "";
      return `${timePrices.join("、")} 元/小时`;
    };
    const totalsPerWorker = new Map<string, { byUnit: Map<string, Prisma.Decimal>; amount: Prisma.Decimal }>();
    const body: Array<Array<string | number | null>> = orderList.map((orderNo) => {
      const byWorker = perOrder.get(orderNo) ?? new Map<string, WorkerTotals>();
      const entries = [...byWorker.values()];
      const sales = salesByOrderNo.get(orderNo);
      const cells4Order = matched.filter((cell) => cell.orderNo === orderNo);
      return [
        orderNo,
        num(sales?.quantity),
        sales?.productSpec ?? "",
        priceCell(
          [...new Set(entries.flatMap((entry) => [...entry.piecePrices]))].sort((left, right) =>
            byCodeUnit(left, right),
          ),
          [...new Set(entries.flatMap((entry) => [...entry.timePrices]))].sort((left, right) =>
            byCodeUnit(left, right),
          ),
        ),
        ...workers.flatMap((worker) => {
          const totals = byWorker.get(worker);
          return [totals ? quantityCell(totals.byUnit) : null, totals ? amountCell(totals.amount) : null];
        }),
        cellValue(column, orderNo),
        num(entries.reduce((sum, entry) => sum.plus(entry.amount), new Prisma.Decimal(0))),
        cells4Order.some((cell) => cell.mismatch) ? "工序日报与员工日报同日不一致（已按逐日取大汇总）" : "",
      ];
    });
    for (const byWorker of perOrder.values()) {
      for (const [worker, totals] of byWorker) {
        const current = totalsPerWorker.get(worker) ?? {
          byUnit: new Map<string, Prisma.Decimal>(),
          amount: new Prisma.Decimal(0),
        };
        for (const [unit, value] of totals.byUnit) {
          current.byUnit.set(unit, (current.byUnit.get(unit) ?? new Prisma.Decimal(0)).plus(value));
        }
        current.amount = current.amount.plus(totals.amount);
        totalsPerWorker.set(worker, current);
      }
    }
    const sheetByUnit = new Map<string, Prisma.Decimal>();
    for (const cell of matched) {
      sheetByUnit.set(cell.unit, (sheetByUnit.get(cell.unit) ?? new Prisma.Decimal(0)).plus(cell.quantity));
    }
    const totalRow: Array<string | number | null> = [
      "合计",
      null,
      null,
      null,
      ...workers.flatMap((worker) => {
        const totals = totalsPerWorker.get(worker);
        return [totals ? quantityCell(totals.byUnit) : null, totals ? amountCell(totals.amount) : null];
      }),
      quantityCell(sheetByUnit),
      num(
        [...perOrder.values()]
          .flatMap((byWorker) => [...byWorker.values()])
          .reduce((sum, entry) => sum.plus(entry.amount), new Prisma.Decimal(0)),
      ),
      "房补/总合计：系统无住房补贴字段，模板这两行不生成",
    ];
    const sheetRows: Array<Array<string | number | null>> = [
      [`${column.label} 生产月报明细`],
      ["统计月份", month],
      ["工序", column.label],
      [
        "数据范围",
        `当月（按工序生产日期划分）该工序的有效员工日报明细，一个订单一行；工人列（姓名 数量 / 姓名 金额）只来自员工日报 —— 只有它有员工维度。汇总数量与总表 sheet「${MONTHLY_REPORT_SHEET}」的「${column.label}」列**同一个数**。`,
      ],
      [
        "口径说明",
        "汇总数量＝max(工序日报日合计, 员工日报日合计) 逐日取大后累加（与生产进度页一致）。某天只有工序日报报了数时，这天进「汇总数量」但不进任何工人列，因此**工人列之和可能小于汇总数量**——这不是漏算，是两个登记面的差。汇总金额是员工日报的金额快照合计，与汇总数量不同源。单价取计件单价原值：唯一时给数值、多值时全部列出（不取平均）；全是计时行时给「元/小时」单价。同一(订单, 工序, 工人)出现多个单位时数量**不合计**，按单位分行列出（全站纪律：数量不跨单位合计）；金额是元，不受这条约束。",
      ],
      ["生成时间", beijingDateTime(new Date(), { seconds: true })],
      ["导出人", user.username],
      [],
      [
        "订单号",
        "订单数量",
        "规格",
        "单价",
        ...workers.flatMap((worker) => [`${worker} 数量`, `${worker} 金额`]),
        "汇总数量",
        "汇总金额",
        "备注",
      ],
      ...body,
      totalRow,
    ];
    return [{ name: column.label, rows: sheetRows }];
  });

  const sheets = [
    { name: MONTHLY_REPORT_SHEET, rows: summarySheetRows },
    {
      name: MONTHLY_OPERATION_SUMMARY_SHEET,
      rows: buildMonthlyOperationSummaryRows({
        cells: cells.values(),
        columns,
        employeeRows,
        metaOf,
        month,
        user,
      }),
    },
    ...detailSheets,
  ];
  return { sheets, rowCount: summaryRows.length, operationCount: columns.length };
}
