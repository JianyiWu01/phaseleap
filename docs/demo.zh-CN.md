# 5 分钟上手演示

[English](demo.md)

在本机直接看 PhaseLeap 的两道核心防线生效——不需要托管平台账号、不修改当前仓库。第 1 幕只需 Node.js 与 Git（不依赖 Docker、不联网）；第 2 幕需要 Docker 且首次构建沙箱镜像需联网（建好镜像后运行演示本身不联网），没有 Docker 或未构建镜像时会跳过第 2 幕并给出启用提示。所有临时仓库都建在系统临时目录里，结束时自动删除。

## 前置要求

- **第 1 幕（`git-guard`）**：Node.js v18+ 与 Git，不需要 Docker，也不联网。
- **第 2 幕（`phaseleap-gate` dry-run）**：Node.js v20+、Git，以及已构建沙箱镜像的 Docker（首次构建：`node gate/docker/build-image.mjs`，构建镜像需联网拉取基础镜像；建好后运行演示本身不联网）。因为 `phaseleap-gate` 刻意拒绝在宿主机上执行不受信任的 PR 代码，第 2 幕会先检测 Docker 与 `phaseleap-gate-base:1` 镜像；任一缺失时第 1 幕仍照常演示，第 2 幕会跳过并清晰提示启用命令。

## 运行命令

```bash
node demo/run-demo.mjs --lang zh-CN
# 英文输出（默认）：
node demo/run-demo.mjs
```

## 预期输出节选（真实运行，约 10 秒）

```text
=== PhaseLeap 演示 ===
1 分钟亲眼看到两件事：客户端 git-guard 拦误提交 + 按主干基线只判新增失败的 PR 门禁（dry-run）。

--- 第 1 幕：git-guard 拦下批量误提交（不依赖 Docker，不联网）---
在临时 git 仓库（含其他窗口的未提交 WIP）里，按真实客户端 PreToolUse 协议调用 hooks/git-guard.mjs：

  [1] 命令：git add -A
      判定：拦截（deny）
      说明：禁止批量暂存，防止把其他窗口的 WIP 一并提交。
      钩子原因：[git-guard] 多窗口并发保护：禁止批量暂存（git add -A（含 -A））。只允许 git add <具体文件>，commit 前后核验 git diff --cached --stat / git show --stat HEAD。命令：git add -A
  [2] 命令：git commit -am "x"
      判定：拦截（deny）
      说明：禁止批量提交（-a / -am），须先 git add <具体文件> 再提交。
      钩子原因：[git-guard] 多窗口并发保护：禁止批量提交（git commit -am（含 -a））。先 git add <具体文件> 再 git commit（不带 -a）。命令：git commit -am x
  [3] 命令：git add src/app.js
      判定：放行（allow）
      说明：明确指定具体文件路径，放行；其他 WIP 保持未暂存。

--- 第 2 幕：phaseleap-gate 基线对比 PR 门禁（--dry-run --once）---
用 gate/examples/local-demo.mjs 生成临时演示仓（main 上已有 1 条已知失败测试），运行 gate/gate.mjs --dry-run --once：

  门禁汇总：demo#1=pass demo#2=fail
  PR #1（Add mul()）-> 通过（pass） [main 2 tests / 1 failing; merge 3 tests / 1 failing; new failures 0]
    原因：合并后虽有 1 条测试失败，但该失败在 main 主干上本就存在 -> 新增失败 0 条，放行。
    补充：在维护者执行 --accept-baseline 接受基线前，「测试通过」标记仍暂不打上。
  PR #2（Add sub()）-> 不通过（fail） [main 2 tests / 1 failing; merge 3 tests / 2 failing; new failures 1]
    原因：合并后相对 main 主干新增 1 条失败测试 -> "sub" (|test|sub)
  模式说明：dry-run，零平台写操作（计划写入 6 次，实际发送 0 次；无需托管账号、不联网）。

完成，耗时 10.4 秒。临时目录已清理。
```

## 两幕各自说明了什么

1. **第 1 幕——客户端安全带（`hooks/git-guard.mjs`）**：
   多窗口并行时，AI 代理习惯随手跑 `git add -A` 或 `git commit -am`，把别的窗口未完成的 WIP 一起交进提交里。`git-guard` 通过客户端 PreToolUse 协议在执行前直接拦截这类批量命令，同时对明确指定文件的 `git add <file>` 放行。
2. **第 2 幕——按主干基线判定的服务端门禁（`gate/gate.mjs`）**：
   `phaseleap-gate` 在隔离的 Docker 沙箱里对每个 PR 的**合并预览**跑测试，并与目标分支（`main`）基线对比：
   - **PR #1（`Add mul()`）通过**：即使 `main` 上本来就有 1 条失败测试，因为该 PR **新增失败为 0**，所以不会被历史欠账卡住。
   - **PR #2（`Add sub()`）不通过**：合并后**新增了 1 条失败测试**（`sub`），直接拦截。
   - `--dry-run` 模式**零平台写操作**，适合接入真实仓库前先安全验证。

## 接下来怎么安装

先预览（不写任何文件）：

```bash
node scripts/install-core.mjs --client all --lang zh-CN --dry-run
```

安装规则、钩子与工作流到 Claude Code、Antigravity、Codex、Cursor：

```bash
node scripts/install-core.mjs --client all --lang zh-CN
# 或安装默认英文精简规则：
node scripts/install-core.mjs --client all
```

继续阅读：

- 自托管 PR 门禁配置与安全模型：[gate/README.zh-CN.md](../gate/README.zh-CN.md)
- 3 人真实团队的早期数据与教训：[docs/early-results.zh-CN.md](early-results.zh-CN.md)
- 运行完整自测：`node scripts/verify-phaseleap.mjs`
