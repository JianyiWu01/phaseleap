# Lessons Starter（工程与 AI 协作避坑起步库）

> 精选自真实项目的通用踩坑（不含任何客户数据、生产地址或凭据）。
> 用法：每次被真实事故或评审纠正后，按 `Trigger / Mistake / Rule` 三行记录：团队通用的提 PR 追加到本文件；个人的写 `~/.phaseleap/local/lessons.local.md`；业务口径进你的仓库的决策记录文档。

---

## 一、AI 协作与契约核验

### 1. 不要猜测，先读源码
- **Trigger**：排查“为什么某接口/功能不生效”或新写调用逻辑。
- **Mistake**：凭记忆或旧文档假设字段名、方法名或默认行为。
- **Rule**：先读目标文件并核对具体行号再下结论；写任何 Handler / Service 调用前，先 `rg "def method_name"` 验证方法存在且参数签名一致。

### 2. 前端调用接口前，必读后端真实路由返回格式
- **Trigger**：前端页面对接后端 API，仅按约定或猜测写 `data.code === 0`。
- **Mistake**：后端实际返回 `{ success: true, ... }`，且单侧自测未覆盖端到端契约，导致界面逻辑静默走错分支。
- **Rule**：前端写调用前必读后端路由源码确认真实 JSON 结构；代码评审必做“前端期望字段 vs 后端实际返回”逐项对照。

### 3. 先冻结验收标准，再开始迭代
- **Trigger**：做报表、复杂页面或新工作流优化时。
- **Mistake**：没先定义真实使用者的核心决策与 P0 失败条件，只凭观感边测边改，把“页面能打开、单测通过”误当业务可用。
- **Rule**：先写明使用角色、核心任务、P0 红线和验收命令并冻结，再基于基线迭代；不得为让当前实现过关而改弱验收标准。

---

## 二、Git 并发与 CI 一致性

### 4. 开工第一步必跑 `git status --short`
- **Trigger**：同时开多个终端/AI 窗口或切换任务时。
- **Mistake**：直接改文件，收尾才发现同一文件里混入了其他窗口未提交的 WIP（双触）。
- **Rule**：开工先勘察工作区与分支；存在他人或另一窗口 WIP 时绝不触碰，另开 `git worktree` 隔离开发。

### 5. 严禁 `git add -A/.` 与 `git commit -a`
- **Trigger**：多窗口共享同一仓库目录，或工作区有未跟踪临时文件。
- **Mistake**：顺手 `git commit -a` 把别的窗口已暂存的文件一起打包提交。
- **Rule**：只 `git add <具体文件>`；提交前跑 `git diff --cached --stat`，提交后跑 `git show --stat HEAD` 复核。

### 6. 本地参数不能与 CI 脱节
- **Trigger**：本地安装依赖加了特殊参数（如 `--legacy-peer-deps`）或本地手工改过环境变量/数据库状态。
- **Mistake**：本地绿了但 CI / 测试机连续失败。
- **Rule**：依赖安装、测试夹具与种子数据脚本必须随 PR 入仓，保证在干净环境（如新建的 CI 容器或重置后的测试环境）一条命令可复现。

---

## 三、Windows / 跨平台陷阱

### 7. Windows 终端输出避开生僻 Unicode 字符
- **Trigger**：Python 脚本在 Windows 终端 `print()` 输出 emoji 或特殊箭头字符。
- **Mistake**：触发 GBK 编码 `UnicodeEncodeError`。
- **Rule**：文件内容可用 UTF-8，但 CLI 日志与 `print()` 优先使用 ASCII 安全字符（如 `[OK]`、`-->`）。

### 8. Windows `subprocess` 捕获输出必须显式兜底编码
- **Trigger**：Python 调用系统原生命令并用 `subprocess.run(..., capture_output=True, text=True)`。
- **Mistake**：未指定编码，按默认 UTF-8 解码系统 GBK 输出导致崩溃。
- **Rule**：不确定子进程编码时统一加 `errors="replace"`（必要时指定 `encoding="utf-8"` 或 `"gbk"`）。

### 9. PowerShell 禁止 Bash Heredoc
- **Trigger**：AI 在 Windows PowerShell 中习惯性输出 `python - <<'PY'` 或 `cat <<'EOF'`。
- **Mistake**：PowerShell 语法直接报错。
- **Rule**：Windows 下用 PowerShell here-string（`@' ... '@`）或写临时脚本文件，跨平台脚本优先用 Node.js / Python。

---

## 四、LLM 与数据工程

### 10. LLM 输出的 JSON 不可直接 `json.loads()`
- **Trigger**：依赖模型返回结构化 JSON（可能含中文引号、代码块包裹、尾逗号或截断）。
- **Mistake**：直接解析导致线上偶发崩溃。
- **Rule**：实现多层容错（提取代码块 → 清洗修复 → 校验关键字段 → 记录原始响应），并检查 `finish_reason == "length"` 防止截断静默通过。

### 11. 大批量调用必须先小样本试跑 + 断点续跑
- **Trigger**：跑批量 LLM 分析、迁移或全量数据回刷。
- **Mistake**：未估算耗时/成本直接全量执行，中途配额或网络中断导致前功尽弃。
- **Rule**：先跑 `--limit 10` 小样本验证输出和成本，再落盘进度文件支持断点续跑。

---

## 五、端侧与性能

### 12. React Hooks 不得放在条件 `return` 之后
- **Trigger**：组件顶部先做权限/空状态 `if (!ok) return ...`，后面再调 `useQuery` / `useEffect`。
- **Mistake**：渲染路径不同导致 Hooks 调用顺序变化并触发运行时崩溃。
- **Rule**：所有 Hooks 必须在顶层无条件调用（用 `enabled` 参数控制查询开关），最后再做条件渲染。

### 13. 外部 HTTP 调用必须显式设置超时
- **Trigger**：代码里调用第三方 API 或内部服务（`requests.get(url)`、`fetch(url)` 等），沿用库的默认值。
- **Mistake**：不少 HTTP 库默认不超时，对端挂起时工作线程被永久占住，最终拖垮整个服务或定时任务。
- **Rule**：每个外部调用都显式设置连接与读取超时（如 `requests.get(url, timeout=(3, 10))`、`AbortSignal.timeout(10000)`），并配合有限次数的重试与退避。

### 14. 性能验证不能只看单次小样本 `EXPLAIN`
- **Trigger**：优化慢 SQL 或大表 JOIN。
- **Mistake**：在测试库小数据量下跑一次 `EXPLAIN` 觉得够快，到大数据量时执行计划退化成全表扫描超时。
- **Rule**：按真实数据量级（或合成压测数据）验证执行计划与索引命中，留意 PostgreSQL `statement_timeout` 边界。
