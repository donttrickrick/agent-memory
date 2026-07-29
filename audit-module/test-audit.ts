/**
 * 自测脚本 — 验证审计日志模块功能
 *
 * 测试项目：
 * 1. 写入审计日志（完整 Markdown，含 frontmatter + turn 块）
 * 2. SQLite FTS5 索引（可重建）
 * 3. 搜索功能（session_id / 全文 / 中文）
 * 4. 一致性（删索引后从 .md 重建，结果应一致）
 */

import { existsSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appendTurn, getAuditFilePath } from "./audit-writer.ts";
import { initIndex, indexAll, rebuildIndex, searchFulltext, findBySession, indexFile } from "./audit-index.ts";

const TEST_DIR = "/tmp/audit-test";
const TEST_INDEX = "/tmp/audit-test.db";

function assert(cond: boolean, msg: string) {
  if (!cond) {
    console.error(`✗ ${msg}`);
    process.exit(1);
  } else {
    console.log(`✓ ${msg}`);
  }
}

function setup() {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  if (existsSync(TEST_INDEX)) rmSync(TEST_INDEX);
  mkdirSync(TEST_DIR, { recursive: true });
}

function test1_writer() {
  console.log("\n=== Test 1: Markdown 写入器 ===");

  const sessionId = "test-session-1";
  const meta = { sessionId, date: "2026-07-29", project: "agent-memory", cwd: "/tmp/test" };

  // 第一轮
  const file1 = appendTurn(TEST_DIR, meta, {
    turnIndex: 1,
    userContent: "你好",
    assistantContent: "你好！有什么可以帮助你的吗？",
    timestamp: "2026-07-29T10:00:00.000Z",
  });

  // 第二轮
  const file2 = appendTurn(TEST_DIR, meta, {
    turnIndex: 2,
    userContent: "我想了解 agent-memory 系统的设计",
    assistantContent: "agent-memory 是一个跨会话记忆系统，包含三个核心存储：审计日志、向量存储、知识图谱。",
    timestamp: "2026-07-29T10:01:00.000Z",
  });

  assert(file1 === file2, "同一 session 应写到同一文件");
  assert(existsSync(file1), "审计文件存在");

  const content = readFileSync(file1, "utf-8");
  assert(content.startsWith("---\n"), "有 frontmatter");
  assert(content.includes("session_id: test-session-1"), "frontmatter 含 session_id");
  assert(content.includes("project: agent-memory"), "frontmatter 含 project");
  assert(content.includes("## Turn 1"), "有 Turn 1");
  assert(content.includes("## Turn 2"), "有 Turn 2");
  assert(content.includes("**User:**"), "有 User 标记");
  assert(content.includes("**Agent:**"), "有 Agent 标记");
  assert(!content.includes("[redacted]"), "无截断（你说全量保留）");

  console.log(`文件内容预览:\n${content}\n---`);
}

function test2_index() {
  console.log("\n=== Test 2: SQLite FTS5 索引 ===");

  const db = initIndex(TEST_INDEX);
  const count = indexAll(db, TEST_DIR);
  assert(count === 1, "索引了 1 个文件");

  // 查 meta 表
  const metaRows = db.prepare("SELECT * FROM audit_meta").all() as any[];
  assert(metaRows.length === 1, "audit_meta 有 1 行");
  assert(metaRows[0].session_id === "test-session-1", "session_id 正确");
  assert(metaRows[0].turn_count === 2, "turn_count = 2");

  // 查 FTS5 表
  const ftsRows = db.prepare("SELECT COUNT(*) as c FROM audit_fts").get() as any;
  assert(ftsRows.c === 2, "audit_fts 有 2 行");

  db.close();
}

function test3_search() {
  console.log("\n=== Test 3: 搜索功能 ===");

  const db = initIndex(TEST_INDEX);

  // 按 session_id 查找
  const bySession = findBySession(db, "test-session-1");
  assert(bySession.length === 1, "按 session_id 找到 1 条");
  assert(bySession[0].turnCount === 2, "turn_count = 2");

  // 全文搜索
  const hits = searchFulltext(db, "agent-memory");
  assert(hits.length > 0, "搜索 'agent-memory' 找到结果");

  // 中文搜索
  const cnHits = searchFulltext(db, "记忆");
  assert(cnHits.length > 0, "中文搜索 '记忆' 找到结果（trigram 分词器）");

  // 短查询（少于 3 字符）走 LIKE 兜底
  const shortHits = searchFulltext(db, "你好");
  assert(shortHits.length > 0, "短查询 '你好' 走 LIKE 兜底");

  db.close();
}

function test4_rebuild() {
  console.log("\n=== Test 4: 索引重建（一致性）===");

  const db = initIndex(TEST_INDEX);

  // 先删索引
  db.exec("DELETE FROM audit_fts; DELETE FROM audit_meta;");
  let metaCount = (db.prepare("SELECT COUNT(*) as c FROM audit_meta").get() as any).c;
  assert(metaCount === 0, "索引已清空");

  // 重建
  const count = rebuildIndex(db, TEST_DIR);
  assert(count === 1, "重建处理了 1 个文件");

  metaCount = (db.prepare("SELECT COUNT(*) as c FROM audit_meta").get() as any).c;
  const ftsCount = (db.prepare("SELECT COUNT(*) as c FROM audit_fts").get() as any).c;
  assert(metaCount === 1, "重建后 meta = 1");
  assert(ftsCount === 2, "重建后 fts = 2");

  // 再加一轮 + 增量索引
  appendTurn(TEST_DIR, { sessionId: "test-session-1", date: "2026-07-29" }, {
    turnIndex: 3,
    userContent: "第三个问题",
    assistantContent: "第三个回答",
    timestamp: "2026-07-29T10:02:00.000Z",
  });

  // 增量索引：只重新索引这个文件
  const filePath = getAuditFilePath(TEST_DIR, "test-session-1", "2026-07-29");
  indexFile(db, filePath);

  const finalFts = (db.prepare("SELECT COUNT(*) as c FROM audit_fts").get() as any).c;
  assert(finalFts === 3, "增量索引后 fts = 3");

  db.close();
}

async function main() {
  setup();
  test1_writer();
  test2_index();
  test3_search();
  await test4_rebuild();
  console.log("\n✅ 全部测试通过");
}

main().catch(err => {
  console.error("测试失败:", err);
  process.exit(1);
});