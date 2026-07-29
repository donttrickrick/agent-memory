/**
 * audit-viewer.ts — 实时审计日志查看器
 *
 * 启动：
 *   npx tsx /home/rick/ai/agent-memory/audit-module/audit-viewer.ts [port]
 *
 * 默认端口：7777
 *
 * 功能：
 *   - 文件列表（每会话一个 markdown）
 *   - Turn 列表（按 session 展开）
 *   - 全文搜索（FTS5）
 *   - 重建索引
 *   - 实时轮询（每 3 秒）
 */

import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  initIndex,
  indexAll,
  rebuildIndex,
  searchFulltext,
  findBySession,
  FileIndexEntry,
} from "./audit-index.ts";

const PORT = parseInt(process.argv[2] ?? "7777", 10);
// 默认从当前工作目录推断项目根，这样可以在任何项目下运行 viewer
// 覆盖优先级：环境变量 AUDIT_PROJECT_ROOT > 启动参数 --project <path> > cwd
const argProjectRoot = process.argv.find((a, i) => process.argv[i - 1] === "--project");
const PROJECT_ROOT = process.env.AUDIT_PROJECT_ROOT
  ?? argProjectRoot
  ?? process.cwd();
const AUDIT_DIR = join(PROJECT_ROOT, "tools", "agent-memory", "audit");
const INDEX_PATH = join(PROJECT_ROOT, "tools", "agent-memory", "audit-index", "audit_index.db");

let db = initIndex(INDEX_PATH);


const HTML_PATH = join(import.meta.dirname ?? __dirname, "audit-viewer.html");
const HTML = readFileSync(HTML_PATH, "utf-8");

interface TurnResult {
  sessionId: string;
  date: string;
  project: string;
  turnIndex: number;
  timestamp: string;
  userContent: string;
  assistantContent: string;
}
function getStats() {
  const fileCount = (db.prepare("SELECT COUNT(*) as c FROM audit_meta").get() as any).c;
  const turnCount = (db.prepare("SELECT COUNT(*) as c FROM audit_fts").get() as any).c;
  const projects = db.prepare("SELECT DISTINCT project FROM audit_meta WHERE project != ''").all() as any[];
  const lastActive = (db.prepare("SELECT date FROM audit_meta ORDER BY date DESC LIMIT 1").get() as any)?.date;
  return {
    fileCount,
    turnCount,
    projectCount: projects.length,
    lastActive,
  };
}

function getFiles(): FileIndexEntry[] {
  return db.prepare(`
    SELECT session_id as sessionId, date, project, cwd, file_path as filePath, turn_count as turnCount
    FROM audit_meta
    ORDER BY date DESC, session_id DESC
  `).all() as FileIndexEntry[];
}

function getTurns(sessionId: string): TurnResult[] {
  const meta = (db.prepare("SELECT file_path as filePath FROM audit_meta WHERE session_id = ?").get(sessionId) as any);
  if (!meta) return [];

  // 直接读 markdown 文件（真相层），不用 fts 的拼接内容
  const content = readFileSync(meta.filePath, "utf-8");
  const body = content.replace(/^---\n[\s\S]*?\n---\n/, "");
  const turnRegex = /## Turn (\d+) — ([^\n]+)\n\n\*\*User:\*\*\n([\s\S]*?)\n\n\*\*Agent:\*\*\n([\s\S]*?)(?=\n---|\n## Turn|$)/g;

  const turns: TurnResult[] = [];
  let match;
  while ((match = turnRegex.exec(body)) !== null) {
    turns.push({
      sessionId,
      date: "",
      project: "",
      turnIndex: parseInt(match[1], 10),
      timestamp: match[2].trim(),
      userContent: match[3].trim(),
      assistantContent: match[4].trim(),
    });
  }
  return turns;
}

function search(query: string): TurnResult[] {
  const hits = searchFulltext(db, query, { limit: 50 });
  return hits.map((h: any) => ({
    sessionId: h.sessionId,
    date: h.date,
    project: h.project,
    turnIndex: h.turnIndex,
    timestamp: h.filePath.split("/").pop()?.slice(0, 30) ?? "",
    userContent: "",
    assistantContent: h.snippet,
  }));
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);

  // CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (url.pathname === "/") {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(HTML);
    return;
  }

  if (url.pathname === "/api/stats") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(getStats()));
    return;
  }

  if (url.pathname === "/api/files") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(getFiles()));
    return;
  }

  if (url.pathname === "/api/turns") {
    const session = url.searchParams.get("session");
    if (!session) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: "missing session" }));
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(getTurns(session)));
    return;
  }

  if (url.pathname === "/api/search") {
    const q = url.searchParams.get("q") ?? "";
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(search(q)));
    return;
  }

  if (url.pathname === "/api/rebuild" && req.method === "POST") {
    const count = rebuildIndex(db, AUDIT_DIR);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ count }));
    return;
  }

  res.statusCode = 404;
  res.end("Not Found");
});

server.listen(PORT, () => {
  console.log(`\n🚀 Audit Log Viewer running at http://localhost:${PORT}\n`);
  console.log(`   项目根:   ${PROJECT_ROOT}`);
  console.log(`   审计目录: ${AUDIT_DIR}`);
  console.log(`   索引路径: ${INDEX_PATH}`);
  console.log(`\n   浏览器打开 http://localhost:${PORT} 即可\n`);
  console.log(`   小提示：默认从 cwd 推断项目根。可用 AUDIT_PROJECT_ROOT 或 --project <path> 覆盖。\n`);
});