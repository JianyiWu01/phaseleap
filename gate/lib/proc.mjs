import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redact } from './redact.mjs';
import { EnvError } from './errors.mjs';

const MAX_KEEP = 400_000; // keep only this many trailing characters of output

function resolveNpmCli() {
  const cands = [
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  return cands.find((p) => fs.existsSync(p));
}

/**
 * Turn a logical command into spawnable [file, args, opts] without a shell (no argument injection).
 * Only used for the gate's own tools (docker, the review CLI, node).
 */
export function resolveCommand(argv, cwd) {
  let [cmd, ...rest] = argv;
  if (cmd === 'node') return [process.execPath, rest, {}];
  if (cmd === 'npm' || cmd === 'npx') {
    const cli = resolveNpmCli();
    if (!cli) throw new Error('npm-cli.js not found');
    const file = cmd === 'npm' ? cli : cli.replace(/npm-cli\.js$/, 'npx-cli.js');
    return [process.execPath, [file, ...rest], {}];
  }
  if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(cmd)) {
    if (cwd && !path.isAbsolute(cmd)) cmd = path.resolve(cwd, cmd);
    for (const a of rest) if (/["&|<>^%!]/.test(a)) throw new Error(`refusing .bat/.cmd argument with shell metacharacters: ${a}`);
    const line = [cmd, ...rest].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
    return ['cmd.exe', ['/d', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true }];
  }
  return [cmd, rest, {}];
}

export function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
}

/**
 * Run a command. Resolves { code, timedOut, output, seconds, command }.
 * output is redacted and truncated to the last MAX_KEEP characters.
 * stdinFrom: a readable stream piped to stdin (e.g. `git archive` stdout).
 * onTimeout: callback on timeout (the sandbox uses it to `docker rm -f`; killTree only kills the local CLI).
 * rawStdout: also return the un-redacted stdout as stdoutRaw, only for callers that parse structured
 *   output (the review CLI's JSON). Redaction can corrupt JSON; stdoutRaw must never be logged or posted.
 */
export function run(argv, { cwd, env, timeoutSec = 600, input, stdinFrom, onTimeout, rawStdout = false } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let file, args, extra;
    try {
      [file, args, extra] = resolveCommand(argv, cwd);
    } catch (e) {
      resolve({ code: -1, timedOut: false, output: String(e.message), seconds: 0, command: argv.join(' ') });
      return;
    }
    let buf = '';
    let out = '';
    const push = (d) => {
      buf += d.toString('utf8');
      if (buf.length > MAX_KEEP * 2) buf = buf.slice(-MAX_KEEP);
    };
    let child;
    try {
      child = spawn(file, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...extra });
    } catch (e) {
      resolve({ code: -1, timedOut: false, output: String(e.message), seconds: 0, command: argv.join(' ') });
      return;
    }
    child.stdout.on('data', (d) => { if (rawStdout && out.length < MAX_KEEP * 4) out += d.toString('utf8'); push(d); });
    child.stderr.on('data', push);
    child.stdin.on('error', () => {});
    if (stdinFrom) stdinFrom.pipe(child.stdin);
    else if (input != null) child.stdin.end(input);
    else child.stdin.end();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { onTimeout?.(); } catch { /* ignore */ }
      killTree(child.pid);
    }, timeoutSec * 1000);
    let finished = false;
    const done = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        code: timedOut ? -1 : code,
        timedOut,
        output: redact(buf.slice(-MAX_KEEP)),
        seconds: Math.round((Date.now() - t0) / 1000),
        command: argv.join(' '),
        ...(rawStdout ? { stdoutRaw: out } : {}),
      });
    };
    child.on('error', (e) => { push(`\n[spawn error] ${e.message}\n`); done(-1); });
    child.on('close', (code) => done(code ?? -1));
  });
}

// ---------- the gate's own git calls (hardened) ----------
// 1) never read the system config (it can carry credential helpers, LFS filters, ...);
// 2) -c overrides: empty LFS filters and credential helper, forbid file/ext protocols and submodule
//    recursion, point hooks at an empty directory, no fsmonitor, no symlinks, no external diff;
// 3) never prompt (GIT_TERMINAL_PROMPT=0, GCM_INTERACTIVE=never, ssh BatchMode);
// 4) every call has a timeout; timeouts throw EnvError (retryable).
// The user's global config is kept (SSH settings live there); its dangerous keys are overridden above.

const EMPTY_HOOKS = path.join(os.tmpdir(), 'phaseleap-gate-no-hooks');

/** fileProtocol=true only for the test-only `local` platform (clone/fetch from a local path). */
export function gitHardeningArgs(hooksDir = EMPTY_HOOKS, { fileProtocol = false } = {}) {
  return [
    '-c', `core.hooksPath=${String(hooksDir).replace(/\\/g, '/')}`,
    '-c', 'filter.lfs.process=',
    '-c', 'filter.lfs.smudge=',
    '-c', 'filter.lfs.clean=',
    '-c', 'filter.lfs.required=false',
    '-c', 'credential.helper=',
    '-c', `protocol.file.allow=${fileProtocol ? 'always' : 'never'}`,
    '-c', 'protocol.ext.allow=never',
    '-c', 'submodule.recurse=false',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.symlinks=false',
    '-c', 'core.autocrlf=false',
    '-c', 'diff.external=',
  ];
}

export function gitEnv(base = process.env) {
  const env = { ...base };
  for (const k of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|CONFIG|EXEC_PATH|ASKPASS|SSH|PROXY)/i.test(k) || /^SSH_ASKPASS$/i.test(k)) delete env[k];
  return {
    ...env,
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=4',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
  };
}

const DEFAULT_GIT_TIMEOUT = 300;

/** Synchronous git (only for the gate's own mirror/worktree management). */
export function git(args, { cwd, env, allowFail = false, timeoutSec = DEFAULT_GIT_TIMEOUT, hooksDir, input, extraEnv, fileProtocol = false } = {}) {
  fs.mkdirSync(hooksDir || EMPTY_HOOKS, { recursive: true });
  const full = [...gitHardeningArgs(hooksDir, { fileProtocol }), ...args];
  const r = spawnSync('git', full, {
    cwd, env: { ...gitEnv(env || process.env), ...(extraEnv || {}) }, encoding: 'utf8', windowsHide: true,
    maxBuffer: 512 * 1024 * 1024, timeout: timeoutSec * 1000, killSignal: 'SIGKILL', input,
  });
  if (r.error && (r.error.code === 'ETIMEDOUT' || r.signal)) throw new EnvError(`git ${args.slice(0, 3).join(' ')} timed out after ${timeoutSec}s`);
  if (r.error) throw new EnvError(`git failed to start: ${r.error.message}`);
  if (r.status !== 0 && !allowFail) {
    const msg = redact((r.stderr || '') + (r.stdout || '')).slice(-2000);
    const E = isNetworkGitError(msg) ? EnvError : Error;
    throw new E(`git ${args.join(' ').slice(0, 300)} failed (${r.status}): ${msg}`);
  }
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/** Network/remote git failures (environment-class, retryable). */
export function isNetworkGitError(text) {
  return /Could not resolve host|Connection (timed out|reset|refused|closed)|Operation timed out|unable to access|early EOF|the remote end hung up|kex_exchange_identification|ssh: connect to host|Network is unreachable|RPC failed|fetch-pack|Temporary failure/i.test(String(text));
}

/** Async git returning the child process (stdout can be piped into the sandbox), for `git archive`. */
export function gitSpawn(args, { cwd, hooksDir } = {}) {
  fs.mkdirSync(hooksDir || EMPTY_HOOKS, { recursive: true });
  return spawn('git', [...gitHardeningArgs(hooksDir), ...args], { cwd, env: gitEnv(process.env), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}
