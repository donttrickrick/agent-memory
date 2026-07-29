# Agent Memory

Pi Coding Agent 的外部记忆系统扩展。

## 目标

让 agent 拥有跨会话记忆、经验复用、结构化推理三种能力。本仓库当前落地 **审计日志** 这一层（4 层存储中的第 1 层）。

## 状态

| 阶段 | 内容 | 状态 |
|------|------|------|
| 1 | 审计日志（Markdown 真相层 + SQLite FTS5 索引） | ✅ 完成 |
| 2 | 项目级数据布局 + init 命令 | ✅ 完成 |
| 2.5 | 实时 HTML viewer + viewer 启动脚本 | ✅ 完成 |
| 3 | 知识图谱（SQLite entities + edges + CTE） | ⏳ 下一步 |
| 4 | 长期记忆（fact + episode + 嵌入模型） | ⏳ |
| 5 | projects.json 文件路由键值对 | ⏳ |
| 6 | 钩子集成（before_agent_start 注入 + turn_end 提取） | ⏳ |

## 架构

- [`docs/architecture/agent-memory-architecture.md`](docs/architecture/agent-memory-architecture.md) — 整体架构（设计目标、三存储、Hook、检索）
- [`docs/architecture/agent-memory-tech-stack.md`](docs/architecture/agent-memory-tech-stack.md) — 技术选型

## 目录结构

```
agent-memory/
├── audit-module/                # 审计模块源码（可复用）
│   ├── audit-writer.ts          # Markdown 真相层写入
│   ├── audit-index.ts           # SQLite FTS5 索引
│   ├── audit-redact.ts          # 脱敏/删除
│   ├── audit-rebuild.ts         # 重建索引 CLI
│   ├── audit-viewer.ts          # HTTP server
│   ├── audit-viewer.html        # 实时查看页面
│   ├── init.ts                  # 一键初始化项目
│   └── test-audit.ts            # 单元测试
├── docs/                        # 架构与文档
│   └── architecture/
├── skills/                      # skill 源码
│   └── structured-docs/
├── package.json
└── README.md
```

## 使用

### 初始化项目

在项目目录下执行：

```bash
npx tsx /home/rick/ai/agent-memory/audit-module/init.ts
```

init 会创建：
- `tools/agent-memory/audit/` 真相层
- `tools/agent-memory/audit-index/` 派生 SQLite
- `tools/agent-memory/bin/audit-viewer.sh` viewer 启动脚本
- `.pi/extensions/audit-log.ts` pi 扩展
- `.pi/skills/structured-docs` 软链
- `.pi/APPEND_SYSTEM.md` 提示 agent 使用 skill
- `.pi/settings.json` 注册扩展

### 在 pi 中加载

```bash
cd /path/to/your/project
pi -a   # -a = --approve，信任项目级文件
```

发消息后审计自动写入。

### 实时查看审计

```bash
cd /path/to/your/project
./tools/agent-memory/bin/audit-viewer.sh   # 默认 7777 端口
```

浏览器访问 http://localhost:7777。

### 重建索引（删表 → 全量 reindex）

```bash
cd /path/to/your/project
npx tsx /home/rick/ai/agent-memory/audit-module/audit-rebuild.ts
```

或在 pi 中输入 `/audit-rebuild`。

### 搜索

```bash
cd /path/to/your/project
# 通过 viewer 的搜索框
# 或在 pi 中：/audit-search <query>
```

## 开发

### 运行测试

```bash
cd /home/rick/ai/agent-memory
npx tsx audit-module/test-audit.ts
```

### 项目级路径覆盖

`audit-viewer` 默认从 cwd 推断项目根。可用环境变量或参数覆盖：

```bash
AUDIT_PROJECT_ROOT=/path/to/project ./tools/agent-memory/bin/audit-viewer.sh
# 或
./tools/agent-memory/bin/audit-viewer.sh 7778 --project /path/to/project
```

## 已知限制

- **审计模块是同步阻塞**：writeFileSync + 同步 SQLite，hook 触发时会阻塞 pi。当前数据量小（每会话几 KB）没问题，未来需要异步化。
- **检索层（向量 + 图谱）未实现**：当前只有审计真相层 + 索引层，第三层（检索）和第四层（生成）还没做。
- **viewer 进程需要手动启动**：每次需要查看审计时手动启动 viewer（前台运行）。未来可加 daemon 模式。