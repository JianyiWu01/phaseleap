import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { appJwt, GitHubAppAuth, keyFileModeWarning, installationTokenBody, INSTALLATION_PERMISSIONS } from '../platforms/github-app.mjs';
import { GitHubPlatform, checkRunFields } from '../platforms/github.mjs';
import { createPlatform } from '../platforms/index.mjs';
import { validateConfig, normalizeConfig } from '../lib/config.mjs';
import { commentMarker } from '../lib/verdict.mjs';
import { redact, clearSecretsForTest } from '../lib/redact.mjs';
import { fakeApi, tmpDir } from './helpers.mjs';

// The key pair is generated at run time: no key material is stored in the repository.
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const REPO = { key: 'acme/app', owner: 'acme', name: 'app' };
const SHA = 'd'.repeat(40);
const APP_ID = 4242;
const INSTALLATION = 77;

/** Verify an App JWT the way GitHub does: RS256 signature with the App public key, iss = app id, exp in the future. */
function verifyJwt(auth, now = Date.now()) {
  const m = /^Bearer (.+)$/.exec(auth || '');
  if (!m) return null;
  const [h, p, s] = m[1].split('.');
  if (!s) return null;
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
  const header = JSON.parse(Buffer.from(h, 'base64url').toString());
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
  if (!ok || header.alg !== 'RS256' || payload.iss !== String(APP_ID)) return null;
  if (!(payload.exp * 1000 > now && payload.exp - payload.iat <= 600)) return null;
  return payload;
}

/** Fake GitHub: App endpoints need a valid JWT, repository endpoints need a current installation token. */
async function fakeGithub({ existingRuns = [], expiresInMin = 60 } = {}) {
  const issued = [];
  const runs = [...existingRuns];
  const api = await fakeApi(({ method, url, headers, body }) => {
    const u = new URL(url, 'http://x');
    if (u.pathname === `/app/installations/${INSTALLATION}/access_tokens` && method === 'POST') {
      if (!verifyJwt(headers.authorization)) return { status: 401, json: { message: 'bad jwt' } };
      const token = `ghs_installtoken${issued.length}abcdef`;
      issued.push(token);
      return { status: 201, json: { token, expires_at: new Date(Date.now() + expiresInMin * 60e3).toISOString() } };
    }
    if (u.pathname === '/app' && method === 'GET') return verifyJwt(headers.authorization) ? { json: { id: APP_ID, slug: 'phaseleap-gate-test' } } : { status: 401, json: {} };
    if (!issued.length || headers.authorization !== `Bearer ${issued.at(-1)}`) return { status: 401, json: { message: 'bad installation token' } };
    if (u.pathname === `/repos/acme/app/commits/${SHA}/check-runs` && method === 'GET') {
      return { json: { total_count: runs.length, check_runs: runs.filter((r) => r.name === u.searchParams.get('check_name')) } };
    }
    if (u.pathname === '/repos/acme/app/check-runs' && method === 'POST') {
      const run = { id: 500 + runs.length, ...JSON.parse(body), app: { id: APP_ID } };
      runs.push(run);
      return { status: 201, json: run };
    }
    const pm = /^\/repos\/acme\/app\/check-runs\/(\d+)$/.exec(u.pathname);
    if (pm && method === 'PATCH') {
      const run = runs.find((r) => r.id === Number(pm[1]));
      if (!run || run.app.id !== APP_ID) return { status: 403, json: { message: 'only the creating app can update' } };
      Object.assign(run, JSON.parse(body));
      return { json: run };
    }
    if (u.pathname === '/repos/acme/app/issues/9/comments' && method === 'GET') {
      return { json: [{ id: 61, body: `${commentMarker('acme/app', 9)}\nforged`, user: { login: 'mallory' } }, { id: 62, body: `${commentMarker('acme/app', 9)}\nold`, user: { login: 'phaseleap-gate-test[bot]' } }] };
    }
    if (method === 'PATCH' && u.pathname.startsWith('/repos/acme/app/issues/comments/')) return { json: { id: Number(u.pathname.split('/').pop()) } };
    if (u.pathname === '/user') return { status: 403, json: { message: 'Resource not accessible by integration' } };
  });
  return { api, issued, runs };
}

const appOpts = (api, o = {}) => ({ apiBase: api.base, retryDelaysMs: [1, 1], allowWriteRepos: ['acme/app'], app: { appId: APP_ID, installationId: INSTALLATION, privateKey: PEM }, ...o });

test('appJwt: RS256, iss = app id, issued 60s back, expires within 10 minutes', () => {
  const now = Date.UTC(2026, 0, 1);
  const p = verifyJwt(`Bearer ${appJwt({ appId: APP_ID, privateKey: PEM, now })}`, now);
  assert.ok(p, 'signature verifies with the public key');
  assert.equal(p.iat, now / 1000 - 60);
  assert.equal(p.exp, p.iat + 540);
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  assert.equal(verifyJwt(`Bearer ${appJwt({ appId: APP_ID, privateKey: other, now })}`, now), null, 'a JWT signed by another key is rejected');
});

test('GitHubAppAuth: JWT -> installation token, cached until 5 minutes before expiry, all secrets redacted', async () => {
  const { api, issued } = await fakeGithub({ expiresInMin: 60 });
  try {
    let clock = Date.now();
    const gh = new GitHubPlatform(appOpts(api, { now: () => clock }));
    const t1 = await gh.appAuth.token();
    assert.equal(t1, issued[0]);
    assert.equal(await gh.appAuth.token(), t1, 'cached');
    clock += 56 * 60e3;
    const t2 = await gh.appAuth.token();
    assert.notEqual(t2, t1, 'refreshed when the token expires within 5 minutes');
    assert.equal(issued.length, 2);
    assert.ok(!redact(`x ${t2} y`).includes(t2), 'installation tokens are redacted');
    assert.ok(!redact(PEM).includes('MII'), 'the private key is redacted');
    assert.equal(await gh.whoami(), 'phaseleap-gate-test[bot]', 'App identity comes from GET /app, not GET /user');
  } finally { await api.close(); clearSecretsForTest(); }
});

test('GitHub App: verdict as check runs; re-marking updates only this App\'s runs', async () => {
  const foreign = { id: 400, name: 'phaseleap-gate/tests', head_sha: SHA, status: 'completed', conclusion: 'success', app: { id: 999 } };
  const { api, runs } = await fakeGithub({ existingRuns: [foreign] });
  try {
    const gh = new GitHubPlatform(appOpts(api));
    assert.deepEqual(gh.securityWarnings(), []);
    const r1 = await gh.markResult(REPO, { number: 1, headSha: SHA }, { decision: 'human', markReview: false, markTest: false, description: 'gate: human', summary: '- needs a maintainer' });
    assert.deepEqual(r1.marked, { review: false, test: false });
    const posts = api.requests.filter((r) => r.method === 'POST' && r.url === '/repos/acme/app/check-runs').map((r) => JSON.parse(r.body));
    assert.deepEqual(posts.map((b) => [b.name, b.head_sha, b.status, b.conclusion]), [['phaseleap-gate/tests', SHA, 'in_progress', undefined], ['phaseleap-gate/review', SHA, 'in_progress', undefined]],
      'the foreign App\'s run of the same name is ignored: the gate creates its own');
    assert.equal(foreign.conclusion, 'success', 'never touched');
    const r2 = await gh.markResult(REPO, { number: 1, headSha: SHA }, { decision: 'pass', markReview: true, markTest: true, description: 'gate: pass' });
    assert.deepEqual(r2.marked, { review: true, test: true });
    const patches = api.requests.filter((r) => r.method === 'PATCH').map((r) => r.url);
    assert.deepEqual(patches, ['/repos/acme/app/check-runs/501', '/repos/acme/app/check-runs/502']);
    assert.deepEqual(runs.filter((r) => r.app.id === APP_ID).map((r) => [r.name, r.status, r.conclusion]), [['phaseleap-gate/tests', 'completed', 'success'], ['phaseleap-gate/review', 'completed', 'success']]);
    assert.ok(!api.requests.some((r) => r.url.includes('/statuses/')), 'no forgeable commit statuses in App mode');
  } finally { await api.close(); clearSecretsForTest(); }
});

test('checkRunFields: pending is in_progress (never neutral/skipped, which count as passing)', () => {
  assert.deepEqual(checkRunFields('success', { title: 't', summary: 's' }), { status: 'completed', conclusion: 'success', output: { title: 't', summary: 's' } });
  assert.equal(checkRunFields('failure', {}).conclusion, 'failure');
  assert.equal(checkRunFields('error', {}).conclusion, 'failure');
  assert.deepEqual(checkRunFields('pending', { title: 't' }), { status: 'in_progress', output: { title: 't', summary: '' } });
});

test('GitHub App: comments are only edited when written by the App bot; unknown identity posts a new one', async () => {
  const { api } = await fakeGithub();
  try {
    const gh = new GitHubPlatform(appOpts(api));
    const res = await gh.comment(REPO, 9, 'verdict');
    assert.equal(res.id, 62);
    assert.ok(!api.requests.some((r) => r.url.includes('/issues/comments/61')), 'a marked comment by someone else is never edited');
  } finally { await api.close(); clearSecretsForTest(); }
  // Token identity that cannot be read (GET /user fails): never edit, always post.
  const api2 = await fakeApi(({ method, url }) => {
    if (url === '/user') return { status: 403, json: {} };
    if (method === 'GET') return { json: [{ id: 71, body: `${commentMarker('acme/app', 3)}\nx`, user: { login: 'anyone' } }] };
    if (method === 'POST') return { status: 201, json: { id: 72 } };
  });
  try {
    const gh = new GitHubPlatform({ apiBase: api2.base, token: 'tok-abcdef123456', retryDelaysMs: [1, 1], allowWriteRepos: ['acme/app'] });
    assert.equal((await gh.comment(REPO, 3, 'x')).id, 72);
    assert.ok(!api2.requests.some((r) => r.method === 'PATCH'));
    assert.match(gh.securityWarnings()[0], /commit statuses, which ANYONE with write access/);
  } finally { await api2.close(); clearSecretsForTest(); }
});

test('config: App mode needs app_id, installation_id and a key file but no token; createPlatform wires it', () => {
  const base = (github) => ({
    platform: 'github', owner: 'acme', state_dir: './s', work_dir: './w', github,
    repos: { app: { base: 'main', gate_paths: [], checks: [{ id: 't', steps: [['true']] }] } },
  });
  assert.deepEqual(validateConfig(base({ auth: 'app', app_id: 1, installation_id: '2', private_key_file: 'k.pem' })), []);
  const errs = validateConfig(base({ auth: 'app', app_id: 'x' })).join('\n');
  assert.match(errs, /app_id/);
  assert.match(errs, /installation_id/);
  assert.match(errs, /private_key_file/);
  assert.doesNotMatch(errs, /token_env/);
  assert.match(validateConfig(base({ auth: 'token', accept_forgeable_statuses: true })).join('\n'), /token_env or token_files is required/);
  assert.match(validateConfig(base({ auth: 'app', bogus: 1, app_id: 1, installation_id: 2, private_key_file: 'k' })).join('\n'), /github: unknown key bogus/);
  const dir = tmpDir('app');
  const keyFile = path.join(dir, 'k.pem');
  fs.writeFileSync(keyFile, PEM);
  const cfg = normalizeConfig(base({ auth: 'app', app_id: 1, installation_id: 2, private_key_file: 'k.pem' }), dir);
  assert.equal(cfg.github.auth, 'app');
  assert.equal(cfg.github.private_key_file, keyFile);
  const p = createPlatform(cfg, { token: 'ignored-token-1234' });
  assert.equal(p.authMode, 'app');
  assert.equal(p.token, null, 'a PAT is never used in App mode');
  assert.equal(createPlatform(normalizeConfig({ ...base({ auth: 'token', accept_forgeable_statuses: true }), token_env: 'GATE_T' }, dir)).authMode, 'token');
  clearSecretsForTest();
});

test('config: platform github refuses an implicit identity; token mode needs the explicit forgeable-status confirmation', () => {
  const base = (github, extra = {}) => ({
    platform: 'github', owner: 'acme', state_dir: './s', work_dir: './w', ...(github ? { github } : {}), ...extra,
    repos: { app: { base: 'main', gate_paths: [], checks: [{ id: 't', steps: [['true']] }] } },
  });
  // The case found in review: token_env only, no github block -> used to load silently in token mode.
  assert.match(validateConfig(base(null, { token_env: 'GATE_T' })).join('\n'), /github\.auth is required/);
  assert.throws(() => normalizeConfig(base(null, { token_env: 'GATE_T' })), /github\.auth is required/);
  assert.match(validateConfig(base({ app_id: 1, installation_id: 2, private_key_file: 'k.pem' })).join('\n'), /github\.auth is required/, 'app_id alone no longer selects a mode');
  assert.match(validateConfig(base({ auth: 'token' }, { token_env: 'GATE_T' })).join('\n'), /accept_forgeable_statuses = true/);
  assert.match(validateConfig(base({ auth: 'token', accept_forgeable_statuses: false }, { token_env: 'GATE_T' })).join('\n'), /accept_forgeable_statuses = true/);
  assert.match(validateConfig(base({ auth: 'token', accept_forgeable_statuses: 'yes' }, { token_env: 'GATE_T' })).join('\n'), /must be true or false/);
  assert.deepEqual(validateConfig(base({ auth: 'token', accept_forgeable_statuses: true }, { token_env: 'GATE_T' })), []);
  assert.match(validateConfig(base({ auth: 'app', app_id: 1, installation_id: 2, private_key_file: 'k', accept_forgeable_statuses: true })).join('\n'), /only applies to github\.auth = "token"/);
  // Other platforms are unaffected.
  assert.deepEqual(validateConfig({ ...base(null, { token_env: 'GATE_T' }), platform: 'gitee' }), []);
});

test('GitHubAppAuth: unreadable or invalid key fails with a clear message (and only when first used)', () => {
  const a = new GitHubAppAuth({ appId: 1, installationId: 2, privateKeyFile: path.join(tmpDir('nokey'), 'missing.pem'), http: async () => null, apiBase: 'http://x' });
  assert.throws(() => a.jwt(), /cannot read the GitHub App private key file/);
  const b = new GitHubAppAuth({ appId: 1, installationId: 2, privateKey: 'not a key', http: async () => null, apiBase: 'http://x' });
  assert.throws(() => b.jwt(), /not a valid PEM private key/);
  clearSecretsForTest();
});

test('installation token request is narrowed to the configured repositories and the minimum permissions', async () => {
  const { api } = await fakeGithub();
  try {
    const gh = new GitHubPlatform(appOpts(api, { app: { appId: APP_ID, installationId: INSTALLATION, privateKey: PEM, repositories: ['app', 'web', 'app'] } }));
    await gh.appAuth.token();
    const req = api.requests.find((r) => r.method === 'POST' && r.url === `/app/installations/${INSTALLATION}/access_tokens`);
    const body = JSON.parse(req.body);
    assert.deepEqual(body.repositories, ['app', 'web'], 'only the gated repositories, de-duplicated');
    assert.deepEqual(body.permissions, { checks: 'write', issues: 'write', pull_requests: 'read', contents: 'read', metadata: 'read' });
    assert.ok(!Object.values(body.permissions).includes('admin'));
    assert.ok(!('administration' in body.permissions) && !('workflows' in body.permissions) && !('statuses' in body.permissions));
  } finally { await api.close(); clearSecretsForTest(); }
  assert.deepEqual(installationTokenBody([]), { permissions: { ...INSTALLATION_PERMISSIONS } });
  // createPlatform passes the repository names from the config.
  const dir = tmpDir('app-repos');
  fs.writeFileSync(path.join(dir, 'k.pem'), PEM);
  const cfg = normalizeConfig({ platform: 'github', owner: 'acme', state_dir: './s', work_dir: './w', github: { auth: 'app', app_id: 1, installation_id: 2, private_key_file: 'k.pem' },
    repos: { a: { name: 'service-a', base: 'main', gate_paths: [], checks: [{ id: 't', steps: [['true']] }] }, b: { base: 'main', gate_paths: [], checks: [{ id: 't', steps: [['true']] }] },
      off: { enabled: false, base: 'main', gate_paths: [], checks: [{ id: 't', steps: [['true']] }] } } }, dir);
  assert.deepEqual(createPlatform(cfg).appAuth.repositories, ['service-a', 'b'], 'disabled repositories are not requested (one missing repo fails the whole request)');
});

test('private key file permissions: group/other access is warned about on POSIX (never on Windows)', () => {
  assert.match(keyFileModeWarning(0o100644, 'linux'), /accessible by group\/others \(mode 644\)[\s\S]*chmod 600/);
  assert.match(keyFileModeWarning(0o100640, 'darwin'), /mode 640/);
  assert.equal(keyFileModeWarning(0o100600, 'linux'), null);
  assert.equal(keyFileModeWarning(0o100400, 'linux'), null);
  assert.equal(keyFileModeWarning(0o100666, 'win32'), null, 'Windows modes say nothing about ACLs');
  assert.equal(keyFileModeWarning(null, 'linux'), null);
  // Wired into key loading: the warning goes to the platform log, the key still loads.
  const dir = tmpDir('keymode');
  const keyFile = path.join(dir, 'k.pem');
  fs.writeFileSync(keyFile, PEM);
  const warned = [];
  const loose = new GitHubAppAuth({ appId: 1, installationId: 2, privateKeyFile: keyFile, http: async () => null, apiBase: 'http://x', warn: (w) => warned.push(w), statMode: () => 0o100644 });
  assert.ok(loose.jwt());
  if (process.platform === 'win32') assert.deepEqual(warned, []);
  else assert.equal(warned.length, 1);
  const tight = new GitHubAppAuth({ appId: 1, installationId: 2, privateKeyFile: keyFile, http: async () => null, apiBase: 'http://x', warn: (w) => warned.push(w), statMode: () => 0o100600 });
  tight.jwt();
  assert.ok(warned.length <= 1);
  clearSecretsForTest();
});