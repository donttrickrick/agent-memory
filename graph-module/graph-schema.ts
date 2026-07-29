/**
 * graph-schema.ts — 知识图谱 SQLite Schema
 *
 * 职责：
 * - 定义 entities / relations / episodes 三张表的 schema
 * - 提供 openGraph() / initGraph() 数据库初始化
 * - 提供 schema 版本管理（便于将来迁移）
 *
 * Schema 设计：
 * - entities（实体）：name + type + aliases + metadata
 *   - 唯一约束 (name, type)：同名不同类型可共存
 * - relations（关系）：from_id + to_id + type + weight
 *   - 唯一约束 (from_id, to_id, type)：同一对实体同类型关系只能有一条
 * - episodes（事件）：跨 turn 的实体集合 + 摘要
 *
 * 索引策略：
 * - entities.name / type：精确查找
 * - relations.from_id / to_id / type：CTE 递归遍历
 * - episodes.start_session：按 session 查找
 */

import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** Schema 版本号（防止老 DB 兼容问题） */
export const SCHEMA_VERSION = 1;

/** 实体类型枚举（不强制，只是建议） */
export const ENTITY_TYPES = [
  "project",    // 项目（agent-memory, pi-coding-agent）
  "person",     // 人（rick, rick.yang）
  "tool",       // 工具（better-sqlite3, tsx, transformers.js）
  "concept",    // 概念（memory, graph, audit）
  "file",       // 文件（audit-writer.ts, README.md）
  "cmd",        // 命令（pi -a, npx tsx）
  "module",     // 模块（audit-module, graph-module）
  "session",    // 会话（pi session id）
  "other",      // 其他
] as const;

export type EntityType = (typeof ENTITY_TYPES)[number];

/** 关系类型枚举 */
export const RELATION_TYPES = [
  "uses",         // X uses Y（X 依赖 Y）
  "creates",      // X creates Y（X 创建 Y）
  "modifies",     // X modifies Y（X 修改 Y）
  "part_of",      // X part_of Y（X 是 Y 的一部分）
  "depends_on",   // X depends_on Y
  "implements",   // X implements Y
  "references",   // X references Y
  "related_to",   // X related_to Y（兜底）
  "owns",         // X owns Y
  "co_occurs",    // X co_occurs Y（同一 turn 出现）
] as const;

export type RelationType = (typeof RELATION_TYPES)[number];

export interface Entity {
  id: number;
  name: string;
  type: EntityType | string;
  aliases: string[];
  metadata: Record<string, unknown>;
  source_session: string;
  created_at: string;
  updated_at: string;
}

export interface Relation {
  id: number;
  from_id: number;
  to_id: number;
  type: RelationType | string;
  weight: number;
  metadata: Record<string, unknown>;
  source_session: string;
  source_turn_id: number | null;
  created_at: string;
}

export interface Episode {
  id: number;
  name: string | null;
  start_session: string;
  start_at: string;
  end_session: string | null;
  end_at: string | null;
  entity_ids: number[];
  relation_ids: number[];
  summary: string | null;
  source_session: string;
  created_at: string;
}

/**
 * 打开 Graph 数据库（不自动初始化）
 */
export function openGraph(dbPath: string): Database.Database {
  if (!existsSync(dirname(dbPath))) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("synchronous = NORMAL");
  return db;
}

/**
 * 初始化 Graph 数据库（创建表 + 索引）
 *
 * 用法：
 *   const db = initGraph("./tools/agent-memory/graph/graph.db");
 */
export function initGraph(dbPath: string): Database.Database {
  const db = openGraph(dbPath);

  // 创建元数据表（版本管理）
  db.exec(`
    CREATE TABLE IF NOT EXISTS graph_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // 实体表
  db.exec(`
    CREATE TABLE IF NOT EXISTS entities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      aliases TEXT NOT NULL DEFAULT '[]',
      metadata TEXT NOT NULL DEFAULT '{}',
      source_session TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(name, type)
    );
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_entity_name ON entities(name);
    CREATE INDEX IF NOT EXISTS idx_entity_type ON entities(type);
  `);

  // 关系表
  db.exec(`
    CREATE TABLE IF NOT EXISTS relations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_id INTEGER NOT NULL,
      to_id INTEGER NOT NULL,
      type TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1.0,
      metadata TEXT NOT NULL DEFAULT '{}',
      source_session TEXT NOT NULL,
      source_turn_id INTEGER,
      created_at TEXT NOT NULL,
      UNIQUE(from_id, to_id, type),
      FOREIGN KEY(from_id) REFERENCES entities(id),
      FOREIGN KEY(to_id) REFERENCES entities(id)
    );
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_rel_from ON relations(from_id);
    CREATE INDEX IF NOT EXISTS idx_rel_to ON relations(to_id);
    CREATE INDEX IF NOT EXISTS idx_rel_type ON relations(type);
  `);

  // episode 表
  db.exec(`
    CREATE TABLE IF NOT EXISTS episodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT,
      start_session TEXT NOT NULL,
      start_at TEXT NOT NULL,
      end_session TEXT,
      end_at TEXT,
      entity_ids TEXT NOT NULL DEFAULT '[]',
      relation_ids TEXT NOT NULL DEFAULT '[]',
      summary TEXT,
      source_session TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_ep_start ON episodes(start_session);
    CREATE INDEX IF NOT EXISTS idx_ep_source ON episodes(source_session);
  `);

  // 写入 schema 版本
  db.prepare(
    `INSERT OR REPLACE INTO graph_meta (key, value) VALUES ('schema_version', ?)`
  ).run(String(SCHEMA_VERSION));

  return db;
}

/**
 * 获取当前 schema 版本
 */
export function getSchemaVersion(db: Database.Database): number | null {
  const row = db.prepare(`SELECT value FROM graph_meta WHERE key = 'schema_version'`).get() as { value: string } | undefined;
  return row ? Number(row.value) : null;
}
