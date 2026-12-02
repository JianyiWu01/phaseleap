// Child-process environment scrubbing: processes that touch contributor code (review CLI, git)
// must never receive tokens or secrets. Deny-list rather than allow-list because Windows children
// need SystemRoot/COMSPEC/PATHEXT/TEMP/APPDATA to work. Windows env names are case-insensitive.

const DENY_SUBSTR = /TOKEN|SECRET|KEY|PASSW|CREDENTIAL|AUTH|COOKIE|PRIVATE|DSN|DATABASE_URL|GITEE/i;
const DENY_PREFIX = /^(CLAUDE|ANTHROPIC|OPENAI|GEMINI|SSH_|AWS_|AZURE_|GOOGLE_|GH_|GITHUB_|GITLAB_|NPM_CONFIG__AUTH|PGPASS)/i;
const DENY_EXACT = new Set(['CLAUDECODE', 'PWD', 'OLDPWD']);

export function isSensitiveEnvName(name) {
  const n = String(name);
  return DENY_SUBSTR.test(n) || DENY_PREFIX.test(n) || DENY_EXACT.has(n.toUpperCase());
}

/**
 * Return a new, scrubbed environment (input is not modified).
 * `passthrough` names are copied from `base` even if they look sensitive. This is an explicit,
 * operator-configured opt-in (for example an API key the review CLI needs); never PR-controlled.
 */
export function sanitizeEnv(base = process.env, { passthrough = [] } = {}) {
  const out = {};
  const pass = new Set(passthrough.map((s) => String(s).toUpperCase()));
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (isSensitiveEnvName(k) && !pass.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  out.GIT_TERMINAL_PROMPT = '0';
  return out;
}
