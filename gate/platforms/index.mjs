import { GitHubPlatform } from './github.mjs';
import { GiteePlatform } from './gitee.mjs';
import { LocalPlatform } from './local.mjs';

export { readToken } from './base.mjs';

/** Build the platform adapter for a loaded config. opts: { token, dryRun, shadow, log, fetchImpl, retryDelaysMs }. GitHub App mode (github.auth = app) ignores opts.token. */
export function createPlatform(cfg, opts = {}) {
  const allowWriteRepos = Object.keys(cfg.repos).filter((k) => cfg.repos[k].write_enabled === true);
  const common = { ...opts, allowWriteRepos, apiBase: cfg.api_base };
  if (cfg.platform === 'github') {
    const gh = cfg.github || {};
    // The installation token is limited to the enabled repositories (by name, within the installation's owner). Each must
    // be part of the installation: GitHub refuses the whole token request (422) otherwise.
    const repositories = Object.values(cfg.repos).filter((r) => r.enabled !== false).map((r) => r.name || r.key).filter(Boolean);
    const warn = (w) => (opts.log || console.log)(`!!!!!!!! WARNING: ${w}`);
    const app = gh.auth === 'app' ? { appId: gh.app_id, installationId: gh.installation_id, privateKeyFile: gh.private_key_file, repositories, warn } : null;
    return new GitHubPlatform({ ...common, statusContext: gh.status_context, app, token: app ? null : opts.token });
  }
  if (cfg.platform === 'gitee') return new GiteePlatform(common);
  if (cfg.platform === 'local') return new LocalPlatform({ ...common, pullsFile: cfg.local.pulls_file, outboxFile: cfg.local.outbox_file });
  throw new Error(`unknown platform ${cfg.platform}`);
}
