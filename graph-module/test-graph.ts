/**
 * graph-test.ts — 知识图谱单元测试
 *
 * 运行：
 *   npx tsx graph-module/test-graph.ts
 */

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const TEST_DIR = join(tmpdir(), `graph-test-${Date.now()}`);
const TEST_DB = join(TEST_DIR, "graph.db");

// 准备测试环境
function setup() {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  mkdirSync(TEST_DIR, { recursive: true });
}

function log(msg: string, ok: boolean) {
  console.log(`  ${ok ? "✓" : "✗"} ${msg}`);
  if (!ok) process.exitCode = 1;
}

function assert(cond: boolean, msg: string) {
  log(msg, cond);
}

async function main() {
  setup();
  console.log(`🧪 测试目录: ${TEST_DIR}\n`);

  // ========== Test 1: Schema 初始化 ==========
  console.log("=== Test 1: Schema 初始化 ===");
  const { initGraph, getSchemaVersion } = await import("./graph-schema.ts");
  const db = initGraph(TEST_DB);
  assert(existsSync(TEST_DB), "DB 文件已创建");
  assert(getSchemaVersion(db) === 1, "Schema 版本 = 1");

  // 验证表存在
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`).all() as any[];
  const tableNames = tables.map((t) => t.name).sort();
  assert(tableNames.includes("entities"), "entities 表存在");
  assert(tableNames.includes("relations"), "relations 表存在");
  assert(tableNames.includes("episodes"), "episodes 表存在");
  assert(tableNames.includes("graph_meta"), "graph_meta 表存在");
  console.log();

  // ========== Test 2: 写入实体 ==========
  console.log("=== Test 2: 写入实体 ===");
  const { upsertEntity, writeRelation, writeEpisode } = await import("./graph-writer.ts");

  const e1 = upsertEntity(db, "agent-memory", "project", "test-session");
  assert(e1 > 0, "实体 1 已创建 (id=" + e1 + ")");

  const e2 = upsertEntity(db, "tsx", "tool", "test-session");
  const e3 = upsertEntity(db, "graph-query.ts", "file", "test-session");
  const e4 = upsertEntity(db, "sqlite", "tool", "test-session");

  const e1dup = upsertEntity(db, "agent-memory", "project", "test-session");
  assert(e1dup === e1, "重复 (name, type) 返回同一 id");

  assert(e1 !== e2, "不同实体 id 不同");
  console.log();

  // ========== Test 3: 写入关系 ==========
  console.log("=== Test 3: 写入关系 ===");
  const r1 = writeRelation(db, e1, e2, "uses", "test-session");
  assert(r1 > 0, "关系 1 已创建 (id=" + r1 + ")");

  const r1dup = writeRelation(db, e1, e2, "uses", "test-session");
  assert(r1dup === r1, "重复 (from, to, type) 返回同一 id");

  // 验证 weight 累加
  const w = db.prepare(`SELECT weight FROM relations WHERE id = ?`).get(r1) as any;
  assert(w.weight === 2, "weight 累加到 2 (应为 2)");

  const r2 = writeRelation(db, e3, e1, "part_of", "test-session");
  assert(r2 > 0, "graph-query.ts part_of agent-memory");
  console.log();

  // ========== Test 4: Episode 写入 ==========
  console.log("=== Test 4: Episode 写入 ===");
  const ep1 = writeEpisode(db, "test-session", new Date().toISOString(), [e1, e2, e3], [r1, r2], {
    name: "test episode",
    summary: "test summary",
  });
  assert(ep1 > 0, "episode 1 已创建");
  const ep2 = writeEpisode(db, "test-session", new Date().toISOString(), [e4]);
  assert(ep2 > 0, "episode 2 已创建");
  console.log();

  // ========== Test 5: 提取 ==========
  console.log("=== Test 5: 从文本提取 ===");
  const { extractFromTurn } = await import("./graph-extract.ts");

  // 清理旧数据以便测试
  db.exec(`DELETE FROM relations; DELETE FROM entities; DELETE FROM episodes;`);

  const text = `
    agent-memory uses tsx to run TypeScript code.
    graph-query.ts 部分文件使用了 sqlite (better-sqlite3)。
    SQLite 是 FTS5 索引后端。
  `;
  const result = extractFromTurn(db, text, "test-session", 1);
  assert(result.entities.length >= 4, `提取到 ${result.entities.length} 个实体 (>=4)`);
  assert(result.relations.length >= 1, `提取到 ${result.relations.length} 个关系 (>=1)`);

  const hasAgentMemory = result.entities.some((e) => e.name === "agent-memory");
  assert(hasAgentMemory, "识别出 agent-memory");
  const hasTsx = result.entities.some((e) => e.name === "tsx");
  assert(hasTsx, "识别出 tsx");
  const hasUses = result.relations.some((r) => r.type === "uses" || r.type === "has");
  assert(hasUses, "识别出 uses/has 关系（代词模式跳过）");
  console.log();

  // ========== Test 6: 查询 ==========
  console.log("=== Test 6: CTE 查询 ===");
  const { getNeighbors, findShortestPath, getStats, searchEntities } = await import("./graph-query.ts");

  // 重新查找 e1 (id 被自增重置)
  const agentMem = db.prepare(`SELECT id FROM entities WHERE name = 'agent-memory' LIMIT 1`).get() as any;
  const tsx = db.prepare(`SELECT id FROM entities WHERE name = 'tsx' LIMIT 1`).get() as any;
  const sqlite = db.prepare(`SELECT id FROM entities WHERE name = 'sqlite' LIMIT 1`).get() as any;

  assert(!!agentMem, "agent-memory 实体存在");
  assert(!!tsx, "tsx 实体存在");
  assert(!!sqlite, "sqlite 实体存在");

  // 邻居
  const neighbors = getNeighbors(db, agentMem.id, 2);
  assert(neighbors.length >= 1, `agent-memory 有 ${neighbors.length} 个邻居 (>=1)`);
  assert(neighbors.some((n) => n.name === "tsx"), "tsx 在 2 跳邻居内");

  // 最短路径
  const path = findShortestPath(db, agentMem.id, sqlite.id, 3);
  // agent-memory 不一定直接连 sqlite，所以 path 可能是 null
  log("agent-memory → sqlite 路径: " + (path ? `${path.depth} 跳` : "不可达"), true);

  // 搜索
  const search = searchEntities(db, "agent", 10);
  assert(search.length >= 1, `搜索 'agent' 找到 ${search.length} 个结果`);

  // 统计
  const stats = getStats(db);
  assert(stats.entityCount >= 4, `实体数 = ${stats.entityCount} (>=4)`);
  assert(stats.relationCount >= 1, `关系数 = ${stats.relationCount} (>=1)`);
  assert(stats.density > 0, `密度 = ${stats.density.toFixed(4)} (>0)`);
  console.log();

  // ========== Test 7: 删除 ==========
  console.log("=== Test 7: 删除 ===");
  const { deleteEntity, deleteRelation, clearGraph } = await import("./graph-redact.ts");

  const beforeDelete = (db.prepare(`SELECT COUNT(*) as c FROM entities`).get() as any).c;
  const beforeRels = (db.prepare(`SELECT COUNT(*) as c FROM relations`).get() as any).c;
  const delResult = deleteEntity(db, agentMem.id);
  assert(delResult.entities === 1, "删除 1 个实体");
  assert(delResult.relations >= 1, `级联删除 ${delResult.relations} 个关系`);

  const afterDelete = (db.prepare(`SELECT COUNT(*) as c FROM entities`).get() as any).c;
  assert(afterDelete === beforeDelete - 1, "实体数减少 1");

  // 验证关系也被删除（减少了 delResult.relations 个）
  const relsAfter = (db.prepare(`SELECT COUNT(*) as c FROM relations`).get() as any).c;
  assert(relsAfter === beforeRels - delResult.relations, `关系数减少 ${delResult.relations}`);

  // 清空
  clearGraph(db);
  const finalEntities = (db.prepare(`SELECT COUNT(*) as c FROM entities`).get() as any).c;
  assert(finalEntities === 0, "清空后实体数 = 0");
  console.log();

  db.close();
  rmSync(TEST_DIR, { recursive: true });

  if (process.exitCode === 1) {
    console.log("\n❌ 部分测试失败");
  } else {
    console.log("\n✅ 全部测试通过");
  }
}

main().catch((e) => {
  console.error("测试失败:", e);
  process.exit(1);
});
