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
const PROJECT_ROOT = process.env.AUDIT_PROJECT_ROOT
  ?? "/home/rick/{rick.yang}";
const AUDIT_DIR = join(PROJECT_ROOT, "tools", "agent-memory", "audit");
const INDEX_PATH = join(PROJECT_ROOT, "tools", "agent-memory", "audit-index", "audit_index.db");

let db = initIndex(INDEX_PATH);

const HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>Audit Log Viewer</title>
<style>
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    margin: 0;
    background: #1a1a1a;
    color: #e0e0e0;
    font-size: 14px;
  }
  header {
    background: #2a2a2a;
    padding: 16px 24px;
    border-bottom: 1px solid #3a3a3a;
    display: flex;
    align-items: center;
    gap: 16px;
  }
  h1 { margin: 0; font-size: 18px; }
  .auto-refresh { color: #888; font-size: 12px; margin-left: auto; }
  .container { display: grid; grid-template-columns: 320px 1fr; height: calc(100vh - 57px); }
  .sidebar {
    background: #222;
    border-right: 1px solid #3a3a3a;
    overflow-y: auto;
    padding: 12px;
  }
  .main {
    padding: 24px;
    overflow-y: auto;
  }
  .search-box {
    width: 100%;
    padding: 8px 12px;
    background: #1a1a1a;
    border: 1px solid #3a3a3a;
    color: #e0e0e0;
    border-radius: 4px;
    margin-bottom: 12px;
    font-size: 13px;
  }
  .search-box:focus { outline: none; border-color: #5a9fd4; }
  .file-item {
    padding: 8px 10px;
    margin-bottom: 4px;
    background: #2a2a2a;
    border-radius: 4px;
    cursor: pointer;
    border: 1px solid transparent;
  }
  .file-item:hover { background: #333; }
  .file-item.active { background: #3a4a5a; border-color: #5a9fd4; }
  .file-item .date { color: #888; font-size: 11px; }
  .file-item .sid { font-family: monospace; font-size: 11px; color: #aaa; }
  .file-item .turns { color: #6cf; font-size: 11px; }
  .stats {
    background: #2a2a2a;
    padding: 12px;
    border-radius: 4px;
    margin-bottom: 12px;
    font-size: 12px;
  }
  .stats div { margin: 4px 0; }
  .stats .label { color: #888; }
  .stats .value { color: #6cf; font-weight: bold; }
  button {
    background: #3a4a5a;
    color: #e0e0e0;
    border: none;
    padding: 6px 12px;
    border-radius: 4px;
    cursor: pointer;
    font-size: 12px;
  }
  button:hover { background: #4a5a6a; }
  .turn {
    background: #2a2a2a;
    padding: 16px;
    margin-bottom: 12px;
    border-radius: 4px;
    border-left: 3px solid #5a9fd4;
  }
  .turn-header {
    color: #888;
    font-size: 12px;
    margin-bottom: 8px;
  }
  .turn-content {
    white-space: pre-wrap;
    font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    font-size: 13px;
    line-height: 1.5;
  }
  .turn-content .role {
    color: #6cf;
    font-weight: bold;
    display: block;
    margin-top: 8px;
  }
  .turn-content .role.user { color: #fc6; }
  .turn-content .role.agent { color: #6cf; }
  .highlight {
    background: #ffeb3b;
    color: #000;
    padding: 1px 3px;
    border-radius: 2px;
  }
  .empty {
    color: #666;
    text-align: center;
    padding: 40px;
    font-style: italic;
  }
</style>
</head>
<body>
<header>
  <h1>📋 Audit Log Viewer</h1>
  <button onclick="rebuildIndex()">🔄 重建索引</button>
  <button onclick="loadAll()">↻ 刷新</button>
  <span class="auto-refresh" id="refresh-status">实时刷新中...</span>
</header>

<div class="container">
  <div class="sidebar">
    <div class="stats" id="stats">加载中...</div>
    <input type="text" class="search-box" placeholder="🔍 搜索内容..." id="search-input" oninput="handleSearch(this.value)">
    <div id="file-list">加载中...</div>
  </div>

  <div class="main" id="main-content">
    <div class="empty">选择左侧的会话文件查看 turn 列表，或使用搜索</div>
  </div>
</div>

<script>
  let currentSession = null;
  let currentQuery = "";

  async function api(path, opts) {
    const r = await fetch(path, opts);
    return r.json();
  }

  async function loadStats() {
    const s = await api('/api/stats');
    document.getElementById('stats').innerHTML = \`
      <div><span class="label">文件数：</span><span class="value">\${s.fileCount}</span></div>
      <div><span class="label">Turn 总数：</span><span class="value">\${s.turnCount}</span></div>
      <div><span class="label">项目数：</span><span class="value">\${s.projectCount}</span></div>
      <div><span class="label">最近活跃：</span><span class="value">\${s.lastActive ?? '-'}</span></div>
    \`;
  }

  async function loadFileList() {
    const files = await api('/api/files');
    const container = document.getElementById('file-list');
    if (files.length === 0) {
      container.innerHTML = '<div class="empty">暂无审计文件</div>';
      return;
    }
    container.innerHTML = files.map(f => \`
      <div class="file-item \${currentSession === f.sessionId ? 'active' : ''}"
           onclick="selectSession('\${f.sessionId}')">
        <div class="date">📅 \${f.date} \${f.project ? '· ' + f.project : ''}</div>
        <div class="sid">\${f.sessionId.slice(0, 8)}...</div>
        <div class="turns">\${f.turnCount} turns</div>
      </div>
    \`).join('');
  }

  async function selectSession(sid) {
    currentSession = sid;
    currentQuery = "";
    document.getElementById('search-input').value = "";
    await loadFileList();
    const turns = await api(\`/api/turns?session=\${sid}\`);
    renderTurns(turns, null);
  }

  async function handleSearch(q) {
    currentQuery = q.trim();
    if (!currentQuery) {
      if (currentSession) await selectSession(currentSession);
      else document.getElementById('main-content').innerHTML = '<div class="empty">选择左侧的会话文件查看 turn 列表，或使用搜索</div>';
      return;
    }
    const results = await api(\`/api/search?q=\${encodeURIComponent(currentQuery)}\`);
    renderTurns(results, currentQuery);
  }

  function renderTurns(turns, highlight) {
    const main = document.getElementById('main-content');
    if (turns.length === 0) {
      main.innerHTML = '<div class="empty">未找到结果</div>';
      return;
    }
    main.innerHTML = turns.map(t => {
      let content = (t.userContent ?? '') + '\\n\\n' + (t.assistantContent ?? '');
      if (highlight) {
        // 简单的关键词高亮（< 50 字符走 LIKE 分支不需要高亮，>3 字符的用 <mark>）
        const re = new RegExp('(' + highlight.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + ')', 'gi');
        content = content.replace(re, '<span class="highlight">$1</span>');
      }
      return \`
        <div class="turn">
          <div class="turn-header">
            Turn \${t.turnIndex} · \${t.timestamp} · session \${(t.sessionId ?? '').slice(0, 8)}
          </div>
          <div class="turn-content">
            <span class="role user">👤 User</span>\${escapeHtml(t.userContent ?? '')}
            <span class="role agent">🤖 Agent</span>\${escapeHtml(t.assistantContent ?? '')}
          </div>
        </div>
      \`;
    }).join('');
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  async function rebuildIndex() {
    const r = await api('/api/rebuild', { method: 'POST' });
    alert(\`重建完成，处理 \${r.count} 个文件\`);
    await loadAll();
  }

  async function loadAll() {
    await Promise.all([loadStats(), loadFileList()]);
  }

  // 实时轮询：每 3 秒刷新 stats 和 file list（不刷新 main 内容，避免打断阅读）
  setInterval(async () => {
    await loadStats();
    if (!currentSession) await loadFileList();
    const status = document.getElementById('refresh-status');
    status.textContent = '实时刷新中 · ' + new Date().toLocaleTimeString();
  }, 3000);

  loadAll();
</script>
</body>
</html>`;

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
  console.log(`   审计目录: ${AUDIT_DIR}`);
  console.log(`   索引路径: ${INDEX_PATH}`);
  console.log(`\n   浏览器打开 http://localhost:${PORT} 即可\n`);
});