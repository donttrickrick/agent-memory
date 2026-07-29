# TSDD（Test Spec Driven Development）

## 目的

驱动 AI 完成 100% 工作，人全责验收。

---

```mermaid
flowchart TD
    A[新需求 / Bug] --> B[建 spec 文件夹\nspecs/NNNNNN_描述/]

    B --> TS[test_tasks.md\n测试 spec]
    B --> RS[README.md\n交接 spec]

    TS -->|驱动| C[agent 实现]
    C -->|需求细化| TS
    C --> G1{"门禁一：单元测试门禁（可选）\n要求时才需要写"}
    G1 -->|失败| C
    G1 -->|通过| D[人工验收\n逐条打勾 test_tasks]
    D --> G2{"门禁二：人工验收门禁\ntest_tasks 100%"}
    G2 -->|不通过| C
    G2 -->|通过| E[完成]

    RS -->|驱动| F[后续开发 / 其他 agent\n接手、扩展、回溯]

    style TS fill:#f0f4ff,stroke:#4a7adb
    style RS fill:#fff4e0,stroke:#e0a040
    style G1 fill:#fff0f0,stroke:#db4a4a
    style G2 fill:#fff0f0,stroke:#db4a4a
```

---

## Spec 文件夹命名

```
000002_batch_plan_email_bug
000003_add_export_excel
```

6 位数字 + 蛇形描述。

---

## test_tasks.md

格式和模板见 `templates/tsdd/test_tasks.md`

- 只写人能操作的步骤，不写技术细节，主要做端到端测试
- 每条 30 字以内，5 条以内为佳
- 实现过程中持续更新，确保与实际一致

---

## 门禁

### 门禁一：单元测试门禁（可选）

仅在用户明确要求时才需要编写单元测试。要求时达标才可交付人工验收：

| 指标 | 要求 |
|------|------|
| 单元测试通过率 | 100% |
| 单元测试覆盖率 | ≥ 75% |

### 门禁二：人工验收门禁

人完成端到端验收后执行，达标才可关闭 spec：

| 指标 | 要求 |
|------|------|
| test_tasks.md 完成率 | 100%（全部打勾） |

门禁二通过后，agent 将交付时的 commit hash 追加到 README.md 文件尾部：

```markdown
---
commit: <hash>
```

---

## 模板

新建 spec 时从 `templates/tsdd/` 复制：

- `README.md` — spec 交接文档模板
- `test_tasks.md` — 测试用例模板
