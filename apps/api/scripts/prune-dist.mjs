/**
 * 增量 tsc 构建后的孤儿产物清理（耗时 ~4ms，保留 .tsbuildinfo 增量图）。
 *
 * 背景：TypeScript 增量 `tsc` 在 `.ts` 源文件被删除或重命名时不会自动移除 `dist/` 下已有的旧 `.js/.d.ts/.js.map`，
 * 可能导致本地或长驻工单工作区里引用旧路径的 CJS `require("../dist/...")` 测试出现假绿。
 */
import { existsSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const apiRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = join(apiRoot, "src");
const distRoot = join(apiRoot, "dist");

function sourcePathForArtifact(relArtifact) {
  for (const suffix of [".d.ts.map", ".js.map", ".d.ts", ".js"]) {
    if (relArtifact.endsWith(suffix)) {
      return join(srcRoot, `${relArtifact.slice(0, -suffix.length)}.ts`);
    }
  }
  return null;
}

function pruneDir(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".tsbuildinfo") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      pruneDir(full);
      if (readdirSync(full).length === 0) rmdirSync(full);
      continue;
    }
    const rel = relative(distRoot, full);
    const expectedSrc = sourcePathForArtifact(rel);
    if (expectedSrc && !existsSync(expectedSrc)) {
      rmSync(full, { force: true });
    }
  }
}

pruneDir(distRoot);
