/**
 * audit-writer.ts — Markdown 审计日志真相层写入器
 *
 * 职责：
 * - 写入全量对话原文（不截断）
 * - YAML frontmatter + 稳定轮次标记
 * - 文件按日期+session_id 命名，保证唯一性
 */

import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface TurnData {
  turnIndex: number;
  userContent: string;
  assistantContent: string;
  timestamp: string;
}

export interface SessionMetadata {
  sessionId: string;
  date: string;        // YYYY-MM-DD
  project?: string;
  cwd?: string;
}

export interface AuditWriterOptions {
  auditDir: string;
}

/**
 * 生成审计文件名：YYYY-MM-DD_session-id.md
 */
export function getAuditFilePath(auditDir: string, sessionId: string, date?: string): string {
  const d = date ?? new Date().toISOString().split("T")[0];
  return join(auditDir, `${d}_${sessionId}.md`);
}

/**
 * 读取现有的 frontmatter（如果文件存在）
 */
function readExistingFrontmatter(filePath: string): Record<string, string> | null {
  if (!existsSync(filePath)) return null;
  const content = readFileSync(filePath, "utf-8");
  const match = content.match(/^---\n([\s\S]*?)\n---\n/);
  if (!match) return null;
  const yaml = match[1];
  const result: Record<string, string> = {};
  for (const line of yaml.split("\n")) {
    const m = line.match(/^(\w+):\s*(.*)$/);
    if (m) result[m[1]] = m[2];
  }
  return result;
}

/**
 * 写入 YAML frontmatter
 */
function buildFrontmatter(meta: SessionMetadata, existing?: Record<string, string> | null): string {
  const lines = ["---"];
  // 优先使用已有值（保留）
  const sessionId = existing?.session_id ?? meta.sessionId;
  const date = existing?.date ?? meta.date;
  const project = meta.project ?? existing?.project ?? "";
  const cwd = meta.cwd ?? existing?.cwd ?? "";
  lines.push(`session_id: ${sessionId}`);
  lines.push(`date: ${date}`);
  if (project) lines.push(`project: ${project}`);
  if (cwd) lines.push(`cwd: ${cwd}`);
  lines.push("---");
  return lines.join("\n") + "\n\n";
}

/**
 * 写入一轮对话（追加）
 */
export function appendTurn(
  auditDir: string,
  meta: SessionMetadata,
  turn: TurnData,
): string {
  // 确保目录存在
  if (!existsSync(auditDir)) {
    mkdirSync(auditDir, { recursive: true });
  }

  const filePath = getAuditFilePath(auditDir, meta.sessionId, meta.date);
  const isNew = !existsSync(filePath);

  if (isNew) {
    // 新文件：写 frontmatter + 第一轮
    const frontmatter = buildFrontmatter(meta);
    const turnBlock = formatTurn(turn, true);
    writeFileSync(filePath, frontmatter + turnBlock, "utf-8");
  } else {
    // 已存在：先更新 frontmatter（保留旧值），再追加轮次
    const existing = readExistingFrontmatter(filePath);
    // 重新写整个文件以更新 frontmatter（如果需要），但保持简单：只在第一次写 frontmatter
    // 这里只追加 turn，不动 frontmatter
    const turnBlock = formatTurn(turn, false);
    appendFileSync(filePath, turnBlock, "utf-8");
  }

  return filePath;
}

/**
 * 格式化一轮对话
 */
function formatTurn(turn: TurnData, opts: { isFirst: boolean }): string {
  const separator = opts.isFirst ? "" : "\n---\n\n";
  return `${separator}## Turn ${turn.turnIndex} — ${turn.timestamp}\n\n**User:**\n${turn.userContent}\n\n**Agent:**\n${turn.assistantContent}\n`;
}

/**
 * 写入/更新会话元数据（独立方法，用于回填 frontmatter）
 */
export function writeMetadata(
  auditDir: string,
  meta: SessionMetadata,
): string {
  if (!existsSync(auditDir)) {
    mkdirSync(auditDir, { recursive: true });
  }
  const filePath = getAuditFilePath(auditDir, meta.sessionId, meta.date);
  const isNew = !existsSync(filePath);

  if (isNew) {
    const frontmatter = buildFrontmatter(meta);
    writeFileSync(filePath, frontmatter, "utf-8");
    return filePath;
  }

  // 已存在：重新写 frontmatter（保留旧的 session_id / date，只补 project / cwd）
  const content = readFileSync(filePath, "utf-8");
  const existing = readExistingFrontmatter(filePath);
  const newFrontmatter = buildFrontmatter(meta, existing);
  const body = content.replace(/^---\n[\s\S]*?\n---\n/, "");
  writeFileSync(filePath, newFrontmatter + body, "utf-8");

  return filePath;
}