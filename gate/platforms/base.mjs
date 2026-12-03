import fs from 'node:fs';
import { redact, registerSecret } from '../lib/redact.mjs';

/**
 * Platform adapter contract (GitHub, Gitee and the test-only local adapter implement it; a GitLab adapter would too).
 *
 *   name                          'github' | 'gitee' | 'local'
 *   fileProtocol                  true only for the local adapter (clone/fetch from a local path)
 *   defaultCloneUrl(repoCfg)      clone URL when repos.<key>.clone_url is not set
 *   prRef(n)                      remote ref holding the PR head (refs/pull/N/head; GitLab: refs/merge-requests/N/head)
 *   listOpenPulls(repoCfg)        -> Pull[]   (all pages)
 *   getPull(repoCfg, n)           -> Pull
 *   comment(repoCfg, n, body, {commentId})  create or update in place the single gate comment; returns { id } when known
 *   markResult(repoCfg, pull, r)  publish the verdict as a required check: Gitee review/test marks, GitHub check runs (App)
 *                                 or commit statuses (token).
 *                                 r = { decision, markReview, markTest, description }. Throws in shadow mode.
 *   resetMarks(repoCfg, n, which) clear stale marks (Gitee): which = { review, test }, both by default (a new head clears
 *                                 both; a verdict clears only the marks it does not give). No-op where marks are per commit
 *                                 (needsReset=false).
 *   securityWarnings() / preflight(repoCfg)  start-up warnings (forgeable identity, other members able to mark).
 *                                 Throws in shadow mode.
 *
 *   Pull = { number, title, body, state: 'open'|'closed'|'merged', draft, headSha, baseRef, author, url }
 *
 * Every write goes through write(): dry-run records it and sends nothing; repos without write_enabled are refused
 * (second safety net next to gate.mjs); mark/reset calls throw in shadow mode (second net next to mode === 'live').
 */
export class PlatformBase {
  constructor({ token = null, dryRun = false, shadow = false, log = () => {}, allowWriteRepos = null, apiBase, fetchImpl = globalThis.fetch, retryDelaysMs = [1000, 4000] } = {}) {
    this.token = token;
    if (token) registerSecret(token);
    this.dryRun = dryRun;
    this.shadow = shadow;
    this.log = log;
    this.allowWriteRepos = allowWriteRepos;
    this.apiBase = String(apiBase || '').replace(/\/+$/, '');
    this.fetch = fetchImpl;
    this.retryDelaysMs = retryDelaysMs;
    this.writes = [];
    this.needsReset = false; // true where marks live on the PR rather than on a commit (Gitee, local)
  }

  /** Start-up warnings independent of any repository (e.g. a forgeable identity). */
  securityWarnings() {
    return [];
  }

  /** Start-up checks for one repository; returns warnings[]. */
  async preflight() {
    return [];
  }

  noShadow(what) {
    if (this.shadow) throw new Error(`shadow mode forbids ${what}`);
  }

  /** Refuse early (before any read made only for the write) when the repository is not write-enabled. */
  assertWritable(repoKey, what) {
    if (!this.dryRun && this.allowWriteRepos && !this.allowWriteRepos.includes(repoKey)) throw new Error(`refusing to write to ${repoKey} (write_enabled is not true): ${what}`);
  }

  /** Record a write; returns true when the caller should actually send it. */
  planWrite(repoKey, rec) {
    if (this.dryRun) {
      this.writes.push({ ...rec, repo: repoKey, dryRun: true });
      this.log(`[dry-run] would ${rec.method} ${rec.path} - ${rec.what} (not sent)`);
      return false;
    }
    if (this.allowWriteRepos && !this.allowWriteRepos.includes(repoKey)) throw new Error(`refusing to write to ${repoKey} (write_enabled is not true): ${rec.what}`);
    this.writes.push({ ...rec, repo: repoKey, dryRun: false });
    return true;
  }

  /** HTTP with a timeout; GETs are retried with backoff on network errors, 429 and 5xx. Never logs URLs with tokens. */
  async http(method, url, { headers = {}, body, label } = {}) {
    const attempts = method === 'GET' ? this.retryDelaysMs.length + 1 : 1;
    let last;
    for (let i = 0; i < attempts; i++) {
      if (i) await new Promise((r) => setTimeout(r, this.retryDelaysMs[i - 1]));
      try {
        const r = await this.fetch(url, { method, headers, body, signal: AbortSignal.timeout(60_000) });
        const text = await r.text();
        if (r.ok) {
          if (!text) return null;
          try { return JSON.parse(text); } catch { return { raw: redact(text).slice(0, 300) }; }
        }
        last = new Error(`${method} ${label} -> HTTP ${r.status}: ${redact(text).slice(0, 300)}`);
        if (!(r.status === 429 || r.status >= 500)) throw last;
      } catch (e) {
        last = e.message?.startsWith(`${method} ${label} -> HTTP`) ? e : new Error(`${method} ${label} -> ${redact(e.message || e)}`);
        if (/HTTP (4\d\d)/.test(last.message) && !/HTTP 429/.test(last.message)) throw last;
      }
    }
    throw last;
  }
}

/** Read the platform token: environment variable first, then the first non-empty token file. The value is never printed. */
export function readToken({ token_env, token_files = [] } = {}, env = process.env) {
  if (token_env && env[token_env] && String(env[token_env]).trim()) {
    const v = String(env[token_env]).trim();
    registerSecret(v);
    return { token: v, source: `env:${token_env}` };
  }
  for (const f of token_files) {
    try {
      const v = fs.readFileSync(f, 'utf8').trim();
      if (v) {
        registerSecret(v);
        return { token: v, source: `file:${f.split(/[\\/]/).pop()}` };
      }
    } catch { /* next */ }
  }
  throw new Error(`no platform token found (token_env ${token_env || '-'}, ${token_files.length} token file(s))`);
}
