# PhaseLeap（AI 高效研发套件）

> 让 AI 开发发生质变：更快，也更好。为共享仓库里的 Claude Code、Codex、Antigravity、Cursor 提供工作规则、防护钩子和工作流。

[English](README.md) · **1 分钟亲眼体验**：`node demo/run-demo.mjs --lang zh-CN`（第 1 幕只需 Node + Git；第 2 幕需要 Docker 且首次构建镜像需联网，没有 Docker 时会跳过第 2 幕并提示——[说明](docs/demo.zh-CN.md)） · [早期真实数据](docs/early-results.zh-CN.md)

一套**工具无关、跨平台（Windows / macOS / Linux）**的套件，让 AI 编码代理在团队仓库里既快又不翻车。包含：

- **全局工作法**（决策分级、两次失败即止损、交付自证、worktree 纪律、主从编排、交接模板）——`rules/`。
- **`git-guard`**：PreToolUse 钩子，在代理执行前拦截或升级高风险 git 命令——`hooks/git-guard.mjs`。
- **开工预检**：只读的 SessionStart 钩子，告诉代理当前处境（分支、落后数、仓库钩子、脏文件）——`hooks/session-preflight.mjs`。
- **四客户端安装器**：Claude Code、Codex、Antigravity、Cursor——`scripts/install-core.mjs`。
- **带前缀的工作流**（命令、评审代理、PostgreSQL 技能）与**指南**——`workflows/`、`guides/`。
- **自测**：440+ 断言——`scripts/verify-phaseleap.mjs`。
- **`phaseleap-gate`**：自托管的 PR 必过检查执行器（先 AI 评审，再沙箱测试）——`gate/`。

全部是纯 Node.js（v18+；gate 需要 v20+）脚本，**零依赖**。

> 语言说明：全局规则（`rules/GLOBAL_RULES.md`、`rules/LESSONS_STARTER.md`）、Antigravity 插件入口以及钩子消息（`hooks/git-guard.mjs`、`hooks/session-preflight.mjs`）默认均为英文，可通过 `--lang zh-CN`、`phaseleap.config.json` 的 `"language": "zh-CN"` 或环境变量 `PHASELEAP_LANG=zh-CN`（钩子运行时覆盖）切换中文。指南和工作流目前仍为中文；欢迎贡献翻译（见 [CONTRIBUTING.md](CONTRIBUTING.md)）。

---

## 为什么客户端钩子不能代替门禁

`git-guard` 和开工预检运行在**开发者本机的 AI 客户端里**，目的是防**误操作**——比如代理 `git add -A` 把另一个窗口的半成品一起提交，或者直推 `main`。它们不是安全边界：

- 可以被绕过（换个 shell、换个客户端、git alias、shell 变量、`$(...)`）；
- Codex 和 Cursor 没有 PreToolUse 钩子，只能靠规则正文；
- 服务端不能信任客户端做的任何事。

**真正的门禁必须在服务端**：在 Git 托管平台把默认分支设为保护分支，要求 PR 与 CI 必过检查，凭据扫描和测试放在 CI 里跑。本套件是安全带，不是刹车。

---

## PR 门禁（`gate/`）

`phaseleap-gate` 就是一个可以自己托管的服务端检查。它跑在你掌控的一台机器上，轮询 GitHub 或 Gitee 的 open PR（不用 webhook，不开入站端口），在任何 PR 代码执行**之前**先做独立的 AI 评审，再在加固的 Docker 沙箱里对合并预览跑测试，并与目标分支对比。结论变成一条评论加上必过检查标记（GitHub 上以 GitHub App 身份发的 check run、Gitee 审查/测试标记）。它从不合并、从不部署。

从 [gate/README.zh-CN.md](gate/README.zh-CN.md) 开始：快速开始、配置参考、安全模型与局限、定时运行。

---

## 客户端支持矩阵

| 客户端 | 全局规则 | 安全钩子（`git-guard` + 预检） | 工作流 |
|---|---|---|---|
| **Claude Code** | `~/.claude/CLAUDE.md` 标记块导入 `@~/.phaseleap/rules/GLOBAL_RULES.md` | `~/.claude/settings.json` 原生 `PreToolUse` + `SessionStart`（含 `compact`） | `team-*` 命令、`team-code-reviewer` 代理、`team-pg-rules` 技能 |
| **Antigravity** | 插件 `phaseleap` 的 `rules/AGENTS.md` | 插件 `hooks.json` | `skills.json` 挂载 `~/.phaseleap/workflows/skills` |
| **Codex** | 规则正文内联写入 `$CODEX_HOME/AGENTS.md`（默认 `~/.codex/AGENTS.md`） | 无（靠规则正文 + 仓库自带 git 钩子） | `~/.agents/skills/team-*` |
| **Cursor** | 生成不含本机路径的 `~/.phaseleap/cursor/phaseleap.mdc` | 无（靠规则正文 + 仓库自带 git 钩子） | Cursor 原生读取仓库根 `AGENTS.md` |

---

## 安装 / 升级 / 卸载

前置：Git 与 Node.js v18+。三种启动方式等价：

```bash
# 任意系统
node scripts/install-core.mjs --client all --dry-run            # 预览，不写文件
node scripts/install-core.mjs --client all                      # 安装英文精简规则（默认）
node scripts/install-core.mjs --client all --lang zh-CN         # 安装中文规则
```

```powershell
# Windows（兼容默认执行策略 Restricted）
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Client all -DryRun
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Client all
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Client all -Lang zh-CN
```

```bash
# macOS / Linux（不依赖可执行位）
bash install.sh --client all --dry-run
bash install.sh --client all
bash install.sh --client all --lang zh-CN
```

参数：`--client all|claude,antigravity,codex,cursor`、`--lang en|zh-CN`（优先级：命令行 `--lang` > 配置 `language` > 已安装语言 > 默认 `en`；仓库自带 `phaseleap.config.json` 的默认值 `en` 视同未设置，已装中文要切英文请用 `--lang en`；安装后统一落成 `rules/GLOBAL_RULES.md` 与 `rules/LESSONS_STARTER.md`，不改变客户端导入路径）、`--dry-run`、`--home <dir>`（装到别的 home，自测用）、`--config <file>`（换配置文件）、`--uninstall`。

- **升级**：`git pull` 后重跑同一条命令，幂等。受管文件带 `team-` 前缀，标记块 `<!-- phaseleap:begin --> … <!-- phaseleap:end -->` 整段替换，受管钩子按 `.phaseleap/hooks/` 路径识别；你自己的命令、钩子与规则不会被动。升级默认保持当前已安装的规则语言（更早没有语言记录的老安装会保持 `zh-CN` 并打印提示），需要切换时显式传 `--lang en` 或 `--lang zh-CN`。
- **备份**：`settings.json`、`skills.json`、`CLAUDE.md`、`AGENTS.md` 有变化前先备份为 `<文件>.bak-<时间戳>`。
- **卸载**：`node scripts/install-core.mjs --client all --uninstall`（或 `install.ps1 -Uninstall`）。只移除安装器写入的内容，包括它创建且已变空的目录；`~/.phaseleap/local/` 与安装前已存在文件的 `.bak-*` 备份保留。`--client <名称> --uninstall` 只卸载该客户端。请用**安装时同一份配置**卸载。
- **个人文件**放 `~/.phaseleap/local/`（如 `lessons.local.md`）；该目录下 `rules/ hooks/ workflows/ guides/ cursor/` 由安装器管理，每次升级清空重建。
- 参数写错（如 `--dryrun`）或配置无效时以退出码 2 直接退出，不写任何文件。
- **Codex**：设置了 `CODEX_HOME` 就写 `$CODEX_HOME/AGENTS.md`，否则写 `~/.codex/AGENTS.md`。
- **Cursor**：把 `~/.phaseleap/cursor/phaseleap.mdc` 复制到仓库 `.cursor/rules/`，并把该路径加进仓库 `.git/info/exclude`；或把正文粘贴到 Cursor Settings → Rules → User Rules。
- **Antigravity**：插件 hook 用相对路径（Antigravity 以插件目录为 hook 的工作目录）。放行时输出 `{"decision":"allow"}`——协议要求 `decision` 必填，输出 `{}` 会被当成错误并阻断命令。

---

## `git-guard` 拦什么、问什么

按 `;`、`&&`、`||`、`|`、`&` 与换行分段，引号感知分词（引号内的字面量，如 commit message，不参与匹配）；跳过 git 全局选项（`-C`、`-c`、`--git-dir` 等）；递归判定 `bash -c` / `sh -c` / `pwsh -Command` / `cmd /c` 的字符串；`cd` / `pushd` / `Set-Location` 会改变后续段的解析目录。多段取最严。

**拒绝（deny）**——批量暂存 / 批量提交，最常见的「把别人 WIP 一起提交」路径：

- `git add` / `git stage` 带 `-A`、`--all`、`--no-ignore-removal`、`-u`、`--update`、`.`、`./`、`:/`（含 `-Av` 等组合短参与 `--` 之后的 `.`）；
- `git commit -a` / `--all`（含 `-am`、`-qa`、`-sam` 等组合短参）。

**询问（ask，Antigravity 为 `force_ask`）**：

1. `commit --no-verify` / `-n`、`push --no-verify`（跳过仓库钩子）；
2. `git -c core.hooksPath=…`，以及 `git config core.hooksPath` 设成配置 `hooksPath` 以外的值或 `--unset`；
3. 高危 push：force（`-f`、`--force*`、`+refspec`、`-fu` 等组合）、删远端 ref（`--delete`、`-d`、`:ref`）、tag（`--tags`、`--follow-tags`、`refs/tags/*`、本地已有的同名 tag、配置 `deployRefPrefixes` 前缀的 ref、含变量的 refspec）、`--mirror`、`--prune`、`--all`、`--branches`；
4. 推到**受保护分支**（配置 `protectedBranches`，默认 `main`、`master`）：显式 refspec，或裸 `git push` / `HEAD` 经 `symbolic-ref` 与 `@{push}` 解析出的真实目标；
5. 无法可靠判断时（输入解析失败、取不到命令、解析 push 目标时 git 失败）fail-safe 转询问。

**放行（allow）**：其余，例如 `git add src/a.py`、`git push -u origin feat/x`、`git push -n …`（dry run）。

已知限制：不展开 shell 变量、别名（含 `git alias.*`）、`$(...)` 命令替换，以及 `git add "$PWD"` 这类绝对路径批量暂存。这正是需要服务端门禁的原因。

## 开工预检报告什么

只读、不联网、7 秒时间预算：当前分支（识别空仓与 detached HEAD，在受保护分支上告警）、落后 `<remote>/HEAD`（或 `<remote>/<mainBranch>`）的提交数、`FETCH_HEAD` 距今多久、相对 upstream 的 ahead/behind（短分支 upstream 指向受保护分支时告警）、仓库钩子目录是否存在且 `core.hooksPath` 指向它（macOS/Linux 顺带查可执行位）、脏文件计数与 worktree 数。

---

## 定制

所有可调项集中在仓库根的 **`phaseleap.config.json`**。安装器先校验，再把解析后的配置写到 `~/.<id>/phaseleap.config.json` 与 Antigravity 插件目录，已安装的钩子从那里读取。改完重跑安装器即可。

| 键 | 默认值 | 含义 |
|---|---|---|
| `id` | `phaseleap` | 安装目录 `~/.<id>/`、标记块 `<!-- <id>:begin -->`、Antigravity 插件名、Cursor `.mdc` 文件名。修改前先卸载。 |
| `prefix` | `team-` | 安装的命令 / 代理 / 技能前缀。安装时改写文件名、目录名、frontmatter `name:` 与正文互相引用。不可为空。 |
| `language` | `en` | 规则与钩子消息语言（`en` 或 `zh-CN`），规则安装成 `rules/GLOBAL_RULES.md` 与 `rules/LESSONS_STARTER.md`。安装优先级：`--lang` > 配置 `language` > 已安装语言 > `en`（仓库自带 `phaseleap.config.json` 的默认值 `en` 视同未设置；已装中文要切英文请用 `--lang en` 或 `--config`）。钩子语言优先级：`PHASELEAP_LANG` > 已安装配置 `language` > `en`。 |
| `mainBranch` | `main` | 默认集成分支，用于预检提示与落后基线。 |
| `remote` | `origin` | 预检使用的远端名。 |
| `protectedBranches` | `["main", "master"]` | 推送到这些分支需确认；`*` 是简单通配，如 `release/*`。 |
| `hooksPath` | `.githooks` | 仓库期望的 `core.hooksPath`。设为 `""` 则关闭预检该项，且任何 `core.hooksPath` 修改都会询问。 |
| `deployRefPrefixes` | `["deploy-"]` | 视同发布 tag 的 ref 前缀（推送需确认）。 |
| `fetchStaleHours` | `24` | `FETCH_HEAD` 超过该小时数时预检告警。 |

其他方式：

- `--config <file>` 用另一份配置安装（如团队 fork 保持 `phaseleap.config.json` 不动，另放 `acme.config.json`）。
- 钩子也认环境变量 `PHASELEAP_CONFIG`（配置文件路径，优先级高于已安装的副本）与 `PHASELEAP_LANG`（`en` 或 `zh-CN`，覆盖钩子消息语言，优先级 `PHASELEAP_LANG` > 已安装配置 `language` > 默认 `en`）。
- 配置写坏不会让钩子崩溃：打印 stderr 警告并回落到默认值（默认值是更严格的选择）。
- 规则和工作流都是 Markdown：按团队需要改 `rules/GLOBAL_RULES.md`（或 `rules/GLOBAL_RULES.zh-CN.md`）、`rules/LESSONS_STARTER.md`（或 `.zh-CN.md`）与 `workflows/**` 后重跑安装器。

---

## 规则体积（Rules footprint）

`rules/GLOBAL_RULES.md` 每次会话都会进入上下文，因此精简正文能直接降低固定上下文开销。运行 `node scripts/rule-tokens.mjs` 查看当前体积（启发式估算：CJK 约 1 字符/token，非 CJK 约 4 字符/token，按 LF 归一化）：

| 文件 | 语言 | 字节数 (LF) | 字符数 | 估算 token |
|---|---|---:|---:|---:|
| `rules/GLOBAL_RULES.md` | en (默认) | 4429 | 4413 | 1104 |
| `rules/GLOBAL_RULES.zh-CN.md` | zh-CN | 6913 | 3341 | 2165 |
| `rules/LESSONS_STARTER.md` | en (默认) | 6444 | 6440 | 1610 |
| `rules/LESSONS_STARTER.zh-CN.md` | zh-CN | 6173 | 3345 | 1890 |

默认全局规则切换为英文精简版（12 条）后，单次会话固定开销**字节数下降 28.7%**、**估算 token 下降 43.3%**（相对 `zh-CN` / `aaabb92` 基线每次会话约省 937 token；最新数字以 `node scripts/rule-tokens.mjs` 为准）。`LESSONS_STARTER.md` 按需查阅，不随每次会话常驻上下文。

---

## 自测

```bash
node scripts/verify-phaseleap.mjs
```

必须以 `[ALL PASSED]` 结尾。全部在临时 HOME 与隔离的 git 配置里运行，不碰临时目录以外的任何文件。覆盖：

1. **开源守卫**：扫描每个文件与路径的结构性泄露（Windows/macOS/Linux 用户目录路径、IPv4、私钥头、邮箱、令牌形状串），以及（存在时）你本地、被 git 忽略的 `.oss-denylist.local` 里的词。
2. `install.sh` 与所有 `.mjs` 为 LF 换行。
3. 配置校验，安装器拒绝坏配置。
4. 安装器：严格参数、`--lang` 与配置 `language` 优先级、dry-run、两次安装幂等、升级覆盖、清理陈旧文件、备份、`CODEX_HOME`、Cursor `.mdc` 无本机路径、卸载回滚、规则 token 预算，以及完整的自定义配置往返（`id` + `prefix` 改名）。
5. `git-guard`：约 70 条命令 × 2 种协议、真实仓库 push 目标解析、fail-safe、自定义配置用例。
6. 预检：空仓、`hooksPath` 变体、落后数、`FETCH_HEAD` 时长、detached HEAD、非仓库目录、自定义配置。

### 自己的禁用词名单（只放本地）

绝不能公开的名字（公司、产品、人名、客户、内部仓库与主机名）放进仓库根的 **`.oss-denylist.local`**：明文，一行一个词，`#` 开头为注释，按不区分大小写的子串匹配每行文本与文件路径。该文件已被 git 忽略、也不参与扫描，只留在你的机器上。格式参照已提交的 `.oss-denylist` 模板。

没有本地名单时，自测照常跑通用形状检查并打印提示。已提交的 `.oss-denylist` 必须保持只有注释的模板（自测会检查）：公开的真实名单哪怕存成哈希，也能被暴力或字典反推，直接指回作者。CI 里可在跑自测前从机密变量写出本地名单。

---

## 目录

```text
phaseleap/
├── phaseleap.config.json            # 全部可调项（见「定制」）
├── rules/                          # GLOBAL_RULES.md（及 .zh-CN.md）、LESSONS_STARTER.md（及 .zh-CN.md）
├── hooks/
│   ├── git-guard.mjs               # PreToolUse Git 安全钩子（Claude Code + Antigravity 双协议）
│   ├── session-preflight.mjs       # SessionStart 只读预检
│   ├── phaseleap-config.mjs         # 共享配置加载 / 默认值 / 校验
│   └── antigravity-plugin/         # Antigravity 插件模板（AGENTS.md + AGENTS.zh-CN.md）
├── workflows/                      # commands/、agents/、skills/（按前缀安装）
├── guides/                         # worktree 并行 / 主从编排 / 独立评审 / 模型分档 / 知识文件化
├── demo/
│   └── run-demo.mjs                # 1 分钟交互演示（git-guard + 门禁 dry-run）
├── docs/                           # 上手演示说明与早期真实数据（.md / .zh-CN.md）
├── gate/                           # phaseleap-gate PR 检查执行器（gate.mjs、lib/、platforms/、docker/、examples/）
├── scripts/
│   ├── install-core.mjs            # 安装 / 升级 / 卸载
│   ├── rule-tokens.mjs             # 规则字节数与估算 token 体积对比
│   └── verify-phaseleap.mjs         # 自测
├── install.ps1 / install.sh        # 启动包装
└── .oss-denylist                   # 只含注释的模板；真实禁用词放 .oss-denylist.local（git 忽略）
```

## 仓库首日检查清单

1. 仓库自带 git 钩子时启用一次：`git config core.hooksPath .githooks`（或你配置的 `hooksPath`）。
2. 新开 AI 会话，确认能看到预检报告。
3. 读仓库的 `AGENTS.md` / `CONTRIBUTING.md`；仓库规则永远优先于全局工作法。
4. 用 worktree：`git worktree add ../<仓名>-<任务> -b feat/<任务> --no-track origin/main`，首次推送 `git push -u origin feat/<任务>`。
5. 服务端：保护默认分支，要求 PR 与 CI 必过检查。

## 许可证

[MIT](LICENSE)
