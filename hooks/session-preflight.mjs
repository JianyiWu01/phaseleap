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
import { branchMatcher, loadConfig } from './phaseleap-config.mjs';

const formatArgIdx = process.argv.indexOf('--format');
const forcedFormat = formatArgIdx >= 0 ? (process.argv[formatArgIdx + 1] || '').toLowerCase() : '';

const BUDGET_MS = 7000;
const PER_CALL_MAX_MS = 3000;
const CONFIG = loadConfig();
const FETCH_STALE_HOURS = CONFIG.fetchStaleHours;
const REMOTE = CONFIG.remote;
const MAIN_BRANCH = CONFIG.mainBranch;
const HOOKS_PATH = CONFIG.hooksPath.replace(/[\\/]+$/, '');
const isProtected = branchMatcher(CONFIG.protectedBranches);
const BRANCH_HINT = `改代码前请从最新 ${REMOTE}/${MAIN_BRANCH} 开 feat/* 或 fix/* 短分支`;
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
  const lines = [`开工工作区预检（${repoName}）:`];

  // 1) Branch: symbolic-ref works for unborn branches too; fall back to short SHA for detached HEAD.
  const headSha = git(['rev-parse', '--short', '-q', '--verify', 'HEAD'], cwd, 'HEAD');
  const hasCommits = headSha.ok && Boolean(headSha.stdout);
  const sym = git(['symbolic-ref', '--short', '-q', 'HEAD'], cwd, 'symbolic-ref');
  let branch = '';
  let branchLabel;
  if (sym.ok && sym.stdout) {
    branch = sym.stdout;
    branchLabel = hasCommits ? branch : `${branch}（空仓，尚无提交）`;
  } else if (hasCommits) {
    branchLabel = `(detached HEAD @ ${headSha.stdout})`;
    warnings.push(`当前为 detached HEAD（${headSha.stdout}）；${BRANCH_HINT}`);
  } else {
    branchLabel = '(unknown)';
  }
  if (isProtected(branch)) {
    warnings.push(`当前位于 ${branch} 分支；${BRANCH_HINT}（推荐用 worktree）`);
  }

  // 2) Repo hooks activation (resolve relative to repo root); skipped when hooksPath is "".
  const githooksDir = HOOKS_PATH ? path.resolve(repoRoot, HOOKS_PATH) : '';
  const hasGithooks = Boolean(githooksDir) && fs.existsSync(githooksDir);
  let configuredHooksPath = '';
  if (hasGithooks) {
    const hp = git(['config', '--get', 'core.hooksPath'], cwd, 'core.hooksPath');
    configuredHooksPath = hp.ok ? hp.stdout : '';
    if (!sameDir(configuredHooksPath ? path.resolve(repoRoot, configuredHooksPath) : '', githooksDir)) {
      warnings.push(`未启用仓库 ${HOOKS_PATH}：请先运行 \`git config core.hooksPath ${HOOKS_PATH}\``);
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
        warnings.push(`${HOOKS_PATH} 下 ${notExec.join(', ')} 没有可执行位，钩子不会运行：chmod +x ${HOOKS_PATH}/*`);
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
  let baseText = `无 ${REMOTE}/${MAIN_BRANCH}`;
  if (baseRef && hasCommits) {
    const cnt = git(['rev-list', '--count', `HEAD..${baseRef}`], cwd, 'rev-list');
    if (cnt.ok) {
      const behind = Number(cnt.stdout || 0);
      baseText = `落后 ${baseRef} ${behind} 个提交`;
      if (behind > 0) warnings.push(`当前 HEAD 落后 ${baseRef} 共 ${behind} 个提交；动手前请先拉最新 ${MAIN_BRANCH} 并合入/重开分支`);
    }
  } else if (baseRef) {
    baseText = `${baseRef} 存在（当前尚无提交）`;
  }

  // 3b) FETCH_HEAD freshness (local refs may be days old)
  if (baseRef) {
    const fetchHead = path.join(commonDir, 'FETCH_HEAD');
    try {
      const ageH = (Date.now() - fs.statSync(fetchHead).mtimeMs) / 3600000;
      baseText += `；上次 fetch ${ageH < 1 ? '<1' : Math.floor(ageH)} 小时前`;
      if (ageH > FETCH_STALE_HOURS) {
        warnings.push(`上次 git fetch 已超过 ${FETCH_STALE_HOURS} 小时，上面的落后数可能不准：请先 \`git fetch ${REMOTE}\``);
      }
    } catch {
      baseText += '；从未 fetch';
      warnings.push(`本仓从未 git fetch（无 FETCH_HEAD），落后数不可信：请先 \`git fetch ${REMOTE}\``);
    }
  }

  // 4) Upstream ahead/behind
  let abText = '未绑定 upstream';
  if (branch && hasCommits) {
    const up = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], cwd, 'upstream');
    if (up.ok && up.stdout) {
      const counts = git(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], cwd, 'upstream counts');
      if (counts.ok && counts.stdout) {
        const [ahead, behind] = counts.stdout.split(/\s+/).map((n) => Number(n || 0));
        abText = `${up.stdout} (ahead=${ahead}, behind=${behind})`;
        if (isProtected(up.stdout.replace(/^[^/]+\//, '')) && !isProtected(branch)) {
          warnings.push(`短分支 ${branch} 的 upstream 是 ${up.stdout}，裸 git push 可能直写主干：\`git branch --unset-upstream\` 后用 \`git push -u ${REMOTE} ${branch}\``);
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
    statusText = 'git status 超时/失败，未统计';
  }

  // 6) Worktrees
  const wt = git(['worktree', 'list', '--porcelain'], cwd, 'worktree');
  const wtCount = wt.ok ? wt.stdout.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length : '?';

  lines.push(`- 分支：${branchLabel} -> ${abText}`);
  lines.push(`- 主干：${baseText}`);
  lines.push(`- 工作区：${statusText}, worktrees=${wtCount}`);
  if (hasGithooks) lines.push(`- 提交门禁：core.hooksPath=${configuredHooksPath || '(未配置)'}`);
  if (tracked > 0 || untracked > 0) {
    lines.push('- 提醒：工作区存在未提交改动，动手前先 `git status --short` 确认归属，避免双触或误提交。');
  }
  if (skipped.length) lines.push(`- 时间预算用尽，已跳过：${skipped.join(', ')}`);
  if (warnings.length > 0) {
    lines.push('- 待处理提醒：');
    for (const w of warnings) lines.push(`  * ${w}`);
  }

  const warningSummary = warnings.length > 0 ? `[preflight] ${warnings.join('；')}` : '';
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
