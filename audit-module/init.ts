/**
 * init.ts — 一键初始化 agent-memory 在当前项目
 *
 * 用法：
 *   在项目目录下执行：npx tsx /home/rick/ai/agent-memory/audit-module/init.ts
 *
 * 做的事：
 *   1. 检测当前 cwd 是否在 {rick.yang} 工作空间下
 *   2. 创建 tools/agent-memory/{audit,audit-index,graph,memory}/ 目录
 *   3. 初始化 SQLite 数据库（schema）
 *   4. 在 .pi/extensions/ 创建 audit-log.ts（项目级作用域）
 *   5. 在 .pi/settings.json 注册扩展
 *   6. 打印验证报告
 */

import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { initIndex } from "./audit-index.ts";

const SOURCE_DIR = "/home/rick/ai/agent-memory/audit-module";
const EXTENSION_SOURCE = join(SOURCE_DIR, "..");  // 扩展会从 SOURCE_DIR 上级目录引用

// 默认安装的全局 skill（让 agent 知道文件夹该长什么样）
const DEFAULT_SKILLS = [
  {
    name: "structured-docs",
    source: "/home/rick/ai/agent-memory/skills/structured-docs",
  },
];

// 默认追加到 system prompt 的提示
const APPEND_SYSTEM_PROMPT = [
  "# 项目级提示",
  "",
  "本项目已激活以下 skill，请在相关场景下主动使用：",
  "",
  "## structured-docs（始终遵守）",
  "",
  "触发场景：",
  "- 创建文件 / 组织目录 / 选择文件存放位置",
  "- 命名文件或文件夹",
  "- 移动、重命名现有文件",
  "",
  "核心约束：",
  "1. 文件只存有长期参考价值的内容，短期记忆交记忆系统",
  "2. 路径参考：{project}/worklogs/YYYYMMDD/、{project}/specs/000NNN_slug/、{project}/docs/architecture/、{project}/docs/product/、{project}/scripts/",
  "3. 花括号 {} 文件夹是分区，不放文件",
  "4. 拿不定的放 _tmp/",
  "5. 不得在规范外创建新的顶层文件夹",
  "",
  "详细规则见 .pi/skills/structured-docs/SKILL.md 与 references/doc-types.md",
].join("\n");

interface InitOptions {
  cwd?: string;
  force?: boolean;
}

function log(emoji: string, msg: string) {
  console.log(`${emoji} ${msg}`);
}

function err(msg: string): never {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

/**
 * 检测当前 cwd 是否在 {rick.yang} 工作空间下
 * 简单启发：cwd 路径包含 "{rick.yang}"
 */
function isInUserWorkspace(cwd: string): boolean {
  return cwd.includes("{rick.yang}");
}

/**
 * 创建扩展文件（项目级）
 */
function createExtension(projectRoot: string): string {
  const extDir = join(projectRoot, ".pi", "extensions");
  if (!existsSync(extDir)) mkdirSync(extDir, { recursive: true });

  // 创建源码软链：.pi/agent-memory/audit-module -> SOURCE_DIR
  // jiti 才能用相对路径解析跨目录 import
  const agentMemoryDir = join(projectRoot, ".pi", "agent-memory");
  if (!existsSync(agentMemoryDir)) mkdirSync(agentMemoryDir, { recursive: true });
  const moduleLink = join(agentMemoryDir, "audit-module");
  if (!existsSync(moduleLink)) {
    symlinkSync(SOURCE_DIR, moduleLink);
    log("✓", `源码软链: ${moduleLink} -> ${SOURCE_DIR}`);
  }

  const extPath = join(extDir, "audit-log.ts");

  const extContent = `/**
 * Pi 扩展：audit-log（项目级）
 *
 * 自动加载自当前项目，通过 SOURCE_DIR 引用 agent-memory 源码。
 *
 * 数据路径：
 *   真相层：./tools/agent-memory/audit/
 *   索引层：./tools/agent-memory/audit-index/audit_index.db
 *
 * 源码路径：
 *   ${SOURCE_DIR}
 *
 * 加载路径：
 *   jiti 加载扩展时使用相对路径 import，因此创建一个软链
 *   .pi/agent-memory/audit-module -> ${SOURCE_DIR}
 *   扩展里 import 用 ./../agent-memory/audit-module/...
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { appendTurn, type SessionMetadata, type TurnData } from "./../agent-memory/audit-module/audit-writer.ts";
import { initIndex, indexFile } from "./../agent-memory/audit-module/audit-index.ts";

const PROJECT_ROOT = join(__dirname, "..", "..");
const AUDIT_DIR = join(PROJECT_ROOT, "tools", "agent-memory", "audit");
const INDEX_PATH = join(PROJECT_ROOT, "tools", "agent-memory", "audit-index", "audit_index.db");

export default function (pi: ExtensionAPI) {
  let db = initIndex(INDEX_PATH);

  const sessionTurns = new Map<string, { lastUser?: string; turnIndex: number }>();

  function getMetadata(sessionId: string): SessionMetadata {
    const date = new Date().toISOString().split("T")[0];
    const cwd = pi.cwd ?? "";
    const project = inferProject(cwd);
    return { sessionId, date, project, cwd };
  }

  function inferProject(cwd: string): string {
    if (!cwd) return "";
    const parts = cwd.split("/").filter(Boolean);
    return parts[parts.length - 1] ?? "";
  }

  function extractContent(content: any): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\\n");
    }
    return String(content);
  }

  pi.on("message_end", async (event, ctx) => {
    const msg = event.message as any;
    const sessionId = ctx.sessionManager.getSessionId() ?? "unknown";
    const state = sessionTurns.get(sessionId) ?? { turnIndex: 0 };

    if (msg.role === "user") {
      state.lastUser = extractContent(msg.content);
      sessionTurns.set(sessionId, state);
      return;
    }

    if (msg.role === "assistant" && state.lastUser) {
      state.turnIndex += 1;
      const turn: TurnData = {
        turnIndex: state.turnIndex,
        userContent: state.lastUser,
        assistantContent: extractContent(msg.content),
        timestamp: new Date().toISOString(),
      };

      const meta = getMetadata(sessionId);
      const filePath = appendTurn(AUDIT_DIR, meta, turn);

      try {
        indexFile(db, filePath);
      } catch (err) {
        console.error("[audit-log] 索引失败:", err);
      }

      state.lastUser = undefined;
      sessionTurns.set(sessionId, state);
    }
  });

  pi.on("session_shutdown", () => {
    sessionTurns.clear();
    try { db.close(); } catch {}
  });

  pi.registerCommand("audit-rebuild", {
    description: "重建审计日志 SQLite 索引",
    handler: async (_args, _ctx) => {
      const { rebuildIndex } = await import("./../agent-memory/audit-module/audit-index.ts");
      const count = rebuildIndex(db, AUDIT_DIR);
      _ctx.ui.notify(\`✓ 重建完成，处理 \${count} 个文件\`, "info");
    },
  });

  pi.registerCommand("audit-search", {
    description: "搜索审计日志（usage: /audit-search <query>）",
    handler: async (args, _ctx) => {
      const { searchFulltext } = await import("./../agent-memory/audit-module/audit-index.ts");
      const query = args.trim();
      if (!query) {
        _ctx.ui.notify("用法: /audit-search <query>", "warn");
        return;
      }
      const results = searchFulltext(db, query, { limit: 10 });
      if (results.length === 0) {
        _ctx.ui.notify(\`未找到: \${query}\`, "warn");
        return;
      }
      const summary = results.map((r: any) =>
        \`[\${r.date}] Turn \${r.turnIndex}: \${r.snippet.slice(0, 80)}\`
      ).join("\\n");
      _ctx.ui.notify(\`找到 \${results.length} 条:\\n\${summary}\`, "info");
    },
  });
}
`;

  writeFileSync(extPath, extContent);
  return extPath;
}

/**
 * 在项目级安装 audit-viewer 启动脚本
 * 让用户可以在项目目录下直接跑 viewer（不需要手写复杂命令）
 */
function installViewerLauncher(projectRoot: string): string {
  const binDir = join(projectRoot, "tools", "agent-memory", "bin");
  if (!existsSync(binDir)) mkdirSync(binDir, { recursive: true });

  const launcherPath = join(binDir, "audit-viewer.sh");
  const launcherContent = `#!/usr/bin/env bash
# audit-viewer launcher - 在项目目录下直接运行
# 默认用 cwd 作为项目根，自动读 ./tools/agent-memory/audit-index/audit_index.db
set -e
PORT="\${1:-7777}"
exec npx tsx "/home/rick/ai/agent-memory/audit-module/audit-viewer.ts" "$PORT"
`;

  writeFileSync(launcherPath, launcherContent, { mode: 0o755 });
  return launcherPath;
}

/**
 * 安装项目级 skill（软链到 .pi/skills/）
 *
 * pi 在项目级扫描 .pi/skills/ 目录（不是顶层 skills/）
 * 只有 projectTrusted=true 时才会加载这些 skill
 */
function installSkills(projectRoot: string): string[] {
  // 关键路径：项目级 skills 在 .pi/skills/，不是 skills/
  const skillsDir = join(projectRoot, ".pi", "skills");
  if (!existsSync(skillsDir)) mkdirSync(skillsDir, { recursive: true });

  const installed: string[] = [];
  for (const skill of DEFAULT_SKILLS) {
    const target = join(skillsDir, skill.name);
    const source = skill.source;

    if (!existsSync(source)) {
      log("⚠", `skill 源码不存在: ${source}，跳过 ${skill.name}`);
      continue;
    }

    // 已存在：跳过
    if (existsSync(target)) {
      log("⊝", `${skill.name} 已存在，跳过`);
      continue;
    }

    // 创建软链
    symlinkSync(source, target);
    installed.push(target);
  }

  return installed;
}

/**
 * 更新 .pi/settings.json 注册扩展
 */
function updateSettings(projectRoot: string, extPath: string): void {
  const settingsPath = join(projectRoot, ".pi", "settings.json");
  let settings: any = {};

  if (existsSync(settingsPath)) {
    try {
      settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
    } catch {
      log("⚠", "settings.json 解析失败，重建");
      settings = {};
    }
  }

  if (!settings.extensions) settings.extensions = [];

  // 检查是否已注册
  if (!settings.extensions.includes(extPath)) {
    settings.extensions.push(extPath);
  }

  writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
}

/**
 * 主流程
 */
function main() {
  const cwd = process.cwd();
  console.log(`\n🚀 agent-memory init @ ${cwd}\n`);

  // 检测
  if (!isInUserWorkspace(cwd)) {
    err(`当前目录不在 {rick.yang} 工作空间下（路径需含 '{rick.yang}'）`);
  }

  const projectRoot = cwd;
  const agentMemoryDir = join(projectRoot, "tools", "agent-memory");

  // 检查是否已初始化
  if (existsSync(join(agentMemoryDir, ".initialized")) && !process.argv.includes("--force")) {
    err("已初始化过（用 --force 强制重新初始化）");
  }

  // 1. 创建目录结构
  log("📁", "创建目录结构...");
  for (const sub of ["audit", "audit-index", "graph", "memory"]) {
    const dir = join(agentMemoryDir, sub);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  // 2. 初始化 SQLite 数据库
  log("💾", "初始化 SQLite 数据库...");
  const indexPath = join(agentMemoryDir, "audit-index", "audit_index.db");
  const db = initIndex(indexPath);
  db.close();
  log("✓", `audit_index.db @ ${indexPath}`);

  // 3. 创建扩展文件
  log("🔌", "创建项目级扩展...");
  const extPath = createExtension(projectRoot);
  log("✓", `${extPath}`);

  // 4. 更新 settings.json
  log("⚙️ ", "注册扩展到 settings.json...");
  updateSettings(projectRoot, extPath);
  log("✓", `.pi/settings.json`);

  // 5. 安装全局 skill
  log("📚", "安装全局 skill...");
  const skills = installSkills(projectRoot);
  for (const s of skills) log("✓", s);

  // 5.5 写入 APPEND_SYSTEM.md（让 agent 知道有 skill 可用）
  const appendPath = join(projectRoot, ".pi", "APPEND_SYSTEM.md");
  if (!existsSync(appendPath)) {
    writeFileSync(appendPath, APPEND_SYSTEM_PROMPT, "utf-8");
    log("✓", `${appendPath}（提示 agent 使用 skill）`);
  } else {
    log("⊝", `APPEND_SYSTEM.md 已存在，跳过`);
  }

  // 5.6 安装 viewer 启动脚本到项目级
  log("🚀", "安装 audit-viewer 启动脚本...");
  const launcher = installViewerLauncher(projectRoot);
  log("✓", `${launcher}`);
  log("", `  在项目目录下运行: ${launcher} [port]`)

  // 6. 写初始化标记
  writeFileSync(
    join(agentMemoryDir, ".initialized"),
    JSON.stringify({
      initializedAt: new Date().toISOString(),
      version: "0.1.0",
      sourceDir: SOURCE_DIR,
    }, null, 2)
  );

  // 7. 验证
  console.log("\n📋 验证：\n");
  const checks = [
    ["audit 目录", existsSync(join(agentMemoryDir, "audit"))],
    ["audit-index 目录", existsSync(join(agentMemoryDir, "audit-index"))],
    ["graph 目录", existsSync(join(agentMemoryDir, "graph"))],
    ["memory 目录", existsSync(join(agentMemoryDir, "memory"))],
    ["SQLite 索引", existsSync(indexPath)],
    ["扩展文件", existsSync(extPath)],
    ["settings.json", existsSync(join(projectRoot, ".pi", "settings.json"))],
    ["structured-docs skill", existsSync(join(projectRoot, ".pi", "skills", "structured-docs"))],
    ["APPEND_SYSTEM.md", existsSync(join(projectRoot, ".pi", "APPEND_SYSTEM.md"))],
    ["audit-viewer 启动脚本", existsSync(join(projectRoot, "tools", "agent-memory", "bin", "audit-viewer.sh"))],
  ];

  for (const [name, ok] of checks) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
  }

  console.log("\n✅ 初始化完成！\n");
  console.log("下一步：");
  console.log(`  1. 在 ${projectRoot} 启动 pi：pi -a`);
  console.log(`  2. 执行 /reload 加载扩展`);
  console.log(`  3. 发送消息，审计日志会自动写入`);
  console.log(`  4. 实时查看审计：tools/agent-memory/bin/audit-viewer.sh [端口]\n`);
}

main();