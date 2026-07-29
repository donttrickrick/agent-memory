"""
PostToolUse(Write) hook — validates new file paths against structured-docs'
directory conventions (SKILL.md). Catches structural violations only (wrong
top-level folder, file dropped directly in a {category} partition, unknown
subfolder under a project) — it cannot and does not judge semantic
classification (e.g. "this belongs in specs/ not worklogs/"), since that
requires understanding content, not just path shape.

On a violation, prints a warning to stderr. Does not block the write —
structured-docs conventions have legitimate, evolving exceptions (see the
"顶层 docs/ 例外" note in SKILL.md), so this nudges rather than enforces.

Claude Code: hooks.PostToolUse, matcher "Write"
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

# Windows defaults these to the console's active codepage (GBK), not UTF-8 —
# without this, Chinese text in the warning message (and in file_path itself,
# read from stdin) gets mis-encoded/mis-decoded at the hook boundary.
sys.stdin.reconfigure(encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# Repo root is 4 levels up from this file: skills/structured-docs/scripts/check_path.py
REPO_ROOT = Path(__file__).resolve().parents[3]

ROOT_ALLOWED_DIRS = {"tools", "skills", "docs", "_tmp", "_temp", ".claude", ".git"}
ROOT_DOCS_SUBDIRS = {"architecture", "product"}
PROJECT_SUBDIRS = {"specs", "worklogs", "scripts", "skills", "docs", "_tmp", "_temp"}
PROJECT_DOCS_SUBDIRS = {"architecture", "product"}

PARTITION_RE = re.compile(r"^\{.+\}$")


def check_path(rel_path: Path) -> str | None:
    """
    Returns a human-readable violation message, or None if the path is fine.
    `rel_path` must already be relative to the repo root.
    """
    parts = rel_path.parts
    if not parts:
        return None

    first = parts[0]

    if PARTITION_RE.match(first):
        # {category}/... — partition folders may only contain project
        # subfolders, never files directly.
        if len(parts) == 1:
            return None  # shouldn't happen for a Write (always a file), defensive only
        if len(parts) == 2:
            return (
                f"'{first}' 是分区文件夹（花括号 = 只能放子文件夹），"
                f"不能直接放文件 '{parts[1]}' —— 应该先建一个项目子文件夹"
            )
        # parts[1] = project name, parts[2] = first-level subfolder under project
        project_sub = parts[2]
        if project_sub == "README.md" and len(parts) == 3:
            return None
        if project_sub not in PROJECT_SUBDIRS:
            return (
                f"'{first}/{parts[1]}/{project_sub}' 不是 structured-docs 定义的项目子文件夹"
                f"（应为 {sorted(PROJECT_SUBDIRS)} 之一，或项目根的 README.md）"
            )
        if project_sub == "docs" and len(parts) >= 4 and parts[3] not in PROJECT_DOCS_SUBDIRS:
            return (
                f"'{first}/{parts[1]}/docs/{parts[3]}' 不对，"
                f"docs/ 下只应该有 architecture/ 或 product/"
            )
        return None

    if first not in ROOT_ALLOWED_DIRS:
        return (
            f"'{first}' 不是已知的顶层文件夹（{sorted(ROOT_ALLOWED_DIRS)} 或 {{category}} 分区）——"
            f"structured-docs 规定 agent 不得在规范外创建新的顶层文件夹"
        )

    if first == "docs" and len(parts) >= 2 and parts[1] not in ROOT_DOCS_SUBDIRS:
        return (
            f"根目录 docs/ 下只允许 architecture/ 或 product/（全局工具文档的例外规则），"
            f"'{parts[1]}' 不在其中"
        )

    return None


if __name__ == "__main__":
    payload = {}
    if not sys.stdin.isatty():
        try:
            raw = sys.stdin.read()
            if raw.strip():
                payload = json.loads(raw)
        except (json.JSONDecodeError, IOError):
            pass

    file_path = payload.get("tool_input", {}).get("file_path", "")
    if not file_path:
        sys.exit(0)

    try:
        rel = Path(file_path).resolve().relative_to(REPO_ROOT)
    except ValueError:
        sys.exit(0)  # outside the repo entirely — not this skill's concern

    violation = check_path(rel)
    if violation:
        print(f"[structured-docs] 路径可能不对: {violation}", file=sys.stderr)

    sys.exit(0)
