// Message catalogs for logs and PR comments. makeT(locale) returns t(key, params); "{name}" placeholders are
// replaced from params; a key missing in the chosen locale falls back to English, then to the key itself.
// Both catalogs must carry the same keys (enforced by gate/test/i18n.test.mjs).

export const LOCALES = ['en', 'zh'];

const en = {
  etc: ' and more',

  // baseline health (verdict.assessBaseline)
  'base.incomplete': 'baseline result is incomplete',
  'base.zero': '{base} baseline ran 0 tests',
  'base.cap': 'baseline has {n} failures, above the absolute cap {cap}',
  'base.added': 'baseline has {n} failures not in the accepted baseline (limit {max})',
  'base.drift': 'baseline total {total} differs from the accepted {acc} by {pct}% (limit {max}%)',

  // decision (verdict.decide)
  'decide.conflict': 'merge conflict with {base}: rebase or merge {base} and push again',
  'decide.check_failed': 'check {id} failed{note}',
  'decide.review_failed': 'AI review verdict {verdict} (P0 {p0}, P1 {p1})',
  'decide.check_uncertain': 'check {id} is {status}{note}',
  'decide.review_missing': 'AI review did not complete{note}',
  'decide.none_ran': 'no check actually ran for this change',
  'decide.unaccepted': 'no accepted baseline yet for {ids}: "tests passed" is not marked until a maintainer runs --accept-baseline',
  'decide.base_failed': '{ids} passed only because {base} fails the same way: "tests passed" is not marked (a shared failure can hide everything this PR changed)',
  'decide.missing_tests': '{id}: {n} tests that ran on {base} did not run on the merge (removed, renamed or newly skipped): "tests passed" is not marked until a maintainer checks them: {items}',
  'decide.human_paths': 'touches sign-off paths: {files} (tests can be marked, review is left to a maintainer)',
  'decide.pass': 'all checks passed{review}',
  'decide.pass_review': ' and the AI review found no P0/P1',

  // comment (verdict.buildComment)
  'c.title.pass': '{title}: passed',
  'c.title.test_only': '{title}: tests passed, review needs a maintainer',
  'c.title.fail': '{title}: changes needed',
  'c.title.human': '{title}: needs a maintainer',
  'c.shadow': '(shadow mode: comment only, nothing is marked)',
  'c.head': 'PR {pr} head `{head}` checked against {base} `{baseSha}`',
  'c.will_mark': 'marking: {marks}',
  'c.mark_review': 'review passed',
  'c.mark_test': 'tests passed',
  'c.no_mark': 'nothing marked',
  'c.table': '| Check | Result | Time |',
  'c.review_unknown': 'unknown verdict',
  'c.review_error': 'not available ({note})',
  'c.review_title': '**AI review: {verdict}**',
  'c.p2': 'P2 (suggestions)',
  'c.next': '**Next step**',
  'c.footer': '<sub>{title} runs checks in a throwaway sandbox on the merge of this PR into {base}. It comments and marks; it never merges or deploys.</sub>',
  'c.stale_pass': '### {title}: re-checking\n\nThe earlier pass (head `{old}`) does not cover the new commit `{new}`. Please wait for this round before merging.',
  'c.exception': '### {title}: needs a maintainer\n\nThe check run failed{env}. {marks}Not every mark was completed:',
  'c.exception_env': ' (environment problem, retries exhausted)',
  'c.exception_marks': 'Marks already set: {marks}. ',

  // footer routing
  'route.default_maintainer': 'a maintainer',
  'route.owners': ' (module owners: {doc})',
  'route.maintainer': 'Waiting for {maintainer} to decide; the author does not need to change anything for these items.',
  'route.author': 'Author: fix the items above and push a new commit; the gate re-checks automatically{owners}.',
  'route.env': 'Environment problem on the gate side: it retries by itself; a maintainer looks if it keeps failing.',

  // migrations (policy.classifyMigrations)
  'mig.deleted': 'deletes a migration file',
  'mig.non_sql': 'non-SQL file in a migration directory',
  'mig.modified': 'modifies an existing migration (migrations should be append-only)',
  'mig.unreadable': 'migration content could not be read',
  'mig.destructive': 'destructive statements: {items}',
  'mig.lock_risk': 'may lock existing tables without lock_timeout: {items}',
  'mig.rollback_sql': 'uncommented SQL after "{marker}" would also run: {line}',

  // steps (checks.runSteps)
  'steps.sandbox_error': 'sandbox error at step {n}',
  'steps.timeout': 'timed out after {s}s',
  'steps.egress_failed': 'networked step {n} exited {code} (network or registry problem)',
  'steps.failed_one': 'step {n} exited {code}',
  'steps.failed_many': 'steps {list} failed',
  'steps.human_exit': 'step {n} exited {code}, the code this check reserves for "a maintainer must look"',

  // baseline comparison for cmd checks
  'cmp.base_pass': '{base} passes this check, the merge fails it: new failure',
  'cmp.no_findings': 'failed on both, but no finding matched finding_regex (cannot compare with {base})',
  'cmp.no_regex': 'fails on {base} too ({baseN} findings, {addN} differ); without finding_regex the gate cannot tell new failures apart',
  'cmp.same': 'only failures that already exist on {base} ({n})',
  'cmp.added': '{n} findings not on {base}: {items}',
  'cmp.partial': '{note}, but step {step} failed and {left} later steps did not run',

  // check runner
  'check.image_unset': 'sandbox image "{kind}" is not configured',
  'check.no_image': 'sandbox image {image} is missing (build it with gate/docker/build-image.mjs)',
  'check.na': 'not affected by this change',
  'check.skip_env': 'cannot run in the sandbox: {reason}',
  'check.no_sandbox': 'sandbox unavailable ({note})',
  'check.exception': 'check crashed: {msg}',
  'cmd.require_output': 'passed but the output does not match require_output /{re}/',
  'cmd.base_error': '{base} baseline could not run: {note}',

  // junit checks
  'junit.base_error': '{base} baseline could not run{why}',
  'junit.why_timeout': ' (timeout)',
  'junit.why_sandbox': ' (sandbox error)',
  'junit.why_nojunit': ' (no JUnit report written)',
  'junit.base_unhealthy': '{base} baseline is unhealthy: {reasons}',
  'junit.blind': ', {n} known sandbox-only failures',
  'junit.pr_error': 'test run on the merge did not produce a result{why}',
  'junit.summary': '{base} {bt} tests / {bf} failing; merge {pt} tests / {pf} failing; new failures {n}{flaky}{blind}',
  'junit.flaky': ', {n} flaky (passed on re-run)',
  'junit.dropped': 'merge ran {pt} tests vs {bt} on the base (more than {pct}% fewer): tests may have been skipped or removed',
  'junit.unaccepted_suffix': ' (no accepted baseline)',
  'junit.missing': '{n} tests that ran on {base} did not run on the merge (removed, renamed or skipped; limit {max}): {items}',

  // triage (gate.mjs)
  'tri.author': 'author {author} is not on the allow-list: the gate does not run their code; a maintainer handles this PR',
  'tri.unknown_author': '(unknown)',
  'tri.no_run': 'changes dependency manifests / test-framework / git-attribute paths; code is not run this round so a tampered install or test flow cannot execute: {files}',
  'tri.tripwire': 'PR title/description/diff hits prompt-injection tripwires ({hits}); code is not run',
  'tri.gate_paths': 'changes gate paths (checks used the {base} version): {files}',
  'tri.migration': 'migration {path}: {reasons} (maintainer sign-off)',
  'tri.env_keys': 'new environment variables / secret keys (maintainer sign-off): {keys}',
  'tri.merge_error': 'merge failed without conflicting files (not a code conflict; maybe an environment problem): {detail}',
  'tri.forbidden': 'changes forbidden paths: {files}',
  'tri.forbidden_ok': 'no forbidden paths',

  // notes (gate.mjs)
  'note.conflict_files': 'conflicting files: {files}',
  'note.additive': 'migrations contain additive DDL only, normal path: {files}',
  'note.not_run': 'checks were not run in the sandbox this round: {why}',
  'note.retries': 'environment problem {n} times in a row; automatic retries stopped',
  'skip.forbidden': 'forbidden paths changed',
  'skip.no_run': 'no-run paths or tripwires hit',
  'skip.review_p0': 'the AI review reported P0',
  'skip.review_missing': 'the AI review did not complete (it screens code before it runs; without it no code runs)',
  'review.disabled': 'review.enabled is false',
  'review.skipped_cli': 'skipped with --no-review (dry-run only)',
};

const zh = {
  etc: ' 等',

  'base.incomplete': '基线结果不完整',
  'base.zero': '{base} 基线跑出 0 个用例',
  'base.cap': '基线失败 {n} 个，超过绝对上限 {cap}',
  'base.added': '基线有 {n} 个失败不在已认可基线里（上限 {max}）',
  'base.drift': '基线用例总数 {total} 与已认可的 {acc} 相差 {pct}%（上限 {max}%）',

  'decide.conflict': '与 {base} 有合并冲突：请 rebase 或合入 {base} 后重新推送',
  'decide.check_failed': '检查 {id} 失败{note}',
  'decide.review_failed': 'AI 评审结论 {verdict}（P0 {p0} 条，P1 {p1} 条）',
  'decide.check_uncertain': '检查 {id} 状态 {status}{note}',
  'decide.review_missing': 'AI 评审未完成{note}',
  'decide.none_ran': '本次改动没有任何检查真正运行',
  'decide.unaccepted': '{ids} 还没有已认可基线：维护者运行 --accept-baseline 之前不标「测试通过」',
  'decide.base_failed': '{ids} 只是因为 {base} 也以同样方式失败才算通过：不标「测试通过」（共同的失败可能掩盖本 PR 改动的一切）',
  'decide.missing_tests': '{id}：{n} 个在 {base} 上运行过的用例合入后没有运行（被删、改名或新加跳过）：维护者核对前不标「测试通过」：{items}',
  'decide.human_paths': '改动涉及需签字路径：{files}（可标测试通过，审查留给维护者）',
  'decide.pass': '全部检查通过{review}',
  'decide.pass_review': '，AI 评审无 P0/P1',

  'c.title.pass': '{title}：通过',
  'c.title.test_only': '{title}：测试通过，审查需维护者',
  'c.title.fail': '{title}：需要修改',
  'c.title.human': '{title}：需维护者处理',
  'c.shadow': '（影子模式：只评论，不打标）',
  'c.head': 'PR {pr} head `{head}`，对照 {base} `{baseSha}` 检查',
  'c.will_mark': '标记：{marks}',
  'c.mark_review': '审查通过',
  'c.mark_test': '测试通过',
  'c.no_mark': '不做标记',
  'c.table': '| 检查 | 结果 | 用时 |',
  'c.review_unknown': '未知结论',
  'c.review_error': '不可用（{note}）',
  'c.review_title': '**AI 评审：{verdict}**',
  'c.p2': 'P2（建议）',
  'c.next': '**下一步**',
  'c.footer': '<sub>{title} 在一次性沙箱里对「本 PR 合入 {base} 后」的代码运行检查。只评论和标记，从不合并、不部署。</sub>',
  'c.stale_pass': '### {title}：重新检查中\n\n上一次通过（head `{old}`）不覆盖新提交 `{new}`。合并前请等本轮结论。',
  'c.exception': '### {title}：需维护者处理\n\n检查过程异常{env}。{marks}未完成全部标记：',
  'c.exception_env': '（环境类，重试已用完）',
  'c.exception_marks': '已落下的标记：{marks}。',

  'route.default_maintainer': '维护者',
  'route.owners': '（模块负责人见 {doc}）',
  'route.maintainer': '等待{maintainer}决定；这些事项作者无需改代码。',
  'route.author': '作者：按上面的问题修改并推送新提交，gate 会自动重新检查{owners}。',
  'route.env': 'gate 一侧的环境问题：会自动重试；持续失败时由维护者查看。',

  'mig.deleted': '删除了迁移文件',
  'mig.non_sql': '迁移目录里有非 SQL 文件',
  'mig.modified': '修改了已有迁移（迁移应只增不改）',
  'mig.unreadable': '读不到迁移内容',
  'mig.destructive': '破坏性语句：{items}',
  'mig.lock_risk': '可能锁住已有表且未设 lock_timeout：{items}',
  'mig.rollback_sql': '「{marker}」之后有未注释的 SQL，同样会被执行：{line}',

  'steps.sandbox_error': '第 {n} 步沙箱异常',
  'steps.timeout': '超时（{s} 秒）',
  'steps.egress_failed': '联网步骤第 {n} 步退出码 {code}（网络或源站问题）',
  'steps.failed_one': '第 {n} 步退出码 {code}',
  'steps.failed_many': '第 {list} 步失败',
  'steps.human_exit': '第 {n} 步退出码 {code}，这是本检查约定的「需维护者查看」退出码',

  'cmp.base_pass': '{base} 上此检查通过、合入后失败：新增失败',
  'cmp.no_findings': '两边都失败，但没有一行匹配 finding_regex（无法与 {base} 对比）',
  'cmp.no_regex': '{base} 上同样失败（{baseN} 条，差异 {addN} 条）；没配 finding_regex 时 gate 分不清是否新增',
  'cmp.same': '只有 {base} 上已存在的失败（{n} 条）',
  'cmp.added': '{n} 条 {base} 上没有的问题：{items}',
  'cmp.partial': '{note}，但第 {step} 步失败，后面 {left} 步没有运行',

  'check.image_unset': '沙箱镜像「{kind}」未配置',
  'check.no_image': '沙箱镜像 {image} 不存在（用 gate/docker/build-image.mjs 构建）',
  'check.na': '本次改动不涉及',
  'check.skip_env': '无法在沙箱中运行：{reason}',
  'check.no_sandbox': '沙箱不可用（{note}）',
  'check.exception': '检查异常：{msg}',
  'cmd.require_output': '通过但输出不匹配 require_output /{re}/',
  'cmd.base_error': '{base} 基线无法运行：{note}',

  'junit.base_error': '{base} 基线无法运行{why}',
  'junit.why_timeout': '（超时）',
  'junit.why_sandbox': '（沙箱异常）',
  'junit.why_nojunit': '（没有写出 JUnit 报告）',
  'junit.base_unhealthy': '{base} 基线不健康：{reasons}',
  'junit.blind': '，已知沙箱盲区失败 {n} 个',
  'junit.pr_error': '合入后的测试没有产出结果{why}',
  'junit.summary': '{base} {bt} 例 / 失败 {bf}；合入后 {pt} 例 / 失败 {pf}；新增失败 {n}{flaky}{blind}',
  'junit.flaky': '，{n} 个不稳定（重跑通过）',
  'junit.dropped': '合入后只跑了 {pt} 例，基线 {bt} 例（少了超过 {pct}%）：用例可能被跳过或删除',
  'junit.unaccepted_suffix': '（尚无已认可基线）',
  'junit.missing': '{n} 个在 {base} 上运行过的用例合入后没有运行（被删、改名或跳过；上限 {max}）：{items}',

  'tri.author': '作者 {author} 不在白名单：gate 不运行其代码，由维护者处理此 PR',
  'tri.unknown_author': '（未知）',
  'tri.no_run': '改动含依赖清单/测试框架/git 属性类路径，为防止在沙箱里执行被篡改的安装或测试流程，本轮不运行代码：{files}',
  'tri.tripwire': 'PR 标题/描述/diff 命中提示注入绊线（{hits}），不运行代码',
  'tri.gate_paths': 'PR 改了门禁路径（检查时已换回 {base} 版本）：{files}',
  'tri.migration': '迁移 {path}：{reasons}（需维护者签字）',
  'tri.env_keys': '新增环境变量/密钥键（需维护者签字）：{keys}',
  'tri.merge_error': '合并失败但没有冲突文件（不是代码冲突，可能是环境问题）：{detail}',
  'tri.forbidden': '改动含禁止路径：{files}',
  'tri.forbidden_ok': '无禁止路径',

  'note.conflict_files': '冲突文件：{files}',
  'note.additive': '迁移只含增量 DDL，按普通路径处理：{files}',
  'note.not_run': '本轮未在沙箱中运行检查：{why}',
  'note.retries': '环境类问题已连续 {n} 次，停止自动重试',
  'skip.forbidden': '改动含禁止路径',
  'skip.no_run': '命中不运行代码的路径/绊线',
  'skip.review_p0': 'AI 评审有 P0',
  'skip.review_missing': 'AI 评审未完成（评审是运行代码前的筛查，缺它不运行代码）',
  'review.disabled': 'review.enabled=false',
  'review.skipped_cli': '用 --no-review 跳过（仅 dry-run）',
};

export const CATALOGS = { en, zh };

/** t(key, params): message in `locale` (fallback en, then the key), {name} placeholders filled from params. */
export function makeT(locale = 'en') {
  const cat = CATALOGS[locale] || en;
  return (key, params = {}) => {
    const tpl = cat[key] ?? en[key] ?? key;
    return tpl.replace(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (m, k) => (params[k] === undefined || params[k] === null ? m : String(params[k])));
  };
}
