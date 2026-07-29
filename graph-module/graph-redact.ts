/**
 * graph-redact.ts — 知识图谱脱敏/删除
 *
 * 职责：
 * - 删除实体（级联删除相关关系）
 * - 删除关系
 * - 同步 episode 引用
 *
 * 设计：
 * - 物理删除（不是软删除）：图谱是派生层，可重建
 * - 级联：删除实体 → 自动清理引用它的 relations
 * - episode 引用：清理 entity_ids / relation_ids 数组中失效的 id
 */

import type Database from "better-sqlite3";

/**
 * 删除实体（按 id）
 * - 删除该实体
 * - 删除所有 (from_id = id OR to_id = id) 的关系
 * - 清理 episodes.entity_ids 中包含此 id 的记录
 *
 * 返回：删除的实体数 + 关系数
 */
export function deleteEntity(db: Database.Database, entityId: number): { entities: number; relations: number } {
  const tx = db.transaction(() => {
    // 1. 删关系
    const relsResult = db.prepare(`DELETE FROM relations WHERE from_id = ? OR to_id = ?`).run(entityId, entityId);

    // 2. 删实体
    const entResult = db.prepare(`DELETE FROM entities WHERE id = ?`).run(entityId);

    // 3. 清理 episode 引用
    const episodes = db.prepare(`SELECT id, entity_ids, relation_ids FROM episodes`).all() as any[];
    for (const ep of episodes) {
      const entityIds: number[] = JSON.parse(ep.entity_ids);
      const relationIds: number[] = JSON.parse(ep.relation_ids);
      const newEntityIds = entityIds.filter((id) => id !== entityId);
      const newRelationIds = relationIds.filter((id) => {
        // 判断 relation 是否还存在
        const r = db.prepare(`SELECT 1 FROM relations WHERE id = ?`).get(id);
        return !!r;
      });
      if (newEntityIds.length !== entityIds.length || newRelationIds.length !== relationIds.length) {
        db.prepare(`UPDATE episodes SET entity_ids = ?, relation_ids = ? WHERE id = ?`).run(
          JSON.stringify(newEntityIds),
          JSON.stringify(newRelationIds),
          ep.id
        );
      }
    }

    return { entities: entResult.changes, relations: relsResult.changes };
  });

  return tx();
}

/**
 * 删除实体（按 name）
 */
export function deleteEntityByName(db: Database.Database, name: string): { entities: number; relations: number } {
  const entity = db.prepare(`SELECT id FROM entities WHERE name = ? ORDER BY id LIMIT 1`).get(name) as { id: number } | undefined;
  if (!entity) return { entities: 0, relations: 0 };
  return deleteEntity(db, entity.id);
}

/**
 * 删除关系（按 id）
 */
export function deleteRelation(db: Database.Database, relationId: number): number {
  const result = db.prepare(`DELETE FROM relations WHERE id = ?`).run(relationId);
  return result.changes;
}

/**
 * 删除某 session 引入的所有实体和关系
 *
 * 用法：删除某 session 的所有图谱数据（GDPR / 撤回）
 */
export function deleteBySession(db: Database.Database, sessionId: string): { entities: number; relations: number; episodes: number } {
  const tx = db.transaction(() => {
    // 1. 找到该 session 创建的实体
    const entityIds = (db
      .prepare(`SELECT id FROM entities WHERE source_session = ?`)
      .all(sessionId) as any[]).map((r) => r.id);

    if (entityIds.length === 0) {
      // 没实体，但可能还有其他东西
      const epDel = db.prepare(`DELETE FROM episodes WHERE source_session = ?`).run(sessionId);
      const relDel = db.prepare(`DELETE FROM relations WHERE source_session = ?`).run(sessionId);
      return { entities: 0, relations: relDel.changes, episodes: epDel.changes };
    }

    // 2. 删相关关系
    const placeholders = entityIds.map(() => "?").join(",");
    const relDel = db.prepare(`DELETE FROM relations WHERE from_id IN (${placeholders}) OR to_id IN (${placeholders})`).run(
      ...entityIds,
      ...entityIds
    );

    // 3. 删实体
    const entDel = db.prepare(`DELETE FROM entities WHERE id IN (${placeholders})`).run(...entityIds);

    // 4. 删 episodes
    const epDel = db.prepare(`DELETE FROM episodes WHERE source_session = ? OR start_session = ?`).run(sessionId, sessionId);

    return { entities: entDel.changes, relations: relDel.changes, episodes: epDel.changes };
  });

  return tx();
}

/**
 * 清空整个图谱
 *
 * 谨慎使用：删除所有 entities / relations / episodes
 */
export function clearGraph(db: Database.Database): { entities: number; relations: number; episodes: number } {
  const tx = db.transaction(() => {
    // 注意顺序：先删有外键依赖的（relations, episodes），再删 entities
    const p = db.prepare(`DELETE FROM episodes`).run();
    const r = db.prepare(`DELETE FROM relations`).run();
    const e = db.prepare(`DELETE FROM entities`).run();
    return { entities: e.changes, relations: r.changes, episodes: p.changes };
  });

  return tx();
}
