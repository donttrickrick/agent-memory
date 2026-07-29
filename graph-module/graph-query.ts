/**
 * graph-query.ts — 知识图谱查询层（CTE 递归）
 *
 * 职责：
 * - 基础查询：按类型/名字搜索
 * - CTE 递归：N 跳邻居、最短路径
 * - 统计：节点数、边数、连通分量、类型分布
 *
 * 关键技术：
 * - 递归 CTE（WITH RECURSIVE）做图遍历
 * - 限制最大深度（避免无限循环）
 * - 索引：from_id / to_id / type 都有索引
 */

import type Database from "better-sqlite3";
import type { Entity, Relation } from "./graph-schema.ts";

/** 邻居查询结果（含跳数） */
export interface NeighborNode {
  id: number;
  name: string;
  type: string;
  hops: number;
  path: number[]; // 路径上所有实体 id
  /** 通过哪些关系到的 */
  via_relation: string[]; // 关系类型列表
}

/** 最短路径查询结果 */
export interface PathResult {
  from_id: number;
  to_id: number;
  path: number[]; // 实体 id 序列
  relations: string[]; // 关系类型序列
  depth: number;
}

/** 统计信息 */
export interface GraphStats {
  entityCount: number;
  relationCount: number;
  episodeCount: number;
  /** 实体类型分布 */
  typeDistribution: Array<{ type: string; count: number }>;
  /** 关系类型分布 */
  relationTypeDistribution: Array<{ type: string; count: number }>;
  /** 连通分量数（粗略估计） */
  connectedComponents: number;
  /** 密度 = 2 * edges / nodes / (nodes-1) */
  density: number;
}

/**
 * 搜索实体（按名称 LIKE）
 */
export function searchEntities(db: Database.Database, query: string, limit = 20): Entity[] {
  const rows = db
    .prepare(`SELECT * FROM entities WHERE name LIKE ? ORDER BY id DESC LIMIT ?`)
    .all(`%${query}%`, limit) as any[];
  return rows.map((r) => ({
    ...r,
    aliases: JSON.parse(r.aliases),
    metadata: JSON.parse(r.metadata),
  }));
}

/**
 * 按类型列出实体
 */
export function listEntitiesByType(db: Database.Database, type: string, limit = 100): Entity[] {
  const rows = db
    .prepare(`SELECT * FROM entities WHERE type = ? ORDER BY id DESC LIMIT ?`)
    .all(type, limit) as any[];
  return rows.map((r) => ({
    ...r,
    aliases: JSON.parse(r.aliases),
    metadata: JSON.parse(r.metadata),
  }));
}

/**
 * 列出所有实体类型 + 计数
 */
export function listEntityTypes(db: Database.Database): Array<{ type: string; count: number }> {
  return db
    .prepare(`SELECT type, COUNT(*) as count FROM entities GROUP BY type ORDER BY count DESC`)
    .all() as Array<{ type: string; count: number }>;
}

/**
 * 列出所有关系类型 + 计数
 */
export function listRelationTypes(db: Database.Database): Array<{ type: string; count: number }> {
  return db
    .prepare(`SELECT type, COUNT(*) as count FROM relations GROUP BY type ORDER BY count DESC`)
    .all() as Array<{ type: string; count: number }>;
}

/**
 * 获取实体的 N 跳邻居（CTE 递归）
 *
 * 算法：从 entityId 出发，沿 relations 双向遍历
 * 返回：每个邻居 + 跳数 + 路径
 *
 * @param maxDepth 最大跳数（默认 3，避免过大）
 */
export function getNeighbors(
  db: Database.Database,
  entityId: number,
  maxDepth = 3
): NeighborNode[] {
  const sql = `
    WITH RECURSIVE walk(id, name, type, hops, path, via_relation) AS (
      -- 起点
      SELECT id, name, type, 0, CAST(id AS TEXT), ''
      FROM entities WHERE id = ?
      UNION ALL
      -- 向外一步
      SELECT e.id, e.name, e.type,
             w.hops + 1,
             w.path || ',' || e.id,
             w.via_relation || (CASE WHEN w.via_relation = '' THEN '' ELSE ',' END) || r.type
      FROM walk w
      JOIN relations r ON (r.from_id = w.id OR r.to_id = w.id)
      JOIN entities e ON e.id = CASE WHEN r.from_id = w.id THEN r.to_id ELSE r.from_id END
      WHERE w.hops < ?
        AND e.id != w.id
        AND INSTR(w.path, ',' || e.id) = 0  -- 避免环
    )
    SELECT id, name, type, MIN(hops) as hops, path, via_relation
    FROM walk
    WHERE id != ?
    GROUP BY id
    ORDER BY hops ASC, id ASC
  `;

  const rows = db.prepare(sql).all(entityId, maxDepth, entityId) as any[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    type: r.type,
    hops: r.hops,
    path: r.path.split(",").map((x: string) => Number(x)),
    via_relation: r.via_relation ? r.via_relation.split(",") : [],
  }));
}

/**
 * 找两个实体之间的最短路径（双向 BFS via CTE）
 *
 * 限制：最多 6 跳（避免性能爆炸）
 */
export function findShortestPath(
  db: Database.Database,
  fromId: number,
  toId: number,
  maxDepth = 6
): PathResult | null {
  if (fromId === toId) {
    return { from_id: fromId, to_id: toId, path: [fromId], relations: [], depth: 0 };
  }

  const sql = `
    WITH RECURSIVE bfs(id, path, relations, depth) AS (
      SELECT id, CAST(id AS TEXT), '', 0
      FROM entities WHERE id = ?
      UNION ALL
      SELECT e.id,
             bfs.path || ',' || e.id,
             bfs.relations || (CASE WHEN bfs.relations = '' THEN '' ELSE ',' END) || r.type,
             bfs.depth + 1
      FROM bfs
      JOIN relations r ON (r.from_id = bfs.id OR r.to_id = bfs.id)
      JOIN entities e ON e.id = CASE WHEN r.from_id = bfs.id THEN r.to_id ELSE r.from_id END
      WHERE bfs.depth < ?
        AND e.id != bfs.id
        AND INSTR(bfs.path, ',' || e.id) = 0
    )
    SELECT path, relations, depth
    FROM bfs
    WHERE id = ?
    ORDER BY depth ASC
    LIMIT 1
  `;

  const row = db.prepare(sql).get(fromId, maxDepth, toId) as any;
  if (!row) return null;

  return {
    from_id: fromId,
    to_id: toId,
    path: row.path.split(",").map(Number),
    relations: row.relations ? row.relations.split(",") : [],
    depth: row.depth,
  };
}

/**
 * 获取图谱统计
 *
 * - 节点数 / 边数
 * - 类型分布
 * - 密度 = 2 * edges / (nodes * (nodes - 1))
 * - 连通分量数（粗略估计）
 */
export function getStats(db: Database.Database): GraphStats {
  const entityCount = (db.prepare(`SELECT COUNT(*) as c FROM entities`).get() as any).c;
  const relationCount = (db.prepare(`SELECT COUNT(*) as c FROM relations`).get() as any).c;
  const episodeCount = (db.prepare(`SELECT COUNT(*) as c FROM episodes`).get() as any).c;

  const typeDistribution = listEntityTypes(db);
  const relationTypeDistribution = listRelationTypes(db);

  const density =
    entityCount > 1 ? (2 * relationCount) / (entityCount * (entityCount - 1)) : 0;

  // 连通分量：基尔霍夫矩阵太复杂，简化为"独立节点数 + 边节点数 / 边数估计"
  // 准确算法需要并查集，这里给一个粗略值
  const components = (db.prepare(`SELECT COUNT(DISTINCT component) as c FROM (
    SELECT from_id as component FROM relations
    UNION
    SELECT to_id FROM relations
  )`).get() as any).c;
  const isolated = entityCount - components;
  const connectedComponents = isolated + (components > 0 ? 1 : 0);

  return {
    entityCount,
    relationCount,
    episodeCount,
    typeDistribution,
    relationTypeDistribution,
    connectedComponents,
    density,
  };
}

/**
 * 获取实体的所有关系（入边 + 出边）
 */
export function getEntityRelations(db: Database.Database, entityId: number): Relation[] {
  const rows = db
    .prepare(`SELECT * FROM relations WHERE from_id = ? OR to_id = ? ORDER BY id`)
    .all(entityId, entityId) as any[];
  return rows.map((r) => ({
    ...r,
    metadata: JSON.parse(r.metadata),
  }));
}

/**
 * 列出所有实体（按 id 倒序）
 */
export function listEntities(db: Database.Database, limit = 100, offset = 0): Entity[] {
  const rows = db
    .prepare(`SELECT * FROM entities ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(limit, offset) as any[];
  return rows.map((r) => ({
    ...r,
    aliases: JSON.parse(r.aliases),
    metadata: JSON.parse(r.metadata),
  }));
}

/**
 * 列出所有关系（按 id 倒序）
 */
export function listRelations(db: Database.Database, limit = 100, offset = 0): Relation[] {
  const rows = db
    .prepare(`SELECT * FROM relations ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(limit, offset) as any[];
  return rows.map((r) => ({
    ...r,
    metadata: JSON.parse(r.metadata),
  }));
}
