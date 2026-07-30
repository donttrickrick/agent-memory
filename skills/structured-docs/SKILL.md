---
name: structured-docs
description: |
  当需要创建文件、组织目录结构、选择文件存放位置、或理解项目文件夹约定时使用。
  定义三层分区 {user}/{category}/{project} 的目录规范、文档类型路径规则、
  索引策略、以及 agent 文件操作行为约束。
---

# Structured Docs（文档分类规范）

## 全局目录结构

```
{user}/                              ← L1 分区：用户工作空间（git 仓库）
├── tools/                           ← 全局工具（agent-memory 等）
│   └── agent-memory/
│       └── audit/                   ← 对话审计日志（全量 markdown）
├── .pi/                             ← pi agent 项目级配置
│   ├── extensions/                  ← 扩展脚本
│   ├── skills/                      ← skill（全局+项目级）
│   └── settings.json
├── docs/                            ← 全局工具/skill 自己的架构+产品文档（例外，见下方说明）
│   ├── architecture/
│   └── product/
├── _tmp/                            ← 暂存区
├── .gitignore                       ← 模板见 templates/.gitignore
│
├── {category}/                      ← L2 分区：技术领域 / 产品线
│   └── {project}/                   ← L3 分区：具体项目
│       ├── README.md
│       ├── _tmp/                    ← 项目级暂存
│       ├── specs/                   ← 任务规约（TSDD 格式）
│       ├── worklogs/                ← 工作日志（按天）
│       ├── scripts/                 ← 工具脚本
│       └── docs/
│           ├── architecture/        ← 系统设计参考
│           └── product/             ← 产品交付物
│
└── {category}/
    └── ...
```

**顶层 `docs/` 例外**：`docs/architecture` 和 `docs/product` 正常只应该出现在 `{project}/docs/` 下面。但 `tools/` 里的全局工具/skill（不属于任何 `{category}/{project}`）如果需要架构或产品文档，允许直接放在 `{user}/docs/architecture/` 或 `{user}/docs/product/`（2026-07-27 确认：这类全局工具长期可能被拆成独立仓库，文档留在 `{user}` 根层级比嵌进某个临时项目分区更合理）。

---


## 重要约束

- **`{user}` 本身是 git 仓库** — 记忆系统、文档、配置都纳入版本控制（git commit 触发图谱化）
- **skill 路径：`{user}/.pi/skills/`** — 全局 skill 和各项目级 skill 都在这里（按 pi 约定）
- **对话审计：`{user}/tools/agent-memory/audit/`** — 由 agent 自动写，不由 hook 反查

## 文件夹命名规范

| 类型 | 命名 | 规则 |
|------|------|------|
| 分区文件夹 | `{lowercase-name}` | 仅含子文件夹，禁止直接放文件 |
| 内容文件夹 | `name`（无花括号） | 承载实际工作产物 |

**三层分区**：

| 层级 | 语义 | 示例 |
|------|------|------|
| L1 `{user}` | 用户工作空间（git 仓库） | `{rick.yang}` |
| L2 `{category}` | 技术领域 / 产品线 | `{nocobase}`, `{platform}` |
| L3 `{project}` | 具体项目 | `{itr-warroom}`, `{it-nemo-mcp}` |

---

## 文档类型速查

| 类型 | 性质 | 路径模式 | 生命周期 |
|------|------|----------|----------|
| spec | 计划性开发任务定义（TSDD） | `{project}/specs/000NNN_slug/` | 长期（历史参考） |
| worklogs | 日常运维执行记录 | `{project}/worklogs/YYYYMMDD/` | 1 年 |
| architecture | 系统设计、集成关系、数据模型 | `{project}/docs/architecture/` | 长期（追加更新） |
| product | 面向用户的交付物（手册、落地页、进度表等） | `{project}/docs/product/` | 长期 |
| skills | 可复用的行为程序 | `{user}/.pi/skills/<name>/SKILL.md` 或 `{project}/skills/<name>/SKILL.md` | 长期 |
| scripts | 自动化脚本（查询、导出、修复） | `{project}/scripts/` | 混合 |
| _tmp | 暂存（拿不定归属、待分类） | `{user}/_tmp/` 或 `{project}/_tmp/` | 短期（定期清理） |

> 各类型详细说明见 `references/doc-types.md`
> TSDD 开发流程见 `references/tsdd.md`
> 索引策略（向量化 + 知识图谱化 + GraphRAG）见 `references/indexing-strategy.md`

---

## 行为原则

1. **文件只存"有长期参考价值的内容"** — 短期记忆交记忆系统
2. **创建文件前先确定类型** — 查上表选正确路径
3. **识别 `{}` 文件夹** — 花括号 = 分区，不放文件
4. **命名清晰** — 文件名体现内容主题
5. **拿不定的放 `_tmp/`** — 不散放在分区或根目录
6. **Agent 不得在规范外创建新的顶层文件夹**
