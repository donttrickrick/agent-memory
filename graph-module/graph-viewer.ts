/**
 * graph-viewer.ts — 知识图谱 HTTP 查看器
 *
 * 启动：
 *   npx tsx /home/rick/ai/agent-memory/graph-module/graph-viewer.ts [port]
 *
 * 默认端口：7778（避免与 audit-viewer 7777 冲突）
 *
 * 功能：
 *   - 统计概览（节点/边/类型分布）
 *   - 实体列表（按类型折叠）
 *   - 关系列表
 *   - 实体详情 + 邻居（CTE）
 *   - 搜索（按名称 LIKE）
 *   - 重建索引
 *   - 实时轮询（每 5 秒）
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { initGraph } from "./graph-schema.ts";
import {
  getStats,
  listEntities,
  listRelations,
  listEntitiesByType,
  listEntityTypes,
  listRelationTypes,
  getEntityById,
  getEntityRelations,
  getNeighbors,
  findShortestPath,
  searchEntities,
} from "./graph-query.ts";
import { clearGraph } from "./graph-redact.ts";
import { extractFromMarkdownAudit } from "./graph-extract.ts";
import { readdirSync } from "node:fs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const HTML_PATH = join(__dirname, "graph-viewer.html");

// ============================================================================
// 路径解析（与 audit-viewer 一致：env -> --project -> cwd）
// ============================================================================

function parseArgs() {
  const args = process.argv.slice(2);
  let port = 7778;
  let projectRoot: string | undefined = undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--project" && args[i + 1]) {
      projectRoot = resolve(args[++i]);
    } else if (!isNaN(Number(a))) {
      port = Number(a);
    }
  }
  return { port, projectRoot };
}

const { port: argPort, projectRoot: argProject } = parseArgs();
const PORT = argPort ?? Number(process.env.GRAPH_PORT ?? 7778);
const PROJECT_ROOT = process.env.AUDIT_PROJECT_ROOT ?? argProject ?? process.cwd();
const GRAPH_PATH = join(PROJECT_ROOT, "tools", "agent-memory", "graph", "graph.db");
const AUDIT_DIR = join(PROJECT_ROOT, "tools", "agent-memory", "audit");

// ============================================================================
// 重建逻辑（从 audit 重建 graph）
// ============================================================================

function rebuildGraph() {
  const db = initGraph(GRAPH_PATH);
  clearGraph(db);

  if (!existsSync(AUDIT_DIR)) {
    db.close();
    return { count: 0, files: [] as string[] };
  }

  const files = readdirSync(AUDIT_DIR).filter((f) => f.endsWith(".md"));
  let totalEntities = 0;
  let totalRelations = 0;
  for (const file of files) {
    const filePath = join(AUDIT_DIR, file);
    const markdown = readFileSync(filePath, "utf-8");
    const sessionId = file.replace(/^\d{4}-\d{2}-\d{2}_/, "").replace(/\.md$/, "");
    const result = extractFromMarkdownAudit(db, markdown, sessionId);
    totalEntities += result.entities.length;
    totalRelations += result.relations.length;
  }
  db.close();
  return { count: files.length, files };
}

// ============================================================================
// HTTP 服务器
// ============================================================================

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const pathname = url.pathname;

  // CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // HTML
  if (pathname === "/" || pathname === "/index.html") {
    try {
      const html = readFileSync(HTML_PATH, "utf-8");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(html);
    } catch (err) {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.writeHead(500);
      res.end(`Error loading HTML: ${err}`);
    }
    return;
  }

  // API
  if (pathname.startsWith("/api/")) {
    handleApi(pathname, url, req, res);
    return;
  }

  res.writeHead(404);
  res.end("Not Found");
});

function handleApi(pathname: string, url: URL, req: any, res: any) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  try {
    const db = initGraph(GRAPH_PATH);

    // GET /api/stats
    if (pathname === "/api/stats") {
      const stats = getStats(db);
      db.close();
      res.end(JSON.stringify(stats, null, 2));
      return;
    }

    // GET /api/entities?type=...&limit=...&offset=...
    if (pathname === "/api/entities") {
      const type = url.searchParams.get("type");
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const entities = type
        ? listEntitiesByType(db, type, limit)
        : listEntities(db, limit, offset);
      db.close();
      res.end(JSON.stringify(entities, null, 2));
      return;
    }

    // GET /api/relations?limit=...&offset=...
    if (pathname === "/api/relations") {
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const relations = listRelations(db, limit, offset);
      // 关联实体名
      const entityMap = new Map<number, Entity>();
      for (const e of listEntities(db, 10000)) entityMap.set(e.id, e);
      const enriched = relations.map((r) => ({
        ...r,
        from_name: entityMap.get(r.from_id)?.name ?? "?",
        to_name: entityMap.get(r.to_id)?.name ?? "?",
      }));
      db.close();
      res.end(JSON.stringify(enriched, null, 2));
      return;
    }

    // GET /api/entity/:id
    const entityMatch = pathname.match(/^\/api\/entity\/(\d+)$/);
    if (entityMatch) {
      const id = Number(entityMatch[1]);
      const entity = getEntityById(db, id);
      if (!entity) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "Entity not found" }));
        db.close();
        return;
      }
      const relations = getEntityRelations(db, id);
      // 关联名字
      const entityMap = new Map<number, Entity>();
      entityMap.set(id, entity);
      for (const r of relations) {
        if (!entityMap.has(r.from_id)) entityMap.set(r.from_id, getEntityById(db, r.from_id)!);
        if (!entityMap.has(r.to_id)) entityMap.set(r.to_id, getEntityById(db, r.to_id)!);
      }
      const enriched = relations.map((r) => ({
        ...r,
        from_name: entityMap.get(r.from_id)?.name ?? "?",
        to_name: entityMap.get(r.to_id)?.name ?? "?",
      }));
      db.close();
      res.end(JSON.stringify({ entity, relations: enriched }, null, 2));
      return;
    }

    // GET /api/neighbors/:id?depth=2
    const neighborMatch = pathname.match(/^\/api\/neighbors\/(\d+)$/);
    if (neighborMatch) {
      const id = Number(neighborMatch[1]);
      const depth = Number(url.searchParams.get("depth") ?? 2);
      const neighbors = getNeighbors(db, id, depth);
      db.close();
      res.end(JSON.stringify(neighbors, null, 2));
      return;
    }

    // GET /api/shortest-path/:from/:to
    const pathMatch = pathname.match(/^\/api\/shortest-path\/(\d+)\/(\d+)$/);
    if (pathMatch) {
      const fromId = Number(pathMatch[1]);
      const toId = Number(pathMatch[2]);
      const path = findShortestPath(db, fromId, toId);
      db.close();
      res.end(JSON.stringify(path, null, 2));
      return;
    }

    // GET /api/search?q=...
    if (pathname === "/api/search") {
      const q = url.searchParams.get("q") ?? "";
      const results = searchEntities(db, q, 50);
      db.close();
      res.end(JSON.stringify(results, null, 2));
      return;
    }

    // GET /api/types
    if (pathname === "/api/types") {
      const entityTypes = listEntityTypes(db);
      const relationTypes = listRelationTypes(db);
      db.close();
      res.end(JSON.stringify({ entityTypes, relationTypes }, null, 2));
      return;
    }

    // POST /api/rebuild
    if (pathname === "/api/rebuild" && req.method === "POST") {
      db.close();
      const result = rebuildGraph();
      res.end(JSON.stringify({ ok: true, ...result }, null, 2));
      return;
    }

    db.close();
    res.writeHead(404);
    res.end(JSON.stringify({ error: "Unknown API endpoint" }));
  } catch (err: any) {
    res.writeHead(500);
    res.end(JSON.stringify({ error: err.message ?? String(err) }));
  }
}

import type { Entity } from "./graph-schema.ts";

server.listen(PORT, () => {
  const existing = existsSync(GRAPH_PATH);
  console.log(`\n🧠 Graph Viewer running at http://localhost:${PORT}\n`);
  console.log(`   项目根: ${PROJECT_ROOT}`);
  console.log(`   图谱:   ${GRAPH_PATH} ${existing ? "✓" : "(不存在，启动后自动初始化)"}`);
  console.log(`   审计:   ${AUDIT_DIR}`);
  console.log(`\n   浏览器打开 http://localhost:${PORT} 即可\n`);
  console.log(`   提示：用 AUDIT_PROJECT_ROOT 或 --project <path> 覆盖项目根。\n`);
});
