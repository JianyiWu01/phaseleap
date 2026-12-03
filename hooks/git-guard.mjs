#!/usr/bin/env node
// Cross-platform Git safety PreToolUse hook (Claude Code + Antigravity dual-protocol)
//
// 判定（多段命令取最严）：
// - deny：批量暂存 / 批量提交（防多窗口并发把别人的 WIP 一起提交）
//     git add|stage  -A / --all / --no-ignore-removal / -u / --update / . / ./ / :/ （含组合短参 -Av、`--` 之后的 .）
//     git commit     -a / --all（含组合短参 -am / -qa / -va / -sam 等）
// - ask（Antigravity 为 force_ask，忽略已缓存的放行）：
//     1) commit --no-verify / -n、push --no-verify（绕过仓库 .githooks 凭据扫描）
//     2) push 高危：force（-f / --force* / +refspec / -fu 等组合短参）、删远端分支（--delete / -d / :refspec）、
//        推 tag（--tags / --follow-tags / tags/* / 本地存在的同名 tag / deployRefPrefixes 前缀如 deploy-* / 含变量的 refspec）、--mirror / --prune / --all
//     3) 推到受保护分支（phaseleap.config.json 的 protectedBranches，默认 main / master）：显式 refspec，
//        或无 refspec / HEAD 时按 `symbolic-ref` + `@{push}` 解析真实目标
//     4) 无法可靠判断（输入解析失败、取不到命令、需要解析 push 目标但 git 调用失败）→ fail-safe 转人工确认
// - allow：其余命令
//
//     5) `git -c core.hooksPath=…`、`git config core.hooksPath <非配置的 hooksPath>` / `--unset`（同样会绕过仓库钩子）
//
// 实现：按 ; && || | & 与换行分段，引号感知分词（引号内字面量不参与匹配），跳过 git 全局选项（-C / -c / --git-dir ...）；
// `bash -c` / `sh -c` / `pwsh -Command` / `cmd /c` 的字符串参数递归判定；`cd X` / `pushd X` / `Set-Location X` 改变后续段的 cwd。
// 已知限制：不展开 shell 变量、别名（含 git alias.*）、`$(...)` 命令替换与 `git add "$PWD"` 这类绝对路径批量暂存；
// 本地 hook 只减少误操作，不是门禁——服务端须在 Git 托管平台把主干设为保护分支并配 CI 必过检查。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { branchMatcher, loadConfig, resolveLanguage } from './phaseleap-config.mjs';

const formatArgIdx = process.argv.indexOf('--format');
const forcedFormat = formatArgIdx >= 0 ? (process.argv[formatArgIdx + 1] || '').toLowerCase() : '';

const CONFIG = loadConfig();
const LANG = resolveLanguage(CONFIG);
const isProtected = branchMatcher(CONFIG.protectedBranches);
const PROTECTED_LABEL = CONFIG.protectedBranches.join('/') || '(none)';
const HOOKS_PATH = CONFIG.hooksPath;
const HOOKS_LABEL = HOOKS_PATH || (LANG === 'zh-CN' ? '仓库钩子' : 'repo hooks');

const MSG = {
  en: {
    badJson: 'could not parse PreToolUse input JSON',
    missingCmdAgy: 'command argument missing from toolCall (CommandLine/commandLine/command)',
    missingCmdClaude: 'tool_input.command is empty',
    evalError: (m) => `evaluation error: ${m}`,
    addShortA: (a) => `git add ${a} (includes -A)`,
    addShortU: (a) => `git add ${a} (includes -u, equivalent to commit -a)`,
    commitNoVerify: () => `git commit --no-verify (bypasses ${HOOKS_LABEL})`,
    commitShortA: (a) => `git commit ${a} (includes -a)`,
    commitShortN: (a) => `git commit ${a} (includes -n / --no-verify, bypasses ${HOOKS_LABEL})`,
    pushRiskLong: {
      '--force': 'force push',
      '--force-with-lease': 'force push',
      '--force-if-includes': 'force push',
      '--delete': 'delete remote branch/ref',
      '--tags': 'push tags',
      '--follow-tags': 'push tags',
      '--mirror': 'mirror push',
      '--prune': 'prune remote refs',
      '--all': 'push all branches (including protected branches)',
      '--branches': 'push all branches (including protected branches)',
      '--no-verify': '--no-verify bypasses repo hooks',
    },
    pushHighRiskLong: (label, name) => `high-risk push (${label}: ${name})`,
    pushForceShort: (a) => `high-risk push (force: ${a})`,
    pushDeleteShort: (a) => `high-risk push (delete remote branch: ${a})`,
    barePushResolveFail: (err) => `cannot resolve target of bare git push (${err}); failing safe to human confirmation`,
    barePushTarget: (target, branch) => `bare git push targets ${target} (current branch ${branch || '(detached)'})`,
    barePushProtected: (branch) => `on protected branch ${branch}; bare git push would push directly to it`,
    barePushDetached: 'detached HEAD; bare git push target is ambiguous',
    pushForceRefspec: (spec) => `high-risk push (force refspec: ${spec})`,
    pushDeleteRefspec: (spec) => `high-risk push (delete remote ref: ${spec})`,
    pushVarRefspec: (spec) => `push refspec contains a variable (${spec}); target cannot be determined statically`,
    pushTagOrDeploy: (spec) => `high-risk push (push tag / deploy-prefix ref: ${spec})`,
    pushSpecResolveFail: (spec, err) => `cannot resolve target of git push ${spec} (${err}); failing safe to human confirmation`,
    pushSpecDetached: (spec) => `git push ${spec} target is ambiguous on detached HEAD`,
    directPush: (branch, spec) => `direct push to ${branch} (${spec})`,
    pushLocalTag: (src) => `high-risk push (push tag: ${src})`,
    notGitRepo: (err) => `not inside a git repository or git unavailable: ${err}`,
    hooksOverride: (seg) => `[git-guard] git -c core.hooksPath=... bypasses ${HOOKS_LABEL}; human confirmation required. Command: ${seg}`,
    hooksConfig: (seg) => `[git-guard] Changing core.hooksPath may disable ${HOOKS_LABEL}; human confirmation required. Command: ${seg}`,
    denyBulkAdd: (hit, seg) => `[git-guard] Multi-window safety: bulk staging is blocked (${hit}). Stage explicit files with git add <file>, and verify git diff --cached --stat / git show --stat HEAD around commits. Command: ${seg}`,
    denyBulkCommit: (hit, seg) => `[git-guard] Multi-window safety: bulk commit is blocked (${hit}). Run git add <file> first, then git commit (without -a). Command: ${seg}`,
    askCommit: (hit, seg) => `[git-guard] ${hit}; human confirmation required. Command: ${seg}`,
    askPush: (hit, seg) => `[git-guard] ${hit}. Team workflow uses short branches + PRs — no direct pushes to protected branches (${PROTECTED_LABEL}), force pushes, remote ref deletions, or tag pushes without explicit confirmation. Command: ${seg}`,
    failSafeReason: (why) => `[git-guard] ${why}; failing safe to human confirmation.`,
  },
  'zh-CN': {
    badJson: '无法解析 PreToolUse 输入 JSON',
    missingCmdAgy: 'toolCall 中取不到命令参数（CommandLine/commandLine/command）',
    missingCmdClaude: 'tool_input.command 为空',
    evalError: (m) => `判定过程异常：${m}`,
    addShortA: (a) => `git add ${a}（含 -A）`,
    addShortU: (a) => `git add ${a}（含 -u，等同 commit -a）`,
    commitNoVerify: () => `git commit --no-verify（绕过 ${HOOKS_LABEL}）`,
    commitShortA: (a) => `git commit ${a}（含 -a）`,
    commitShortN: (a) => `git commit ${a}（含 -n / --no-verify，绕过 ${HOOKS_LABEL}）`,
    pushRiskLong: {
      '--force': 'force push',
      '--force-with-lease': 'force push',
      '--force-if-includes': 'force push',
      '--delete': '删远端分支/ref',
      '--tags': '推 tag',
      '--follow-tags': '推 tag',
      '--mirror': 'mirror 推送',
      '--prune': 'prune 远端 ref',
      '--all': '推全部分支（含受保护分支）',
      '--branches': '推全部分支（含受保护分支）',
      '--no-verify': '--no-verify 绕过仓库钩子',
    },
    pushHighRiskLong: (label, name) => `高风险 push（${label}：${name}）`,
    pushForceShort: (a) => `高风险 push（force：${a}）`,
    pushDeleteShort: (a) => `高风险 push（删远端分支：${a}）`,
    barePushResolveFail: (err) => `无法解析裸 git push 的真实目标（${err}），保守转人工确认`,
    barePushTarget: (target, branch) => `裸 git push 将推到 ${target}（当前分支 ${branch || '(detached)'}）`,
    barePushProtected: (branch) => `当前位于受保护分支 ${branch}，裸 git push 会直推主干`,
    barePushDetached: '当前为 detached HEAD，裸 git push 目标不明确',
    pushForceRefspec: (spec) => `高风险 push（force refspec：${spec}）`,
    pushDeleteRefspec: (spec) => `高风险 push（删远端 ref：${spec}）`,
    pushVarRefspec: (spec) => `push refspec 含变量（${spec}），无法静态判断目标`,
    pushTagOrDeploy: (spec) => `高风险 push（推 tag / 发布前缀 ref：${spec}）`,
    pushSpecResolveFail: (spec, err) => `无法解析 git push ${spec} 的真实目标（${err}），保守转人工确认`,
    pushSpecDetached: (spec) => `detached HEAD 下 git push ${spec} 目标不明确`,
    directPush: (branch, spec) => `直推 ${branch}（${spec}）`,
    pushLocalTag: (src) => `高风险 push（推 tag：${src}）`,
    notGitRepo: (err) => `不在 git 仓库或 git 不可用：${err}`,
    hooksOverride: (seg) => `[git-guard] git -c core.hooksPath=… 会绕过 ${HOOKS_LABEL}，必须人工确认。命令：${seg}`,
    hooksConfig: (seg) => `[git-guard] 修改 core.hooksPath 可能关掉 ${HOOKS_LABEL}，必须人工确认。命令：${seg}`,
    denyBulkAdd: (hit, seg) => `[git-guard] 多窗口并发保护：禁止批量暂存（${hit}）。只允许 git add <具体文件>，commit 前后核验 git diff --cached --stat / git show --stat HEAD。命令：${seg}`,
    denyBulkCommit: (hit, seg) => `[git-guard] 多窗口并发保护：禁止批量提交（${hit}）。先 git add <具体文件> 再 git commit（不带 -a）。命令：${seg}`,
    askCommit: (hit, seg) => `[git-guard] ${hit}，必须人工确认。命令：${seg}`,
    askPush: (hit, seg) => `[git-guard] ${hit}。团队约定走短分支 + PR，不直推受保护分支（${PROTECTED_LABEL}）、不 force push、不删远端分支、不推 tag；如确有授权请人工确认。命令：${seg}`,
    failSafeReason: (why) => `[git-guard] ${why}，保守转为人工确认。`,
  },
};
const T = MSG[LANG] || MSG.en;
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const DEPLOY_REF_RE = CONFIG.deployRefPrefixes.length
  ? new RegExp(`(^|[:/])(${CONFIG.deployRefPrefixes.map(escRe).join('|')})`)
  : null;
const HOOKS_PATH_OK_RE = HOOKS_PATH
  ? new RegExp(`^(\\./)?${escRe(HOOKS_PATH.replace(/^\.\//, '').replace(/[\\/]+$/, ''))}/?$`)
  : null;
const GIT_CALL_TIMEOUT_MS = 2000;

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  raw += chunk;
});
process.stdin.on('end', () => {
  let input = null;
  try {
    input = JSON.parse(raw);
  } catch {
    input = null;
  }

  const isAntigravity =
    forcedFormat === 'antigravity' ||
    (forcedFormat !== 'claude' && Boolean(input) && (Boolean(input.toolCall) || input.hookEventName === 'PreToolUse'));

  if (!input || typeof input !== 'object') {
    failSafe(isAntigravity, T.badJson);
    return;
  }

  const cmd = isAntigravity
    ? String(input.toolCall?.args?.CommandLine ?? input.toolCall?.args?.commandLine ?? input.toolCall?.args?.command ?? '')
    : String(input.tool_input?.command ?? '');

  if (!cmd.trim()) {
    failSafe(isAntigravity, isAntigravity ? T.missingCmdAgy : T.missingCmdClaude);
    return;
  }

  const candidateCwd =
    input.cwd || (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) || process.cwd();
  const cwd = typeof candidateCwd === 'string' && fs.existsSync(candidateCwd) ? candidateCwd : process.cwd();

  let verdict;
  try {
    verdict = evaluate(cmd, cwd);
  } catch (err) {
    failSafe(isAntigravity, T.evalError(err?.message || err));
    return;
  }

  if (verdict.decision === 'allow') {
    if (isAntigravity) {
      // 放行保留 {"decision":"allow"}，不要改成 {}：
      // - Antigravity hooks.md 规定 PreToolUse 输出的 decision 为必填，且 PreToolUse 为 fail-closed，输出 {} 会报错并阻断命令；
      // - hooks.md 字面把 "allow" 描述为 "Automatically allow the tool execution"；
      //   实测 allow 仍走客户端默认权限策略、不绕过「每次询问」。若后续版本行为变化，以实测为准再调整。
      process.stdout.write(JSON.stringify({ decision: 'allow' }));
    }
    return;
  }
  emit(isAntigravity, verdict.decision, verdict.reason);
});

// ---------------------------------------------------------------------------
// Tokenizer: split into segments on ; && || | & and newlines (outside quotes), then words.
// ---------------------------------------------------------------------------
function splitSegments(cmd) {
  const segments = [];
  let words = [];
  let cur = '';
  let hasWord = false;
  let quote = null;

  const pushWord = () => {
    if (hasWord) words.push(cur);
    cur = '';
    hasWord = false;
  };
  const pushSegment = () => {
    pushWord();
    if (words.length) segments.push(words);
    words = [];
  };

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && (cmd[i + 1] === '"' || cmd[i + 1] === '\\' || cmd[i + 1] === '$' || cmd[i + 1] === '`')) {
        cur += cmd[++i];
      } else if (ch === '"') quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasWord = true;
      continue;
    }
    if (ch === '\\' && (cmd[i + 1] === '"' || cmd[i + 1] === "'" || cmd[i + 1] === ' ')) {
      cur += cmd[++i];
      hasWord = true;
      continue;
    }
    if (ch === '\\' && (cmd[i + 1] === '\n' || (cmd[i + 1] === '\r' && cmd[i + 2] === '\n'))) {
      i += cmd[i + 1] === '\r' ? 2 : 1; // bash line continuation
      continue;
    }
    if (ch === '`' && (cmd[i + 1] === '\n' || (cmd[i + 1] === '\r' && cmd[i + 2] === '\n'))) {
      i += cmd[i + 1] === '\r' ? 2 : 1; // PowerShell line continuation
      continue;
    }
    if (ch === '>' || ch === '<') {
      // Redirection (e.g. `2>&1`, `> out.log`, `*>$null`): drop it and its target so it never looks like a refspec/pathspec.
      if (/^[0-9*]+$/.test(cur)) {
        cur = '';
        hasWord = false;
      } else {
        pushWord();
      }
      while (cmd[i + 1] === '>' || cmd[i + 1] === '<') i++;
      if (cmd[i + 1] === '&') {
        i++;
        while (/[0-9-]/.test(cmd[i + 1] || '')) i++;
        continue;
      }
      while (cmd[i + 1] === ' ' || cmd[i + 1] === '\t') i++;
      let q = null;
      while (i + 1 < cmd.length) {
        const n = cmd[i + 1];
        if (q) {
          if (n === q) q = null;
        } else if (n === '"' || n === "'") q = n;
        else if (/[\s;|&<>]/.test(n)) break;
        i++;
      }
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&') {
      // `&` at segment start (PowerShell call operator `& git ...`) is a wrapper, not a separator.
      if (ch === '&' && cmd[i + 1] !== '&' && words.length === 0 && !hasWord) continue;
      if ((ch === '|' && cmd[i + 1] === '|') || (ch === '&' && cmd[i + 1] === '&')) i++;
      pushSegment();
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      pushWord();
      continue;
    }
    cur += ch;
    hasWord = true;
  }
  pushSegment();
  return segments;
}

const WRAPPERS = new Set(['sudo', 'command', 'env', 'exec', 'time', 'nohup', 'call', 'builtin', 'noglob']);

function isGitWord(w) {
  const base = w.replace(/\\/g, '/').split('/').pop().toLowerCase();
  return base === 'git' || base === 'git.exe';
}

function findGit(words) {
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (isGitWord(w)) return i;
    if (WRAPPERS.has(w.toLowerCase()) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || (i > 0 && w.startsWith('-'))) continue;
    return -1;
  }
  return -1;
}

// git global options that consume the next word when given without "=".
const GLOBAL_OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path']);

function parseGitInvocation(words, baseCwd) {
  const gi = findGit(words);
  if (gi < 0) return null;
  let cwd = baseCwd;
  let hooksPathOverride = false;
  let i = gi + 1;
  while (i < words.length) {
    const w = words[i];
    if (w === '-C') {
      if (words[i + 1] !== undefined) cwd = path.resolve(cwd, words[i + 1]);
      i += 2;
      continue;
    }
    if (w === '-c' && /^core\.hookspath\b/i.test(words[i + 1] || '')) hooksPathOverride = true;
    if (GLOBAL_OPTS_WITH_VALUE.has(w)) {
      i += w === '--exec-path' ? 1 : 2;
      continue;
    }
    if (w.startsWith('-')) {
      i += 1;
      continue;
    }
    break;
  }
  if (i >= words.length) return null;
  return { sub: words[i], args: words.slice(i + 1), cwd, hooksPathOverride };
}

// `bash -c "..."`, `pwsh -Command "..."`, `cmd /c "..."`: return the inner command string to re-evaluate.
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'pwsh', 'powershell', 'cmd']);
const SHELL_CMD_FLAGS = new Set(['-c', '-lc', '-ic', '-command', '/c', '/k']);

function shellPayload(words) {
  const base = (words[0] || '').replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.exe$/, '');
  if (!SHELLS.has(base)) return null;
  for (let i = 1; i < words.length - 1; i++) {
    if (SHELL_CMD_FLAGS.has(words[i].toLowerCase())) return words.slice(i + 1).join(' ');
  }
  return null;
}

// `cd X` / `pushd X` / `Set-Location X` change the cwd used to resolve later `git push` segments.
function cdTarget(words) {
  const w0 = (words[0] || '').toLowerCase();
  if (!['cd', 'pushd', 'set-location', 'sl', 'chdir'].includes(w0)) return null;
  const rest = words.slice(1).filter((w) => !w.startsWith('-'));
  return rest[0] || null;
}

// Expand a short-option cluster (e.g. "-sam") into letters, stopping at a value-taking letter.
function shortLetters(word, valueLetters) {
  const letters = [];
  for (let k = 1; k < word.length; k++) {
    const c = word[k];
    letters.push(c);
    if (valueLetters.has(c)) {
      return { letters, consumesNext: k === word.length - 1 };
    }
  }
  return { letters, consumesNext: false };
}

// ---------------------------------------------------------------------------
// Per-subcommand rules
// ---------------------------------------------------------------------------
const BULK_PATHSPECS = new Set(['.', './', '.\\', ':/', ':/.', ':(top)', ':(top).']);

function checkAdd(args) {
  let afterDashDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!afterDashDash && a === '--') {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && a.startsWith('--')) {
      const name = a.split('=')[0];
      if (['--all', '--update', '--no-ignore-removal'].includes(name)) return `git add ${name}`;
      if (name === '--pathspec-from-file') {
        if (!a.includes('=')) i++;
      }
      continue;
    }
    if (!afterDashDash && a.startsWith('-') && a.length > 1) {
      const { letters } = shortLetters(a, new Set());
      if (letters.includes('A')) return T.addShortA(a);
      if (letters.includes('u')) return T.addShortU(a);
      continue;
    }
    if (BULK_PATHSPECS.has(a)) return `git add ${afterDashDash ? '-- ' : ''}${a}`;
  }
  return null;
}

const COMMIT_VALUE_LETTERS = new Set(['m', 'F', 'c', 'C', 't', 'S', 'u']);
const COMMIT_LONG_WITH_VALUE = new Set([
  '--message', '--file', '--reuse-message', '--reedit-message', '--template', '--author', '--date',
  '--fixup', '--squash', '--cleanup', '--trailer', '--pathspec-from-file',
]);

function checkCommit(args) {
  const res = { deny: null, ask: null };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a.startsWith('--')) {
      const name = a.split('=')[0];
      if (name === '--all') res.deny = res.deny || 'git commit --all';
      else if (name === '--no-verify') res.ask = res.ask || T.commitNoVerify();
      else if (COMMIT_LONG_WITH_VALUE.has(name) && !a.includes('=')) i++;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      const { letters, consumesNext } = shortLetters(a, COMMIT_VALUE_LETTERS);
      // -S / -u take only an attached optional value, never the next word.
      const last = letters[letters.length - 1];
      if (consumesNext && last !== 'S' && last !== 'u') i++;
      if (letters.includes('a')) res.deny = res.deny || T.commitShortA(a);
      if (letters.includes('n')) res.ask = res.ask || T.commitShortN(a);
    }
  }
  return res;
}

const PUSH_VALUE_LETTERS = new Set(['o']);
const PUSH_LONG_WITH_VALUE = new Set(['--repo', '--receive-pack', '--exec', '--push-option']);
const PUSH_HIGH_RISK_LONG = new Map(Object.entries(T.pushRiskLong));

function stripHeads(ref) {
  return ref.replace(/^refs\/heads\//, '');
}

function checkPush(args, cwd) {
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const name = a.split('=')[0];
      if (PUSH_HIGH_RISK_LONG.has(name)) return T.pushHighRiskLong(PUSH_HIGH_RISK_LONG.get(name), name);
      if (PUSH_LONG_WITH_VALUE.has(name) && !a.includes('=')) i++;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      const { letters, consumesNext } = shortLetters(a, PUSH_VALUE_LETTERS);
      if (consumesNext) i++;
      if (letters.includes('f')) return T.pushForceShort(a);
      if (letters.includes('d')) return T.pushDeleteShort(a);
      // push -n 是 --dry-run（不是 --no-verify），无副作用，放行。
      continue;
    }
    positionals.push(a);
  }

  const refspecs = positionals.slice(1);
  let headInfo = null;
  const getHead = () => {
    if (!headInfo) headInfo = resolveHead(cwd);
    return headInfo;
  };

  if (refspecs.length === 0) {
    const h = getHead();
    if (!h.ok) return T.barePushResolveFail(h.error);
    if (h.push && isProtected(h.push.replace(/^[^/]+\//, ''))) return T.barePushTarget(h.push, h.branch);
    if (h.branch && isProtected(h.branch)) return T.barePushProtected(h.branch);
    if (!h.branch) return T.barePushDetached;
    return null;
  }

  for (const spec of refspecs) {
    if (spec.startsWith('+')) return T.pushForceRefspec(spec);
    if (spec.startsWith(':')) return T.pushDeleteRefspec(spec);
    if (spec.includes('$')) return T.pushVarRefspec(spec);
    if (/(^|\/)tags\//.test(spec) || (DEPLOY_REF_RE && DEPLOY_REF_RE.test(spec))) return T.pushTagOrDeploy(spec);

    const colon = spec.indexOf(':');
    const src = colon >= 0 ? spec.slice(0, colon) : spec;
    let dst = colon >= 0 ? spec.slice(colon + 1) : spec;

    if (dst === 'HEAD' || dst === '@') {
      const h = getHead();
      if (!h.ok) return T.pushSpecResolveFail(spec, h.error);
      if (!h.branch) return T.pushSpecDetached(spec);
      dst = h.branch;
    }
    if (isProtected(stripHeads(dst))) return T.directPush(stripHeads(dst), spec);

    // Bare tag name (e.g. `git push origin v1.2`): ask when it resolves to a local tag but not a local branch.
    if (colon < 0 && src && src !== 'HEAD' && !src.includes('/') && isLocalTagOnly(cwd, src)) {
      return T.pushLocalTag(src);
    }
  }
  return null;
}

function runGit(cwd, args) {
  const res = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: GIT_CALL_TIMEOUT_MS,
    windowsHide: true,
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: (res.stdout || '').trim(),
    error: res.error ? res.error.message : (res.stderr || '').trim().split(/\r?\n/)[0] || `exit ${res.status}`,
    status: res.status,
  };
}

function resolveHead(cwd) {
  const inside = runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok) return { ok: false, error: T.notGitRepo(inside.error) };
  const sym = runGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const branch = sym.ok ? sym.stdout : '';
  let push = '';
  if (branch) {
    const p = runGit(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{push}']);
    if (p.ok) push = p.stdout;
  }
  return { ok: true, branch, push };
}

function isLocalTagOnly(cwd, name) {
  const tag = runGit(cwd, ['rev-parse', '--verify', '-q', `refs/tags/${name}`]);
  if (!tag.ok) return false;
  const head = runGit(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${name}`]);
  return !head.ok;
}

// ---------------------------------------------------------------------------
function evaluate(cmd, cwd, depth = 0) {
  let ask = null;
  for (const words of splitSegments(cmd)) {
    const inner = depth < 3 ? shellPayload(words) : null;
    if (inner) {
      const r = evaluate(inner, cwd, depth + 1);
      if (r.decision === 'deny') return r;
      if (r.decision === 'ask' && !ask) ask = r.reason;
      continue;
    }
    const cdTo = cdTarget(words);
    if (cdTo) {
      cwd = path.resolve(cwd, cdTo.replace(/^~(?=$|[\\/])/, process.env.HOME || process.env.USERPROFILE || '~'));
      continue;
    }
    const inv = parseGitInvocation(words, cwd);
    if (!inv) continue;
    const segText = words.join(' ').slice(0, 160);
    const sub = inv.sub;
    if (inv.hooksPathOverride && !ask) {
      ask = T.hooksOverride(segText);
    }
    if (sub === 'config' && !ask) {
      const pos = inv.args.filter((a) => !a.startsWith('-'));
      const keyIdx = pos.findIndex((a) => /^core\.hookspath$/i.test(a));
      const isUnset = inv.args.some((a) => a === '--unset' || a === '--unset-all');
      const value = keyIdx >= 0 ? pos[keyIdx + 1] : undefined;
      // Setting it to the configured hooksPath (the documented first-day step) is fine; anything else / unset asks.
      if (keyIdx >= 0 && (isUnset || (value !== undefined && !(HOOKS_PATH_OK_RE && HOOKS_PATH_OK_RE.test(value))))) {
        ask = T.hooksConfig(segText);
      }
    }
    if (sub === 'add' || sub === 'stage') {
      const hit = checkAdd(inv.args);
      if (hit) {
        return {
          decision: 'deny',
          reason: T.denyBulkAdd(hit, segText),
        };
      }
    } else if (sub === 'commit') {
      const r = checkCommit(inv.args);
      if (r.deny) {
        return {
          decision: 'deny',
          reason: T.denyBulkCommit(r.deny, segText),
        };
      }
      if (r.ask && !ask) ask = T.askCommit(r.ask, segText);
    } else if (sub === 'push') {
      const hit = checkPush(inv.args, inv.cwd);
      if (hit && !ask) {
        ask = T.askPush(hit, segText);
      }
    }
  }
  return ask ? { decision: 'ask', reason: ask } : { decision: 'allow', reason: '' };
}

function failSafe(isAntigravity, why) {
  process.stderr.write(`[git-guard] fail-safe: ${why}\n`);
  emit(isAntigravity, 'ask', T.failSafeReason(why));
}

function emit(isAntigravity, decision, reason) {
  if (isAntigravity) {
    const agyDecision = decision === 'ask' ? 'force_ask' : decision;
    process.stdout.write(JSON.stringify({ decision: agyDecision, reason }));
  } else {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: decision,
          permissionDecisionReason: reason,
        },
      })
    );
  }
}
