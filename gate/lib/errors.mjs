// Environment-class errors: network blips, Docker down, git timeouts, sandbox unavailable...
// They are not the PR's fault. The gate does not record a final verdict for them; it retries
// silently with backoff (config.retry) and only comments "needs a maintainer" when attempts run out.
export class EnvError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EnvError';
    this.envClass = true;
  }
}

const ENV_MSG = /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|UND_ERR|fetch failed|socket hang up|network|HTTP 5\d\d|HTTP 429|Docker|docker daemon|timed out|timeout|Could not resolve host|the remote end hung up/i;

/** Is this error environment-class (retryable)? */
export function isEnvError(e) {
  if (!e) return false;
  if (e.envClass) return true;
  return ENV_MSG.test(String(e.message || e));
}
