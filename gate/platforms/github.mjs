import { PlatformBase } from './base.mjs';
import { GitHubAppAuth } from './github-app.mjs';
import { commentMarker } from '../lib/verdict.mjs';
import { redact } from '../lib/redact.mjs';

const SSH_USER = 'git'; // default clone URLs use SSH as the git user

// GitHub REST adapter. Two identities:
//
//   GitHub App (github.auth = "app", recommended): the gate authenticates as an App installation (lib: github-app.mjs)
//     and publishes its verdict as CHECK RUNS (POST/PATCH /repos/{o}/{r}/check-runs) named "<status_context>/tests" and
//     "<status_context>/review". A check run can only be created or updated by an App, and only the App that created it
//     can update it; in branch protection / rulesets pin each required check's source to this App so a check of the same
//     name from GitHub Actions or another App does not satisfy it.
//
//   Token (github.auth = "token", fallback): commit STATUSES (POST /repos/{o}/{r}/statuses/{sha}) with the same two
//     contexts. Statuses can be written by anyone with write access (a workflow with `permissions: statuses: write`, a
//     member's own token), so a PR can forge "<context>/tests = success" for its own head. The gate prints a warning at
//     start-up in this mode; see "GitHub: App vs token" in gate/README.md for the mitigations.
//
//   Mapping (both): pass -> success/success; test_only -> success/pending; fail -> failure/failure; human -> pending/pending.
//     A check run's "pending" is status=in_progress (it never counts as passing; neutral/skipped would). Both statuses and
//     check runs belong to one commit, so a new head starts with nothing to reset.
//   PRs:      GET /repos/{o}/{r}/pulls?state=open (paginated), GET /repos/{o}/{r}/pulls/{n}
//   Comment:  one gate comment per PR, updated in place: the id remembered in the state file, else the comment carrying the
//             hidden marker AND written by the gate's own identity (token: GET /user; App: "<slug>[bot]" from GET /app);
//             when the identity is unknown an existing comment is never edited, a new one is posted.
//   Auth:     Authorization: Bearer <token>; the token never appears in URLs or logs.
//             App permissions: Checks read/write, Pull requests read, Issues read/write, Contents read, Metadata read.
//             Token permissions: Pull requests read, Issues write, Commit statuses write, Contents read.

export const STATUS_STATES = ['success', 'failure', 'pending', 'error'];

/** Map a decision to the two GitHub states (pure). */
export function githubStatuses({ decision, markReview, markTest }) {
  const failed = decision === 'fail';
  return {
    tests: markTest ? 'success' : failed ? 'failure' : 'pending',
    review: markReview ? 'success' : failed ? 'failure' : 'pending',
  };
}

/** Check-run fields for a state (pure). pending never becomes a conclusion that branch protection treats as passing. */
export function checkRunFields(state, { title, summary }) {
  const output = { title: String(title || '').slice(0, 250), summary: String(summary || '').slice(0, 2000) };
  if (state === 'success') return { status: 'completed', conclusion: 'success', output };
  if (state === 'failure' || state === 'error') return { status: 'completed', conclusion: 'failure', output };
  return { status: 'in_progress', output };
}

export function normalizeGithubPull(p) {
  return {
    number: p.number,
    title: p.title || '',
    body: p.body || '',
    state: p.merged_at ? 'merged' : p.state,
    draft: !!p.draft,
    headSha: p.head?.sha,
    baseRef: p.base?.ref,
    author: p.user?.login || null,
    url: p.html_url || null,
  };
}

export class GitHubPlatform extends PlatformBase {
  /** opts.app = { appId, installationId, privateKeyFile | privateKey } selects App mode; otherwise opts.token is used. */
  constructor(opts = {}) {
    super({ ...opts, apiBase: opts.apiBase || 'https://api.github.com' });
    this.name = 'github';
    this.fileProtocol = false;
    this.needsReset = false;
    this.context = opts.statusContext || 'phaseleap-gate';
    this.selfLogin = undefined;
    this.appAuth = opts.app ? new GitHubAppAuth({ ...opts.app, http: (...a) => this.http(...a), apiBase: this.apiBase, now: opts.now }) : null;
    this.authMode = this.appAuth ? 'app' : 'token';
  }

  /** Start-up warnings independent of any repository. */
  securityWarnings() {
    if (this.authMode === 'app') return [];
    return ['GitHub token mode: the verdict is published as commit statuses, which ANYONE with write access can also write '
      + '(a workflow with statuses: write, a member\'s own token), so a PR can forge a passing status for its own head. '
      + 'Prefer a GitHub App (github.auth = "app") and pin the required checks to it; until then set the default GITHUB_TOKEN '
      + 'permissions to read-only and keep write access to a few trusted people (gate/README.md, "GitHub: App vs token").'];
  }

  defaultCloneUrl(repoCfg) {
    return `${SSH_USER}@github.com:${repoCfg.owner}/${repoCfg.name}.git`;
  }

  prRef(n) {
    return `refs/pull/${Number(n)}/head`;
  }

  async headers(extra = {}) {
    const token = this.appAuth ? await this.appAuth.token() : this.token;
    return {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'phaseleap-gate',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extra,
    };
  }

  repoPath(repoCfg) {
    return `/repos/${encodeURIComponent(repoCfg.owner)}/${encodeURIComponent(repoCfg.name)}`;
  }

  async get(p, query = {}) {
    const url = new URL(this.apiBase + p);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    return this.http('GET', url, { headers: await this.headers(), label: p });
  }

  async send(repoCfg, method, p, body, what) {
    if (!this.planWrite(repoCfg.key, { method, path: p, what })) return { dryRun: true };
    const res = await this.http(method, this.apiBase + p, { headers: await this.headers({ 'Content-Type': 'application/json' }), body: JSON.stringify(body), label: p });
    this.log(`[github] ${method} ${p} (${what})`);
    return res;
  }

  async listOpenPulls(repoCfg, { perPage = 100, maxPages = 20 } = {}) {
    const all = [];
    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.get(`${this.repoPath(repoCfg)}/pulls`, { state: 'open', per_page: perPage, page, sort: 'updated', direction: 'desc' });
      if (!Array.isArray(batch)) break;
      all.push(...batch.map(normalizeGithubPull));
      if (batch.length < perPage) break;
    }
    return all;
  }

  async getPull(repoCfg, n) {
    return normalizeGithubPull(await this.get(`${this.repoPath(repoCfg)}/pulls/${Number(n)}`));
  }

  /** The gate's own login: "<slug>[bot]" for an App, GET /user for a token; null when unknown. */
  async whoami() {
    if (this.selfLogin !== undefined) return this.selfLogin;
    if (this.appAuth) this.selfLogin = await this.appAuth.login();
    else {
      try { this.selfLogin = (await this.get('/user'))?.login || null; } catch { this.selfLogin = null; }
    }
    return this.selfLogin;
  }

  /** The gate's previous comment: carries the marker AND was written by the gate identity (null when that is unknown). */
  async findOwnComment(repoCfg, n, marker, { perPage = 100, maxPages = 10 } = {}) {
    const me = await this.whoami();
    if (!me) return null;
    let found = null;
    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.get(`${this.repoPath(repoCfg)}/issues/${Number(n)}/comments`, { per_page: perPage, page });
      if (!Array.isArray(batch)) break;
      for (const c of batch) if (String(c.body || '').includes(marker) && c.user?.login === me) found = c;
      if (batch.length < perPage) break;
    }
    return found;
  }

  async comment(repoCfg, n, body, { commentId = null } = {}) {
    const text = redact(body);
    const marker = commentMarker(repoCfg.key, n);
    const withMarker = text.includes(marker) ? text : `${marker}\n${text}`;
    const post = () => this.send(repoCfg, 'POST', `${this.repoPath(repoCfg)}/issues/${Number(n)}/comments`, { body: withMarker }, `PR #${n} comment ${withMarker.length} chars`);
    if (this.dryRun) return post();
    this.assertWritable(repoCfg.key, `PR ${n} comment`);
    const patch = (id) => this.send(repoCfg, 'PATCH', `${this.repoPath(repoCfg)}/issues/comments/${Number(id)}`, { body: withMarker }, `PR #${n} update comment ${withMarker.length} chars`);
    for (const id of [commentId, 'search']) {
      if (!id) continue;
      try {
        const target = id === 'search' ? (await this.findOwnComment(repoCfg, n, marker))?.id : id;
        if (!target) continue;
        const res = await patch(target);
        return { ...(res || {}), id: res?.id ?? Number(target) };
      } catch (e) {
        this.log(`[github] updating the gate comment failed (${e.message}); trying the next option`);
      }
    }
    return post();
  }

  async setStatus(repoCfg, sha, context, state, description) {
    if (!STATUS_STATES.includes(state)) throw new Error(`invalid status state ${state}`);
    if (!/^[0-9a-f]{40}$/.test(String(sha))) throw new Error(`invalid commit sha ${sha}`);
    return this.send(repoCfg, 'POST', `${this.repoPath(repoCfg)}/statuses/${sha}`, { state, context, description: String(description || '').slice(0, 140) }, `status ${context}=${state} on ${String(sha).slice(0, 10)}`);
  }

  /** Create or update this App's check run `name` on `sha` (only runs created by this App are ever updated). */
  async setCheckRun(repoCfg, sha, name, state, { title, summary } = {}) {
    if (!STATUS_STATES.includes(state)) throw new Error(`invalid check state ${state}`);
    if (!/^[0-9a-f]{40}$/.test(String(sha))) throw new Error(`invalid commit sha ${sha}`);
    const fields = checkRunFields(state, { title: title || name, summary: summary || title || name });
    let existing = null;
    if (!this.dryRun) {
      const list = await this.get(`${this.repoPath(repoCfg)}/commits/${sha}/check-runs`, { check_name: name, filter: 'latest', per_page: 100 });
      existing = (list?.check_runs || []).find((r) => r.name === name && String(r.app?.id) === this.appAuth.appId) || null;
    }
    if (existing?.id) return this.send(repoCfg, 'PATCH', `${this.repoPath(repoCfg)}/check-runs/${Number(existing.id)}`, fields, `check run ${name}=${state} on ${String(sha).slice(0, 10)} (update)`);
    return this.send(repoCfg, 'POST', `${this.repoPath(repoCfg)}/check-runs`, { name, head_sha: sha, ...fields }, `check run ${name}=${state} on ${String(sha).slice(0, 10)}`);
  }

  async markResult(repoCfg, pull, r) {
    this.noShadow(`marking PR #${pull.number}`);
    this.assertWritable(repoCfg.key, `PR #${pull.number} verdict`);
    const s = githubStatuses(r);
    for (const [kind, state] of [['tests', s.tests], ['review', s.review]]) {
      const name = `${this.context}/${kind}`;
      if (this.appAuth) await this.setCheckRun(repoCfg, pull.headSha, name, state, { title: r.description, summary: r.summary || r.description });
      else await this.setStatus(repoCfg, pull.headSha, name, state, r.description);
    }
    return { marked: { review: s.review === 'success', test: s.tests === 'success' } };
  }

  async resetMarks(repoCfg, n) {
    this.noShadow(`resetting marks on PR #${n}`);
    return null; // statuses and check runs are per commit: a new head has none
  }

  async preflight() {
    return [];
  }
}
