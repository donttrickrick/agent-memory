/**
 * audit-index.ts — SQLite FTS5 审计日志索引层
 *
 * 职责：
 * - 从 Markdown 真相层派生 FTS5 索引（可完全重建）
 * - 支持按 session_id / date / project 过滤
 * - 支持全文检索（trigram 分词器，中文 OK）
 */

import Database from "better-sqlite3";
import { join } from "node:path";
import { existsSync, readdirSync, readFileSync } from "node:fs";

export interface AuditIndexOptions {
  indexPath: string;   // e.g. ~/.pi/agent/audit-index.db
  auditDir: string;    // e.g. ~/.pi/agent/audit
}

interface FileIndexEntry {
  sessionId: string;
  date: string;
  project: string;
  cwd: string;
  filePath: string;
  turnCount: number;
}

/**
 * 初始化索引表（幂等）
 */
export function initIndex(indexPath: string): Database.Database {
  const db = new Database(indexPath);
  db.pragma("journal_mode = WAL");

  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_meta (
      session_id TEXT NOT NULL,
      date TEXT NOT NULL,
      project TEXT DEFAULT '',
      cwd TEXT DEFAULT '',
      file_path TEXT PRIMARY KEY,
      turn_count INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_audit_meta_session ON audit_meta(session_id);
    CREATE INDEX IF NOT EXISTS idx_audit_meta_date ON audit_meta(date);
    CREATE INDEX IF NOT EXISTS idx_audit_meta_project ON audit_meta(project);
  `);

  // FTS5 虚拟表（trigram 分词器，中文 OK）
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS audit_fts USING fts5(
      content,
      session_id UNINDEXED,
      date UNINDEXED,
      project UNINDEXED,
      file_path UNINDEXED,
      turn_index UNINDEXED,
      tokenize='trigram'
    );
  `);

  return db;
}

/**
 * 解析 frontmatter
 */
function parseFrontmatter(content: string): Record<string, string> {
  const match = content.match(/^---\n([\s\S]*?)\n---\n/);
  if (!match) return {};
  const yaml = match[1];
  const result: Record<string, string> = {};
  for (const line of yaml.split("\n")) {
    const m = line.match(/^(\w+):\s*(.*)$/);
    if (m) result[m[1]] = m[2];
  }
  return result;
}

/**
 * 解析轮次块（提取每个 Turn 的内容和索引）
 */
function parseTurns(content: string): Array<{
  turnIndex: number;
  timestamp: string;
  userContent: string;
  assistantContent: string;
}> {
  // 删除 frontmatter
  const body = content.replace(/^---\n[\s\S]*?\n---\n/, "");

  // 按 "## Turn N — TIMESTAMP" 分割
  const turnRegex = /## Turn (\d+) — ([^\n]+)\n\n\*\*User:\*\*\n([\s\S]*?)\n\n\*\*Agent:\*\*\n([\s\S]*?)(?=\n---|\n## Turn|$)/g;
  const turns: Array<any> = [];

  let match;
  while ((match = turnRegex.exec(body)) !== null) {
    turns.push({
      turnIndex: parseInt(match[1], 10),
      timestamp: match[2].trim(),
      userContent: match[3].trim(),
      assistantContent: match[4].trim(),
    });
  }

  return turns;
}

/**
 * 索引单个 Markdown 文件
 */
export function indexFile(db: Database.Database, filePath: string): void {
  const content = readFileSync(filePath, "utf-8");
  const meta = parseFrontmatter(content);
  const turns = parseTurns(content);

  const sessionId = meta.session_id ?? "unknown";
  const date = meta.date ?? "";
  const project = meta.project ?? "";
  const cwd = meta.cwd ?? "";

  // 在事务中：先删旧的，再插新的
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM audit_fts WHERE file_path = ?").run(filePath);
    db.prepare("DELETE FROM audit_meta WHERE file_path = ?").run(filePath);

    db.prepare(`
      INSERT INTO audit_meta (session_id, date, project, cwd, file_path, turn_count)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(sessionId, date, project, cwd, filePath, turns.length);

    const insertFts = db.prepare(`
      INSERT INTO audit_fts (content, session_id, date, project, file_path, turn_index)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    for (const turn of turns) {
      const turnContent = `User: ${turn.userContent}\nAgent: ${turn.assistantContent}`;
      insertFts.run(turnContent, sessionId, date, project, filePath, turn.turnIndex);
    }
  });
  tx();
}

/**
 * 索引整个 audit 目录
 */
export function indexAll(db: Database.Database, auditDir: string): number {
  if (!existsSync(auditDir)) return 0;
  const files = readdirSync(auditDir).filter(f => f.endsWith(".md"));
  let count = 0;
  for (const file of files) {
    indexFile(db, join(auditDir, file));
    count++;
  }
  return count;
}

/**
 * 重建索引（删表 → 全量 reindex）
 */
export function rebuildIndex(db: Database.Database, auditDir: string): number {
  db.exec("DELETE FROM audit_fts; DELETE FROM audit_meta;");
  return indexAll(db, auditDir);
}

/**
 * 搜索：按 session_id
 */
export function findBySession(db: Database.Database, sessionId: string): FileIndexEntry[] {
  const rows = db.prepare(`
    SELECT session_id as sessionId, date, project, cwd, file_path as filePath, turn_count as turnCount
    FROM audit_meta WHERE session_id = ?
  `).all(sessionId) as FileIndexEntry[];
  return rows;
}

/**
 * 搜索：全文检索（trigram，中文 OK）
 */
export function searchFulltext(
  db: Database.Database,
  query: string,
  options?: { date?: string; project?: string; limit?: number }
): Array<{ sessionId: string; date: string; project: string; filePath: string; turnIndex: number; snippet: string }> {
  const limit = options?.limit ?? 20;

  // trigram 分词器对少于 3 字符的查询返回空结果，直接走 LIKE 兜底
  if (query.length < 3) {
    return searchLike(db, query, options);
  }

  let sql = `
    SELECT session_id as sessionId, date, project, file_path as filePath, turn_index as turnIndex,
           snippet(audit_fts, 0, '<<', '>>', '...', 16) as snippet
    FROM audit_fts
    WHERE audit_fts MATCH ?
  `;
  const params: any[] = [query];

  if (options?.date) {
    sql += ` AND date = ?`;
    params.push(options.date);
  }
  if (options?.project) {
    sql += ` AND project = ?`;
    params.push(options.project);
  }
  sql += ` ORDER BY rowid DESC LIMIT ?`;
  params.push(limit);

  try {
    return db.prepare(sql).all(...params) as any;
  } catch (err) {
    // trigram 对少于 3 字符的查询会抛错，回退到 LIKE 风格
    return searchLike(db, query, options);
  }
}

/**
 * 兜底搜索：少于 3 字符的查询
 */
function searchLike(
  db: Database.Database,
  query: string,
  options?: { date?: string; project?: string; limit?: number }
): any[] {
  const limit = options?.limit ?? 20;
  let sql = `
    SELECT session_id as sessionId, date, project, file_path as filePath, turn_index as turnIndex,
           substr(content, 1, 200) as snippet
    FROM audit_fts
    WHERE content LIKE ?
  `;
  const params: any[] = [`%${query}%`];

  if (options?.date) {
    sql += ` AND date = ?`;
    params.push(options.date);
  }
  if (options?.project) {
    sql += ` AND project = ?`;
    params.push(options.project);
  }
  sql += ` LIMIT ?`;
  params.push(limit);

  return db.prepare(sql).all(...params) as any;
}