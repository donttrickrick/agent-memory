# Agent Memory System — 技术方案

## 概述

为 Claude Code / Pi Coding Agent 构建外部长期记忆 + 知识图谱系统，使 agent 获得跨会话记忆能力、经验复用能力、以及基于关系的推理能力。

> **存储角色的深度设计**（三存储各自的定位、源、增删改机制、检索链路）见专题：[长期记忆存储架构](long-term-memory-storage-design.md)。本篇是整体技术方案（schema / hook / 代码现状），专题是"为什么这么设计"的论证。若两篇冲突，以专题为准（它反映最新的设计决策，本篇的部分代码现状尚未跟上）。

## 设计目标

1. **持久化记忆** — 对话中的事实/偏好/决策/经验自动沉淀，下次对话自动注入
2. **经验复用** — 解决过的问题以 episode 形式保留，再次遇到类似问题时被检索到
3. **知识图谱** — 维护实体和关系的结构化图谱，支持关系遍历和多跳推理
4. **GraphRAG 检索** — 图谱做 scope narrowing（精度），配合向量做语义召回。⚠️ 图谱**不再**承担"文件索引层"职责——2026-07-28 的存储设计讨论确认这是错位的方向，详见 [长期记忆存储架构](long-term-memory-storage-design.md)
5. **半自动 Skill 提炼** — episode 反复出现时，建议用户提炼为 skill
6. **零外部依赖** — 单机运行，不依赖云服务或额外进程
7. **跨平台** — Claude Code、Pi Coding Agent、OpenCode 通过 adapter 统一接入

## 技术选型

| 组件 | 选型 | 理由 |
| --- | --- | --- |
| 存储引擎 | SQLite | 单文件、零依赖、跨平台 |
| 向量索引 | sqlite-vec 扩展 | SQLite 原生集成，无需额外服务 |
| 图查询 | SQLite 递归 CTE | 内置能力，1-3 跳遍历足够 |
| Embedding 模型 | bge-small-zh-v1.5 (512维) | 中文优化、离线运行、90MB 模型文件 |
| 记忆提取 | LLM 调用（Haiku/本地模型） | 替代 pattern matching，自适应粒度 |
| 记忆数据备份/同步 | 不做自动化，用户手动 git commit/push | 用户已确认不需要为此单独开发（2026-07-27）。注意：这与下面"文件索引"用的 git post-commit hook 是两件不同的事——后者触发的是知识图谱的深度实体抽取，不是记忆数据本身的备份 |

## 核心概念

### 记忆类型

| 类型 | 粒度 | 内容 | 产生时机 |
| --- | --- | --- | --- |
| fact | 一句话 | 偏好、规则修正、已知事实 | 每轮对话都可能产生 |
| episode | 一段完整经历 | 问题描述 + 原因 + 解法 | LLM 判断"解决了一个问题"时产生 |

### 存储分层

```
tools/agent-memory/
├── user/
│   └── user.db                      ← 用户级（偏好、习惯、跨项目 fact）
├── project/
│   └── {category}--{project}.db     ← 项目级（项目 fact/episode）
├── audit/
│   └── YYYY-MM-DD_session-id.md     ← 对话审计日志（全量 markdown）
└── graph/
    └── global.db                    ← 全局知识图谱（所有实体关系，不按项目拆分）

```

### 分库规则

- **user.db**：换个项目也有用的信息（偏好、习惯、通用纠正）
- **project/{category}--{project}.db**：只在特定项目语境下有意义的信息（项目 fact、项目 episode）
- **audit/**：原始对话归档真相层。**审计 .md 由 agent 自己写**（frontmatter + turn 块），不是 hook 从 transcript 反查出来的——后者验证过不可靠（Claude Code 的 transcript schema 把 skill 注入算成 `role: user`、且把原话切成每字符一个 block，会导致 LLM 抽取错位抽出 skill 文档里的实体而不是用户的真实意图）。`audit_index.py` 提供 `find_by_session(session_id)` 直接查到 episode.source 对应的审计轮次；`index.db` 与 `.md` 同目录，删了能从 `.md` 重建。**索引增量由 PostToolUse(Write) hook 自动维护**——只要 .md 写到 audit/ 下就会自动 reindex。dashboard "审计日志"标签页按日期/project/全文浏览。
- **graph/global.db**：唯一的知识图谱存储，所有实体关系（项目内部+跨项目）均在此。通过 `belongs_to` 边标记项目归属。图天然是连通的，不按项目拆分。

## 数据库 Schema

### Memory 表（user.db / project.db）

```sql
CREATE TABLE memories (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,              -- 'fact' | 'episode'
    text TEXT NOT NULL,              -- 记忆内容（自然语言）
    category TEXT DEFAULT '',        -- 分类标签
    source TEXT DEFAULT '',          -- 来源（session:xxx）
    confidence REAL DEFAULT 1.0,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    embedding BLOB                   -- 512维向量（sqlite-vec）
);

```

### Knowledge Graph 表（global.db）

```sql
CREATE TABLE entities (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,              -- LLM 从对话/讲结构的文档抽取: 'System'|'Service'|'API'|'Person'|'Project'|'Tool'|'Concept'|'Organization'
                                      -- 代码确定性创建（不经 LLM）: 'Directory'（仅在 deep_extract 真找到东西时由 register_path_nodes 创建此文件的祖先目录链）、
                                      -- 'File'（同上,与 'Directory' 配对的实际文件）、'Episode'（on_stop 命中相似候选时创建,见 hooks/adapter.py）
                                      -- ⚠️ File/Directory 已退役"无条件自动注册"的实时 hook;当前只在 deep_extract_and_link 真抽出东西时按需创建,见存储架构专题第四节
    properties TEXT DEFAULT '{}',    -- JSON
    source TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE edges (
    id TEXT PRIMARY KEY,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    relation TEXT NOT NULL,          -- 对话抽: 'calls'|'depends_on'|'responsible_for'|'belongs_to'|'uses'|'replaces'...
                                      -- 文件抽: 'references' (File→抽取出的 entity)
                                      -- 容器边: 'contains' (Directory→File/Directory)
                                      -- episode 相似: 'similar_to' (Episode↔Episode, 命中 skill_candidate 时建)
                                      -- ⚠️ 'solved_by' (Episode↔Skill) 尚未实现;等真正提炼出 skill 之后再补
    summary TEXT DEFAULT '',
    properties TEXT DEFAULT '{}',    -- JSON
    source TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (from_id) REFERENCES entities(id),
    FOREIGN KEY (to_id) REFERENCES entities(id)
);

CREATE INDEX idx_edges_from ON edges(from_id);
CREATE INDEX idx_edges_to ON edges(to_id);
CREATE INDEX idx_edges_relation ON edges(relation);
CREATE INDEX idx_entities_type ON entities(type);
CREATE INDEX idx_entities_name ON entities(name);

```

## Hook 架构

| 事件 | 触发时机 | 职责 |
| --- | --- | --- |
| PromptSubmit | 每轮用户消息开始 | 检索记忆 + 注入 context |
| Stop | 每轮 agent 回复结束 | 提取记忆 + 写入 db + 更新图谱 |
| PostToolUse（matcher: Write） | 每次文件写入后 | structured-docs 路径规范校验（`check_path.py`，非记忆系统的一部分） |

> 历史信息：早期 PostToolUse 还有过 `matcher: Write\|Edit` 跑 `hooks/post_write.py` 的"无条件注册 File/Directory 图谱节点"职责，2026-07-28 批次2/3 后已退役（详见下方"✅ 注"段 + 存储架构专题第四节）。

> ✅ **PostToolUse 曾经的"文件索引"职责已退役**（2026-07-28）：2026-07-27 加过一个 `post_write.py`，在每次 Write/Edit 后无条件把文件注册成 File/Directory 图谱节点。存储设计讨论确认这是错位的（图谱不该承担文件索引，见[存储架构专题](long-term-memory-storage-design.md) 第四节），已删除该 hook 文件并从 `settings.json` 移除注册。`indexer.py::register_path_nodes()` 函数本身保留，供 `--scan` backfill CLI 内部使用；批次 3（已完成）让它的调用变成"只在深度抽取真找到东西时才建节点"，不再无条件调用。

### PromptSubmit（检索注入）— GraphRAG 流程

```
用户消息进来
    ↓
Step 1: 图谱定位（scope narrowing）
    从消息中识别实体关键词（项目名、系统名、人名等）
    → 查询 global.db 图谱，获取相关节点及邻居
    → 得到：图谱里相关节点的名字（通常是 System/Service/API/Project/Concept 等认知上有意义的对象；可能含 Episode，命中的是相似 episode 的图节点）。目前没有 Skill 类型节点
    ↓
Step 2: 向量检索（在 scope 内精准匹配）
    用消息全文做 embedding → 在 user.db + project.db 中语义检索
    Step 1 圈定的实体名反查 memories.category（`_lookup_ids_by_category`）得到 entity_scope
    → 传给 MemoryStore.search 的 entity_scope 参数限定范围；scope 为空则退化为不限定范围搜索
    → 得到：top-k episode + top-k fact
    ↓
Step 3: 组装注入
    注入 episode 摘要 + 相关 fact；episode 命中 skill_candidate 标记时附带"建议提炼为 skill"提示
    → 输出 markdown 注入 agent context

```

### Stop（提取写入）— LLM 驱动

```
agent 回复完成
    ↓
将整段对话（用户消息 + agent 回复）发送给 LLM，prompt：

    "请分析这段对话，提取以下信息：
     1. facts：用户的偏好、纠正、规则（每条一句话）
     2. episode：如果解决了一个具体问题，完整描述问题+原因+解法
     3. entities：发现的实体（系统、服务、人员、API等）
     4. relations：实体间的关系（调用、依赖、负责等）
     5. graph_updates：需要更新/删除的旧关系（如"不再使用"、"废弃"、"换成"）
     6. memory_updates：被推翻/替换的旧 fact（`old_hint` 完整复述旧说法 + `new_text`），
        2026-07-28（批次4）新增——旧 fact 找到就原地更新，不是再堆一条矛盾记录
     7. project_declaration：项目 ↔ 源码物理路径的绑定声明（如"这次改 XX 项目,源码在 YY 路径"），
        2026-07-28（批次5）新增——写入 projects.json 登记表（见存储架构专题附A），
        resolver 之后能认出这个外部路径属于哪个项目,不需要每次重新告知
     如果没有值得提取的，返回空。"
    ↓
写入对应数据库：
    - facts → user.db 或 project.db（按 scope 判断）
    - episode → project.db（附带 embedding）
    - entities/relations → global.db 图谱
    - 审计日志由 agent 自己写到 audit/YYYY-MM-DD_session-id.md（Stop hook 已退役，2026-07-29）
    ↓
图谱链接（现状，2026-07-28）：
    - episode → 关联的原始对话审计文件：已实现，但不是图谱边——是 audit_index.py 的 FTS5 索引查询（find_by_session），见上文"分库规则"
    - episode 节点 → 关联的实体（同一轮对话里抽出的领域实体）：**已知设计选择，未实现**——当前 Episode 节点之间只有 similar_to 边，不连到本轮抽出的领域实体（详见下方"Episode 节点连边策略"）
    - episode ↔ skill 的 solved_by 链接：未实现（真正提炼出 skill 文件这一步还是人工触发，不在本系统范围内）

```

### Episode → Skill 半自动提炼

```
Stop hook 写入 episode 后
    ↓
用 MemoryStore.find_similar()（文档对文档的对称向量比较，不能用 search()，
那个会加 bge 的 query 前缀导致分数系统性偏低）检查是否存在语义相似的旧 episode
（cosine > 0.85）？
    - 命中 1 个以上 → 新旧 episode 都打 category=skill_candidate 标记
      图谱里给这几个 episode 建 Episode 节点，互相之间建 similar_to 边
    - 下次 PromptSubmit 注入命中这些 episode 时附带提示：
      "类似问题已解决过多次，建议提炼为 skill"
    ↓
用户确认 → agent 基于多个 episode 生成 skill（走 skill-creator skill，人工触发）
    episode ↔ skill 的 solved_by 链接：尚未实现

```

**Episode 节点连边策略（2026-07-28 现状，已是设计选择而非缺陷）**：
- Episode 图谱节点只在"命中相似"时才创建——第一次出现、还没有第二个相似案例的 episode 不会出现在图谱里，只存在于 project.db 的 memories 表。这是设计：episode 先收敛于命中相似度，等 ≥2 个相似 episode 一起进图，再加 similar_to 边——避免单独一个不太可靠的 episode 占用图谱节点。
- Episode 节点之间只有 similar_to 边，**故意**不连到本轮对话抽出的领域实体（比如 itr-warroom 这个 Project 实体）。理由：episode.source 已经带 `session:<id>`，通过 `audit_index.find_by_session()` 能回溯到完整对话原文；该对话里抽出的领域实体在 knowledge_graph 里，**靠 session_id 这一间接通道而不是 episode 节点直接连**，简化图谱拓扑、降低与对话+文件流的图节点重复。

## 跨平台 Adapter

```
┌─────────────────────┬──────────────────────┬────────────────────┐
│ Our Operation       │ Claude Code Event    │ Pi Event           │
├─────────────────────┼──────────────────────┼────────────────────┤
│ on_prompt (inject)  │ UserPromptSubmit     │ prompt_submit      │
│ on_stop (extract)   │ Stop                 │ agent_end/turn_end │
└─────────────────────┴──────────────────────┴────────────────────┘

```

adapter.py 统一接口（on_prompt/on_stop），各平台通过 shell 调用或 TypeScript wrapper 接入。`register_path_nodes` 的实时 PostToolUse hook 已退役（2026-07-28，见上文），不再出现在这张表里；`indexer.py` 现在只被 `--scan` backfill CLI 调用，不接实时 hook。

## 索引策略

⚠️ **2026-07-28（批次3）重写**：原来的"深/中/浅"三档深度分层已废弃——那套设计对所有文件都做 LLM 实体/关系抽取（只是力度不同），源码这类"其余"文件落进"中"档，结果就是 `render_dashboard.py` 这类纯工具代码被 LLM 瞎猜出一堆 `Project` 类型实体，图谱信噪比是负的。新方案见 [长期记忆存储架构](long-term-memory-storage-design.md) 第四节：**先问"这份内容有没有值得抽的东西"，再决定抽什么，不是所有文件一视同仁分档抽取。**

### 两个独立判断，不是一个深度分级

`indexer.py` 用两个互不重叠的函数分别判断，都不命中的文件（含**所有普通源码**）零 LLM 调用、零图写入：

| 判断 | 命中的类别 | 抽什么 | 落到哪 |
| --- | --- | --- | --- |
| `graph_category()` | docs/architecture（"architecture"）、specs（"spec"） | entities + relations | 知识图谱（`edges.source = doc:<path>`） |
| `is_memory_worthy()` | docs/product、worklogs | facts + episodes | 向量存储（走 `find_similar` 去重闸，和对话抽取共用同一套 dedup） |
| 两者都不命中 | 源码（含 `skills/`、`scripts/`）| — | 跳过，不调 LLM |

对话（`on_stop`）里 fact/episode/entities/relations 四类都能抽，一次 LLM 调用搞定——文件这边分成两条独立的判断+两次不同的 LLM 调用，是因为文件的"值得抽什么"是由它的**分类**决定的（架构文档天生讲结构、worklog 天生讲事件），不像对话内容那样需要同时兼顾四种可能性。

### 向量化

| 内容 | 向量化 | 说明 |
| --- | --- | --- |
| fact | ✅ | 语义检索偏好和已知事实。来源：对话（主）+ docs/product、worklogs 文件内容（辅，走去重闸） |
| episode | ✅ | 语义检索历史解决方案。来源同上 |
| 原始对话审计 | ❌（不向量化）| 但可检索——`audit_index.py` 的 FTS5 派生索引（真相层 .md + 可重建索引），episode.source 的 session_id 能直接查到对应审计轮次，dashboard 审计标签页也能按日期/project/全文浏览 |
| 普通文档/源码 | ❌ | 通过知识图谱索引（若 graph-worthy）+ 直接 read；大多数文件两者都不适用，就是纯文件系统，不进记忆系统 |

### 图谱索引层职责

- 文件/文件夹作为节点 — **仅在 `deep_extract_and_link` 真找到 entities/relations 时才创建**（不再无条件注册，见 Hook 架构节）
- 旧关系过时处理 — 已实现 `invalidated_at` 失效机制（`KnowledgeGraph.invalidate_edges_by_source`），文件内容变化后旧边失效而非只增不删
- episode → 原始对话文件链接（渐进揭露详情）— 已实现（`audit_index.py`），但走的是审计日志自己的检索索引，不是知识图谱的边——和本节"图谱索引层"是两条不同的机制
- episode → skill 链接（标记已提炼）— 未实现；已实现的是 episode ↔ episode 的 similar_to 候选链接
- 支持 GraphRAG scope narrowing — 已实现（`_lookup_ids_by_category` 把 Step1 图谱定位结果接入 Step2 向量检索）

## 记忆产出完整链路

```
用户-agent 对话
    ├─→ [由 agent 自己写] 审计日志 markdown（tools/agent-memory/audit/）— PostToolUse(Write) hook 自动增量索引
    ├─→ [LLM 提取] fact → 向量化存储（category 打上同轮实体 tag，供图谱 scope 反查）
    ├─→ [LLM 提取] episode → 向量化存储 + 相似度检测（见下方 skill 候选）
    ├─→ [LLM 提取] entities/relations → 图谱
    └─→ [图谱] graph_updates → 更新/删除旧关系

episode 写入时用 find_similar() 检测（cosine > 0.85，命中 1 个以上即候选）
    → 命中 → 双方 category 打 skill_candidate 标记
    → 图谱建 Episode 节点 + similar_to 边（只有命中候选的 episode 才会进图谱）
    → PromptSubmit 命中候选 episode 时提示"建议提炼为 skill"（半自动，人工确认后手动提炼）

（文件写入/编辑的实时 PostToolUse 索引 hook 已于 2026-07-28 退役——见"Hook 架构"节。
 文件相关的图谱写入现在只发生在下面这条 git commit 触发的异步链路里。）

git commit 后（异步，只处理本次改动的文件）
    → post-commit hook → indexer.py --scan 对变更文件分流抽取（graph_category→图谱，is_memory_worthy→向量，都不命中则跳过）
    → File 节点 → references 边 → 抽出的实体（File 节点只在抽取真找到东西时才创建——这是批次3的成果）
    → 旧边自动失效（批次3：文件内容变化时 invalidate_edges_by_source 把这个 source 的旧边打 invalidated_at,而非只增不删）

```

## 迁移策略

当前 SQLite 方案适用于：实体 < 10K、记忆 < 100K、单用户。

超出后迁移路径：

- 向量 → pgvector / Qdrant / Milvus
- 图谱 → Neo4j（entities + edges 直接映射 Cypher CREATE）
- 触发条件：实体 > 10K，或记忆 > 100K，或需要多用户并发写入

---

## 设计思想与行业参考

本系统的设计借鉴了以下行业实践和开源项目，记录在此供未来迁移、选型或替换时参考。

### Mem0（记忆管理）

- **项目**：[https://github.com/mem0ai/mem0](https://github.com/mem0ai/mem0)
- **借鉴点**：用 LLM 做 memory manager——每轮对话结束后让 LLM 自行判断"什么值得记住"、以什么粒度记住（新增/更新/删除）
- **我们的采用**：Stop hook 中的 LLM 驱动提取逻辑。不用 pattern matching，让 LLM 自适应判断 fact vs episode vs 无价值
- **未采用**：Mem0 的 cloud API 和托管服务。我们选择本地 SQLite 实现相同思路

### Reflection（主动检索）

- **来源**：Agent 系统中的 self-reflection 模式（Reflexion paper, 2023）
- **借鉴点**：Agent 不只被动接受注入，而是在推理过程中主动回溯历史经验。"遇到子问题时，先搜索记忆看是否有类似经历"
- **我们的采用**：- 被动层：PromptSubmit hook 用用户消息本身（而不是 cwd）做检索 query，每条消息都触发
- 主动层（规划中）：提供 `search_memory` MCP tool，agent 在推理中可主动调用
- **关键洞察**：Reflection 解决的是"发现相似"的问题。存储再完整，如果 agent 不去搜，也无法复用

### GraphRAG（微软）

- **项目**：[https://github.com/microsoft/graphrag](https://github.com/microsoft/graphrag)
- **借鉴点**：知识图谱 + 向量检索的两阶段检索模式——先用图谱做 scope narrowing（缩小范围），再用向量做语义精准匹配
- **我们的采用**：PromptSubmit 的三步检索流程（图谱定位 → 向量检索 → 渐进揭露）
- **优势**：解决纯向量搜索在数据量大时噪声高的问题；支持多跳推理（A 调用 B，B 有相关 episode）
- **未采用**：微软 GraphRAG 的 community summarization 和 global search。我们的图谱规模小，直接 CTE 遍历即可

### Episode Memory / Case-Based Reasoning

- **来源**：AI 经典范式 CBR（Case-Based Reasoning）；Letta/MemGPT 的 episodic memory
- **借鉴点**：将问题解决经历作为完整 case（Problem + Solution + Outcome）存储，而非碎片 facts
- **我们的采用**：episode 类型记忆——LLM 判断"解决了一个问题"时，存完整的问题+原因+解法描述
- **关键洞察**：fact 解决"是什么"，episode 解决"怎么做过"。两者互补

### Skill 提炼（经验显化）

- **来源**：内部实践 + Amazon Quick 的 skill authoring 模式
- **核心思路**：episode 是隐性经验（可能 80% 准确），skill 是显性程序（100% 可靠）。升级路径：首次 → episode → 反复出现 → 人确认 → skill
- **三层互补**：- episode（自动、广、模糊）：覆盖所有问题解决经历
- reflection（自动、主动搜索）：发现相似 episode
- skill（半自动、窄、精准）：经验证的可重复执行程序

### 选型对比（供未来迁移参考）

| 方向 | 当前选择 | 替代方案 | 迁移触发条件 |
| --- | --- | --- | --- |
| 向量存储 | sqlite-vec | Qdrant / Milvus / pgvector | 记忆 > 100K 或需要分布式 |
| 图数据库 | SQLite 递归 CTE | Neo4j / TigerGraph | 实体 > 10K 或需要复杂图算法 |
| 记忆提取 | LLM API（默认 MiniMax-M3 via Anthropic 兼容端点，`.env` 可改） | Fine-tuned 小模型 / 本地 Llama | 成本敏感或需要离线 |
| 记忆框架 | 自建 | Mem0 SDK / Letta | 需要更多开箱即用能力 |
| GraphRAG | 自建简化版 | 微软 GraphRAG / LlamaIndex KG | 需要 community detection 或大规模图 |

## 变更记录

- 2026-07-21: 初始创建（SQLite + bge-small-zh + hooks）
- 2026-07-21: 重写——Hook 改为 PromptSubmit + Stop；加入 episode/fact 分层；LLM 驱动提取替代 pattern matching；加入 GraphRAG 检索流程；加入全局知识图谱（global.db）；加入对话审计；加入半自动 skill 提炼；向量化策略改为只对 fact/episode
- 2026-07-27（上午）：文档 vs 实现审计，删除不兼容遗留的 session_start/session_end hook；修复 GraphRAG scope narrowing 未接入向量检索（`entity_scope`）；修复 hook 脚本相对路径 bug（改用 `${CLAUDE_PROJECT_DIR}`）
- 2026-07-27（下午）：新增 PostToolUse hook（`hooks/post_write.py`）实时注册 File/Directory 图谱节点；新增 `indexer.py` 深度实体抽取 + git post-commit 触发的 backfill（`hooks/git/post-commit` + `core.hooksPath`）；实现 episode→skill 半自动候选检测（`MemoryStore.find_similar` + `skill_candidate` 标记 + Episode 图谱节点）；修复两个既有 bug——① Windows GBK 终端下 ✓/✗/⚠ 符号导致 `on_stop` 静默失败，② `_vector_search` 把 L2 distance 误当 cosine distance 用导致相似度分数系统性偏低。已知局限见"Episode → Skill 半自动提炼"节
- 2026-07-28：存储架构深度讨论后确认"图谱不该扫所有文件建索引"（见 [长期记忆存储架构](long-term-memory-storage-design.md)），本文档同步标注各处冲突点为 ⚠️ 待退役；落地第一批 MVP——新增 `audit_index.py`（审计日志的 FTS5 派生索引，真相层 .md 加 frontmatter+轮次标记，可从 .md 完全重建），打通 episode.source 的 session_id → 审计原文的回溯（不是图谱边，是独立的检索索引）；dashboard 新增"审计日志"标签页，支持按日期/project/全文筛选
- 2026-07-28（批次2）：正式退役 `register_path_nodes` 的实时 PostToolUse 职责——删除 `hooks/post_write.py`，`.claude/settings.json` 移除其注册。`indexer.py::register_path_nodes()` 函数保留给 `--scan` backfill CLI 内部用
- 2026-07-28（批次3）：废弃"深/中/浅"三档分级，改成两个独立判断——`graph_category()`（docs/architecture、specs → 抽 entities/relations 进图）+ `is_memory_worthy()`（docs/product、worklogs → 抽 fact/episode 进向量），普通源码零 LLM 调用零图写入，修复了 `render_dashboard.py` 被瞎猜成一堆 `Project` 实体的根因；`knowledge_graph.py` 的 `edges` 加 `invalidated_at`，文件重新扫描时旧关系失效而非只增不删；用可控假 LLM 输出验证过全流程（源码零写入 / 架构文档真实抽取 30 实体 25 关系 / 内容变化后旧边正确失效新边正确生效 / worklog 抽出 fact+episode 且去重闸防重复）
- 2026-07-28（批次4）：fact 补上 UPDATE 语义——提取 schema 新增 `memory_updates`（`old_hint`+`new_text`+`scope`），`adapter.py` 用 `find_similar(old_hint)` 定位旧 fact 后 `MemoryStore.update()` 原地更新（含重新 embedding），不命中不动。端到端验证过"第二轮说旧偏好被推翻"后同一条记录被覆盖而不是新增一条矛盾记录；阈值从 0.75 调到 0.70，因为 `old_hint` 要求"完整复述"而不是关键词（关键词式 hint 相似度只有 ~0.68，完整复述能到 0.90+）
- 2026-07-28（批次5，MVP 全部完成）：项目登记表落地——`resolver.py` 新增 `load_registry`/`save_registry`/`register_source_path`；`llm_client.py` 提取 schema 新增 `project_declaration`；`adapter.py::on_stop` 收到就自动写入登记表。修了一个刚写完就发现的真 bug：`infer_project()` 原来对"cwd 不在 `{rick.yang}` 下"直接 `return None`，导致 registry 查询代码根本执行不到——registry 存在的意义就是处理这个场景，早退直接把它废了。改成 cwd 在外部时改查 registry。用临时目录模拟外部 repo 验证过 declaration 前后 `infer_project` 的行为差异，以及子目录匹配、不相关路径不误命中

