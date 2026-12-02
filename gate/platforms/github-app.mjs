import crypto from 'node:crypto';
import fs from 'node:fs';
import { registerSecret } from '../lib/redact.mjs';

// GitHub App authentication without dependencies (node:crypto only).
//   1. App JWT: RS256 over {iat: now-60s, exp: iat+9min, iss: app_id}, signed with the App private key (PEM file).
//   2. Installation token: POST /app/installations/{installation_id}/access_tokens with "Authorization: Bearer <JWT>",
//      narrowed to the configured repositories and INSTALLATION_PERMISSIONS.
//      Tokens live one hour; a new one is fetched when the cached one expires within five minutes.
//   3. The App's own login for comment ownership: GET /app (JWT) -> "<slug>[bot]".
// The JWT, every installation token and the key itself are registered with redact() and never logged.

// Installation tokens are narrowed to what the gate uses (the request fails with 422 if the App lacks one of them):
//   checks:write (check runs), issues:write (PR comments go through the issues API), pull_requests:read (list/read PRs),
//   contents:read (fetching), metadata:read. Keep the App's own permissions to exactly this set (gate/README.md).
export const INSTALLATION_PERMISSIONS = Object.freeze({ checks: 'write', issues: 'write', pull_requests: 'read', contents: 'read', metadata: 'read' });

/** Warning for a private key file readable by group/others on POSIX (pure; null when fine or not applicable). */
export function keyFileModeWarning(mode, platform = process.platform) {
  if (platform === 'win32' || typeof mode !== 'number') return null;
  const loose = mode & 0o077;
  if (!loose) return null;
  return `the GitHub App private key file is accessible by group/others (mode ${(mode & 0o777).toString(8).padStart(3, '0')}): run chmod 600 on it, anyone who can read it can act as the App`;
}

/** Body of the installation token request (pure): only the configured repositories, only the permissions above. */
export function installationTokenBody(repositories) {
  const repos = [...new Set((repositories || []).map(String).filter(Boolean))];
  return { ...(repos.length ? { repositories: repos } : {}), permissions: { ...INSTALLATION_PERMISSIONS } };
}

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

/** Signed App JWT (pure apart from the clock). privateKey: PEM string or KeyObject. */
export function appJwt({ appId, privateKey, now = Date.now() }) {
  const iat = Math.floor(now / 1000) - 60; // allow for clock drift
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat, exp: iat + 9 * 60, iss: String(appId) }));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey);
  return `${header}.${payload}.${b64url(sig)}`;
}

export class GitHubAppAuth {
  /**
   * appId, installationId: numbers from the App settings / installation URL; privateKeyFile (or privateKey PEM for tests);
   * http(method, url, {headers, body, label}) and apiBase come from the platform adapter.
   */
  constructor({ appId, installationId, privateKeyFile = null, privateKey = null, http, apiBase, now = () => Date.now(), userAgent = 'phaseleap-gate', repositories = [], warn = () => {}, statMode = null }) {
    this.repositories = repositories;
    this.warn = warn;
    this.statMode = statMode || ((f) => fs.statSync(f).mode);
    this.appId = String(appId);
    this.installationId = String(installationId);
    this.privateKeyFile = privateKeyFile;
    this.pem = privateKey;
    this.key = null; // loaded on first use (commands that never call the API do not need the key)
    this.http = http;
    this.apiBase = apiBase;
    this.now = now;
    this.userAgent = userAgent;
    this.cached = null;
    this.slug = undefined;
  }

  loadKey() {
    if (this.key) return this.key;
    let pem = this.pem;
    if (!pem) {
      try { pem = fs.readFileSync(this.privateKeyFile, 'utf8'); } catch (e) { throw new Error(`cannot read the GitHub App private key file (${e.code || e.message})`); }
      let mode = null;
      try { mode = this.statMode(this.privateKeyFile); } catch { /* checked by the read above */ }
      const w = keyFileModeWarning(mode);
      if (w) this.warn(w);
    }
    registerSecret(String(pem).trim());
    try { this.key = crypto.createPrivateKey(pem); } catch { throw new Error('the GitHub App private key is not a valid PEM private key'); }
    return this.key;
  }

  jwt() {
    const j = appJwt({ appId: this.appId, privateKey: this.loadKey(), now: this.now() });
    registerSecret(j);
    return j;
  }

  jwtHeaders(extra = {}) {
    return { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': this.userAgent, Authorization: `Bearer ${this.jwt()}`, ...extra };
  }

  /** A valid installation token (cached until five minutes before it expires). */
  async token() {
    if (this.cached && this.cached.expiresAt - this.now() > 5 * 60e3) return this.cached.token;
    const p = `/app/installations/${encodeURIComponent(this.installationId)}/access_tokens`;
    const r = await this.http('POST', this.apiBase + p, { headers: this.jwtHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(installationTokenBody(this.repositories)), label: p });
    if (!r?.token) throw new Error('GitHub did not return an installation token');
    registerSecret(r.token);
    const expiresAt = Date.parse(r.expires_at) || this.now() + 55 * 60e3;
    this.cached = { token: r.token, expiresAt };
    return r.token;
  }

  /** The App's bot login ("<slug>[bot]"), or null when GET /app fails. */
  async login() {
    if (this.slug !== undefined) return this.slug ? `${this.slug}[bot]` : null;
    try { this.slug = (await this.http('GET', this.apiBase + '/app', { headers: this.jwtHeaders(), label: '/app' }))?.slug || null; } catch { this.slug = null; }
    return this.slug ? `${this.slug}[bot]` : null;
  }
}
