#!/usr/bin/env node
// Cross-platform SessionStart preflight hook (Claude Code + Antigravity dual-protocol)
// Strictly read-only & local-only（不联网、不读文件内容、不做任何写操作）:
//   - 仓库钩子目录（配置 hooksPath，默认 .githooks）是否存在、core.hooksPath 是否指向它（相对仓库根解析后比较；macOS/Linux 顺带查可执行位）
//   - 当前分支（识别空仓 unborn 与 detached HEAD；在受保护分支上告警）
//   - 落后 <remote>/HEAD（其次 <remote>/<mainBranch>、受保护分支）多少提交；FETCH_HEAD 超过 fetchStaleHours 提示先 git fetch
//   以上分支名、远端名、钩子目录与阈值均来自 phaseleap.config.json（见 phaseleap-config.mjs）。
//   - ahead/behind vs upstream、tracked/untracked 计数与 worktree 数
// 总时间预算 BUDGET_MS，超出即跳过剩余检查，避免大仓超过 hook 10s 上限。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { branchMatcher, loadConfig, resolveLanguage } from './phaseleap-config.mjs';

const formatArgIdx = process.argv.indexOf('--format');
const forcedFormat = formatArgIdx >= 0 ? (process.argv[formatArgIdx + 1] || '').toLowerCase() : '';

const BUDGET_MS = 7000;
const PER_CALL_MAX_MS = 3000;
const CONFIG = loadConfig();
const LANG = resolveLanguage(CONFIG);
const FETCH_STALE_HOURS = CONFIG.fetchStaleHours;
const REMOTE = CONFIG.remote;
const MAIN_BRANCH = CONFIG.mainBranch;
const HOOKS_PATH = CONFIG.hooksPath.replace(/[\\/]+$/, '');
const isProtected = branchMatcher(CONFIG.protectedBranches);

const MSG = {
  en: {
    branchHint: `create a short feat/* or fix/* branch from the latest ${REMOTE}/${MAIN_BRANCH} before making changes`,
    header: (repoName) => `Session preflight (${repoName}):`,
    unbornBranch: (branch) => `${branch} (unborn repo, no commits yet)`,
    detachedWarn: (sha, hint) => `currently on detached HEAD (${sha}); ${hint}`,
    protectedWarn: (branch, hint) => `currently on protected branch ${branch}; ${hint} (worktree recommended)`,
    hooksDisabled: (hp) => `repo hooks ${hp} not enabled: run \`git config core.hooksPath ${hp}\` first`,
    hooksNotExec: (hp, list) => `${list} in ${hp} lacks execute permission and will not run: chmod +x ${hp}/*`,
    noBaseRef: () => `no ${REMOTE}/${MAIN_BRANCH}`,
    behindBase: (baseRef, n) => `${n} ${n === 1 ? 'commit' : 'commits'} behind ${baseRef}`,
    behindWarn: (baseRef, n) => `HEAD is ${n} ${n === 1 ? 'commit' : 'commits'} behind ${baseRef}; pull the latest ${MAIN_BRANCH} and merge/rebranch before making changes`,
    baseExistsNoCommits: (baseRef) => `${baseRef} exists (no commits yet)`,
    lastFetch: (age) => `; last fetch ${age}h ago`,
    staleFetchWarn: (hours) => `last git fetch was over ${hours}h ago, so the behind count may be stale: run \`git fetch ${REMOTE}\``,
    neverFetched: '; never fetched',
    neverFetchedWarn: () => `this repo has never been fetched (no FETCH_HEAD), so the behind count cannot be trusted: run \`git fetch ${REMOTE}\``,
    noUpstream: 'no upstream',
    upstreamProtectedWarn: (branch, up) => `branch ${branch} tracks ${up}, so a bare git push may write directly to it: run \`git branch --unset-upstream\` then \`git push -u ${REMOTE} ${branch}\``,
    statusFailed: 'git status timed out/failed',
    lineBranch: (branchLabel, abText) => `- Branch: ${branchLabel} -> ${abText}`,
    lineBase: (baseText) => `- Base: ${baseText}`,
    lineWorktree: (statusText, wtCount) => `- Worktree: ${statusText}, worktrees=${wtCount}`,
    lineHooks: (hp) => `- Git hooks: core.hooksPath=${hp || '(unset)'}`,
    lineDirtyNote: '- Note: uncommitted changes present — run `git status --short` before editing to avoid conflicting edits or accidental commits.',
    lineSkipped: (list) => `- Time budget exceeded, skipped: ${list}`,
    lineWarningsHeader: '- Warnings:',
    warnSep: '; ',
  },
  'zh-CN': {
    branchHint: `改代码前请从最新 ${REMOTE}/${MAIN_BRANCH} 开 feat/* 或 fix/* 短分支`,
    header: (repoName) => `开工工作区预检（${repoName}）:`,
    unbornBranch: (branch) => `${branch}（空仓，尚无提交）`,
    detachedWarn: (sha, hint) => `当前为 detached HEAD（${sha}）；${hint}`,
    protectedWarn: (branch, hint) => `当前位于 ${branch} 分支；${hint}（推荐用 worktree）`,
    hooksDisabled: (hp) => `未启用仓库 ${hp}：请先运行 \`git config core.hooksPath ${hp}\``,
    hooksNotExec: (hp, list) => `${hp} 下 ${list} 没有可执行位，钩子不会运行：chmod +x ${hp}/*`,
    noBaseRef: () => `无 ${REMOTE}/${MAIN_BRANCH}`,
    behindBase: (baseRef, n) => `落后 ${baseRef} ${n} 个提交`,
    behindWarn: (baseRef, n) => `当前 HEAD 落后 ${baseRef} 共 ${n} 个提交；动手前请先拉最新 ${MAIN_BRANCH} 并合入/重开分支`,
    baseExistsNoCommits: (baseRef) => `${baseRef} 存在（当前尚无提交）`,
    lastFetch: (age) => `；上次 fetch ${age} 小时前`,
    staleFetchWarn: (hours) => `上次 git fetch 已超过 ${hours} 小时，上面的落后数可能不准：请先 \`git fetch ${REMOTE}\``,
    neverFetched: '；从未 fetch',
    neverFetchedWarn: () => `本仓从未 git fetch（无 FETCH_HEAD），落后数不可信：请先 \`git fetch ${REMOTE}\``,
    noUpstream: '未绑定 upstream',
    upstreamProtectedWarn: (branch, up) => `短分支 ${branch} 的 upstream 是 ${up}，裸 git push 可能直写主干：\`git branch --unset-upstream\` 后用 \`git push -u ${REMOTE} ${branch}\``,
    statusFailed: 'git status 超时/失败，未统计',
    lineBranch: (branchLabel, abText) => `- 分支：${branchLabel} -> ${abText}`,
    lineBase: (baseText) => `- 主干：${baseText}`,
    lineWorktree: (statusText, wtCount) => `- 工作区：${statusText}, worktrees=${wtCount}`,
    lineHooks: (hp) => `- 提交门禁：core.hooksPath=${hp || '(未配置)'}`,
    lineDirtyNote: '- 提醒：工作区存在未提交改动，动手前先 `git status --short` 确认归属，避免双触或误提交。',
    lineSkipped: (list) => `- 时间预算用尽，已跳过：${list}`,
    lineWarningsHeader: '- 待处理提醒：',
    warnSep: '；',
  },
};
const T = MSG[LANG] || MSG.en;
const BRANCH_HINT = T.branchHint;
const startedAt = Date.now();
const skipped = [];

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  raw += chunk;
});
process.stdin.on('end', () => {
  let input = {};
  try {
    input = JSON.parse(raw || '{}') || {};
  } catch {
    input = {};
  }

  const isAntigravity =
    forcedFormat === 'antigravity' ||
    (forcedFormat !== 'claude' && (Array.isArray(input?.workspacePaths) || Boolean(input?.conversationId)));

  const candidateCwd =
    input?.cwd || (Array.isArray(input?.workspacePaths) && input.workspacePaths[0]) || process.cwd();
  const cwd = typeof candidateCwd === 'string' && fs.existsSync(candidateCwd) ? candidateCwd : process.cwd();

  try {
    const report = buildReport(cwd);
    if (!report) emit(isAntigravity, '', '');
    else emit(isAntigravity, report.text, report.warningSummary);
  } catch (err) {
    process.stderr.write(`[preflight] ${err?.message || err}\n`);
    emit(isAntigravity, '', '');
  }
});

function buildReport(cwd) {
  const top = git(['rev-parse', '--show-toplevel', '--git-common-dir'], cwd, 'rev-parse');
  if (!top.ok || !top.stdout) return null;
  const [repoRootRaw, commonDirRaw] = top.stdout.split(/\r?\n/);
  const repoRoot = path.resolve(repoRootRaw);
  const commonDir = commonDirRaw ? path.resolve(cwd, commonDirRaw) : path.join(repoRoot, '.git');
  const repoName = path.basename(repoRoot);

  const warnings = [];
  const lines = [T.header(repoName)];

  // 1) Branch: symbolic-ref works for unborn branches too; fall back to short SHA for detached HEAD.
  const headSha = git(['rev-parse', '--short', '-q', '--verify', 'HEAD'], cwd, 'HEAD');
  const hasCommits = headSha.ok && Boolean(headSha.stdout);
  const sym = git(['symbolic-ref', '--short', '-q', 'HEAD'], cwd, 'symbolic-ref');
  let branch = '';
  let branchLabel;
  if (sym.ok && sym.stdout) {
    branch = sym.stdout;
    branchLabel = hasCommits ? branch : T.unbornBranch(branch);
  } else if (hasCommits) {
    branchLabel = `(detached HEAD @ ${headSha.stdout})`;
    warnings.push(T.detachedWarn(headSha.stdout, BRANCH_HINT));
  } else {
    branchLabel = '(unknown)';
  }
  if (isProtected(branch)) {
    warnings.push(T.protectedWarn(branch, BRANCH_HINT));
  }

  // 2) Repo hooks activation (resolve relative to repo root); skipped when hooksPath is "".
  const githooksDir = HOOKS_PATH ? path.resolve(repoRoot, HOOKS_PATH) : '';
  const hasGithooks = Boolean(githooksDir) && fs.existsSync(githooksDir);
  let configuredHooksPath = '';
  if (hasGithooks) {
    const hp = git(['config', '--get', 'core.hooksPath'], cwd, 'core.hooksPath');
    configuredHooksPath = hp.ok ? hp.stdout : '';
    if (!sameDir(configuredHooksPath ? path.resolve(repoRoot, configuredHooksPath) : '', githooksDir)) {
      warnings.push(T.hooksDisabled(HOOKS_PATH));
    } else if (process.platform !== 'win32') {
      const notExec = [];
      for (const name of safeReaddir(githooksDir)) {
        const full = path.join(githooksDir, name);
        try {
          const st = fs.statSync(full);
          if (st.isFile() && (st.mode & 0o111) === 0 && !name.includes('.')) notExec.push(name);
        } catch {
          // ignore unreadable entries
        }
      }
      if (notExec.length) {
        warnings.push(T.hooksNotExec(HOOKS_PATH, notExec.join(', ')));
      }
    }
  }

  // 3) Behind <remote>/HEAD (then <remote>/<mainBranch>, then plain protected branches); never fetch here.
  let baseRef = '';
  const originHead = git(['symbolic-ref', '-q', '--short', `refs/remotes/${REMOTE}/HEAD`], cwd, `${REMOTE}/HEAD`);
  if (originHead.ok && originHead.stdout) baseRef = originHead.stdout;
  else {
    const names = [MAIN_BRANCH, ...CONFIG.protectedBranches.filter((b) => !b.includes('*') && b !== MAIN_BRANCH)];
    for (const cand of names.map((b) => `${REMOTE}/${b}`)) {
      const v = git(['rev-parse', '--verify', '-q', `refs/remotes/${cand}`], cwd, cand);
      if (v.ok) {
        baseRef = cand;
        break;
      }
    }
  }
  let baseText = T.noBaseRef();
  if (baseRef && hasCommits) {
    const cnt = git(['rev-list', '--count', `HEAD..${baseRef}`], cwd, 'rev-list');
    if (cnt.ok) {
      const behind = Number(cnt.stdout || 0);
      baseText = T.behindBase(baseRef, behind);
      if (behind > 0) warnings.push(T.behindWarn(baseRef, behind));
    }
  } else if (baseRef) {
    baseText = T.baseExistsNoCommits(baseRef);
  }

  // 3b) FETCH_HEAD freshness (local refs may be days old)
  if (baseRef) {
    const fetchHead = path.join(commonDir, 'FETCH_HEAD');
    try {
      const ageH = (Date.now() - fs.statSync(fetchHead).mtimeMs) / 3600000;
      baseText += T.lastFetch(ageH < 1 ? '<1' : Math.floor(ageH));
      if (ageH > FETCH_STALE_HOURS) {
        warnings.push(T.staleFetchWarn(FETCH_STALE_HOURS));
      }
    } catch {
      baseText += T.neverFetched;
      warnings.push(T.neverFetchedWarn());
    }
  }

  // 4) Upstream ahead/behind
  let abText = T.noUpstream;
  if (branch && hasCommits) {
    const up = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], cwd, 'upstream');
    if (up.ok && up.stdout) {
      const counts = git(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], cwd, 'upstream counts');
      if (counts.ok && counts.stdout) {
        const [ahead, behind] = counts.stdout.split(/\s+/).map((n) => Number(n || 0));
        abText = `${up.stdout} (ahead=${ahead}, behind=${behind})`;
        if (isProtected(up.stdout.replace(/^[^/]+\//, '')) && !isProtected(branch)) {
          warnings.push(T.upstreamProtectedWarn(branch, up.stdout));
        }
      } else abText = up.stdout;
    }
  }

  // 5) Working tree dirty counts (no file content read)
  let tracked = 0;
  let untracked = 0;
  let statusText;
  const st = git(['status', '--porcelain'], cwd, 'status');
  if (st.ok) {
    for (const line of st.stdout.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith('??')) untracked++;
      else tracked++;
    }
    statusText = `tracked=${tracked}, untracked=${untracked}`;
  } else {
    statusText = T.statusFailed;
  }

  // 6) Worktrees
  const wt = git(['worktree', 'list', '--porcelain'], cwd, 'worktree');
  const wtCount = wt.ok ? wt.stdout.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length : '?';

  lines.push(T.lineBranch(branchLabel, abText));
  lines.push(T.lineBase(baseText));
  lines.push(T.lineWorktree(statusText, wtCount));
  if (hasGithooks) lines.push(T.lineHooks(configuredHooksPath));
  if (tracked > 0 || untracked > 0) {
    lines.push(T.lineDirtyNote);
  }
  if (skipped.length) lines.push(T.lineSkipped(skipped.join(', ')));
  if (warnings.length > 0) {
    lines.push(T.lineWarningsHeader);
    for (const w of warnings) lines.push(`  * ${w}`);
  }

  const warningSummary = warnings.length > 0 ? `[preflight] ${warnings.join(T.warnSep)}` : '';
  return { text: lines.join('\n'), warningSummary };
}


function sameDir(a, b) {
  if (!a) return false;
  const norm = (p) => {
    let r = path.resolve(p).replace(/[\\/]+$/, '');
    if (process.platform === 'win32') r = r.toLowerCase();
    return r;
  };
  return norm(a) === norm(b);
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function git(args, cwd, label) {
  const remaining = BUDGET_MS - (Date.now() - startedAt);
  if (remaining < 300) {
    skipped.push(label || args[0]);
    return { ok: false, stdout: '' };
  }
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: Math.min(PER_CALL_MAX_MS, remaining),
    windowsHide: true,
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: (res.stdout || '').trim(),
  };
}

function emit(isAntigravity, contextText, warningSummary) {
  if (!contextText) {
    process.stdout.write(isAntigravity ? JSON.stringify({}) : '');
    return;
  }

  if (isAntigravity) {
    const full = warningSummary ? `${warningSummary}\n\n${contextText}` : contextText;
    process.stdout.write(
      JSON.stringify({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: full,
            },
          },
        ],
      })
    );
  } else {
    const payload = {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: contextText,
      },
    };
    if (warningSummary) {
      payload.systemMessage = warningSummary;
    }
    process.stdout.write(JSON.stringify(payload));
  }
}
