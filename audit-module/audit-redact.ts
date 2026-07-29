/**
 * audit-redact.ts — 审计日志脱敏/删除
 *
 * 职责：
 * - 删除某个 turn（或某段对话）
 * - 同步更新 SQLite 索引（删对应行）
 *
 * 用例：
 *   - 用户撤回某段对话（GDPR/忘记权）
 *   - 错误写入的内容清理
 */

import Database from "better-sqlite3";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export interface RedactTurnOptions {
  filePath: string;
  turnIndex: number;
  replacement?: string;  // 替换内容（默认 "[redacted]"）
}

/**
 * 删除某一轮对话
 */
export function redactTurn(db: Database.Database, options: RedactTurnOptions): boolean {
  if (!existsSync(options.filePath)) {
    return false;
  }

  const content = readFileSync(options.filePath, "utf-8");
  const replacement = options.replacement ?? "[redacted]";

  // 删除 frontmatter
  const fmMatch = content.match(/^---\n[\s\S]*?\n---\n/);
  const frontmatter = fmMatch ? fmMatch[0] : "";
  const body = fmMatch ? content.slice(fmMatch[0].length) : content;

  // 删除对应的 Turn 块
  const turnRegex = new RegExp(
    `(---?\\n+)?## Turn ${options.turnIndex} — [^\\n]+\\n\\n\\*\\*User:\\*\\*\\n[\\s\\S]*?\\n\\n\\*\\*Agent:\\*\\*\\n[\\s\\S]*?(?=\\n---?\\n|\\n## Turn|$)`,
    "g"
  );

  const newBody = body.replace(turnRegex, `\n[Turn ${options.turnIndex} redacted — ${new Date().toISOString()}]\n`);
  const newContent = frontmatter + newBody;
  writeFileSync(options.filePath, newContent, "utf-8");

  // 同步索引
  db.prepare("DELETE FROM audit_fts WHERE file_path = ? AND turn_index = ?")
    .run(options.filePath, options.turnIndex);
  db.prepare("UPDATE audit_meta SET turn_count = turn_count - 1, updated_at = datetime('now') WHERE file_path = ?")
    .run(options.filePath);

  return true;
}

/**
 * 删除整个 session 文件
 */
export function redactSession(db: Database.Database, filePath: string): boolean {
  if (!existsSync(filePath)) {
    return false;
  }

  // 删除文件
  const { unlinkSync } = require("node:fs");
  unlinkSync(filePath);

  // 删除索引
  db.prepare("DELETE FROM audit_fts WHERE file_path = ?").run(filePath);
  db.prepare("DELETE FROM audit_meta WHERE file_path = ?").run(filePath);

  return true;
}