import fs from 'node:fs';
import path from 'node:path';
import { git } from './proc.mjs';
import { stateFileName } from './state.mjs';

// Dedicated bare mirror + throwaway worktrees; never the user's working copy.
// The host only does git operations (fetch / merge / diff / tree assembly) and never executes PR code;
// the merged worktree is only read by the AI reviewer, every check runs in the Docker sandbox.
// All git calls go through lib/proc.mjs git(): no system config, empty LFS filters and credential helper,
// no hooks, timeouts.

const ZERO_SHA = '0'.repeat(40);

export class Workspace {
  /**
   * remoteUrl: clone URL (from config or the platform default); prRef(n): the PR head ref on the remote
   * (e.g. refs/pull/N/head); fileProtocol: only for the test-only local platform.
   */
  constructor({ workDir, repo, base, remoteUrl, prRef = (n) => `refs/pull/${n}/head`, fileProtocol = false }) {
    if (!remoteUrl) throw new Error('remoteUrl is required');
    const slug = stateFileName(repo).replace(/\.json$/, '');
    this.workDir = workDir;
    this.base = base;
    this.mirror = path.join(workDir, slug + '.git');
    this.wtRoot = path.join(workDir, slug + '-wt');
    this.remoteUrl = remoteUrl;
    this.prRef = prRef;
    this.fileProtocol = fileProtocol;
    this.emptyHooks = path.join(workDir, '_no-hooks');
  }

  g(args, opts = {}) {
    return git(args, { cwd: this.mirror, hooksDir: this.emptyHooks, fileProtocol: this.fileProtocol, ...opts });
  }

  ensureMirror() {
    fs.mkdirSync(this.workDir, { recursive: true });
    fs.mkdirSync(this.emptyHooks, { recursive: true });
    if (!fs.existsSync(path.join(this.mirror, 'HEAD'))) {
      git(['clone', '--bare', '--no-tags', '--', this.remoteUrl, this.mirror], { cwd: this.workDir, hooksDir: this.emptyHooks, timeoutSec: 1800, fileProtocol: this.fileProtocol });
    }
    // Neither the mirror nor its worktrees run hooks (PR-supplied hook directories must never execute).
    this.g(['config', 'core.hooksPath', this.emptyHooks.replace(/\\/g, '/')]);
    this.g(['config', 'core.longpaths', 'true']);
    this.g(['config', 'core.symlinks', 'false']);
    this.g(['config', 'gc.auto', '0']);
    this.g(['worktree', 'prune']);
  }

  /** Fetch the target branch and the PR head; returns { baseSha, headSha }. */
  fetchPr(n) {
    this.g(['fetch', '--no-tags', '--force', '--no-recurse-submodules', 'origin',
      `+refs/heads/${this.base}:refs/heads/${this.base}`,
      `+${this.prRef(n)}:refs/gate/pr/${n}`], { timeoutSec: 900 });
    const baseSha = this.g(['rev-parse', `refs/heads/${this.base}`]).stdout.trim();
    const headSha = this.g(['rev-parse', `refs/gate/pr/${n}`]).stdout.trim();
    return { baseSha, headSha };
  }

  /** Fetch only the target branch (--accept-baseline); returns its sha. */
  fetchBase() {
    this.g(['fetch', '--no-tags', '--force', '--no-recurse-submodules', 'origin',
      `+refs/heads/${this.base}:refs/heads/${this.base}`], { timeoutSec: 900 });
    return this.g(['rev-parse', `refs/heads/${this.base}`]).stdout.trim();
  }

  addWorktree(name, sha) {
    fs.mkdirSync(this.wtRoot, { recursive: true });
    const dir = path.join(this.wtRoot, name);
    this.removeWorktree(dir);
    this.g(['worktree', 'add', '--detach', '--force', dir, sha], { timeoutSec: 600 });
    return dir;
  }

  removeWorktree(dir) {
    if (!fs.existsSync(dir)) { this.g(['worktree', 'prune'], { allowFail: true }); return; }
    this.g(['worktree', 'remove', '--force', '--force', dir], { allowFail: true, timeoutSec: 600 });
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* long-path fallback failure is not fatal */ }
    this.g(['worktree', 'prune'], { allowFail: true });
  }

  /**
   * Merge the PR head into the target branch. Returns { dir, conflict, mergeError, mergeSha, changed[{status,path}], diff }.
   * Only real unmerged paths count as a conflict; any other merge failure (disk, filter, permissions) is mergeError -> maintainer.
   */
  prepareMerged(n, baseSha, headSha) {
    const dir = this.addWorktree(`pr${n}-${headSha.slice(0, 8)}`, baseSha);
    const g = (args, o = {}) => git(args, { cwd: dir, hooksDir: this.emptyHooks, ...o });
    const id = ['-c', 'user.name=phaseleap-gate', '-c', 'user.email=gate@localhost', '-c', 'commit.gpgsign=false'];
    const m = g([...id, 'merge', '--no-ff', '--no-edit', '--no-verify', '-m', `gate: merge PR ${n} into ${this.base}`, headSha], { allowFail: true, timeoutSec: 600 });
    if (m.code !== 0) {
      const unmerged = g(['diff', '--no-textconv', '--no-ext-diff', '--name-only', '--diff-filter=U'], { allowFail: true }).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
      g(['merge', '--abort'], { allowFail: true });
      this.removeWorktree(dir);
      const detail = (m.stdout + m.stderr).slice(-1500);
      if (unmerged.length) return { dir: null, conflict: true, conflictFiles: unmerged, detail };
      return { dir: null, conflict: false, mergeError: detail || `git merge exited ${m.code}` };
    }
    const mergeSha = g(['rev-parse', 'HEAD']).stdout.trim();
    const changed = parseNameStatus(g(['-c', 'core.quotepath=false', 'diff', '--no-textconv', '--no-ext-diff', '--name-status', '--no-renames', baseSha, mergeSha]).stdout);
    const diff = g(['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--stat', '--patch', baseSha, mergeSha]).stdout;
    return { dir, conflict: false, mergeSha, changed, diff };
  }

  /** File content at a commit (null when absent). */
  showAt(sha, p) {
    const r = this.g(['show', `${sha}:${p}`], { allowFail: true, timeoutSec: 60 });
    return r.code === 0 ? r.stdout : null;
  }

  /** Does a word appear anywhere in the target-branch tree (new environment variable detection)? */
  grepBase(baseSha, word) {
    const r = this.g(['grep', '-q', '-w', '-F', '-e', word, baseSha, '--'], { allowFail: true, timeoutSec: 120 });
    return r.code === 0;
  }

  /**
   * Tree object with gate paths reverted to the target-branch version (temporary index; no worktree touched).
   * files: PR-changed files matching gate_paths; taken from the base when present there, deleted otherwise.
   */
  overlaidTree(mergeSha, baseSha, files, tmpDir) {
    if (!files.length) return this.g(['rev-parse', `${mergeSha}^{tree}`]).stdout.trim();
    fs.mkdirSync(tmpDir, { recursive: true });
    const idx = path.join(tmpDir, `gate-${process.pid}-${Date.now()}.index`);
    const env = { GIT_INDEX_FILE: idx };
    try {
      this.g(['read-tree', mergeSha], { extraEnv: env });
      const lines = [];
      for (const p of files) {
        const ls = this.g(['ls-tree', baseSha, '--', p]).stdout.trim();
        const m = ls.match(/^(\d+) blob ([0-9a-f]{40})\t/);
        lines.push(m ? `${m[1]} ${m[2]}\t${p}` : `0 ${ZERO_SHA}\t${p}`);
      }
      this.g(['update-index', '--index-info'], { extraEnv: env, input: lines.join('\n') + '\n' });
      return this.g(['write-tree'], { extraEnv: env }).stdout.trim();
    } finally {
      try { fs.rmSync(idx, { force: true }); } catch { /* ignore */ }
    }
  }
}

export function parseNameStatus(text) {
  return String(text).split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [status, ...rest] = l.split('\t');
    return { status: status[0], path: rest.join('\t') };
  });
}
