# Guide 01：多窗口 Worktree 并发开发实战

同时开 2–4 个 AI 窗口并行推进不同任务，是提速最明显的一招；但如果不隔离工作区，极易出现「互相覆盖代码、顺手把别人 WIP commit 走」的事故。用 `git worktree` 可以把并发风险降到接近零。

## 1. 什么时候该开 Worktree

- **必须开**：同时跑 ≥2 个开发任务；当前主目录已有未提交改动；要并行跑长耗时测试/构建；要拉干净基线做对比验证或独立代码评审。
- **不必开**：纯只读调研、单文件文档微调且主工作区完全干净。

## 2. 标准操作流（Windows PowerShell / macOS / Linux 通用）

下面以仓库 `myrepo`、主干 `main` 为例：

```bash
# 1) 先在主仓拉最新主干（不要在旧代码上开工）
git fetch origin

# 2) 为当前任务建独立 worktree 和短分支（推荐放主仓同级目录）
git worktree add ../myrepo-feat-invoice -b feat/invoice --no-track origin/main

# 3) 在新目录里开一个独立 AI 窗口干活
cd ../myrepo-feat-invoice

# 4) 首次推送时显式写分支名并建立 upstream
git push -u origin feat/invoice
```

> `--no-track` 防止短分支的 upstream 指向 `origin/main`，避免裸 `git push` 直接写主干。本地 hook 只是减少误操作，服务端须在托管平台把主干设为保护分支。

> 如果仓库自带提交钩子目录（默认约定 `.githooks`，可在 `phaseleap.config.json` 的 `hooksPath` 改），首次使用新仓别忘了在主仓跑过一次 `git config core.hooksPath .githooks`（worktree 共享同一个 `.git/config`，主仓配好即全部生效）。

## 3. 并发防撞三条铁律

1. **只逐文件暂存**：严禁 `git add -A`、`git add .`、`git commit -a`。提交前必看 `git diff --cached --stat`，提交后必看 `git show --stat HEAD`。
2. **单写者文件域**：入口注册文件、共享测试夹具（如 `conftest.py`）、依赖清单、`AGENTS.md` 同期只让一个分支改；其他任务若也需注册路由，等前一个合入后再同步追加：首推前可以 rebase；分支已推到远端后用 `git fetch origin && git merge origin/main` 同步，不 force push。
3. **看到陌生脏文件先判三类**：
   - 自己上轮残留 → 继续处理；
   - 另一个活跃窗口的 WIP → **绝对不碰**，开新 worktree 隔离；
   - 确认无主遗留 → 先核实内容再归档或清理，禁止直接 `git checkout -f` / `git reset --hard`。

## 4. 收尾与安全清理

PR 合入主干后，先确认改动确实已包含在 `origin/main`，再清理：

```bash
# 查看所有 worktree 状态
git worktree list

# 确认分支没有未合入主干的提交（无输出才清理）
git log --oneline origin/main..feat/invoice

# 正常移除（拒绝移除带未提交改动的目录，比 --force 安全）
git worktree remove ../myrepo-feat-invoice

# 删除已合入的本地分支（小写 -d 会校验已合入）
git branch -d feat/invoice
```

- 也可以在主仓用 `team-prune-gone` 流程批量清理远端已删除（`[gone]`）的分支与关联 worktree。
- **注意**：`worktree` 目录里的 `.git` 写死了本机绝对路径，不要跨机器直接复制目录。
