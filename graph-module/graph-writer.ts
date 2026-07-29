/**
 * graph-writer.ts — 知识图谱写入器
 *
 * 职责：
 * - upsertEntity：插入或获取实体（按 (name, type) 唯一）
 * - addAlias：给实体添加别名
 * - writeRelation：写入关系（已存在则更新 weight）
 * - writeEpisode：写入 episode（跨 turn 事件）
 *
 * 设计原则：
 * - 纯函数，依赖外部传入的 db
 * - upsert 语义：重复 (name, type) 直接返回已存在的 id
 * - 关系 weight 累加：共现 N 次 → weight=N
 */

import type Database from "better-sqlite3";
import type { Entity, Relation, Episode } from "./graph-schema.ts";

/**
 * 插入或获取实体（按 name+type 唯一）
 *
 * 行为：
 * - 实体不存在 → 插入，返回新 id
 * - 已存在 → 返回已存在的 id（不更新 name/type，仅更新 updated_at）
 * - 如指定 aliases：合并到已有 aliases
 */
export function upsertEntity(
  db: Database.Database,
  name: string,
  type: string,
  sourceSession: string,
  opts: { aliases?: string[]; metadata?: Record<string, unknown> } = {}
): number {
  const now = new Date().toISOString();

  // 尝试插入
  const existing = db
    .prepare(`SELECT id, aliases FROM entities WHERE name = ? AND type = ?`)
    .get(name, type) as { id: number; aliases: string } | undefined;

  if (existing) {
    // 已存在：合并 aliases，更新 updated_at
    if (opts.aliases && opts.aliases.length > 0) {
      const currentAliases: string[] = JSON.parse(existing.aliases);
      const merged = Array.from(new Set([...currentAliases, ...opts.aliases]));
      db.prepare(`UPDATE entities SET aliases = ?, updated_at = ? WHERE id = ?`).run(
        JSON.stringify(merged),
        now,
        existing.id
      );
    } else {
      db.prepare(`UPDATE entities SET updated_at = ? WHERE id = ?`).run(now, existing.id);
    }
    return existing.id;
  }

  // 插入新实体
  const result = db
    .prepare(
      `INSERT INTO entities (name, type, aliases, metadata, source_session, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      name,
      type,
      JSON.stringify(opts.aliases ?? []),
      JSON.stringify(opts.metadata ?? {}),
      sourceSession,
      now,
      now
    );
  return Number(result.lastInsertRowid);
}

/**
 * 写入关系（from, to, type 唯一）
 *
 * 行为：
 * - 关系不存在 → 插入，weight=1
 * - 已存在 → weight += 1，更新时间
 * - 返回 relation id
 */
export function writeRelation(
  db: Database.Database,
  fromId: number,
  toId: number,
  type: string,
  sourceSession: string,
  opts: { weight?: number; sourceTurnId?: number; metadata?: Record<string, unknown> } = {}
): number {
  if (fromId === toId) {
    throw new Error("Self-loop not allowed: from_id === to_id");
  }

  const now = new Date().toISOString();
  const existing = db
    .prepare(`SELECT id, weight FROM relations WHERE from_id = ? AND to_id = ? AND type = ?`)
    .get(fromId, toId, type) as { id: number; weight: number } | undefined;

  if (existing) {
    db.prepare(`UPDATE relations SET weight = weight + 1 WHERE id = ?`).run(existing.id);
    return existing.id;
  }

  const result = db
    .prepare(
      `INSERT INTO relations (from_id, to_id, type, weight, metadata, source_session, source_turn_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      fromId,
      toId,
      type,
      opts.weight ?? 1.0,
      JSON.stringify(opts.metadata ?? {}),
      sourceSession,
      opts.sourceTurnId ?? null,
      now
    );
  return Number(result.lastInsertRowid);
}

/**
 * 写入 episode（跨 turn 事件）
 *
 * entity_ids / relation_ids 接受普通数组，自动 serde
 */
export function writeEpisode(
  db: Database.Database,
  startSession: string,
  startAt: string,
  entityIds: number[],
  relationIds: number[] = [],
  opts: { name?: string; summary?: string; endSession?: string; endAt?: string } = {}
): number {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `INSERT INTO episodes (name, start_session, start_at, end_session, end_at, entity_ids, relation_ids, summary, source_session, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      opts.name ?? null,
      startSession,
      startAt,
      opts.endSession ?? null,
      opts.endAt ?? null,
      JSON.stringify(entityIds),
      JSON.stringify(relationIds),
      opts.summary ?? null,
      startSession,
      now
    );
  return Number(result.lastInsertRowid);
}

/**
 * 加载实体（按 id）
 */
export function getEntityById(db: Database.Database, id: number): Entity | null {
  const row = db.prepare(`SELECT * FROM entities WHERE id = ?`).get(id) as any;
  if (!row) return null;
  return {
    ...row,
    aliases: JSON.parse(row.aliases),
    metadata: JSON.parse(row.metadata),
  };
}

/**
 * 加载实体（按 name）
 */
export function getEntityByName(db: Database.Database, name: string): Entity | null {
  const row = db.prepare(`SELECT * FROM entities WHERE name = ? ORDER BY id LIMIT 1`).get(name) as any;
  if (!row) return null;
  return {
    ...row,
    aliases: JSON.parse(row.aliases),
    metadata: JSON.parse(row.metadata),
  };
}
