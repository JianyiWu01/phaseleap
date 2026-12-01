---
description: 安全清理远端已删除（[gone]）的本地分支与关联 worktree（跨 Windows/macOS，不强删未提交改动）
---

## 目标

清理远端已经合并并删除（`git branch -vv` 标记为 `[gone]`）的旧本地分支及其关联的临时 worktree，避免本地堆积大量过期目录。

## 安全红线

- **绝不删除主工作区**（`git rev-parse --show-toplevel` 主仓根）。
- **绝不默认使用 `--force` 或 `git branch -D` 强删未确认改动**：先检查目标 worktree 是否干净、提交是否已合入 `origin/<主干>`。
- 发现未提交改动或未合入提交时，**跳过并向用户报告**，由人工决定是否归档。

## 执行步骤

1. 更新远端引用并清理过期远端追踪指针：
   ```bash
   git fetch --prune origin
   ```
2. 只读盘点所有 `[gone]` 分支与 worktree 列表：
   ```bash
   git branch -vv
   git worktree list --porcelain
   ```
3. 逐个候选 `[gone]` 分支核验：
   - 若绑定了附加 worktree：先在该 worktree 跑 `git status --porcelain`。
     - 若工作区不干净 → **跳过并记录原因**。
     - 若工作区干净且分支已合入 `origin/<主干>`（`git merge-base --is-ancestor <branch> origin/<主干>`）→ 先安全移除 worktree（不加 `--force`）：`git worktree remove "<path>"`，再删本地分支：`git branch -d "<branch>"`。
   - 若仅 squash 合入导致 `-d` 拒绝删除，先向用户列出 `git log --oneline origin/<主干>..<branch>` 确认无遗漏改动，获批后再清理。
4. 汇报最终结果：已移除的 worktree 与分支、因有残留而保留的条目及原因。
