import { PlatformBase } from './base.mjs';
import { commentMarker } from '../lib/verdict.mjs';
import { redact } from '../lib/redact.mjs';

const SSH_USER = 'git'; // default clone URLs use SSH as the git user

// Gitee v5 adapter.
//   PRs:      GET /repos/{o}/{r}/pulls?state=open (paginated), GET /repos/{o}/{r}/pulls/{n}
//   Comment:  one gate comment per PR, updated in place: PATCH /repos/{o}/{r}/pulls/comments/{id} for the id remembered in
//             the state file, else the comment carrying the hidden marker AND written by the gate's own account
//             (GET /user); otherwise POST /repos/{o}/{r}/pulls/{n}/comments. Unknown identity -> never edit, post new.
//   Verdict:  Gitee's built-in PR gates: POST /pulls/{n}/review ("review passed") and POST /pulls/{n}/test ("test passed");
//             enable "review required" / "test required" in the repository's PR settings so they block merging.
//             Only positive marks exist; fail/human simply leave them unset.
//   Reset:    a new head clears BOTH marks: PATCH /pulls/{n}/assignees reset_all=true (review) and
//             PATCH /pulls/{n}/testers reset_all=true (test). gate.mjs does this at the start of every round for every
//             marked PR whose head moved, before any check runs. Also enable Gitee's own "reset review/test on new
//             commits" PR setting so the window between a push and the next round is closed by Gitee itself.
//   Who may mark: the gate account must be the ONLY reviewer and the ONLY tester of the repository, otherwise any other
//             listed member can click "review passed" / "test passed" themselves. preflight() checks this when the
//             repository API exposes the lists and warns loudly when it cannot.
//   Auth:     access_token in the query (GET) or form body (writes); writes are form-encoded (UTF-8 safe for CJK text).

export function normalizeGiteePull(p) {
  return {
    number: p.number,
    title: p.title || '',
    body: p.body || '',
    state: p.state === 'merged' || p.merged_at ? 'merged' : p.state,
    draft: !!p.draft,
    headSha: p.head?.sha,
    baseRef: p.base?.ref,
    author: p.user?.login || null,
    url: p.html_url || null,
  };
}

const logins = (v) => (Array.isArray(v) ? v.map((u) => (typeof u === 'string' ? u : u?.login)).filter(Boolean) : null);

/**
 * Is the gate the only reviewer/tester (pure)? repo: Gitee repository JSON; me: gate login or null.
 * Returns { ok, warnings[] }; ok=null when it could not be verified.
 */
export function giteeMarkerCheck(repo, me) {
  const warnings = [];
  const reviewers = logins(repo?.assignee ?? repo?.assignees);
  const testers = logins(repo?.testers);
  if (!me) warnings.push('cannot read the gate account (GET /user failed): verify by hand that it is the only reviewer and the only tester');
  if (!reviewers || !testers) warnings.push('the repository API does not expose its reviewer/tester lists: verify by hand that the gate account is the only reviewer and the only tester');
  if (me && reviewers && !(reviewers.length === 1 && reviewers[0] === me)) warnings.push(`reviewers are [${reviewers.join(', ')}]: the gate account ${me} must be the only reviewer, otherwise others can mark "review passed" themselves`);
  if (me && testers && !(testers.length === 1 && testers[0] === me)) warnings.push(`testers are [${testers.join(', ')}]: the gate account ${me} must be the only tester, otherwise others can mark "test passed" themselves`);
  const verified = !!(me && reviewers && testers);
  return { ok: verified ? warnings.length === 0 : null, warnings };
}

export class GiteePlatform extends PlatformBase {
  constructor(opts = {}) {
    super({ ...opts, apiBase: opts.apiBase || 'https://gitee.com/api/v5' });
    this.name = 'gitee';
    this.fileProtocol = false;
    this.needsReset = true; // marks live on the PR, not on a commit
    this.selfLogin = undefined;
  }

  defaultCloneUrl(repoCfg) {
    return `${SSH_USER}@gitee.com:${repoCfg.owner}/${repoCfg.name}.git`;
  }

  prRef(n) {
    return `refs/pull/${Number(n)}/head`;
  }

  repoPath(repoCfg) {
    return `/repos/${encodeURIComponent(repoCfg.owner)}/${encodeURIComponent(repoCfg.name)}`;
  }

  get(p, query = {}) {
    const url = new URL(this.apiBase + p);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    if (this.token) url.searchParams.set('access_token', this.token);
    return this.http('GET', url, { headers: { Accept: 'application/json' }, label: p });
  }

  async send(repoCfg, method, p, form, what) {
    if (!this.planWrite(repoCfg.key, { method, path: p, what })) return { dryRun: true };
    const body = new URLSearchParams();
    if (this.token) body.set('access_token', this.token);
    for (const [k, v] of Object.entries(form || {})) body.set(k, String(v));
    const res = await this.http(method, this.apiBase + p, { headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', Accept: 'application/json' }, body, label: p });
    this.log(`[gitee] ${method} ${p} (${what})`);
    return res;
  }

  async listOpenPulls(repoCfg, { perPage = 100, maxPages = 20 } = {}) {
    const all = [];
    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.get(`${this.repoPath(repoCfg)}/pulls`, { state: 'open', per_page: perPage, page, sort: 'updated', direction: 'desc' });
      if (!Array.isArray(batch)) break;
      all.push(...batch.map(normalizeGiteePull));
      if (batch.length < perPage) break;
    }
    return all;
  }

  async getPull(repoCfg, n) {
    return normalizeGiteePull(await this.get(`${this.repoPath(repoCfg)}/pulls/${Number(n)}`));
  }

  async whoami() {
    if (this.selfLogin !== undefined) return this.selfLogin;
    try { this.selfLogin = (await this.get('/user'))?.login || null; } catch { this.selfLogin = null; }
    return this.selfLogin;
  }

  /** The gate's own previous comment: carries the marker AND was written by the gate account (null when unknown). */
  async findOwnComment(repoCfg, n, marker, { perPage = 100, maxPages = 10 } = {}) {
    const me = await this.whoami();
    if (!me) return null;
    let found = null;
    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.get(`${this.repoPath(repoCfg)}/pulls/${Number(n)}/comments`, { per_page: perPage, page });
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
    const post = () => this.send(repoCfg, 'POST', `${this.repoPath(repoCfg)}/pulls/${Number(n)}/comments`, { body: withMarker }, `PR !${n} comment ${withMarker.length} chars`);
    if (this.dryRun) return post();
    this.assertWritable(repoCfg.key, `PR ${n} comment`);
    const patch = (id) => this.send(repoCfg, 'PATCH', `${this.repoPath(repoCfg)}/pulls/comments/${Number(id)}`, { body: withMarker }, `PR !${n} update comment ${withMarker.length} chars`);
    for (const id of [commentId, 'search']) {
      if (!id) continue;
      try {
        const target = id === 'search' ? (await this.findOwnComment(repoCfg, n, marker))?.id : id;
        if (!target) continue;
        const res = await patch(target);
        return { ...(res || {}), id: res?.id ?? Number(target) };
      } catch (e) {
        this.log(`[gitee] updating the gate comment failed (${e.message}); trying the next option`);
      }
    }
    return post();
  }

  async markResult(repoCfg, pull, r) {
    this.noShadow(`marking PR !${pull.number}`);
    const n = Number(pull.number);
    if (r.markReview) await this.send(repoCfg, 'POST', `${this.repoPath(repoCfg)}/pulls/${n}/review`, {}, `PR !${n} mark review passed`);
    if (r.markTest) await this.send(repoCfg, 'POST', `${this.repoPath(repoCfg)}/pulls/${n}/test`, {}, `PR !${n} mark test passed`);
    return { marked: { review: !!r.markReview, test: !!r.markTest } };
  }

  /** Clear the selected marks (review via assignees, test via testers); both by default. */
  async resetMarks(repoCfg, n, { review = true, test = true } = {}) {
    this.noShadow(`resetting marks on PR !${n}`);
    if (review) await this.send(repoCfg, 'PATCH', `${this.repoPath(repoCfg)}/pulls/${Number(n)}/assignees`, { reset_all: 'true' }, `PR !${n} reset review state`);
    if (test) await this.send(repoCfg, 'PATCH', `${this.repoPath(repoCfg)}/pulls/${Number(n)}/testers`, { reset_all: 'true' }, `PR !${n} reset test state`);
    return { reset: { review: !!review, test: !!test } };
  }

  /** Start-up checks for one repository: the gate account must be the only reviewer and tester. Returns warnings[]. */
  async preflight(repoCfg) {
    let repo = null;
    try { repo = await this.get(this.repoPath(repoCfg)); } catch (e) { return [`${repoCfg.key}: cannot read the repository (${e.message}); verify by hand that the gate account is the only reviewer and the only tester`]; }
    const me = await this.whoami();
    const out = giteeMarkerCheck(repo, me).warnings.map((w) => `${repoCfg.key}: ${w}`);
    if (repoCfg.reset_on_new_head === false) out.push(`${repoCfg.key}: reset_on_new_head is false, marks of an earlier head stay on the PR after a new push`);
    return out;
  }
}
