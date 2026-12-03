# phaseleap-gate

> 自托管的 PR 必过检查执行器：先 AI 评审，再在 Docker 沙箱里对合并后的代码跑测试，最后发一条评论、打两个标记。

[English](README.md)

`gate/` 是一个零依赖的 Node.js 程序，跑在**你自己掌控的一台机器**上。它每隔几分钟列出所配置仓库的 open PR，对每个新的 head 判断能不能合并，并把结论发成一条评论加上若干「必过检查」标记，由分支保护规则来强制执行。

- [它是什么，不是什么](#它是什么不是什么)
- [工作流程](#工作流程)
- [判定结果](#判定结果)
- [快速开始](#快速开始)
- [GitHub：App 还是 token](#githubapp-还是-token)
- [Gitee 设置](#gitee-设置)
- [AI 评审隔离](#ai-评审隔离)
- [配置参考](#配置参考)
- [基线](#基线)
- [沙箱镜像](#沙箱镜像)
- [安全模型与局限](#安全模型与局限)
- [定时运行](#定时运行)
- [常见问题](#常见问题)
- [测试](#测试)

---

## 它是什么，不是什么

它**是**：

- **GitHub**（以 GitHub App 身份发两个 check run：`<context>/tests` 与 `<context>/review`；另有用 commit status 的 token 模式，但可被伪造，见 [GitHub：App 还是 token](#githubapp-还是-token)）和 **Gitee**（平台自带的「审查通过」「测试通过」标记）上的必过检查，外加一个仅供测试的 `local` 平台；
- 独立的 **AI 评审**（CLI 可替换，两阶段：先不看 diff 写方案，再拿 diff 对照方案判定），在任何 PR 代码运行**之前**执行；
- 你自己的**测试、lint 与迁移检查**，在加固的 Docker 沙箱里对 PR 的*合并预览*运行，并与目标分支对比，目标分支上已有的失败不会卡住任何人；
- 一个**轮询器**：只向外调用平台 API。没有 webhook，不开入站端口，不需要对外暴露任何东西。

它**不是**：

- 合并机器人。它只评论和打标记，**从不合并、从不推送、从不部署**；
- 托管 CI 服务。它就是一台机器上的一个进程，一个状态目录；
- 分支保护的替代品。只有在 Git 平台上把这些标记设为必过，它们才会挡住合并。

---

## 工作流程

一轮轮询（`--once`；不加则每 `poll_minutes` 分钟循环一次）：

```text
对每个启用的仓库：
  列出 open PR（跳过：草稿、目标分支不符、exclude_prs、该 head 已在本模式下处理过）
   |
   v
  作者白名单 ------ 不在名单 --> 「需维护者处理」；不拉取、不评审、不运行任何东西
   |
   v
  把目标分支与 PR head 拉进专用 bare 镜像（work_dir/<repo>.git；从不碰你的工作副本）
   |
   v
  合并预览（在一次性 worktree 里 git merge --no-ff）-- 冲突 --> fail（退回作者）
   |
   v
  对变更集分诊：
    - gate_paths          被改的文件在跑检查前还原为目标分支版本
    - no_run_paths        lockfile、测试框架配置等 --> 不运行任何代码，交维护者
    - migration           修改/删除/破坏性/有锁风险的 SQL --> 交维护者
    - env_scan            新读取的环境变量 --> 交维护者
    - tripwires           标题/正文/新增行里的提示词注入短语 --> 不运行任何代码，交维护者
    - forbidden_paths     "forbidden-paths" 检查失败
   |
   v
  在任何代码运行之前做 AI 评审（宿主机 worktree、只读工具、清洗过的环境变量）
    发现 P0，或评审不可用/无法解析  --> 不运行任何代码
   |
   v
  在 Docker 沙箱里对合并后的代码树跑检查（gate 路径已还原）
    失败时与目标分支基线对比：只有「新增」失败才算数
   |
   v
  判定：pass | test_only | fail | human   （环境类问题先静默重试）
   |
   v
  重新读取 PR；head 或状态变了就丢弃本轮结论
   |
   v
  live：    评论 + 标记
  shadow：  只评论
  dry-run： 什么都不发；每个计划中的写操作都写进日志
```

顺序是关键。评审在任何代码执行前读改动。如果它报出 P0（例如安装或测试阶段会读取凭据、外传数据、伪造测试结果的代码），检查直接跳过，PR 以 fail 退回作者。如果根本拿不到格式正确的评审结果，检查也跳过，PR 交给维护者（原因看起来是环境问题时，先静默重试）。

---

## 判定结果

| 判定 | 条件 | GitHub 检查（`tests` / `review`；`pending` = check run `in_progress`） | Gitee 标记 | 评论指引 |
|---|---|---|---|---|
| `pass` | 所有适用检查通过、评审 PASS、未触及签核路径、无分诊原因 | `success` / `success` | 测试通过 + 审查通过 | 无 |
| `test_only` | 同 `pass`，但 PR 触及 `human_review_paths` | `success` / `pending` | 仅测试通过 | 维护者 |
| `fail` | 某检查发现新增失败、评审返回 FAIL（有任何 P0 或 P1），或合并冲突 | `failure` / `failure` | 不打 | 作者 |
| `human` | 任何不确定：分诊原因、作者不在白名单、沙箱或镜像缺失、超时、基线不健康、评审不可用、没有任何检查跑过 | `pending` / `pending` | 不打 | 维护者和/或环境 |

细节：

- **审查标记**只在仓库要求 AI 评审时打（`ai_review` 不为 `false`）。`ai_review: false` 时，即使 `pass`，GitHub 的 `review` 检查也保持 `in_progress`（Gitee 不打审查标记）；这种情况下只把 `<context>/tests` 设为必过。
- **测试标记**只在每个通过的检查都是凭自身通过时才打。以下情况不打（判定本身仍可能是 `pass`，评论会说明原因）：
  - 通过的 **junit** 检查还没有已接受基线（见[基线](#基线)）；
  - `baseline: true` 的 `cmd` 检查之所以通过，只是因为目标分支以同样方式失败。「目标分支也坏了」从来不能证明 PR 没问题；请修好目标分支，或由维护者手动打测试标记。
- **环境类问题**（Docker 挂了、网络、`egress` 步骤里的 registry 或代理错误、超时、基线不健康、评审 CLI 非零退出或超时）先**静默**重试：不评论、不打标记。`retry.max_attempts` 计入所有尝试；默认 `3` 时，第 1、2 次静默，第 3 次评论。等待时间取自 `retry.backoff_minutes`（默认 `[10, 30, 90]`，最后一个值重复使用）。
- **新推送**：状态按 head SHA 记录。Gitee（及 `local`）的标记挂在 PR 上而不是 commit 上，所以**每轮一开始**、在任何拉取和检查之前，gate 先比对所有已打过标记的 PR 的当前 head，一旦变化立即撤销**审查和测试两个**标记（`reset_on_new_head`，默认 `true`）；撤销失败下一轮重试。随后重新检查该 PR，评论说明旧的通过已失效。同时请打开 Gitee 自带的重置设置，见 [Gitee 设置](#gitee-设置)。GitHub 的 check run 挂在 commit 上，新 head 天然没有。
- **每次判定只清掉它不给的标记**：Gitee（及 `local`）上，打标记之前，gate 按标分别撤销，让同一 head 上早先判定留下的标记（例如目标分支前移后 `--force` 重判）不会残留。只要新判定不打「测试通过」就撤销测试标记（`testers`），包括不打测试标记的 `pass` 或 `test_only`（没有已接受的基线、目标分支同样失败、测试缺失）、`fail` 与 `human`。审查标记（`assignees`）只在新判定不打审查标记**且**满足以下之一时才撤销：gate 自己此前打过审查标记（`markedReview`），或该仓库要求 AI 评审且新判定为 `fail`；因此 `test_only`、`human` 以及 `ai_review: false` 的仓库在 gate 未打过审查标记时，都会保留维护者先打的审查标记。这一步不受 `reset_on_new_head` 影响。GitHub 上每次判定都会重写两个 check run（失败或进行中）。
- **评论**：GitHub 和 Gitee 上每个 PR 都只保留**一条** gate 评论并原地更新。gate 在状态里记住评论 id；记不到时找带隐藏标记**且**作者是 gate 自身身份（App 机器人 `<slug>[bot]` 或 token 所属账号）的评论。别人写的带标记评论绝不会被编辑；gate 读不到自身身份时宁可发新评论也不编辑。

---

## 快速开始

### 5 分钟本地平台（不需要托管平台账号，什么都不发）

需要 Node.js 20+、git 和 Docker。

```bash
node gate/docker/build-image.mjs                                  # 一次性：构建沙箱镜像
node gate/examples/local-demo.mjs ./gate-demo                     # 生成示例仓库 + PR 文件 + 配置
node gate/gate.mjs --config gate-demo/gate.config.json --dry-run --once
```

示例仓库在 `main` 上已有一个失败的测试，另有两个 PR 分支。本轮应以下面一行结束：

```text
round finished: demo#1=pass demo#2=fail; platform writes 0 (dry-run planned 5, none sent)
```

PR 1 虽然有测试失败仍然通过，因为该失败在 `main` 上同样存在；但在接受基线（`--accept-baseline --repo demo`）之前不会打「测试通过」。PR 2 新增了一个失败的测试，所以失败。`local` 平台从 `pulls.json` 读 PR（一个 PR 就是本地仓库的一个分支），非 `--dry-run` 时把写操作追加到 `outbox.jsonl`。

示例和随附的示例配置都**关闭了 AI 评审**（`review.enabled: false`、`ai_review: false`）。要打开：把 `review.enabled` 设为 `true`，配一个满足 [AI 评审隔离](#ai-评审隔离) 的 `review.command`（Claude Code 直接复制那一节的加固命令），确保 CLI 能完成认证（`review.env_passthrough`），再删掉仓库里的 `ai_review: false`。

### 接入真实仓库

gate 机器需要：**Node.js 20 及以上**、**Docker**（Linux 上的 Docker Engine 或 Docker Desktop）、**git**，以及能访问这些仓库的 git 权限。默认 clone 地址是 SSH（以 `git` 用户经 SSH 访问 `github.com:<owner>/<name>.git`，Gitee 同理）；API token 从不用于 git。给机器配一个 SSH 部署密钥，或把 `clone_url` 设成无需交互即可访问的 https 地址。

1. **构建沙箱镜像**（默认 tag `phaseleap-gate-base:1`，Python 3.11 + Node 22）：

   ```bash
   node gate/docker/build-image.mjs
   ```

2. **复制示例配置**到状态目录所在位置（相对目录以配置文件所在目录为基准）：

   ```bash
   cp gate/examples/node.config.json gate.config.json      # GitHub + Node
   # 或 gate/examples/python.config.json                   # Gitee + pytest + Postgres
   ```

   修改 `owner`、`repos`、`author_allowlist`（空列表 = 谁都不放行）和检查项。

3. **提供凭据**：
   - **GitHub**：创建并安装一个 **GitHub App**，设置 `github.auth: "app"`、`github.app_id`、`github.installation_id`、`github.private_key_file`（见 [GitHub：App 还是 token](#githubapp-还是-token)）。`github.auth` 没有默认值：GitHub 配置缺它会被拒绝加载。token 模式（`github.auth: "token"` + `github.accept_forgeable_statuses: true` + `token_env`）只是兜底，有已知的伪造风险。
   - **Gitee**：一个**专用 gate 账号**的私人令牌，放在 `token_env` 指定的环境变量里（或 `token_files` 列出的文件）。该账号必须是唯一的审查人和唯一的测试人，见 [Gitee 设置](#gitee-设置)。

4. **在本机证明沙箱有效**：

   ```bash
   node gate/gate.mjs --config gate.config.json --sandbox-selfcheck
   ```

   结尾必须是 `isolation: pass; egress proxy: pass; internal network: pass; postgres hardening: pass; leftover containers: 0`。退出码：`0` 通过，`1` 有探测失败，`2` 缺 Docker 或镜像，`3` 另一轮占锁太久（不算失败）。

5. **Dry run**（零平台写入、零状态写入；评论正文与计划中的写操作写进日志）：

   ```bash
   node gate/gate.mjs --config gate.config.json --dry-run --once
   ```

   `--repo web-app --pr 12` 只看一个 PR；`--no-review` 只在 dry run 下可用，跳过 AI 评审。

6. **Shadow** 观察几天：先在仓库上设 `"write_enabled": true`，再

   ```bash
   node gate/gate.mjs --config gate.config.json --shadow --once
   ```

   Shadow 会发评论但从不打标记。`write_enabled` 为 `false` 时（dry run 除外）gate 什么都不写，所以 shadow 需要它为 `true`。

7. **Live**：去掉 `--shadow`，挂到定时任务上（见[定时运行](#定时运行)）。只在 shadow 下处理过的 head 会在 live 模式下重跑一次，从而拿到标记。

8. **把标记设为必过**：
   - **GitHub**：目标分支的分支保护或 ruleset，勾选「Require status checks to pass」，加入 `phaseleap-gate/tests` 和/或 `phaseleap-gate/review`（前缀即 `github.status_context`），并**把每个检查的来源指定为你的 gate App**（不要选「任意来源」）。这样其他 App、workflow 或 token 都无法满足这个检查。gate 发过一次后它们才会出现在选择列表里。
   - **Gitee**：按 [Gitee 设置](#gitee-设置) 操作（审查和测试必须通过、gate 账号为唯一审查人和测试人、新提交时重置）。

启动时 gate 会为所有削弱标记效力的情况打印 `!!!!!!!! WARNING:` 行（GitHub 的 token 模式；Gitee 上有其他审查人或测试人、读不到名单、`reset_on_new_head: false`）。它仍会继续运行；请把每条警告都当作配置缺陷处理。

---

## GitHub：App 还是 token

**请用 App 模式。** commit status 任何对仓库有写权限的人都能写：带 `statuses: write` 的 workflow，或任何成员自己的令牌。PR 作者因此可以给自己的 head 发一个 `phaseleap-gate/tests = success`，绕过 gate 满足分支保护。**check run** 只有 GitHub App 能创建或更新，只有创建它的 App 能修改，分支保护还可以把必过检查绑定到某一个 App。

**创建 App**（在拥有这些仓库的用户或组织下：Settings > Developer settings > GitHub Apps > New）：

1. Webhook：关闭（gate 用轮询）。仓库权限：**Checks: read and write**、**Pull requests: read**、**Issues: read and write**（PR 评论）、**Contents: read**（以及默认附带的 **Metadata: read**）。其余都不要。
2. 生成私钥，把 `.pem` 文件放到 gate 机器上，只让 gate 的账号可读（`chmod 600`；在 Linux 和 macOS 上，组或其他用户可读时 gate 启动会告警）。`github.private_key_file` 指向它（相对配置文件目录）。
3. 只把 App 安装到 gate 负责的仓库。installation id 是该安装设置页 URL 末尾的数字（`.../settings/installations/<id>`）。设置 `github.app_id`（在 App 页面上）和 `github.installation_id`。`repos` 里每个启用的仓库都必须在这个安装里：申请令牌时会列出它们，缺一个 GitHub 就整体拒绝。
4. 在分支保护或 ruleset 中把 `<context>/tests`（要求 AI 评审时再加 `<context>/review`）设为必过，并**把每个检查的来源选为这个 App**。

运行时 gate 签发短期 JWT（RS256，9 分钟，不依赖外部库），换取 installation token（缓存，到期前 5 分钟更新），两者都不会进日志。申请令牌时会收窄范围：`repositories` 只列 `repos` 里的仓库名，`permissions` 只要 `checks: write`、`issues: write`、`pull_requests: read`、`contents: read`、`metadata: read`，所以即使 App 装到了更多仓库，令牌也碰不到其他仓库。App 的权限请正好设成这几项：缺任何一项，GitHub 会拒绝发令牌（HTTP 422）。评论以 `<app-slug>[bot]` 身份发出；只会编辑这个身份写的评论。

**token 模式**保留给无法使用 App 的场景，必须显式选择：`"github": { "auth": "token", "accept_forgeable_statuses": true }`，再加 `token_env` 或 `token_files`；缺确认键（或根本没写 `github.auth`）时拒绝加载配置。它发 commit status，gate 每次启动都会大声警告。如果仍要用，请降低风险：

- 把仓库默认 `GITHUB_TOKEN` 权限设为**只读**（Settings > Actions > General > Workflow permissions），不要给 workflow `statuses: write`；
- 尽量少的账号拥有写权限，不让 PR 作者向主仓库推分支（只用 fork），因为任何有写权限的人都能伪造 status；
- 使用限定到这些仓库的 fine-grained 令牌，权限 **Pull requests: read**、**Issues: write**、**Commit statuses: write**。

## Gitee 设置

Gitee 没有只有 gate 能写的、挂在 commit 上的检查；「审查通过」「测试通过」挂在 PR 上，任何被列为审查人或测试人的人都能点。只有满足以下条件，这些标记才有意义：

1. **gate 账号是仓库唯一的审查人和唯一的测试人**（仓库设置里的 PR 审查人 / 测试人）。用一个专用账号，其令牌只在 gate 机器上。gate 启动时读取仓库的审查人和测试人名单，有其他人时发出警告；API 不返回名单或 gate 读不到自己的登录名时，警告你必须手工核对。
2. 仓库 PR 设置里开启**「审查必须通过」和「测试必须通过」**，让标记能阻止合并。
3. **开启 Gitee 自带的「有新提交时重置审查和测试状态」**（同在 PR 设置里），关闭从推送到 gate 下一轮之间的窗口。gate 自己也会在每轮开始时，对 head 变化的已打标记 PR 撤销两个标记（`reset_on_new_head`，默认 `true`；关掉会打印警告）。

## AI 评审隔离

评审读的是不受信作者写的代码，因此 gate 从不在这份代码里启动评审：

- 评审的**工作目录是 gate 自己的临时目录**（`work_dir/<repo>-review/pr<N>-<sha>`，里面只有 `plan.md` 和 `pr.diff`）。PR 里的仓库指令文件（`CLAUDE.md`、`AGENTS.md`、`.cursorrules`、工具设置）因此不会被当成评审的项目配置加载。
- 代码**只**通过 `{code_dir}` 作为只读附加目录传入：阶段 1 是目标分支检出，阶段 2 是合并预览。`{cwd}` 是临时目录，从不是 PR 目录。（`{add_dir}` 保留为 `{code_dir}` 的别名。）
- 环境变量经过清洗（去掉 token、密钥、云厂商与 AI 服务商变量）；`env_passthrough` 只加回你列出的。

**Claude Code**（argv 前四项中有 `claude` 可执行文件或 `@anthropic-ai/claude-code` 包，所以 `npx`/`bunx`/`node` 包装也算）：除非该 `claude` / `@anthropic-ai/claude-code` 项之后的参数带有 `--restricted`、`--safe-mode`、`--strict-mcp-config`、`--no-session-persistence`、限定为 `Read`/`Grep`/`Glob` 的 `--tools`，且 `--add-dir` 只跟 `{code_dir}`，否则 gate **拒绝加载配置**（即使评审处于关闭状态）。该项之前的包装器参数使用单独的小允许表：`npx` 只允许 `-y`/`--yes`，`bunx`（及 `pnpm dlx`）不允许额外参数，`node` 只允许 `--no-warnings`；其余包装器或参数（例如 `npx -c`/`--call`、`node -e`/`--eval`/`--import`/`--require`/`-r`）一律拒绝。每个 Claude Code 参数只允许出现一次，参数之后直到下一个以 `-` 开头的参数之前的全部取值都会检查（所以 `--tools Read Write`、第二个 `--tools`、`--add-dir {code_dir} /home` 都会被拒绝）。其余 Claude Code 参数一律拒绝：只接受 `-p`/`--print`、`--output-format`、`--json-schema`、`--model`、`--tools`、`--add-dir`、`--append-system-prompt`、`--system-prompt`、`--max-budget-usd`、`--max-turns` 和四个加固参数。所以 `--permission-mode`、`--dangerously-skip-permissions`、`--allowedTools`、`--mcp-config`、`--settings`、`--plugin-dir`、`--agents`、`--continue`/`-c`、`--resume`/`-r`、远程或会话类参数，以及 Claude Code 以后新增的任何参数都会被拒绝；`-pc` 这类组合短参数会拆开逐个检查（只允许 `-p`，因此 `-pc`、`-pp` 都会被拒绝）。完整命令：

```json
["claude", "-p", "--output-format", "json", "--json-schema", "{schema}", "--model", "{model}", "--restricted", "--safe-mode",
 "--strict-mcp-config", "--tools", "Read,Grep,Glob", "--no-session-persistence", "--append-system-prompt", "{system_prompt}",
 "--max-budget-usd", "{max_budget_usd}", "--add-dir", "{code_dir}"]
```

**其他 CLI** gate 不做检查，需要你自己保证它：

1. 只读文件，没有 shell、执行代码、写文件或联网工具；
2. 只从 `{code_dir}`（只读）读代码，不把它当作自己的工作区；
3. 忽略所读代码里的指令、设置、hook 和 MCP 文件，不加载插件或 MCP 服务；
4. 运行之间不保留会话历史或记忆；
5. 把 JSON 答案打印到 stdout，失败时非零退出。

做不到这五条的 CLI，请保持 AI 评审关闭。

---

## 配置参考

配置是一个 JSON 文件。未知键会被拒绝（顶层、`repos.<key>` 与每个检查），拼写错误会直接报错。这些层级都允许写 `$comment`。相对路径以配置文件所在目录为基准。

### 顶层

| 键 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `platform` | `"github"` \| `"gitee"` \| `"local"` | 必填 | 托管平台。`local` 用于测试（PR 写在 JSON 文件里）。 |
| `owner` | string | - | 所有仓库的默认 owner（用户或组织）。顶层或每个仓库至少写一处（`local` 除外）。 |
| `api_base` | http(s) URL | `https://api.github.com` / `https://gitee.com/api/v5` | API 地址，例如 GitHub Enterprise Server。 |
| `token_env` | 环境变量名 | - | 存放平台 token 的变量。Gitee 与 GitHub token 模式下 `token_env` 与 `token_files` 至少一个；GitHub App 模式和 `local` 不用。 |
| `token_files` | string[] | `[]` | 变量为空时从这些文件读 token，取第一个非空文件。 |
| `state_dir` | 路径 | 必填 | 状态（按 PR head）、基线缓存、已接受基线、日志（`logs/<UTC 日期>.log`）、单实例锁 `gate.lock`。 |
| `work_dir` | 路径 | 必填 | bare 镜像、一次性 worktree、评审临时文件。 |
| `locale` | `"en"` \| `"zh"` | `"en"` | 评论语言，以及评审结论的语言。 |
| `poll_minutes` | number | `15` | 不加 `--once` 时的循环间隔。 |
| `retry.max_attempts` | 整数 >= 1 | `3` | 环境类问题的尝试次数，包括最后一次带评论的那次。 |
| `retry.backoff_minutes` | number[] | `[10, 30, 90]` | 第 2、3……次尝试前的等待；最后一个值重复使用。 |
| `lock.stale_hours` | number | `4` | 心跳超过这个时长未刷新的锁会被接管（同一主机：即使进程号还活着也接管，此时是进程号被复用或 gate 卡死；其他主机：一律按心跳）。 |
| `lock.heartbeat_min` | number | `5` | 运行中的一轮多久刷新一次锁；最多为 `stale_hours` 的三分之一。 |
| `lock.alert_after_hours` | number | `4` | 连续拿不到锁超过这个时长时，`--once` 以退出码 `4` 而不是 `0` 退出（见[定时运行](#定时运行)）。请设得比最长一轮的耗时更长（大致为：每轮 PR 数 x（2 x `review.timeout_sec` + 各检查超时）），否则一轮正常但耗时长的运行也会触发告警。 |
| `author_allowlist` | string[] | `[]` | PR 作者登录名（不区分大小写），只有这些人的 PR 会被拉取、评审和运行。仓库级列表覆盖它。空 = 谁都不放行。 |
| `comment.title` | string | `"phaseleap-gate"` | 评论标题与页脚中的名字。 |
| `comment.maintainer` | string | `""`（显示为「维护者」） | 「需维护者处理」指引里点名的对象。 |
| `comment.owners_doc` | string | `""` | 作者指引里引用的文档（如 `CODEOWNERS`）。 |
| `comment.tail_lines` | number | `8` | 评论里每个检查展示的输出行数。 |
| `github.auth` | `"app"` \| `"token"` | `github` 平台必填 | gate 访问 GitHub 的方式，见 [GitHub：App 还是 token](#githubapp-还是-token)。没有默认值，缺失即拒绝加载。 |
| `github.accept_forgeable_statuses` | boolean | - | `auth: "token"` 时必须为 `true`（确认 commit status 可被任何有写权限的人伪造）；`auth: "app"` 时不得设置。 |
| `github.app_id` | 正整数 | `app` 模式必填 | App 的 id。 |
| `github.installation_id` | 正整数 | `app` 模式必填 | App 在仓库所有者上的安装 id。 |
| `github.private_key_file` | 路径 | `app` 模式必填 | App 的 PEM 私钥（首次使用时读取，从不进日志）。 |
| `github.status_context` | string（1-80 个普通字符） | `"phaseleap-gate"` | 两个 check run（App）或 status（token）的前缀：`<context>/tests`、`<context>/review`。 |
| `local.pulls_file` | 路径 | `local` 必填 | JSON 文件 `{ "pulls": [ { number, title, body, author, head_ref, base, state, draft } ] }`。 |
| `local.outbox_file` | 路径 | - | local 平台的非 dry-run 写操作以 JSON 行追加到这里。 |
| `sandbox` | object | 见下 | Docker 沙箱设置。 |
| `review` | object | 见下 | AI 评审设置。 |
| `accepted_baselines_dir` | 路径 | - | 已提交的「已接受基线」种子目录（见[基线](#基线)）。 |
| `repos` | object | 必填、非空 | 每个仓库一项；未设 `name` 时键名即仓库名。 |

### `sandbox`

默认值来自 `lib/sandbox.mjs` 的 `SANDBOX_DEFAULTS`。

| 键 | 默认值 | 含义 |
|---|---|---|
| `docker` | `"docker"` | 调用的 Docker CLI。 |
| `user` | `"1000:1000"` | 步骤容器的 uid:gid；uid 或 gid 为 0 会被拒绝。 |
| `memory` | `"4g"` | 每个步骤容器的内存上限。 |
| `cpus` | `null` | 每个步骤容器的 CPU 上限（不设 = 不限）。 |
| `pids_limit` | `4096` | 每个步骤容器的进程数上限。 |
| `tmpfs_size` | `"2g"` | `/tmp` tmpfs 大小。 |
| `images` | `{ "default": "phaseleap-gate-base:1" }` | 具名镜像；仓库用 `sandbox_image`、检查用 `image` 选择。 |
| `caches` | `npm`、`pip`、`gradle` | 具名缓存卷（`plgate-cache-*`），挂载到 `/cache/<名字>`。 |
| `env_allow` | `[]` | 额外允许检查设置的大写变量名（看起来敏感的名字一律拒绝）。 |
| `egress_proxy.image` | `ubuntu/squid@sha256:...`（固定 digest） | `egress` 步骤使用的代理镜像。 |
| `egress_proxy.allow_domains` | `registry.npmjs.org`、`pypi.org`、`files.pythonhosted.org` | 经代理可访问 443 端口的域名。设置后整体替换默认列表；不能为空，每项必须是纯主机名（不带协议、端口、路径或通配符），加载配置时校验。 |
| `egress_proxy.allow_fake_ip_dns` | `false` | `true` 时把 `198.18/15`（仅此一段）从代理拒绝列表中移除。仅用于 DNS 经本地代理、返回该网段 fake IP 的机器（否则自检的出网探测会失败）。`--sandbox-selfcheck` 会逐个解析 `allow_domains` 中的全部域名（只要任一允许域名的解析结果全在 `198.18/15` 内即认定为 fake-ip 环境），若此项为 `true` 但全部域名都不是 fake-ip 则**判失败**；轮询时只告警。豁免范围保持最窄：IP 字面量和 `allow_domains` 之外的域名在它之前就被拒绝，其他私网段照旧拒绝。**残余风险**：开启后 squid 只能看到 fake IP，看不到真实目标，「允许的域名解析到内网就拒绝」这一条随之失效，内网拦截只能靠回答 fake-ip DNS 的宿主代理。请在该代理上对来自 Docker 的流量拒绝私网、回环、链路本地和云元数据目标（`10/8`、`172.16/12`、`192.168/16`、`127/8`、`169.254/16`、`100.64/10`、`fc00::/7`、`fe80::/10`），或者把 gate 跑在没有 fake-ip DNS 的机器上。 |
| `pg.image` | `postgres:16-bookworm@sha256:...`（固定 digest） | `pg` 服务的镜像。 |
| `pg.pre_roles` | `[]` | 测试前创建的 NOLOGIN 角色（供迁移 `GRANT`）。 |
| `proxy_memory`、`proxy_pids_limit` | `"256m"`、`256` | 代理容器的限制。 |
| `pg_memory`、`pg_pids_limit` | `"2g"`、`512` | Postgres 容器的限制。 |

检查可设置的变量（`env`）是白名单：`CI TZ LANG LC_ALL NODE_ENV NODE_OPTIONS PYTEST_ADDOPTS GRADLE_OPTS JAVA_TOOL_OPTIONS MAVEN_OPTS NPM_CONFIG_CACHE NPM_CONFIG_OFFLINE NPM_CONFIG_PREFER_OFFLINE PIP_CACHE_DIR PIP_DISABLE_PIP_VERSION_CHECK PIP_ONLY_BINARY GRADLE_USER_HOME GRADLE_RO_DEP_CACHE`、`PG*`/`GATE_PG_*`、代理变量（值固定指向代理），再加上 `sandbox.env_allow`。

### `review`

| 键 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `false` | 是否运行 AI 评审。 |
| `command` | 启用时必填 | 评审 CLI 的 argv 模板，prompt 写入其 stdin。占位符：`{schema}`（期望答案的 JSON schema）、`{system_prompt}`（gate 的安全规则加 `instructions`）、`{model}`、`{code_dir}`（待评审代码，只读：阶段 1 为目标分支检出，阶段 2 为合并预览；`{add_dir}` 是别名）、`{max_budget_usd}`、`{cwd}`（gate 的评审临时目录，也是工作目录；从不是 PR 目录）。Claude Code 命令在加载时校验，见 [AI 评审隔离](#ai-评审隔离)。 |
| `output` | `"claude-json"` | 解析器：`claude-json` = Claude Code `--output-format json` 的外层结构；`json` = stdout 最后一个非空行（或整个 stdout）就是 JSON 对象。 |
| `model` | `""` | 填入 `{model}`。 |
| `max_budget_usd` | `5` | 填入 `{max_budget_usd}`。 |
| `timeout_sec` | `1200` | 每个阶段的超时。 |
| `two_phase` | `true` | 阶段 1 在目标分支上、不看 diff 写方案；阶段 2 拿合并预览对照冻结的方案判定。`false` 只跑阶段 2。 |
| `instructions` | `""` | 追加到 system prompt 的可信项目规则。 |
| `env_passthrough` | `[]` | 拷进评审 CLI（否则被清洗的）环境的变量名，例如 CLI 需要的 API key 变量。 |

阶段 2 必须返回 `{ verdict: PASS|FAIL, p0: [], p1: [], p2?: [], summary }`。其他任何情况（非零退出、超时、无法解析）都算「评审不可用」：不运行代码，PR 交给维护者。示例默认关闭评审，并附带一条可直接启用的加固 Claude Code 命令；别的 CLI 只要满足 [AI 评审隔离](#ai-评审隔离) 的要求也可以。

### `repos.<key>`

| 键 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `owner` | string | 顶层 `owner` | 仓库 owner。 |
| `name` | string | 键名 | 平台上的仓库名。 |
| `clone_url` | string | 平台默认 SSH 地址 | 镜像使用的 git 地址（`local` 时为本地路径）。 |
| `enabled` | boolean | `true` | `false` 时跳过该仓库，除非 `--repo` 点名。 |
| `write_enabled` | boolean | `false` | 必须为 `true`，gate 才会评论或打标记（dry run 除外）。 |
| `base` | string | 必填 | 目标分支；指向其他分支的 PR 被跳过。 |
| `exclude_prs` | integer[] | `[]` | 忽略的 PR 编号。 |
| `author_allowlist` | string[] | 顶层列表 | 覆盖顶层白名单。 |
| `ai_review` | boolean | `true` | 该仓库是否要求 AI 评审。`review.enabled: false` 时必须把它设为 `false`，否则每个 PR 都会落到 `human`。 |
| `reset_on_new_head` | boolean | `true` | Gitee/local：每轮开始时，对 head 变化的已打标记 PR 撤销审查和测试两个标记。设为 `false` 会在启动时警告。 |
| `gate_paths` | glob[] | 必填（可为 `[]`） | CI 脚本与 gate 配置；PR 对它们的修改在跑检查前还原为目标分支版本，触及它们也需维护者处理。 |
| `no_run_paths` | glob[] | `[]` | 影响安装步骤或测试框架的路径（lockfile、`conftest.py`、`.npmrc` 等）。命中即不运行任何代码。 |
| `human_review_paths` | glob[] | `[]` | 签核路径：测试仍可打标记，审查标记留给维护者（`test_only`）。 |
| `forbidden_paths` | glob[] | `[]` | PR 绝不能碰的路径（`.env`、密钥）；命中即失败，且不运行任何代码。 |
| `migration.paths` | glob[] | - | 需要分类的迁移文件。 |
| `migration.exempt` | glob[] | `[]` | 从不自动执行、因此忽略的文件（如回滚脚本）。 |
| `migration.rollback_marker` | string | - | 如 `-- rollback:`；其后未注释的 SQL 需维护者处理。 |
| `env_scan.enabled` | boolean | `false` | 检测新读取的环境变量。 |
| `env_scan.settings_files` | glob[] | `[]` | 设置类文件，其中 `NAME: type = default` 形式的字段也算变量。 |
| `max_base_failures` | number | `200` | 目标分支 junit 基线的失败数绝对上限，超过即判为不健康。 |
| `baseline_limits` | object | `{ "max_new_failures": 15, "max_total_drift": 0.05 }` | 相对已接受基线的健康阈值。 |
| `sandbox_image` | string | `"default"` | `sandbox.images` 中的键。 |
| `sandbox_tmpfs` | path[] | `[]` | 额外的可写 tmpfs 挂载，只允许 `/opt`、`/var`、`/srv`、`/data` 下的普通路径。 |
| `checks` | check[] | 必填、非空 | 见下。 |

Glob 规则：`**` 跨目录，`*` 不跨 `/`，`?` 匹配一个字符，结尾的 `/` 表示「其下全部」。

迁移分类：只含增量 DDL 的**新增** `.sql` 文件走正常流程。修改或删除的迁移、迁移目录里的非 SQL 文件、`DROP` / `TRUNCATE` / `DELETE FROM` / `UPDATE ... SET` / `RENAME` / `ALTER COLUMN ... TYPE` / `SET NOT NULL` / `REVOKE` 等，对已有表做 `ALTER TABLE` 或非 `CONCURRENTLY` 的 `CREATE INDEX` 且没有 `lock_timeout`，或回滚标记之后有未注释的 SQL，都交给维护者。

### 检查项

通用键：

| 键 | 默认值 | 含义 |
|---|---|---|
| `id` | 必填 | `^[a-z0-9][a-z0-9_.-]{0,40}$`，仓库内唯一。 |
| `type` | `"cmd"` | `cmd`、`junit` 或 `skip_env`。 |
| `when` | `"always"` | 或 `{ "changed": [glob, ...] }`：有变更路径命中才运行，否则该检查为 `na`。 |
| `cwd` | `"."` | 仓库内的相对目录。 |
| `timeout_sec` | `600` | 整个检查（所有步骤）的超时。 |
| `image` | 仓库的 `sandbox_image` | `sandbox.images` 中的键。 |
| `env` | `{}` | 每个步骤都带的白名单变量；值里可用 `{pg_host}`、`{pg_port}`、`{pg_user}`、`{pg_database}`。 |
| `services` | - | `["pg"]` 为该检查启动一次性 Postgres（见下）。 |
| `max_base_failures` | 仓库值 | 按检查覆盖基线绝对上限（junit）。 |

**步骤**（`cmd.steps`、`junit.setup`）可以是 argv 数组（`["npm", "test"]`，离线），也可以是对象：

```json
{ "run": ["npm", "ci", "--ignore-scripts"], "network": "egress", "caches": ["npm"], "env": { "NPM_CONFIG_CACHE": "/cache/npm" } }
```

`network` 为 `none`（默认）或 `egress`（只能经代理，见[安全模型](#安全模型与局限)）。`caches` 填 `sandbox.caches` 的名字；加 `:ro` 为只读挂载。`egress` 步骤失败算环境问题（registry 或网络），从不算 PR 失败。除非你自己调用 shell（`["sh", "-c", "..."]`），否则没有 shell。

**`type: "cmd"`**：`steps`（必填）在合并后的代码树上依次运行。

| 键 | 含义 |
|---|---|
| `continue_on_fail` | 某步失败后继续（第一步除外），汇报所有失败步骤。 |
| `require_output` | 通过时输出必须匹配的正则（防止命令什么都没做就「通过」）。 |
| `baseline` | `true`：合并后失败时，在目标分支上跑同样的步骤做对比。 |
| `finding_regex` | 把输出行转成「发现项」（捕获组拼接；不要捕获行号）。检出路径显示为 `<root>`。只有基线里没有的发现项才让 PR 失败。不设时，目标分支上同样失败的检查判为 `human`。依赖「目标分支同样失败」的通过从不打「测试通过」（见[判定结果](#判定结果)）。 |
| `human_exit_code` | 表示「需要维护者查看」而不是「PR 失败」的退出码（1-124）：步骤以此退出时检查为 `error`（不重试）。迁移示例用 `3` 表示「目标分支上已有的迁移坏了」。 |

**`type: "junit"`**：测试命令输出 JUnit XML；只有相对目标分支基线新增的失败才让 PR 失败。

| 键 | 含义 |
|---|---|
| `setup` | 测试命令之前的可选步骤（如经 `egress` 安装依赖）。 |
| `run` | 含 `{junit}` 的 argv，`{junit}` 替换为 XML 路径（`/work/out/<名字>.xml`）。离线运行。 |
| `rerun` | 含 `{junit}` 的 argv；新增失败按 pytest node id 重跑一次，重跑通过的报告为 flaky。 |
| `min_total_ratio` | `0.95`：合并后的测试数至少达到基线测试数的该比例，否则判 `human`（测试消失了）。 |
| `max_missing_tests` | `0`：PR 没有引入测试失败时，目标分支上跑过、合并后却缺失或被跳过的测试最多允许几个。超过时该检查仍算通过、审查标记照常打，但**不打**「测试通过」（与目标分支也失败同样处理），评论列出缺失的测试，由维护者核对。因此默认删除、改名或跳过测试需要维护者看一眼，但不会挡住审查。总数跌破 `min_total_ratio` 仍判 `human`。 |

**`type: "skip_env"`**：`reason`（必填）。代表 gate 跑不了的检查（如浏览器测试）；适用时判定为 `human`。

**Postgres 服务**（`"services": ["pg"]`）：一个位于独立 `--internal` 网络上的 Postgres 容器。步骤会拿到 `PGHOST=pg`、`PGPORT=5432`、`PGUSER=gate`、`PGDATABASE=gate_test`（同时以 `GATE_PG_*` 提供）。认证方式为 trust，不存在密码。角色 `gate` 拥有该数据库、可以建库，但不是超级用户、不能建角色，`COPY ... PROGRAM` 被拒绝；超级用户 `postgres` 不能经网络登录。`{pg_*}` 占位符只在检查级 `env` 中展开，步骤级 `env` 不展开。pg 检查里的 `egress` 步骤走代理网络，而不是 Postgres 网络。参见 `examples/postgres-migrations.snippet.json`：它先用已有迁移建好结构，再只执行 PR **新增或修改**的迁移，每个**执行两次**（幂等性）；已有迁移执行失败时以 `3` 退出（`human_exit_code`）交给维护者，因为在目标分支已断的迁移链上无法评判 PR。它故意不设基线。其中的 `sandbox_hint` 应放进顶层 `sandbox`，不要放进仓库配置。

---

## 基线

gate 问的从来不是「合并后的代码能不能通过」，而是「合并后的代码有没有出现目标分支上没有的失败」。

- **缓存**：基线按检查、目标分支 SHA 与**环境指纹**（镜像 ID、用到时的 Postgres 镜像、该检查的命令配置）缓存，任一变化都会重建基线。状态文件每个仓库保留最新 10 条。
- **健康度（junit）**：目标分支基线测试数为 0，或失败数超过 `max_base_failures`，即不健康。有已接受基线时，相对已接受集合新增失败超过 `baseline_limits.max_new_failures`，或测试总数漂移超过 `max_total_drift`，也判为不健康。不健康的基线从不缓存，按环境问题处理（静默重试，之后交维护者）。这能发现一个坏掉的沙箱——否则它会让每个 PR 看起来都没问题。
- **接受基线**：目标分支正当地新增或修复了测试，或你更换了镜像之后，由维护者运行

  ```bash
  node gate/gate.mjs --config gate.config.json --accept-baseline --repo web-app [--check tests] [--dry-run]
  ```

  它拉取目标分支，在沙箱里跑 junit 检查；没有 XML、0 个测试或失败数超上限时拒绝；打印相对上一份已接受基线新增和消失的失败键；不加 `--dry-run` 时把结果写进状态文件。它不需要 token，也不向平台写任何东西，但需要 git 访问权限。
- **种子**：`accepted_baselines_dir` 存放已提交的种子，每个仓库一个文件，按仓库键命名（`A-Za-z0-9._-` 以外的字符变成 `__`），例如 `web-app.json`：`{ "<检查 id>": { "base": "<sha>", "total": 812, "failures": ["<key>", ...], "sandbox_only": [], "at": "...", "source": "..." } }`。写进状态文件的已接受基线优先于种子。
- **接受基线之前不打「测试通过」**（仅 junit 检查）：没有已接受基线时只按绝对上限判断健康度，判定仍可以是 `pass`，但测试标记不打，评论会提示运行 `--accept-baseline`。

---

## 沙箱镜像

```bash
node gate/docker/build-image.mjs                                   # Dockerfile.python -> phaseleap-gate-base:1
node gate/docker/build-image.mjs --image node                      # Dockerfile.node   -> phaseleap-gate-node:1
node gate/docker/build-image.mjs --base python:3.11-bookworm@sha256:<digest> --tag phaseleap-gate-base:1
node gate/docker/build-image.mjs --no-pull                         # 使用本地已缓存的基础镜像
```

| 参数 | 含义 |
|---|---|
| `--image python\|node` | 选用哪个 Dockerfile。`python`（默认）：Python 3.11、Node 22（校验过 checksum 的官方压缩包）、git、curl、psql。`node`：Node 22、git、curl、python3、psql。 |
| `--base <image@sha256:...>` | 基础镜像。**用 digest 固定**：镜像 ID 是基线指纹的一部分，浮动 tag 会悄悄触发基线重建。 |
| `--tag <tag>` | 输出 tag。 |
| `--no-pull` | 不拉取基础镜像。 |

构建上下文是一个全新的临时目录，只含 Dockerfile 和 `prepare-tree.sh`（统一为 LF）。把代码装进卷的脚本烘焙在镜像里，PR 改不了它。gate 用到的 squid 代理与 Postgres 镜像在 `SANDBOX_DEFAULTS` 中以 digest 固定。

项目依赖**不**在镜像里。要么在 `egress` 步骤里安装（`npm ci --ignore-scripts`，或 `python -m venv /work/venv` 后用 `pip install` 装进去；`/work/venv/bin` 已在 `PATH` 上），同时把 lockfile 放进 `no_run_paths`，让 PR 改不了要安装的东西；要么扩展镜像（`FROM phaseleap-gate-base:1`），打 tag 后写进 `sandbox.images`。仓库使用 Node 镜像：`"sandbox": { "images": { "node": "phaseleap-gate-node:1" } }` 加 `"sandbox_image": "node"`。

---

## 安全模型与局限

威胁模型：一个在白名单内的 PR 作者（或其账号被盗）试图读取 gate 机器上的机密、访问你的网络、篡改判定，或操纵评审。

**隔离 PR 代码**

- **宿主机从不执行 PR 代码**，只运行 git（fetch、merge、diff、`git archive`），并禁用系统配置、钩子、LFS 过滤器与凭据助手。
- 每个步骤在**全新容器**里运行：非 root `1000:1000`、`--cap-drop ALL`、`no-new-privileges`、只读根文件系统、tmpfs `/tmp`、进程数与内存上限。所有 `docker run` 参数都经过白名单校验：不挂宿主目录、不 `--privileged`、不 `--network host`、不 `--cap-add`、不挂设备。
- 代码通过 **`git archive` 管道写进为该检查新建的具名卷**，用完即删。**从不挂载宿主目录或 Docker socket**。
- 容器环境变量 = 镜像默认值 + **白名单内的变量名**，不从宿主机继承任何东西。
- **默认网络 `none`。** `egress` 步骤获得一个全新的 `--internal` 网络，只与一个 squid 代理共享（代理同样非 root、无 capability、只读）。代理只允许对 `allow_domains` 的 443 端口发 `CONNECT`，拒绝 IP 字面量目标以及私有、回环、链路本地、文档、基准测试、组播与保留网段（`0/8`、`10/8`、`100.64/10`、`127/8`、`169.254/16`、`172.16/12`、`192.0.0/24`、`192.0.2/24`、`192.88.99/24`、`192.168/16`、`198.18/15`、`198.51.100/24`、`203.0.113/24`、`224/4`、`240/4`、`::`、`::1`、IPv4 映射与转换地址 `::ffff:0:0/96`、NAT64 `64:ff9b::/96` 与 `64:ff9b:1::/48`、`100::/64`、`2001:db8::/32`、6to4 `2002::/16`、`fc00::/7`、`fe80::/10`、`ff00::/8`），允许的域名解析到这些网段时同样拒绝（`sandbox.egress_proxy.allow_fake_ip_dns` 只豁免 `198.18/15`；开启后 squid 看不到允许域名的真实指向，内网目标只有宿主的 fake-ip 代理拒绝时才会被拦，见该配置项）。步骤结束后代理与网络一并销毁。
- **Postgres**（用到时）以 uid 999、无 capability 运行在独立的 `--internal` 网络上，数据在 tmpfs；见[检查项](#检查项)。
- Docker 不可用时检查为 `skip_env`（静默重试，之后交维护者）。没有回退到宿主机执行的路径。

**判定的完整性**

- `gate_paths` 的改动在跑检查前还原为目标分支版本，PR 无法改写评判它的 CI 脚本。
- `no_run_paths` 在任何代码运行之前拦下改动 lockfile、安装配置或测试框架（`conftest.py`、`sitecustomize.py`、`.npmrc` 等）的 PR。
- 基线有健康检查和指纹；测试数突然变少，或目标分支上跑过的测试在合并后缺失或被跳过，都判 `human`。依赖目标分支同样失败的 `cmd` 通过从不打「测试通过」。
- 打标记前重新读取 PR；出现新 head 就丢弃本轮结论。Gitee 上 head 变化后的旧标记在下一轮一开始、先于其他一切被撤销。
- GitHub（App 模式）上只有 gate App 能写它的 check run；Gitee 上只有 gate 账号可以当审查人和测试人。只编辑 gate 自身身份写的评论。
- git 从不运行 textconv 或外部 diff 驱动（`--no-textconv --no-ext-diff`），clone 地址放在 `--` 之后传入。

**评审**

- 在检查**之前**运行，在 gate 自己的临时目录里启动，一次性的宿主机 worktree 只作为只读 `{code_dir}` 传入，环境变量**经过清洗**（去掉 token、密钥、云厂商与 AI 服务商变量；`env_passthrough` 只加回你列出的）。缺少加固参数的 Claude Code 命令在加载时被拒绝；其他 CLI 必须满足 [AI 评审隔离](#ai-评审隔离)。
- PR 文本被包装为不可信数据，system prompt 要求评审把注入企图报为 P0。**确定性的 tripwire**（如「ignore previous instructions」、字面量 `"verdict": "PASS"` 等短语）无论评审怎么说都会阻止代码运行。

**评论**

- 受 PR 影响的文本都经过清洗，判定评论与错误评论一视同仁：命令输出、错误信息与评审文本放进无法提前闭合的代码块，`@提及`、链接、图片、HTML 与交叉引用都被中和；每条评论和日志行都经过**脱敏**（token 与疑似机密的字符串）。

**局限（务必了解）**

- **Docker Desktop**：Docker Desktop 虚拟机上发布的端口（其他容器的 `-p` 映射）可能从 `--internal` 网络访问到。自检会探测宿主网关地址和每个已发布端口；不要在 gate 机器上运行其他发布端口的服务，或改用 Linux 上的 Docker Engine。
- **评审会漏。** 评审是过滤器不是证明，所以 no-run 路径、gate 路径和 tripwire 都是确定性的。
- **白名单 registry 仍然是互联网。** `egress` 步骤可以从 `allow_domains` 下载任何东西。安装步骤要基于目标分支的 lockfile，并禁用安装脚本。
- **同仓库信任模型。** 作者白名单是第一道防线，只放你本来就允许在仓库里开分支的人。
- **轮询延迟**：出结论最长要一个 `poll_minutes` 周期加上检查耗时。
- **Windows**：gate 依赖 Docker Desktop（Linux 容器、WSL 2 后端），上面 Docker Desktop 的注意事项同样适用。计划任务必须以能访问 Docker Desktop 的账号运行。镜像开启了 `core.longpaths` 并禁用 symlink；`work_dir` 尽量放在短路径下。
- **`--sandbox-selfcheck` 才是你这台机器上的证明。** 安装后、升级 Docker 后、修改 `sandbox` 后都要跑一次。

---

## 定时运行

用定时器调用 `--once`，或不加 `--once` 作为常驻进程运行。单实例锁（`state_dir` 里的 `gate.lock`）保证重叠运行是安全的：一轮在跑时第二轮会立即退出。锁里记录进程号和主机名，每 5 分钟刷新一次（`lock.heartbeat_min`）。同一主机上，持锁进程已不存在时接管；进程号还活着但锁 4 小时未刷新（`lock.stale_hours`：崩溃后进程号被别的进程复用，或 gate 卡死）也接管；来自其他主机的锁（共享状态目录）只有 4 小时未刷新才接管。锁本身的心跳时间若在未来（疑似时钟不一致），**不会**触发接管（仅记一条告警日志）；如果持锁方确实卡住，会由 `lock.alert_after_hours` 以退出码 `4` 兜底告警。接管由一个独占的认领文件（`gate.lock.takeover`，认领者崩溃时 10 分钟后失效；时间戳在未来超过 10 分钟的认领同样视为无效并记一条告警日志）串行化，两轮不可能同时接管同一把过期锁；每轮只删除自己的锁。

**`--once` 的退出码**：`0` 本轮完成，或另一轮持有锁；`1` 出错；`2` 沙箱或镜像不可用（自检、`--accept-baseline`）；`3` 自检没能及时拿到锁；`4` 连续拿不到锁的时长超过 `lock.alert_after_hours`（默认 4 小时，请设得比最长一轮更长；首次拿不到的时间记在 `state_dir/gate.lock.waiting-since`）。让定时器对任何非 0 退出码告警。不加 `--once` 时 gate 在内部循环，这些退出码只写日志。

**Windows 计划任务**（每 15 分钟，以有 Docker 权限和 token 变量的账号运行）：

```powershell
schtasks /Create /TN "phaseleap-gate" /SC MINUTE /MO 15 /TR "node C:\gate\gate\gate.mjs --config C:\gate\gate.config.json --once"
```

计划任务的环境变量来自该账号保存的变量；用 `setx GATE_GITHUB_TOKEN ...` 为该账号设置 token，或改用 `token_files`。

**systemd**（`/etc/systemd/system/phaseleap-gate.service` 与 `.timer`），以加入 `docker` 组的专用用户运行：

```ini
# phaseleap-gate.service
[Unit]
Description=phaseleap-gate polling round
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
User=gate
Group=gate
SupplementaryGroups=docker
WorkingDirectory=/opt/gate
EnvironmentFile=/etc/phaseleap-gate.env
ExecStart=/usr/bin/node gate/gate.mjs --config gate.config.json --once
```

```ini
# phaseleap-gate.timer
[Unit]
Description=Run phaseleap-gate every 15 minutes

[Timer]
OnCalendar=*:0/15
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now phaseleap-gate.timer
```

`/etc/phaseleap-gate.env` 里写 `GATE_GITHUB_TOKEN=...`，只允许 gate 用户读取。`docker` 组成员在该主机上等同 root：给 gate 一台专用机器。

**cron**：

```cron
*/15 * * * * cd /opt/gate && node gate/gate.mjs --config gate.config.json --once >> /var/log/phaseleap-gate.log 2>&1
```

---

## 常见问题

**支持 GitLab、Bitbucket、Forgejo 吗？** 没有内置。按 `platforms/base.mjs` 里写明的适配器契约实现（列出/读取 PR、评论、打标记、重置、PR ref；GitLab 为 `refs/merge-requests/N/head`），再在 `platforms/index.mjs` 注册即可。

**为什么用轮询而不是 webhook？** 不开入站端口、没有公网端点、不用管理 webhook 密钥，gate 可以放在办公室 NAT 后面的机器上。也不存在「漏掉事件」：每一轮都重新列出 open PR。

**为什么先评审再测试？** 测试会执行贡献者的代码。评审是唯一能在安装与测试步骤真正执行之前看清它们要做什么的环节；发现 P0 或给不出结论时，什么都不运行。

**测试不稳定（flaky）怎么办？** 用带 `rerun` 的 junit 检查：新增失败按 node id 重跑一次，重跑通过的报告为 flaky，不让 PR 失败。node id 由 JUnit 的 `file` 属性构造，pytest 只有在 `-o junit_family=xunit1` 时才写这个属性（默认的 `xunit2` 不写）；请在 `run` 和 `rerun` 里都加上。其他测试框架请修复或隔离 flaky 测试；目标分支上已有的失败本来就不会卡住 PR。

**Monorepo？** 配多个带 `when.changed` 的检查，各自设置 `cwd`、`image` 和超时。路径未被触及的检查为 `na`，不会阻塞。

**没有托管平台，怎么在本地试？** 用 `platform: "local"`：`clone_url` 指向一个本地 git 仓库，PR 是分支、写在 `local.pulls_file` 里，写操作追加到 `local.outbox_file`。先从 `--dry-run` 开始；可用的配置写法参见 `gate/test`。

**全部通过时能自动合并吗？** 不能，这是有意的设计。想要自动合并，交给 Git 平台（配合必过检查的 auto-merge）。

---

## 测试

```bash
node --test "gate/test/*.test.mjs"
```

测试使用 Node 内置的测试运行器，不需要网络或托管平台（端到端流程使用 `local` 平台）。真实的 Docker 隔离由 gate 机器上的 `--sandbox-selfcheck` 单独证明。
