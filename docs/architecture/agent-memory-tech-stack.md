# Agent Memory — 技术选型

## 概述

本文档记录 agent memory 系统的技术决策：用什么、为什么选它、不选什么。每个决策给出一句话理由，避免和"为什么这么设计"混在一起。

## 运行时

| 选择 | 理由 |
|------|------|
| **TypeScript** | pi 扩展原生是 TS；和 pi 事件系统零摩擦 |
| **Node.js** | pi 运行环境；better-sqlite3 / transformers.js 都有官方支持 |

**未选 Python**：避免和 pi 扩展做 IPC 桥接。Claude Code 时代用 Python 是 Claude Code 的 hook 是 shell 脚本。

## 存储

### 数据库：better-sqlite3

| 选择 | 理由 |
|------|------|
| **better-sqlite3** | 同步 API（适合 hook 同步调用）、单文件、零部署、TS 类型完善 |

**未选**：
- `node:sqlite`（Node 22+ 内置）— 还在实验阶段，pi 运行环境版本不可控
- LevelDB / RocksDB — 不需要 KV 引擎，要的是 SQL + 扩展
- 纯 JSON 文件 — 无法支持向量相似度、图遍历、FTS5 全文检索

### 向量：transformers.js + bge-small-zh-v1.5

| 选择 | 理由 |
|------|------|
| **transformers.js** | ONNX runtime，本地推理，零网络依赖 |
| **bge-small-zh-v1.5** (512 维) | 中文优化、模型文件 ~90MB、ONNX 可用 |

**未选**：
- sqlite-vec — TS 绑定尚不成熟，pi 扩展里不稳
- OpenAI embedding API — 违反"零外部服务"
- 关键词 / TF-IDF — 不算真语义搜索

**已知代价**：首次加载模型慢（~30 秒），后续推理毫秒级。模型缓存在 `~/.cache/huggingface`。

### 图查询：SQLite 递归 CTE

| 选择 | 理由 |
|------|------|
| **SQLite WITH RECURSIVE** | 内置能力，1-3 跳遍历足够 |

**未选 Neo4j / TigerGraph**：实体量预估 < 10K，CTE 完全够用；引入图数据库会破坏"单文件"特性。

### 审计全文检索：SQLite FTS5

| 选择 | 理由 |
|------|------|
| **SQLite FTS5 (trigram)** | 内置、零依赖、支持中文 |

**已知限制**：trigram 分词器对少于 3 字的查询（如"超时"）零匹配；用 LIKE 兜底。

## LLM 抽取

| 选择 | 理由 |
|------|------|
| **复用 pi 当前模型** | 零额外成本、抽取能力足够、和 agent 一致 |

**未选**：
- 独立 haiku 调用 — 多一份费用，没有质量提升
- 本地小模型 — 抽取质量不稳定

## 存储介质框架

判断标准（按优先级）：
1. **需要什么检索能力** — KV/全文/向量/图遍历，决定是否能用文件
2. **规模** — 项目登记表几十条、审计几千轮，远不到需要索引
3. **运维成本** — 文件零运维，数据库要 schema 一致性保证
4. **人要不要直接读** — 真相层必须人可读

| 对象 | 介质 | 理由 |
|------|------|------|
| 项目登记表 | JSON 文件 | 小字典，KV 语义 |
| 审计真相层 | Markdown 文件 | 人必须可读，文本即通用接口 |
| 审计索引层 | SQLite + FTS5 | 全文检索是文件给不了的 |
| fact / episode | SQLite + 向量 | 向量相似度检索 |
| 知识图谱 | SQLite + CTE | 图遍历 |

**原则**：默认文件，只在检索能力文件给不了时才引入数据库/扩展；且只加在能被重建的派生层，不替换真相层。

## 文件路由（项目登记表）

| 选择 | 理由 |
|------|------|
| **`projects.json` + JSON 文件** | 小映射表、KV 语义、全量读入内存即可 |

用途：维护逻辑项目 ↔ 物理源码路径 ↔ git remote 的映射。pi 在外部 repo 工作时通过这张表把当前 cwd 解析回项目 key。

## 目录布局

```
tools/agent-memory/
├── user/                        # 用户级记忆
│   └── user.db
├── project/                     # 项目级记忆
│   └── {category}--{project}.db
├── audit/                       # 审计真相层
│   └── YYYY-MM-DD_session-id.md
├── audit_index/                 # 审计派生层（可重建）
│   └── audit_index.db
├── graph/
│   └── global.db                # 知识图谱（全局共享）
├── projects.json                # 项目登记表
└── memory.embedding.cache/      # embedding 模型缓存
```

## 第三方库清单

| 库 | 用途 |
|----|------|
| `@earendil-works/pi-coding-agent` | ExtensionAPI / 事件类型 |
| `better-sqlite3` | SQLite |
| `@xenova/transformers` | embedding 模型运行时 |
| `yaml` | frontmatter 解析 |
| `node:fs/promises`, `node:path` | 文件操作 |

## 迁移路径

数据量增长后：
- **向量** → pgvector / Qdrant / Milvus
- **图谱** → Neo4j
- **触发条件** — 实体 > 10K 或记忆 > 100K 或需要多用户并发

## 变更记录

- 2026-07-29：初版技术选型文档，从原架构文档分离