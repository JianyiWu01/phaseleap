---
description: 安全提交当前任务改动（逐文件 git add、严禁 -A/-a、提交前后核验差异）
---

## 上下文勘察

先执行只读命令了解当前状态：
- `git status --short`
- `git branch --show-current`
- `git diff --stat`
- `git log --oneline -5`

## 并发安全铁律（必须遵守）

1. **严禁** `git add -A`、`git add .`、`git add --all` 和 `git commit -a` / `-am` —— 防止把其他窗口的 WIP 一起提交。
2. **只按具体路径暂存**本次任务相关文件：`git add path/to/file1 path/to/file2`。
3. 提交前必须跑 `git diff --cached --stat`，逐条核对无陌生文件。
4. 若同一文件里混入了其他任务改动（双触），**立刻停下并告知用户**，不得强行提交。
5. 若当前在主干（如 `main` / `master`）分支，除非用户明确授权，否则先提示切换到 `feat/<名>` 或 `fix/<名>` 短分支。

## 提交步骤

1. 列出属于当前任务的文件清单，排除临时文件、构建产物与无关改动。
2. 逐文件 `git add <files>`。
3. 运行 `git diff --cached --stat` 核验；发现陌生文件立即 `git restore --staged <file>`。
4. 编写简洁清晰的 commit message（说明「改了什么 + 为什么」），执行 `git commit`。
5. 运行 `git show --stat HEAD` 复核最终提交文件清单并汇报 commit SHA。
