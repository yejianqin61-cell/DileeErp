import * as argon2 from "argon2";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { BUILT_IN_PRODUCTION_LOCATIONS } from "@dilee/shared";
import { CURRENCY_DICTIONARY_KEY, DEFAULT_CURRENCIES } from "../src/platform/currency/currency-catalog";
import { DEFAULT_SETTLEMENT_ACCOUNTS, SETTLEMENT_ACCOUNT_DICTIONARY_KEY } from "../src/modules/finance/cash-flow-catalog";
import { ACCOUNTING_SUBJECT_CATEGORIES, ACCOUNTING_SUBJECT_SEEDS, accountingSubjectCodeFor } from "../src/modules/finance/accounting-subject-catalog";

const prisma = new PrismaClient();

async function main() {
  const username = process.env.INITIAL_ADMIN_USERNAME;
  const password = process.env.INITIAL_ADMIN_PASSWORD;
  const displayName = process.env.INITIAL_ADMIN_DISPLAY_NAME ?? "系统管理员";
  if (!username || !password) throw new Error("必须设置 INITIAL_ADMIN_USERNAME 和 INITIAL_ADMIN_PASSWORD 后才可初始化管理员");
  if (password.length < 10 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) throw new Error("初始管理员密码至少 10 位且必须同时包含字母和数字");

  const existing = await prisma.user.findUnique({ where: { username } });
  const id = existing?.id ?? randomUUID();
  await prisma.$transaction(async (tx) => {
    const role = await tx.role.upsert({ where: { key: "administrator" }, update: { name: "管理员", updatedBy: id }, create: { id: randomUUID(), key: "administrator", name: "管理员", createdBy: id, updatedBy: id } });
    if (!existing) {
      const user = await tx.user.create({ data: { id, username, passwordHash: await argon2.hash(password, { type: argon2.argon2id }), displayName, createdBy: id, updatedBy: id } });
      await tx.userRole.create({ data: { userId: user.id, roleId: role.id } });
    }
    for (const name of ["打", "码", "个", "包", "捆"]) {
      await tx.unit.upsert({ where: { name }, update: { isActive: true, updatedBy: id }, create: { id: randomUUID(), name, createdBy: id, updatedBy: id } });
    }
    for (const location of BUILT_IN_PRODUCTION_LOCATIONS) {
      await tx.productionLocation.upsert({
        where: { name_locationType: { name: location.name, locationType: location.locationType } },
        update: { isActive: true, updatedBy: id },
        create: { id: location.id, name: location.name, locationType: location.locationType, isActive: true, createdBy: id, updatedBy: id },
      });
    }
    const defaultUnit = await tx.unit.findFirst({ where: { deletedAt: null, isActive: true }, orderBy: { createdAt: "asc" } });
    if (defaultUnit) {
      for (const [index, operationName] of ["大裁", "拉边", "小裁", "验片", "合片", "剪线头", "打顶打带", "打珠尾", "缝伞", "品检", "折伞", "外发加工", "其他", "包装"].entries()) {
        const existingOperation = await tx.operationCatalog.findFirst({ where: { operationName, deletedAt: null } });
        if (!existingOperation) {
          await tx.operationCatalog.create({ data: { id: randomUUID(), operationCode: `OP-${String(index + 1).padStart(3, "0")}`, operationName, defaultUnitId: defaultUnit.id, createdBy: id, updatedBy: id } });
        }
      }
    }
    const employeeType = await tx.dictionaryType.upsert({ where: { key: "employee_type" }, update: { name: "员工类型", updatedBy: id }, create: { id: randomUUID(), key: "employee_type", name: "员工类型", createdBy: id, updatedBy: id } });
    for (const item of [{ key: "workshop", label: "车间员工" }, { key: "non_workshop", label: "非车间员工" }]) {
      await tx.dictionaryItem.upsert({ where: { typeId_key: { typeId: employeeType.id, key: item.key } }, update: { label: item.label, isActive: true, updatedBy: id }, create: { id: randomUUID(), typeId: employeeType.id, key: item.key, label: item.label, createdBy: id, updatedBy: id } });
    }
    const standardDictionaries = [
      { key: "performance_category", name: "绩效类目", items: [{ key: "monthly", label: "月度绩效" }, { key: "quarterly", label: "季度绩效" }] },
      { key: "quality_inspection_item", name: "质检项目", items: [{ key: "appearance", label: "外观" }, { key: "specification", label: "规格" }, { key: "quantity", label: "数量" }] },
      { key: "submission_item", name: "送检项目", items: [{ key: "incoming_material", label: "来料检验" }, { key: "finished_goods", label: "成品检验" }] },
      // 币种是可配置字典，不是前后端写死的枚举（PRD/SRS）。
      { key: CURRENCY_DICTIONARY_KEY, name: "币种", items: DEFAULT_CURRENCIES.map((currency) => ({ key: currency.key, label: currency.label, sortOrder: currency.sortOrder })) },
      // 结算账户：老表（example/财务/收支明细表.xls）「结算方式」列里的账户文本，
      // 与迁移 20260914190000_cash_flow_entries 用同一份清单（cash-flow-catalog.ts）。
      { key: SETTLEMENT_ACCOUNT_DICTIONARY_KEY, name: "结算账户", items: DEFAULT_SETTLEMENT_ACCOUNTS.map((item) => ({ key: item.key, label: item.label, sortOrder: item.sortOrder })) },
    ];
    for (const dictionary of standardDictionaries) {
      const type = await tx.dictionaryType.upsert({ where: { key: dictionary.key }, update: { name: dictionary.name, updatedBy: id }, create: { id: randomUUID(), key: dictionary.key, name: dictionary.name, createdBy: id, updatedBy: id } });
      for (const item of dictionary.items) {
        await tx.dictionaryItem.upsert({ where: { typeId_key: { typeId: type.id, key: item.key } }, update: { label: item.label, isActive: true, updatedBy: id }, create: { id: randomUUID(), typeId: type.id, key: item.key, label: item.label, ...("sortOrder" in item ? { sortOrder: item.sortOrder as number } : {}), createdBy: id, updatedBy: id } });
      }
    }
    // 会计科目类目（2026-11-07）：**必须种在科目之前**。
    // 迁移 20261107200000_accounting_subject_categories 在空库（无 users）时整段跳过，
    // 由这里先建好 5 个内置类目；而科目写入口会校验「category 在类目表里存在」，
    // 顺序反了就会让新库连科目都种不进去。顺序/排序与迁移、accounting-subject-catalog.ts 三方一致
    // （sortOrder = (下标 + 1) * 10 → 10/20/30/40/50），upsert by name 保证重复执行安全。
    for (const [index, name] of ACCOUNTING_SUBJECT_CATEGORIES.entries()) {
      await tx.accountingSubjectCategory.upsert({
        where: { name },
        update: { sortOrder: (index + 1) * 10, isSystem: true, updatedBy: id },
        create: { id: randomUUID(), name, sortOrder: (index + 1) * 10, isSystem: true, createdBy: id, updatedBy: id },
      });
    }
    // 会计科目：用户 2026-09-17 交付的科目表（分类 = 科目类别，项目 = 科目名称）。
    // 与迁移 20260917120000_accounting_subjects 用同一份清单（accounting-subject-catalog.ts）。
    // 注意这里**不再种「收支项目」字典** —— 它已并入会计科目，迁移会把老库上那张表软删掉。
    //
    // 用 ACCOUNTING_SUBJECT_SEEDS（= 财务科目表 + 系统补充科目，如 2026-09-20 的「工资支付」）：
    // 只种 ACCOUNTING_SUBJECTS 会让新库缺掉我们后来加的科目，而老库因为迁移补齐反而有 ——
    // 这种「新库少、老库多」的差异最难查。
    for (const subject of ACCOUNTING_SUBJECT_SEEDS) {
      await tx.accountingSubject.upsert({
        where: { category_name: { category: subject.category, name: subject.name } },
        // 编码**只写在 create 里**（2026-11-11 R-1）：它是身份，一旦落库终身不变。
        // 写进 update 就等于「重跑种子即重算身份」，那正是这次要消灭的毛病；
        // 财务改过 sortOrder 之后重跑，编码也不会跟着漂。
        update: { balanceDirection: subject.balanceDirection, sortOrder: subject.sortOrder, isActive: true, updatedBy: id },
        create: { id: randomUUID(), code: accountingSubjectCodeFor(subject.sortOrder), category: subject.category, name: subject.name, balanceDirection: subject.balanceDirection, sortOrder: subject.sortOrder, createdBy: id, updatedBy: id },
      });
    }
  });
}

main().finally(() => prisma.$disconnect());
