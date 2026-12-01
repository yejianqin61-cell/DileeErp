# 迪礼 ERP 服务器部署标准

> 生产机 `ubuntu@118.178.95.156`。**只有一条部署管线：`dilee-autodeploy`**（2026-12-01 起）。
> 目录布局、流程与排障见 [`docs/deployment/partial-auto-deploy.md`](../../docs/deployment/partial-auto-deploy.md)。

## 怎么上线

1. 改动经 PR 合入 `main`。
2. GitHub 检查 `Fast gate` 通过后，服务器定时器（每 5 分钟）构建并只切换受影响的服务。
3. 有未应用的数据库迁移时，先整库备份到 `/opt/dilee/db-snapshots/`，再自动执行。
4. 飞书里说「部署」走的是同一套引擎。

服务器不是 Git 工作区，不要手工改 `/opt/dilee/releases/` 里的文件，也不要手工 `pm2 start` 旧目录。

## 常用命令

```bash
/opt/dilee/deploy/bin/dilee-deployctl status
/opt/dilee/deploy/bin/dilee-deployctl deploy
/opt/dilee/deploy/bin/dilee-deployctl rollback --service api
```

引擎自身的改动不会随应用发布自动生效，合入后需要在服务器执行：

```bash
bash /opt/dilee/current/api/scripts/deploy/autodeploy/bin/dil-install.sh --engine-only
```

## 迁移失败恢复（P3018）

迁移在事务内执行，失败即整块回滚；症状是 `_prisma_migrations` 出现 `finished_at IS NULL` 的行，之后任何迁移都会被拒绝。

```bash
# 1) 确认无副作用：目标表/列未被改动、失败行存在、已应用计数未变（用 SQL 核对，不要只看报错）
# 2) 修好 migration.sql 后，先做事务干跑（不落库）：
{ echo "BEGIN;"; cat apps/api/prisma/migrations/<名字>/migration.sql; echo "ROLLBACK;"; } \
  | sudo docker exec -i app-postgres-1 psql -U dilee -d dilee_erp -v ON_ERROR_STOP=1
# 3) 清理失败记录（--schema 不可省；用 release 里的本地 prisma，不要用 npx），修复提交合入 main 后由引擎重放
cd /opt/dilee/releases/<sha>
./node_modules/.bin/prisma migrate resolve --rolled-back <迁移名> --schema apps/api/prisma/schema.prisma
```

**迁移合入前必须预检**（历史数据会让迁移中止或误伤）：

- 加唯一索引 → 先查目标组合是否已有重复（守卫型迁移会 `RAISE EXCEPTION` 直接中止）；
- 删唯一索引 → 确认索引存在、且代码不再依赖该唯一键做 upsert；
- 加/删列 → 确认目标列尚不存在，并统计回填将命中的行数；
- 数据归一（如 `NULL → ''`）→ 记录前后总行数，证明**数据总量不变**。
