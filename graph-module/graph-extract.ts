/**
 * graph-extract.ts — 从 Markdown 审计 turn 提取候选实体/关系
 *
 * 提取策略（v1 启发式）：
 * - 实体：
 *   1. 已知类型关键词（如 "agent-memory", "pi", "tsx"）→ 直接映射
 *   2. 引号包裹的名词（"X" / "X"）→ 候选
 *   3. 带文件扩展名（.ts / .md / .json）→ file
 *   4. 反引号包裹的代码标识符 → tool / cmd
 *   5. 全大写 2-4 字符缩写 → concept
 *   6. 中文 2-6 字带"系统/项目/模块"后缀 → project/module
 * - 关系：
 *   - 共现（同一 turn 出现的实体对）→ co_occurs
 *   - 启发式动词（"uses"/"uses"/"has"/"is"）→ uses/has/part_of
 *
 * v2 计划：LLM 提取（用 gpt-4o-mini / 本地小模型）
 */

import type Database from "better-sqlite3";
import { upsertEntity, writeRelation } from "./graph-writer.ts";
import type { Entity, Relation } from "./graph-schema.ts";

/** 提取结果：实体列表 + 关系列表 */
export interface ExtractionResult {
  entities: { name: string; type: string; id: number }[];
  relations: { fromId: number; toId: number; type: string; id: number }[];
  /** 该 turn 提取时间戳 */
  extractedAt: string;
}

/** 已知噪音黑名单（不作为实体提取） */
const NOISE_WORDS = new Set([
  "the", "this", "that", "what", "when", "where", "which", "who",
  "如何", "怎么", "为什么", "什么", "这个", "那个", "一些", "应该",
  "需要", "可以", "不要", "或者", "如果", "因为", "所以", "但是",
  "已经", "然后", "现在", "今天", "明天", "昨天", "之前", "之后",
  "hmm", "ok", "yes", "no", "yeah", "nah", "嗯", "哦", "好",
]);

/** 已知实体类型映射（关键词 → 类型） */
const KNOWN_ENTITY_TYPES: Record<string, string> = {
  // 项目
  "agent-memory": "project",
  "agent_memory": "project",
  "pi-coding-agent": "project",
  "pi": "project",
  "{rick.yang}": "project",
  "audit-module": "module",
  "graph-module": "module",
  "memory-module": "module",
  // 工具
  "tsx": "tool",
  "npx": "tool",
  "sqlite": "tool",
  "better-sqlite3": "tool",
  "transformers.js": "tool",
  "node": "tool",
  "npm": "tool",
  "git": "tool",
  "sed": "tool",
  "awk": "tool",
  "python": "tool",
  "python3": "tool",
  // 概念
  "audit": "concept",
  "memory": "concept",
  "graph": "concept",
  "session": "concept",
  "extension": "concept",
  "skill": "concept",
  "hook": "concept",
  "trust": "concept",
  "agent": "concept",
  "embedding": "concept",
  "vector": "concept",
};

/** 启发式关系词（前后两个词的共现生成关系）
 *  X 可以是 [\w.-]+ 或中文 2-6 字，Y 同
 *  运行时判定：X 必须是已知实体/候选实体，Y 必须是已知实体
 */
const RELATION_PATTERNS: Array<{ pattern: RegExp; type: string }> = [
  // 英文 patterns（支持 [\w.-]+ 包含 . - 字符）
  { pattern: /\b([\w.-]+)\s+uses?\s+([\w.-]+)\b/gi, type: "uses" },
  { pattern: /\b([\w.-]+)\s+has\s+([\w.-]+)\b/gi, type: "has" },
  { pattern: /\b([\w.-]+)\s+owns?\s+([\w.-]+)\b/gi, type: "owns" },
  { pattern: /\b([\w.-]+)\s+depends?\s+on\s+([\w.-]+)\b/gi, type: "depends_on" },
  { pattern: /\b([\w.-]+)\s+implements?\s+([\w.-]+)\b/gi, type: "implements" },
  { pattern: /\b([\w.-]+)\s+references?\s+([\w.-]+)\b/gi, type: "references" },
  { pattern: /\b([\w.-]+)\s+creates?\s+([\w.-]+)\b/gi, type: "creates" },
  { pattern: /\b([\w.-]+)\s+modifies?\s+([\w.-]+)\b/gi, type: "modifies" },
  { pattern: /\b([\w.-]+)\s+is\s+part\s+of\s+([\w.-]+)\b/gi, type: "part_of" },
  { pattern: /\b([\w.-]+)\s+part\s+of\s+([\w.-]+)\b/gi, type: "part_of" },
  // 中文模式：X 使用/包含 Y（中间允许插入中文 token + 标点）
  { pattern: /([\u4e00-\u9fff]{2,6})[\s,，、]*使用[\s,，、]*([\w.-]+|[\u4e00-\u9fff]{2,6})/g, type: "uses" },
  { pattern: /([\w.-]+)[\s,，、]*使用[\s,，、]*([\w.-]+|[\u4e00-\u9fff]{2,6})/g, type: "uses" },
  { pattern: /([\w.-]+)[\s,，、]*使用了[\s,，、]*([\w.-]+|[\u4e00-\u9fff]{2,6})/g, type: "uses" },
  { pattern: /([\u4e00-\u9fff]{2,6})[\s,，、]*包含[\s,，、]*([\w.-]+|[\u4e00-\u9fff]{2,6})/g, type: "has" },
  { pattern: /([\w.-]+)[\s,，、]*包含[\s,，、]*([\w.-]+|[\u4e00-\u9fff]{2,6})/g, type: "has" },
  { pattern: /([\u4e00-\u9fff]{2,6})[\s,，、]*包含[\s,，、]*([\w.-]+|[\u4e00-\u9fff]{2,6})/g, type: "has" },
  { pattern: /([\w.-]+)[\s,，、]*是[\s,，、]*([\w.-]+)[\s,，、]*的一部分/g, type: "part_of" },
];

/**
 * 从文本中提取一个实体（综合多种启发式）
 */
function extractEntitiesFromText(text: string): Map<string, string> {
  const entities = new Map<string, string>(); // name → type

  if (!text) return entities;

  // 1. 已知类型关键词（最高优先级）
  // 在中文标点处分词，并对中文 2-gram 滑动生成更多候选
  const sep = /[，。、！？：；（）【】《》「」""'']/g;
  const normalized = text.replace(sep, " ");
  const tokens: string[] = [];
  // 1a. 提取 alphanumeric token
  for (const tok of normalized.match(/[A-Za-z0-9_.-]+/g) ?? []) {
    tokens.push(tok);
  }
  // 1b. 中文 2-gram 滑动（避免长中文被合并）
  const cnMatches = normalized.match(/[\u4e00-\u9fff]/g) ?? [];
  for (let i = 0; i < cnMatches.length - 1; i++) {
    tokens.push(cnMatches[i] + cnMatches[i + 1]);
  }
  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (NOISE_WORDS.has(lower)) continue;
    if (KNOWN_ENTITY_TYPES[lower]) {
      entities.set(tok, KNOWN_ENTITY_TYPES[lower]);
    }
  }

  // 2. 引号包裹："X" / "X" / 'X'
  const quotedMatches = text.matchAll(/["'`]([^"'`]{2,40})["'`]/g);
  for (const m of quotedMatches) {
    const name = m[1].trim();
    if (NOISE_WORDS.has(name.toLowerCase())) continue;
    if (entities.has(name)) continue;
    // 推断类型
    let type = "concept";
    if (name.endsWith(".ts") || name.endsWith(".md") || name.endsWith(".json")) type = "file";
    else if (name.startsWith("/") || name.startsWith("./")) type = "file";
    else if (name.includes(":")) type = "cmd";
    entities.set(name, type);
  }

  // 3. 反引号包裹的代码标识符（如果上面没匹配）
  const codeMatches = text.matchAll(/`([^`]{2,40})`/g);
  for (const m of codeMatches) {
    const name = m[1].trim();
    if (entities.has(name)) continue;
    if (NOISE_WORDS.has(name.toLowerCase())) continue;
    let type = "concept";
    if (name.endsWith(".ts") || name.endsWith(".md")) type = "file";
    else if (name.includes("=") || name.includes("(")) type = "cmd";
    entities.set(name, type);
  }

  // 4. 全大写 2-4 字符缩写（FTS, API, JSON, etc）
  const acronymMatches = text.matchAll(/\b[A-Z]{2,4}\b/g);
  for (const m of acronymMatches) {
    const name = m[0];
    if (entities.has(name)) continue;
    entities.set(name, "concept");
  }

  // 5. 中文实体词（含"项目/系统/模块"后缀）
  const cnEntityMatches = text.matchAll(/[\u4e00-\u9fff]{2,6}(项目|系统|模块|数据库|服务|引擎|框架|工具)/g);
  for (const m of cnEntityMatches) {
    const name = m[0];
    if (entities.has(name)) continue;
    if (name.includes("项目")) entities.set(name, "project");
    else if (name.includes("模块")) entities.set(name, "module");
    else entities.set(name, "concept");
  }

  // 6. 全部 alphanumeric token（兜底，用于实体提取及关系提取的依赖）
  // 接受长度 >= 3 的 alphanumeric token，或任意长度的中文 token
  for (const tok of tokens) {
    if (entities.has(tok)) continue;
    const isAlphanumeric = /^[A-Za-z0-9_.-]+$/.test(tok);
    const isChinese = /[\u4e00-\u9fff]/.test(tok);
    if (isAlphanumeric && tok.length < 3) continue;
    if (NOISE_WORDS.has(tok.toLowerCase())) continue;
    // 推断类型
    let type = "concept";
    if (tok.endsWith(".ts") || tok.endsWith(".md") || tok.endsWith(".json")) type = "file";
    else if (tok.endsWith(".db")) type = "file";
    else if (tok.startsWith("/")) type = "file";
    else if (/^[a-z]+(-[a-z]+)+$/.test(tok)) type = "tool"; // kebab-case 多词 → tool
    else if (isAlphanumeric && tok.toLowerCase() === tok && /[a-z]/.test(tok)) type = "tool"; // 全小写 → tool
    entities.set(tok, type);
    void isChinese;
  }

  return entities;
}

/**
 * 从文本中提取关系（基于关系词模式 + 共现）
 */
function extractRelationsFromText(
  text: string,
  entities: Map<string, string>,
  db: Database.Database,
  sourceSession: string,
  sourceTurnId: number | null
): Array<{ fromId: number; toId: number; type: string; id: number }> {
  const results: Array<{ fromId: number; toId: number; type: string; id: number }> = [];

  // 1. 启发式关系词模式
  for (const { pattern, type } of RELATION_PATTERNS) {
    const matches = text.matchAll(pattern);
    for (const m of matches) {
      // 只处理 2 个 capture group 的模式（代词模式暂时跳过）
      if (m.length < 3 || m[1] === undefined || m[2] === undefined) continue;
      const fromName = m[1];
      const toName = m[2];
      // 跳过代词/噪声
      if (NOISE_WORDS.has(fromName.toLowerCase()) || NOISE_WORDS.has(toName.toLowerCase())) continue;
      if (/^[他她它这那]$/.test(fromName) || /^[他她它这那]$/.test(toName)) continue;
      // X和Y都必须是已知实体
      if (!entities.has(fromName) || !entities.has(toName)) continue;

      const fromId = upsertEntity(db, fromName, entities.get(fromName)!, sourceSession);
      const toId = upsertEntity(db, toName, entities.get(toName)!, sourceSession);
      const id = writeRelation(db, fromId, toId, type, sourceSession, { sourceTurnId: sourceTurnId ?? undefined });
      results.push({ fromId, toId, type, id });
    }
  }

  // 2. 共现关系（在同一 turn 内出现的实体对 → co_occurs，仅当 pair 数量 < 50 时）
  const entityNames = Array.from(entities.keys()).slice(0, 20); // 限制避免组合爆炸
  for (let i = 0; i < entityNames.length; i++) {
    for (let j = i + 1; j < entityNames.length; j++) {
      const a = entityNames[i];
      const b = entityNames[j];
      const aId = upsertEntity(db, a, entities.get(a)!, sourceSession);
      const bId = upsertEntity(db, b, entities.get(b)!, sourceSession);
      const id = writeRelation(db, aId, bId, "co_occurs", sourceSession, { sourceTurnId: sourceTurnId ?? undefined });
      results.push({ fromId: aId, toId: bId, type: "co_occurs", id });
    }
  }

  return results;
}

/**
 * 从一个 turn 提取实体和关系，写入数据库
 *
 * @param db 已初始化的 SQLite 数据库
 * @param turnContent turn 的完整文本内容（user + assistant）
 * @param sourceSession 当前 session id
 * @param sourceTurnId 当前 turn id（用于溯源）
 */
export function extractFromTurn(
  db: Database.Database,
  turnContent: string,
  sourceSession: string,
  sourceTurnId: number | null = null
): ExtractionResult {
  const extractedAt = new Date().toISOString();

  // 1. 提取候选实体
  const candidateEntities = extractEntitiesFromText(turnContent);

  // 2. 写入实体，返回 id
  const entities: ExtractionResult["entities"] = [];
  for (const [name, type] of candidateEntities) {
    const id = upsertEntity(db, name, type, sourceSession);
    entities.push({ name, type, id });
  }

  // 3. 提取并写入关系
  const relations = extractRelationsFromText(turnContent, candidateEntities, db, sourceSession, sourceTurnId);

  return { entities, relations, extractedAt };
}

/**
 * 从 Markdown 审计文件批量提取
 */
export function extractFromMarkdownAudit(
  db: Database.Database,
  markdown: string,
  sourceSession: string
): ExtractionResult {
  // 简单解析：每个 Turn 块取 User + Agent 文本
  // Turn 格式示例：## Turn 1 — 2026-07-29T14:29:21.389Z\n\n**User:**\n...\n\n**Agent:**\n...
  const turnRegex = /## Turn (\d+)[^\n]*\n\n\*\*User:\*\*\n([\s\S]*?)\n\n\*\*Agent:\*\*\n([\s\S]*?)(?=\n\n---|\n*$)/g;
  const allEntities: ExtractionResult["entities"] = [];
  const allRelations: ExtractionResult["relations"] = [];
  let turnId: number | null = null;
  let match: RegExpExecArray | null;

  while ((match = turnRegex.exec(markdown)) !== null) {
    turnId = Number(match[1]);
    const text = match[2] + "\n" + match[3];
    const result = extractFromTurn(db, text, sourceSession, turnId);
    allEntities.push(...result.entities);
    allRelations.push(...result.relations);
  }

  return {
    entities: allEntities,
    relations: allRelations,
    extractedAt: new Date().toISOString(),
  };
}
