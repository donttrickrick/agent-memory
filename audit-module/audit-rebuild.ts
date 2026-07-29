/**
 * audit-rebuild.ts — 从 Markdown 真相层重建 SQLite 索引
 *
 * 用法：
 *   npx tsx audit-rebuild.ts
 *
 * 设计：
 *   - 删表 → 全量 reindex（铁律：索引是派生层，可重建）
 *   - 重建后输出一致性检查报告
 */

import { initIndex, rebuildIndex } from "./audit-index";
import { join } from "node:path";
import { existsSync, readdirSync } from "node:fs";

const AUDIT_DIR = process.env.AUDIT_DIR ?? "/home/rick/ai/agent-memory/audit";
const INDEX_PATH = process.env.AUDIT_INDEX_PATH ?? "/home/rick/ai/agent-memory/audit-index/audit_index.db";

function main() {
  console.log(`[audit-rebuild] audit dir: ${AUDIT_DIR}`);
  console.log(`[audit-rebuild] index path: ${INDEX_PATH}`);

  if (!existsSync(AUDIT_DIR)) {
    console.error(`[audit-rebuild] audit dir 不存在: ${AUDIT_DIR}`);
    process.exit(1);
  }

  const db = initIndex(INDEX_PATH);
  const count = rebuildIndex(db, AUDIT_DIR);

  // 一致性检查
  const metaCount = (db.prepare("SELECT COUNT(*) as c FROM audit_meta").get() as any).c;
  const ftsCount = (db.prepare("SELECT COUNT(*) as c FROM audit_fts").get() as any).c;
  const files = readdirSync(AUDIT_DIR).filter(f => f.endsWith(".md"));

  console.log(`[audit-rebuild] Markdown 文件数: ${files.length}`);
  console.log(`[audit-rebuild] audit_meta 行数: ${metaCount}`);
  console.log(`[audit-rebuild] audit_fts 行数: ${ftsCount}`);
  console.log(`[audit-rebuild] 一致性: ${files.length === metaCount ? "✓ 通过" : "✗ 不一致"}`);

  db.close();
}

main();