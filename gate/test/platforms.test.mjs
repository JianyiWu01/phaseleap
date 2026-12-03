import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { GitHubPlatform, githubStatuses, normalizeGithubPull } from '../platforms/github.mjs';
import { GiteePlatform, normalizeGiteePull, giteeMarkerCheck } from '../platforms/gitee.mjs';
import { LocalPlatform } from '../platforms/local.mjs';
import { createPlatform, readToken } from '../platforms/index.mjs';
import { commentMarker } from '../lib/verdict.mjs';
import { clearSecretsForTest } from '../lib/redact.mjs';
import { fakeApi, tmpDir } from './helpers.mjs';

const REPO = { key: 'acme/app', owner: 'acme', name: 'app' };
const SHA = 'c'.repeat(40);
const ghPull = (n, extra = {}) => ({ number: n, title: `t${n}`, body: 'b', state: 'open', draft: false, head: { sha: SHA }, base: { ref: 'main' }, user: { login: 'alice' }, html_url: 'u', ...extra });
const opts = (api, o = {}) => ({ apiBase: api.base, token: 'tok-1234567890', retryDelaysMs: [1, 1], allowWriteRepos: ['acme/app'], ...o });

test('githubStatuses maps decisions to two commit statuses', () => {
  assert.deepEqual(githubStatuses({ decision: 'pass', markReview: true, markTest: true }), { tests: 'success', review: 'success' });
  assert.deepEqual(githubStatuses({ decision: 'test_only', markReview: false, markTest: true }), { tests: 'success', review: 'pending' });
  assert.deepEqual(githubStatuses({ decision: 'fail' }), { tests: 'failure', review: 'failure' });
  assert.deepEqual(githubStatuses({ decision: 'human' }), { tests: 'pending', review: 'pending' });
});

test('pull normalisation (GitHub and Gitee)', () => {
  assert.deepEqual(normalizeGithubPull(ghPull(3, { merged_at: 'x' })), { number: 3, title: 't3', body: 'b', state: 'merged', draft: false, headSha: SHA, baseRef: 'main', author: 'alice', url: 'u' });
  assert.equal(normalizeGiteePull({ ...ghPull(4), state: 'merged' }).state, 'merged');
});

test('GitHub: paginated listing, bearer token in a header (never in the URL)', async () => {
  const api = await fakeApi(({ method, url }) => {
    const u = new URL(url, 'http://x');
    if (method === 'GET' && u.pathname === '/repos/acme/app/pulls') {
      const page = Number(u.searchParams.get('page'));
      return { json: page === 1 ? Array.from({ length: 2 }, (_, i) => ghPull(i + 1)) : [ghPull(3)] };
    }
  });
  try {
    const gh = new GitHubPlatform(opts(api));
    const pulls = await gh.listOpenPulls(REPO, { perPage: 2 });
    assert.deepEqual(pulls.map((p) => p.number), [1, 2, 3]);
    assert.ok(api.requests.every((r) => r.headers.authorization === 'Bearer tok-1234567890' && !r.url.includes('tok-')));
  } finally { await api.close(); }
});

test('GitHub: GETs retry on 5xx; 4xx fails fast', async () => {
  let n = 0;
  const api = await fakeApi(({ url }) => {
    if (url.startsWith('/repos/acme/app/pulls/1')) { n++; return n < 3 ? { status: 502, json: { m: 'bad gateway' } } : { json: ghPull(1) }; }
    if (url.startsWith('/repos/acme/app/pulls/2')) return { status: 404, json: { m: 'nope' } };
  });
  try {
    const gh = new GitHubPlatform(opts(api));
    assert.equal((await gh.getPull(REPO, 1)).number, 1);
    assert.equal(n, 3);
    await assert.rejects(gh.getPull(REPO, 2), /HTTP 404/);
    assert.equal(api.requests.filter((r) => r.url.startsWith('/repos/acme/app/pulls/2')).length, 1);
  } finally { await api.close(); }
});

test('GitHub: the gate comment is updated in place (own comment with the marker), else created', async () => {
  const marker = commentMarker('acme/app', 5);
  const api = await fakeApi(({ method, url }) => {
    if (url === '/user') return { json: { login: 'gate-bot' } };
    if (method === 'GET' && url.startsWith('/repos/acme/app/issues/5/comments')) {
      return { json: [{ id: 11, body: `${marker}\nold`, user: { login: 'someone-else' } }, { id: 12, body: `${marker}\nold`, user: { login: 'gate-bot' } }] };
    }
    if (method === 'GET' && url.startsWith('/repos/acme/app/issues/6/comments')) return { json: [] };
    if (method === 'PATCH' && url === '/repos/acme/app/issues/comments/12') return { json: { id: 12 } };
    if (method === 'POST' && url === '/repos/acme/app/issues/6/comments') return { status: 201, json: { id: 13 } };
  });
  try {
    const gh = new GitHubPlatform(opts(api));
    await gh.comment(REPO, 5, 'new body');
    const patch = api.requests.find((r) => r.method === 'PATCH');
    assert.equal(patch.url, '/repos/acme/app/issues/comments/12');
    assert.ok(JSON.parse(patch.body).body.startsWith(marker));
    await gh.comment(REPO, 6, 'first');
    assert.ok(api.requests.some((r) => r.method === 'POST' && r.url === '/repos/acme/app/issues/6/comments'));
  } finally { await api.close(); }
});

test('GitHub: markResult posts two statuses on the head commit', async () => {
  const api = await fakeApi(({ method, url }) => (method === 'POST' && url === `/repos/acme/app/statuses/${SHA}` ? { status: 201, json: {} } : undefined));
  try {
    const gh = new GitHubPlatform(opts(api, { statusContext: 'ci-gate' }));
    const r = await gh.markResult(REPO, { number: 1, headSha: SHA }, { decision: 'test_only', markReview: false, markTest: true, description: 'gate: test_only' });
    const bodies = api.requests.map((x) => JSON.parse(x.body));
    assert.deepEqual(bodies.map((b) => [b.context, b.state]), [['ci-gate/tests', 'success'], ['ci-gate/review', 'pending']]);
    assert.deepEqual(r.marked, { review: false, test: true });
    await assert.rejects(gh.setStatus(REPO, 'not-a-sha', 'x', 'success'), /invalid commit sha/);
  } finally { await api.close(); }
});

test('shadow mode: marking and resetting throw on every adapter', async () => {
  for (const P of [GitHubPlatform, GiteePlatform]) {
    const p = new P({ apiBase: 'http://localhost:1', shadow: true });
    await assert.rejects(Promise.resolve().then(() => p.markResult(REPO, { number: 1, headSha: SHA }, { decision: 'pass', markReview: true, markTest: true })), /shadow mode forbids/);
    await assert.rejects(Promise.resolve().then(() => p.resetMarks(REPO, 1)), /shadow mode forbids/);
  }
  const l = new LocalPlatform({ shadow: true, pullsFile: 'x' });
  await assert.rejects(l.markResult(REPO, { number: 1 }, { decision: 'pass' }), /shadow mode forbids/);
  assert.throws(() => l.resetMarks(REPO, 1), /shadow mode forbids/);
});

test('dry-run sends nothing; repos without write_enabled are refused', async () => {
  const api = await fakeApi(() => ({ json: {} }));
  try {
    const dry = new GitHubPlatform(opts(api, { dryRun: true }));
    await dry.comment(REPO, 1, 'x');
    await dry.markResult(REPO, { number: 1, headSha: SHA }, { decision: 'pass', markReview: true, markTest: true });
    assert.equal(api.requests.length, 0);
    assert.equal(dry.writes.length, 3);
    assert.ok(dry.writes.every((w) => w.dryRun));
    const ro = new GiteePlatform(opts(api, { allowWriteRepos: [] }));
    await assert.rejects(ro.comment(REPO, 1, 'x'), /write_enabled is not true/);
    assert.equal(api.requests.length, 0);
  } finally { await api.close(); }
});

test('Gitee: token in query for GETs and in the form body for writes; positive marks only; testers reset', async () => {
  const api = await fakeApi(({ method, url }) => {
    if (method === 'GET' && url.startsWith('/repos/acme/app/pulls?')) return { json: [ghPull(1)] };
    return { status: 201, json: {} };
  });
  try {
    const g = new GiteePlatform(opts(api));
    const pulls = await g.listOpenPulls(REPO);
    assert.equal(pulls[0].headSha, SHA);
    assert.match(api.requests[0].url, /access_token=tok-1234567890/);
    await g.comment(REPO, 1, '中文评论 body');
    const post = api.requests.at(-1);
    assert.equal(post.url, '/repos/acme/app/pulls/1/comments');
    assert.match(post.headers['content-type'], /x-www-form-urlencoded/);
    const form = new URLSearchParams(post.body);
    assert.equal(form.get('body'), `${commentMarker('acme/app', 1)}\n中文评论 body`);
    assert.equal(form.get('access_token'), 'tok-1234567890');
    const before = api.requests.length;
    await g.markResult(REPO, { number: 1 }, { decision: 'fail', markReview: false, markTest: false });
    assert.equal(api.requests.length, before, 'fail writes no mark');
    await g.markResult(REPO, { number: 1 }, { decision: 'pass', markReview: true, markTest: true });
    assert.deepEqual(api.requests.slice(before).map((r) => r.url), ['/repos/acme/app/pulls/1/review', '/repos/acme/app/pulls/1/test']);
    const beforeReset = api.requests.length;
    await g.resetMarks(REPO, 1);
    const resets = api.requests.slice(beforeReset);
    assert.deepEqual(resets.map((r) => [r.method, r.url]), [['PATCH', '/repos/acme/app/pulls/1/assignees'], ['PATCH', '/repos/acme/app/pulls/1/testers']], 'a new head clears the review AND the test mark');
    assert.ok(resets.every((r) => new URLSearchParams(r.body).get('reset_all') === 'true'));
    const beforeTestOnly = api.requests.length;
    await g.resetMarks(REPO, 1, { review: false, test: true });
    assert.deepEqual(api.requests.slice(beforeTestOnly).map((r) => r.url), ['/repos/acme/app/pulls/1/testers'], 'only the test mark is cleared');
    const beforeReviewOnly = api.requests.length;
    await g.resetMarks(REPO, 1, { review: true, test: false });
    assert.deepEqual(api.requests.slice(beforeReviewOnly).map((r) => r.url), ['/repos/acme/app/pulls/1/assignees'], 'only the review mark is cleared');
  } finally { await api.close(); clearSecretsForTest(); }
});

test('Gitee: the gate comment is updated in place: remembered id first, else own marked comment, never someone else\'s', async () => {
  const marker = commentMarker('acme/app', 5);
  let me = 'gate-bot';
  const api = await fakeApi(({ method, url }) => {
    const u = new URL(url, 'http://x');
    if (u.pathname === '/user') return me ? { json: { login: me } } : { status: 401, json: { message: 'no' } };
    if (method === 'GET' && u.pathname === '/repos/acme/app/pulls/5/comments') {
      return { json: [{ id: 21, body: `${marker}\nforged`, user: { login: 'mallory' } }, { id: 22, body: `${marker}\nold`, user: { login: 'gate-bot' } }] };
    }
    if (method === 'PATCH' && u.pathname === '/repos/acme/app/pulls/comments/99') return { status: 404, json: { message: 'gone' } };
    if (method === 'PATCH') return { json: { id: Number(u.pathname.split('/').pop()) } };
    if (method === 'POST') return { status: 201, json: { id: 30 } };
  });
  try {
    const g = new GiteePlatform(opts(api));
    assert.equal((await g.comment(REPO, 5, 'by id', { commentId: 40 })).id, 40);
    assert.equal(api.requests.at(-1).url.split('?')[0], '/repos/acme/app/pulls/comments/40');
    assert.equal((await g.comment(REPO, 5, 'deleted id falls back to search', { commentId: 99 })).id, 22);
    assert.equal(api.requests.at(-1).url.split('?')[0], '/repos/acme/app/pulls/comments/22');
    assert.ok(!api.requests.some((r) => r.url.includes('/comments/21')), 'a marked comment by another account is never edited');
    me = null;
    const anon = new GiteePlatform(opts(api));
    assert.equal((await anon.comment(REPO, 5, 'identity unknown')).id, 30);
    assert.equal(api.requests.at(-1).method, 'POST', 'unknown identity: post a new comment instead of editing any');
  } finally { await api.close(); clearSecretsForTest(); }
});

test('Gitee preflight: the gate account must be the only reviewer and tester; unreadable lists are a loud warning', async () => {
  assert.deepEqual(giteeMarkerCheck({ assignee: [{ login: 'gate' }], testers: [{ login: 'gate' }] }, 'gate'), { ok: true, warnings: [] });
  const bad = giteeMarkerCheck({ assignee: [{ login: 'gate' }, { login: 'bob' }], testers: [{ login: 'carol' }] }, 'gate');
  assert.equal(bad.ok, false);
  assert.equal(bad.warnings.length, 2);
  assert.match(bad.warnings.join('\n'), /only reviewer[\s\S]*only tester/);
  const unknown = giteeMarkerCheck({}, 'gate');
  assert.equal(unknown.ok, null);
  assert.match(unknown.warnings[0], /verify by hand/);
  assert.equal(giteeMarkerCheck({ assignee: [], testers: [] }, null).ok, null);
  const api = await fakeApi(({ url }) => {
    const u = new URL(url, 'http://x');
    if (u.pathname === '/user') return { json: { login: 'gate' } };
    if (u.pathname === '/repos/acme/app') return { json: { assignee: [{ login: 'gate' }, { login: 'bob' }], testers: [{ login: 'gate' }] } };
  });
  try {
    const g = new GiteePlatform(opts(api));
    const w = await g.preflight({ ...REPO, reset_on_new_head: false });
    assert.equal(w.length, 2);
    assert.match(w[0], /acme\/app: reviewers are \[gate, bob\]/);
    assert.match(w[1], /reset_on_new_head is false/);
  } finally { await api.close(); clearSecretsForTest(); }
});

test('comment bodies are redacted before they leave the machine', async () => {
  const api = await fakeApi(() => ({ status: 201, json: {} }));
  try {
    const g = new GiteePlatform(opts(api));
    await g.comment(REPO, 1, 'leak tok-1234567890 and password=hunter22');
    const body = new URLSearchParams(api.requests.find((r) => r.method === 'POST').body).get('body');
    assert.ok(!body.includes('tok-1234567890') && !body.includes('hunter22'));
  } finally { await api.close(); clearSecretsForTest(); }
});

test('readToken: environment first, then the first non-empty file; createPlatform picks the adapter', () => {
  const dir = tmpDir('tok');
  const f1 = path.join(dir, 'empty');
  const f2 = path.join(dir, 'tok');
  fs.writeFileSync(f1, '  ');
  fs.writeFileSync(f2, 'file-token-123\n');
  assert.equal(readToken({ token_env: 'GATE_T', token_files: [f2] }, { GATE_T: 'env-token-123' }).source, 'env:GATE_T');
  const r = readToken({ token_env: 'GATE_T', token_files: [f1, f2] }, {});
  assert.deepEqual([r.token, r.source], ['file-token-123', 'file:tok']);
  assert.throws(() => readToken({ token_env: 'GATE_T' }, {}), /no platform token/);
  clearSecretsForTest();
  const cfg = (platform) => ({ platform, repos: { a: { write_enabled: true }, b: {} }, local: { pulls_file: 'p' }, github: { status_context: 'x' } });
  assert.equal(createPlatform(cfg('github')).name, 'github');
  assert.equal(createPlatform(cfg('gitee')).name, 'gitee');
  const l = createPlatform(cfg('local'));
  assert.deepEqual([l.name, l.fileProtocol, l.allowWriteRepos], ['local', true, ['a']]);
});
