# PhaseLeap（Antigravity 插件入口）

本插件由 `phaseleap` 安装器自动部署，提供全局研发工作法、Git 并发守卫与开工预检。

## 1. 全局工作法

@[PhaseLeap Global Rules](__PHASELEAP_HOME__/rules/GLOBAL_RULES.md)

- 若上方 `@[...]` 未自动展开，开工前请先读取 `__PHASELEAP_HOME__/rules/GLOBAL_RULES.md`。
- 涉及具体仓库任务时，务必先读取当前仓库的 `AGENTS.md` 与 `CONTRIBUTING.md`（项目级红线与 PR 规则优先级高于本全局工作法）。

## 2. 避坑起步库

- 遇到跨平台编码、前后端联调、PG SQL、Git 并发或 LLM 输出解析等已知问题域时，可查阅 `__PHASELEAP_HOME__/rules/LESSONS_STARTER.md`。

## 3. 已挂载 Hooks

- `PreToolUse` (`run_command`)：`scripts/git-guard.mjs`（deny 批量暂存 `git add -A/-u/.`、`git commit -a` 及其组合短参；对 `--no-verify`、force push、删远端分支、`--tags`/`tags/*`/发布前缀 ref（默认 `deploy-*`）/本地已有的同名 tag、直推受保护分支（默认 `main`/`master`，含裸 `git push` / `HEAD` 解析出的真实目标）返回 `force_ask`；取不到命令时 fail-safe 转 `force_ask`）。
- `SessionStart`：`scripts/session-preflight.mjs`（只读：仓库钩子目录是否启用、当前分支/空仓/detached HEAD、落后主干提交数、`FETCH_HEAD` 是否过旧、工作区脏状态；不联网）。
- 分支名、钩子目录等取自本插件目录下的 `phaseleap.config.json`（由安装器写入）。
- 本地 hook 只减少误操作，不是门禁；服务端门禁以仓库 CI 必过检查与托管平台的保护分支为准。
