#!/usr/bin/env node
// PhaseLeap 1-minute interactive demo (zero dependencies).
//   Act 1: git-guard PreToolUse hook blocks bulk staging/commit and allows targeted `git add <file>`.
//   Act 2: phaseleap-gate local dry-run (baseline-aware PR checks: PR #1 pass, PR #2 fail, 0 platform writes).
//
// Usage:
//   node demo/run-demo.mjs
//   node demo/run-demo.mjs --lang zh-CN

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_SANDBOX_IMAGE = 'phaseleap-gate-base:1';

const USAGE = `Usage: node demo/run-demo.mjs [--lang en|zh-CN]

Options:
  --lang <en|zh-CN>   Output language (default: en)
  -h, --help          Show this help
`;

function parseArgs(argv) {
  let lang = 'en';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      return { help: true, lang };
    }
    if (a === '--lang') {
      const v = argv[++i];
      if (!v || v.startsWith('-')) throw new Error('missing value for --lang (expected en or zh-CN)');
      lang = v;
      continue;
    }
    if (a.startsWith('--lang=')) {
      lang = a.slice('--lang='.length);
      continue;
    }
    throw new Error(`unknown argument: ${a}`);
  }
  if (lang !== 'en' && lang !== 'zh-CN') {
    throw new Error(`unknown language: ${lang} (expected en or zh-CN)`);
  }
  return { help: false, lang };
}

const TEXT = {
  en: {
    noGit: 'Git not found on PATH — install Git and re-run.',
    gitBroken: (detail) => `Git is not working properly (${detail}) — fix your Git installation and re-run.`,
    banner: '=== PhaseLeap Demo ===',
    subtitle: 'Two real mechanisms in under a minute: client-side git-guard + baseline-aware PR gate (dry-run).',
    act1Title: '--- Act 1: git-guard stops accidental bulk commits (no Docker, no network) ---',
    act1Intro: 'Simulating an AI client calling hooks/git-guard.mjs (PreToolUse protocol) in a temp repo that also has unrelated WIP files:',
    act1Cmd: (i, cmd) => `  [${i}] Command : ${cmd}`,
    act1Deny: '      Verdict : BLOCKED (deny)',
    act1Allow: '      Verdict : ALLOWED (allow)',
    act1WhyAddAll: '      Summary : Bulk staging is blocked so another window\'s WIP is never swept into your commit.',
    act1WhyCommitAll: '      Summary : Bulk commit (-a / -am) is blocked; stage specific files first, then commit.',
    act1WhyAddFile: '      Summary : Explicit file path is allowed; unrelated WIP stays unstaged.',
    act1HookMsg: (reason) => `      Hook msg: ${reason}`,
    act2Title: '--- Act 2: phaseleap-gate baseline-aware PR check (--dry-run --once) ---',
    act2Intro: 'Creating a throwaway local repo (main already has 1 known failing test) and running gate/gate.mjs --dry-run --once:',
    act2NoDocker: [
      '  [SKIP] Docker is not available or the daemon is not running.',
      '  Why  : phaseleap-gate runs PR tests inside a locked-down Docker sandbox and intentionally',
      '         refuses to fall back to the host. Act 1 works without Docker; Act 2 needs Docker.',
      '  Fix  : Start Docker, build the sandbox image once, then re-run this demo:',
      '           node gate/docker/build-image.mjs',
      '           node demo/run-demo.mjs',
    ],
    act2NoImage: (img) => [
      `  [SKIP] Sandbox image "${img}" is not built yet.`,
      '  Why  : phaseleap-gate runs PR tests inside a locked-down Docker sandbox (never on the host).',
      '  Fix  : Build the sandbox image once, then re-run this demo:',
      '           node gate/docker/build-image.mjs',
      '           node demo/run-demo.mjs',
    ],
    act2VerdictLine: (s) => `  Result    : ${s}`,
    act2Pr1: (stats) => `  PR #1 (Add mul()) -> PASS${stats ? ` (${stats})` : ''}`,
    act2Pr1Why: '    Why: 1 test still fails after merging, but that same test already fails on main -> 0 new failures.',
    act2Pr1Note: '    Note: "tests passed" mark stays withheld until a maintainer runs --accept-baseline.',
    act2Pr2: (stats) => `  PR #2 (Add sub()) -> FAIL${stats ? ` (${stats})` : ''}`,
    act2Pr2Why: (names) => `    Why: Merging introduced 1 new failing test not failing on main -> ${names}`,
    act2DryRun: (planned) => `  Mode      : dry-run, 0 platform writes (planned ${planned}, none sent; no hosting account, no network).`,
    doneLine: (sec) => `Done in ${sec}s. Temporary files cleaned up.`,
    nextTitle: 'Next steps:',
    nextLines: [
      '  1. Preview installing rules & hooks : node scripts/install-core.mjs --client all --dry-run',
      '  2. Install for your AI clients      : node scripts/install-core.mjs --client all',
      '  3. Self-hosted PR gate guide        : gate/README.md',
      '  4. Early real-world numbers         : docs/early-results.md',
    ],
  },
  'zh-CN': {
    noGit: 'PATH 中未找到 Git — 请先安装 Git 后重试。',
    gitBroken: (detail) => `Git 无法正常运行（${detail}）— 请检查 Git 安装后重试。`,
    banner: '=== PhaseLeap 演示 ===',
    subtitle: '1 分钟亲眼看到两件事：客户端 git-guard 拦误提交 + 按主干基线只判新增失败的 PR 门禁（dry-run）。',
    act1Title: '--- 第 1 幕：git-guard 拦下批量误提交（不依赖 Docker，不联网）---',
    act1Intro: '在临时 git 仓库（含其他窗口的未提交 WIP）里，按真实客户端 PreToolUse 协议调用 hooks/git-guard.mjs：',
    act1Cmd: (i, cmd) => `  [${i}] 命令：${cmd}`,
    act1Deny: '      判定：拦截（deny）',
    act1Allow: '      判定：放行（allow）',
    act1WhyAddAll: '      说明：禁止批量暂存，防止把其他窗口的 WIP 一并提交。',
    act1WhyCommitAll: '      说明：禁止批量提交（-a / -am），须先 git add <具体文件> 再提交。',
    act1WhyAddFile: '      说明：明确指定具体文件路径，放行；其他 WIP 保持未暂存。',
    act1HookMsg: (reason) => `      钩子原因：${reason}`,
    act2Title: '--- 第 2 幕：phaseleap-gate 基线对比 PR 门禁（--dry-run --once）---',
    act2Intro: '用 gate/examples/local-demo.mjs 生成临时演示仓（main 上已有 1 条已知失败测试），运行 gate/gate.mjs --dry-run --once：',
    act2NoDocker: [
      '  [跳过] 未检测到可用的 Docker（未安装或守护进程未启动）。',
      '  原因：phaseleap-gate 强制在加固的 Docker 沙箱里跑 PR 测试，刻意不回退到宿主机执行。',
      '        第 1 幕无需 Docker；第 2 幕需要 Docker。',
      '  启用：启动 Docker、构建一次沙箱镜像后重跑本演示：',
      '          node gate/docker/build-image.mjs',
      '          node demo/run-demo.mjs --lang zh-CN',
    ],
    act2NoImage: (img) => [
      `  [跳过] 尚未构建沙箱镜像 "${img}"。`,
      '  原因：phaseleap-gate 只在 Docker 沙箱里运行 PR 测试，绝不在宿主机执行。',
      '  启用：先构建一次沙箱镜像，再重跑本演示：',
      '          node gate/docker/build-image.mjs',
      '          node demo/run-demo.mjs --lang zh-CN',
    ],
    act2VerdictLine: (s) => `  门禁汇总：${s}`,
    act2Pr1: (stats) => `  PR #1（Add mul()）-> 通过（pass）${stats ? ` [${stats}]` : ''}`,
    act2Pr1Why: '    原因：合并后虽有 1 条测试失败，但该失败在 main 主干上本就存在 -> 新增失败 0 条，放行。',
    act2Pr1Note: '    补充：在维护者执行 --accept-baseline 接受基线前，「测试通过」标记仍暂不打上。',
    act2Pr2: (stats) => `  PR #2（Add sub()）-> 不通过（fail）${stats ? ` [${stats}]` : ''}`,
    act2Pr2Why: (names) => `    原因：合并后相对 main 主干新增 1 条失败测试 -> ${names}`,
    act2DryRun: (planned) => `  模式说明：dry-run，零平台写操作（计划写入 ${planned} 次，实际发送 0 次；无需托管账号、不联网）。`,
    doneLine: (sec) => `完成，耗时 ${sec} 秒。临时目录已清理。`,
    nextTitle: '下一步：',
    nextLines: [
      '  1. 预览安装规则与钩子（中文）：node scripts/install-core.mjs --client all --lang zh-CN --dry-run',
      '  2. 安装到你的 AI 客户端      ：node scripts/install-core.mjs --client all --lang zh-CN',
      '  3. 自托管 PR 门禁文档        ：gate/README.zh-CN.md',
      '  4. 真实团队早期数据          ：docs/early-results.zh-CN.md',
    ],
  },
};

function makeIsolatedEnv(tmpRoot, lang) {
  const gitCfg = path.join(tmpRoot, 'gitconfig');
  if (!fs.existsSync(gitCfg)) {
    fs.writeFileSync(
      gitCfg,
      '[user]\n\tname = demo\n\temail = demo@localhost\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n'
    );
  }
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: gitCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  delete env.PHASELEAP_CONFIG;
  if (lang === 'zh-CN') env.PHASELEAP_LANG = 'zh-CN';
  else delete env.PHASELEAP_LANG;
  return env;
}

function ensureGitAvailable(t) {
  const r = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true });
  if (r.error && r.error.code === 'ENOENT') {
    console.error(t.noGit);
    return false;
  }
  if (r.error || r.status !== 0) {
    const detail = r.error ? r.error.message : (r.stderr || r.stdout || `exit ${r.status}`).trim();
    console.error(t.gitBroken(detail));
    return false;
  }
  return true;
}

function runGit(cwd, env, t, ...args) {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true });
  if (r.error && r.error.code === 'ENOENT') throw new Error(t.noGit);
  if (r.error) throw new Error(`git failed to start: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout || '').trim()}`);
  return r.stdout;
}

function callGitGuard(cmd, cwd, env) {
  const hook = path.join(REPO_ROOT, 'hooks', 'git-guard.mjs');
  const payload = JSON.stringify({ cwd, tool_input: { command: cmd } });
  const r = spawnSync(process.execPath, [hook, '--format', 'claude'], {
    cwd: REPO_ROOT,
    env,
    input: payload,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (r.error) throw new Error(`failed to run git-guard.mjs: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`git-guard.mjs exited ${r.status}: ${r.stderr}`);
  const out = (r.stdout || '').trim();
  if (!out) return { decision: 'allow', reason: '' };
  const parsed = JSON.parse(out);
  const h = parsed.hookSpecificOutput || {};
  return {
    decision: h.permissionDecision || 'allow',
    reason: h.permissionDecisionReason || '',
  };
}

function runAct1(tmpRoot, env, t) {
  console.log(t.act1Title);
  console.log(t.act1Intro);
  console.log('');

  const repoDir = path.join(tmpRoot, 'act1-repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  runGit(repoDir, env, t, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repoDir, 'src', 'app.js'), 'export const version = 1;\n');
  runGit(repoDir, env, t, 'add', 'src/app.js');
  runGit(repoDir, env, t, 'commit', '-q', '-m', 'init');

  // Modify target file and leave an unrelated WIP file in the working tree.
  fs.writeFileSync(path.join(repoDir, 'src', 'app.js'), 'export const version = 2;\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'other-window-wip.js'), '// unfinished work from another session\n');

  const cases = [
    { cmd: 'git add -A', expected: 'deny', summary: t.act1WhyAddAll },
    { cmd: 'git commit -am "x"', expected: 'deny', summary: t.act1WhyCommitAll },
    { cmd: 'git add src/app.js', expected: 'allow', summary: t.act1WhyAddFile },
  ];

  cases.forEach((c, idx) => {
    const res = callGitGuard(c.cmd, repoDir, env);
    if (res.decision !== c.expected) {
      throw new Error(`Act 1 unexpected verdict for "${c.cmd}": expected ${c.expected}, got ${res.decision}`);
    }
    console.log(t.act1Cmd(idx + 1, c.cmd));
    console.log(res.decision === 'deny' ? t.act1Deny : t.act1Allow);
    console.log(c.summary);
    if (res.reason) console.log(t.act1HookMsg(res.reason));
  });
  console.log('');
}

function probeDockerAndImage(image) {
  const info = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  if (info.error || info.status !== 0) {
    return { dockerOk: false, imageOk: false };
  }
  const img = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  return { dockerOk: true, imageOk: !img.error && img.status === 0 };
}

function parseGateOutput(output) {
  const roundMatch = output.match(/round finished:\s*([^\r\n]+)/);
  const roundLine = roundMatch ? roundMatch[1].trim() : '';
  const summaryMatch = roundLine.match(/^([^;]+)/);
  const verdicts = summaryMatch ? summaryMatch[1].trim() : '';
  const plannedMatch = roundLine.match(/dry-run planned\s+(\d+)/);
  const planned = plannedMatch ? Number(plannedMatch[1]) : 0;

  // Per-PR check result lines in order of PR 1 and PR 2.
  const pr1Check = output.match(/PR 1 "Add mul\(\)"[\s\S]*?\[check\] tests -> pass \(([^\r\n]+)\)/);
  const pr2Check = output.match(/PR 2 "Add sub\(\)"[\s\S]*?\[check\] tests -> fail \(([^\r\n]+)\)/);

  // Extract new failing test keys printed under "new failures:".
  const newFailBlock = output.match(/new failures:\r?\n((?:\s+-\s+[^\r\n]+\r?\n?)+)/);
  const newFailKeys = newFailBlock
    ? newFailBlock[1]
        .split(/\r?\n/)
        .map((l) => l.replace(/^\s*-\s*/, '').trim())
        .filter(Boolean)
    : [];

  return {
    roundLine,
    verdicts,
    planned,
    pr1Stats: pr1Check ? pr1Check[1].replace(/\s*\(no accepted baseline\)\s*$/, '').trim() : '',
    pr2Stats: pr2Check ? pr2Check[1].replace(/\s*\(no accepted baseline\)\s*$/, '').trim() : '',
    newFailKeys,
  };
}

function formatTestNames(keys) {
  if (!keys.length) return 'sub';
  return keys
    .map((k) => {
      const parts = k.split('|').filter(Boolean);
      const short = parts.length ? parts[parts.length - 1] : k;
      return short !== k ? `"${short}" (${k})` : `"${k}"`;
    })
    .join(', ');
}

function runAct2(tmpRoot, env, t) {
  console.log(t.act2Title);
  console.log(t.act2Intro);
  console.log('');

  const { dockerOk, imageOk } = probeDockerAndImage(DEFAULT_SANDBOX_IMAGE);
  if (!dockerOk) {
    for (const line of t.act2NoDocker) console.log(line);
    console.log('');
    return { skipped: true };
  }
  if (!imageOk) {
    for (const line of t.act2NoImage(DEFAULT_SANDBOX_IMAGE)) console.log(line);
    console.log('');
    return { skipped: true };
  }

  const demoDir = path.join(tmpRoot, 'gate-demo');
  const localDemoScript = path.join(REPO_ROOT, 'gate', 'examples', 'local-demo.mjs');
  const gen = spawnSync(process.execPath, [localDemoScript, demoDir], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (gen.error || gen.status !== 0) {
    throw new Error(`local-demo.mjs failed (exit ${gen.status}): ${(gen.stderr || gen.stdout || gen.error?.message || '').trim()}`);
  }

  const gateScript = path.join(REPO_ROOT, 'gate', 'gate.mjs');
  const cfgPath = path.join(demoDir, 'gate.config.json');
  const run = spawnSync(process.execPath, [gateScript, '--config', cfgPath, '--dry-run', '--once'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  const combined = `${run.stdout || ''}\n${run.stderr || ''}`;
  if (run.error || run.status !== 0) {
    throw new Error(`gate.mjs failed (exit ${run.status}):\n${combined.trim().split(/\r?\n/).slice(-30).join('\n')}`);
  }

  const parsed = parseGateOutput(combined);
  if (!parsed.verdicts.includes('demo#1=pass') || !parsed.verdicts.includes('demo#2=fail')) {
    throw new Error(`Act 2 expected demo#1=pass and demo#2=fail, got: ${parsed.roundLine || '(missing summary)'}`);
  }

  console.log(t.act2VerdictLine(parsed.verdicts));
  console.log(t.act2Pr1(parsed.pr1Stats));
  console.log(t.act2Pr1Why);
  console.log(t.act2Pr1Note);
  console.log(t.act2Pr2(parsed.pr2Stats));
  console.log(t.act2Pr2Why(formatTestNames(parsed.newFailKeys)));
  console.log(t.act2DryRun(parsed.planned));
  console.log('');
  return { skipped: false };
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[error] ${err.message}\n`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }

  const t = TEXT[opts.lang];
  if (!ensureGitAvailable(t)) {
    process.exitCode = 1;
    return;
  }
  const t0 = Date.now();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'phaseleap-demo-'));
  try {
    const env = makeIsolatedEnv(tmpRoot, opts.lang);
    console.log(t.banner);
    console.log(t.subtitle);
    console.log('');
    runAct1(tmpRoot, env, t);
    runAct2(tmpRoot, env, t);
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(t.doneLine(sec));
    console.log('');
    console.log(t.nextTitle);
    for (const line of t.nextLines) console.log(line);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

try {
  main();
} catch (err) {
  console.error(`[demo failed] ${err?.message || err}`);
  process.exitCode = 1;
}
