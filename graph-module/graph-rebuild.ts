/**
 * graph-rebuild.ts — 从审计日志重建知识图谱
 *
 * 用法：
 *   npx tsx graph-rebuild.ts
 *
 * 流程：
 *   1. 清空 graph 表（entities / relations / episodes）
 *   2. 读取所有审计 Markdown 文件
 *   3. 提取每个 turn 的实体/关系
 *   4. 写入 graph
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { initGraph } from "./graph-schema.ts";
import { extractFromMarkdownAudit } from "./graph-extract.ts";
import { clearGraph } from "./graph-redact.ts";
import { getStats } from "./graph-query.ts";

const PROJECT_ROOT = process.env.AUDIT_PROJECT_ROOT ?? process.cwd();
const AUDIT_DIR = join(PROJECT_ROOT, "tools", "agent-memory", "audit");
const GRAPH_PATH = join(PROJECT_ROOT, "tools", "agent-memory", "graph", "graph.db");

function main() {
  console.log(`🔨 重建知识图谱`);
  console.log(`   审计目录: ${AUDIT_DIR}`);
  console.log(`   图谱路径: ${GRAPH_PATH}`);
  console.log();

  if (!existsSync(AUDIT_DIR)) {
    console.error(`✗ 审计目录不存在: ${AUDIT_DIR}`);
    process.exit(1);
  }

  const db = initGraph(GRAPH_PATH);

  // 1. 清空
  console.log(`🗑️  清空旧图谱...`);
  const cleared = clearGraph(db);
  console.log(`   删除: ${cleared.entities} 实体, ${cleared.relations} 关系, ${cleared.episodes} episodes`);
  console.log();

  // 2. 提取
  const files = readdirSync(AUDIT_DIR).filter((f) => f.endsWith(".md"));
  console.log(`📄 找到 ${files.length} 个审计文件`);

  let totalEntities = 0;
  let totalRelations = 0;

  for (const file of files) {
    const filePath = join(AUDIT_DIR, file);
    const markdown = readFileSync(filePath, "utf-8");

    // 文件名格式：YYYY-MM-DD_<sessionId>.md
    const sessionId = file.replace(/^\d{4}-\d{2}-\d{2}_/, "").replace(/\.md$/, "");

    console.log(`   处理 ${file} (session: ${sessionId.slice(0, 8)}...)`);
    const result = extractFromMarkdownAudit(db, markdown, sessionId);
    console.log(`     +${result.entities.length} 实体, +${result.relations.length} 关系`);
    totalEntities += result.entities.length;
    totalRelations += result.relations.length;
  }

  // 3. 统计
  console.log();
  const stats = getStats(db);
  console.log(`✅ 重建完成:`);
  console.log(`   实体: ${stats.entityCount} (其中 ${totalEntities} 本次新增)`);
  console.log(`   关系: ${stats.relationCount} (其中 ${totalRelations} 本次新增)`);
  console.log(`   密度: ${(stats.density * 100).toFixed(4)}%`);
  console.log();
  console.log(`   实体类型分布:`);
  for (const t of stats.typeDistribution) {
    console.log(`     ${t.type}: ${t.count}`);
  }
  console.log();
  console.log(`   关系类型分布:`);
  for (const t of stats.relationTypeDistribution) {
    console.log(`     ${t.type}: ${t.count}`);
  }

  db.close();
}

main();
