import fs from 'node:fs';
import path from 'node:path';
import { isSensitiveEnvName } from './env.mjs';
import { assertTmpfsPath, envNameAllowed, validProxyDomain } from './sandbox.mjs';
import { reviewCommandProblems } from './review.mjs';

// Tiny glob: ** crosses directories, * does not cross /, ? is one character; a trailing / means a directory prefix.
export function globToRegExp(pattern) {
  let p = String(pattern).replace(/\\/g, '/');
  if (p.endsWith('/')) p += '**';
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        i++;
        if (p[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}

export function matchAny(patterns, file) {
  const f = String(file).replace(/\\/g, '/');
  return (patterns || []).some((p) => globToRegExp(p).test(f));
}

export const PLATFORMS = ['github', 'gitee', 'local'];
export const CHECK_TYPES = new Set(['cmd', 'junit', 'skip_env']);
const TOP_KEYS = new Set(['$schema', '$comment', 'platform', 'owner', 'api_base', 'token_env', 'token_files', 'state_dir', 'work_dir', 'locale', 'poll_minutes',
  'retry', 'lock', 'author_allowlist', 'comment', 'github', 'local', 'sandbox', 'review', 'accepted_baselines_dir', 'repos']);
const LOCK_KEYS = new Set(['$comment', 'stale_hours', 'heartbeat_min', 'alert_after_hours']);
const REPO_KEYS = new Set(['$comment', 'owner', 'name', 'clone_url', 'enabled', 'write_enabled', 'base', 'exclude_prs', 'max_base_failures', 'baseline_limits', 'ai_review',
  'reset_on_new_head', 'sandbox_image', 'sandbox_tmpfs', 'forbidden_paths', 'gate_paths', 'no_run_paths', 'human_review_paths', 'migration', 'env_scan',
  'author_allowlist', 'checks']);
const CHECK_KEYS = new Set(['$comment', 'id', 'type', 'when', 'cwd', 'steps', 'setup', 'run', 'rerun', 'baseline', 'finding_regex', 'require_output', 'continue_on_fail',
  'timeout_sec', 'image', 'services', 'env', 'max_base_failures', 'reason', 'min_total_ratio', 'max_missing_tests', 'human_exit_code']);
const GITHUB_KEYS = new Set(['$comment', 'auth', 'app_id', 'installation_id', 'private_key_file', 'status_context', 'accept_forgeable_statuses']);
const posInt = (v) => (typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v))) && Number.isSafeInteger(Number(v)) && Number(v) > 0;

/**
 * GitHub identity, always explicit: github.auth = "app" (check runs only this App can write) or "token" (commit statuses,
 * forgeable by anyone with write access; also needs github.accept_forgeable_statuses = true). No implicit default.
 */
export function githubAuthMode(cfg) {
  return cfg.github?.auth;
}
const ID_RE = /^[a-z0-9][a-z0-9_.-]{0,40}$/;

/** A step: an argv array, or { run: [...], network: 'none'|'egress', caches: [...], env: {} }. */
export function normStep(s) {
  return Array.isArray(s) ? { run: s, network: 'none', caches: [], env: {} } : { network: 'none', caches: [], env: {}, ...s };
}

function isArgv(a) {
  return Array.isArray(a) && a.length > 0 && a.every((x) => typeof x === 'string');
}

function isValidStep(s) {
  return Array.isArray(s) ? isArgv(s) : !!s && isArgv(s.run);
}

const strArray = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x);

function checkEnvMap(env, at, errors, extraAllow) {
  if (env === undefined) return;
  if (!env || typeof env !== 'object' || Array.isArray(env)) { errors.push(`${at} must be an object`); return; }
  for (const [k, v] of Object.entries(env)) {
    if (isSensitiveEnvName(k)) errors.push(`${at} contains a sensitive-looking name: ${k}`);
    else if (!envNameAllowed(k, extraAllow)) errors.push(`${at}.${k} is not an allowed sandbox variable (add it to sandbox.env_allow)`);
    if (typeof v !== 'string') errors.push(`${at}.${k} must be a string`);
  }
}

function checkSteps(steps, at, errors, extraAllow, { required }) {
  if (steps === undefined && !required) return;
  if (!(Array.isArray(steps) && steps.length && steps.every(isValidStep))) { errors.push(`${at} must be a non-empty list of steps (argv arrays or {run, network, caches, env})`); return; }
  for (const [i, s] of steps.entries()) {
    if (Array.isArray(s)) continue;
    if (s.network !== undefined && !['none', 'egress'].includes(s.network)) errors.push(`${at}[${i}].network must be none or egress`);
    if (s.caches !== undefined && !strArray(s.caches)) errors.push(`${at}[${i}].caches must be a string array`);
    checkEnvMap(s.env, `${at}[${i}].env`, errors, extraAllow);
  }
}

/** Validate a parsed config. Returns a list of error strings (empty = valid). */
export function validateConfig(cfg) {
  const errors = [];
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return ['config is not an object'];
  for (const k of Object.keys(cfg)) if (!TOP_KEYS.has(k)) errors.push(`unknown top-level key: ${k}`);
  if (!PLATFORMS.includes(cfg.platform)) errors.push(`platform must be one of ${PLATFORMS.join(', ')}`);
  if (!cfg.state_dir) errors.push('state_dir is required');
  if (!cfg.work_dir) errors.push('work_dir is required');
  if (cfg.locale !== undefined && !['en', 'zh'].includes(cfg.locale)) errors.push('locale must be en or zh');
  const gh = cfg.github || {};
  if (cfg.github !== undefined) {
    if (!gh || typeof gh !== 'object' || Array.isArray(gh)) errors.push('github must be an object');
    else for (const k of Object.keys(gh)) if (!GITHUB_KEYS.has(k)) errors.push(`github: unknown key ${k}`);
    if (gh.auth !== undefined && !['app', 'token'].includes(gh.auth)) errors.push('github.auth must be app or token');
    if (gh.accept_forgeable_statuses !== undefined && typeof gh.accept_forgeable_statuses !== 'boolean') errors.push('github.accept_forgeable_statuses must be true or false');
  }
  if (cfg.platform === 'github') {
    // The identity is never guessed: the token fallback publishes statuses a PR can forge, so it must be chosen knowingly.
    if (gh.auth === undefined) errors.push('github.auth is required for platform "github": "app" (recommended, GitHub App + check runs) or "token" (forgeable commit statuses, see gate/README.md "GitHub: App or token")');
    if (gh.auth === 'token' && gh.accept_forgeable_statuses !== true) errors.push('github.auth = "token" publishes commit statuses that anyone with write access can forge: set github.accept_forgeable_statuses = true to confirm, or use github.auth = "app"');
    if (gh.auth === 'app' && gh.accept_forgeable_statuses !== undefined) errors.push('github.accept_forgeable_statuses only applies to github.auth = "token"');
  }
  const appAuth = cfg.platform === 'github' && githubAuthMode(cfg) === 'app';
  if (appAuth) {
    if (!posInt(gh.app_id)) errors.push('github.app_id must be the numeric GitHub App ID (github.auth = app)');
    if (!posInt(gh.installation_id)) errors.push('github.installation_id must be the numeric installation ID of the App on this owner (github.auth = app)');
    if (!(typeof gh.private_key_file === 'string' && gh.private_key_file)) errors.push('github.private_key_file is required (the App private key in PEM; github.auth = app)');
  }
  if (cfg.platform !== 'local' && !appAuth) {
    if (!cfg.token_env && !(Array.isArray(cfg.token_files) && cfg.token_files.length)) errors.push('token_env or token_files is required');
    if (cfg.token_files !== undefined && !strArray(cfg.token_files)) errors.push('token_files must be a string array');
    if (cfg.token_env !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(cfg.token_env))) errors.push('token_env must be an environment variable name');
  }
  if (cfg.api_base !== undefined && !/^https?:\/\/[^\s]+$/.test(String(cfg.api_base))) errors.push('api_base must be an http(s) URL');
  if (cfg.platform === 'local' && !(cfg.local && typeof cfg.local.pulls_file === 'string')) errors.push('local.pulls_file is required for platform "local"');
  if (cfg.author_allowlist !== undefined && !strArray(cfg.author_allowlist)) errors.push('author_allowlist must be an array of non-empty strings');
  if (cfg.retry !== undefined) {
    if (!(cfg.retry.max_attempts >= 1)) errors.push('retry.max_attempts must be >= 1');
    if (!Array.isArray(cfg.retry.backoff_minutes)) errors.push('retry.backoff_minutes must be an array');
  }
  if (cfg.lock !== undefined) {
    if (!cfg.lock || typeof cfg.lock !== 'object' || Array.isArray(cfg.lock)) errors.push('lock must be an object');
    else {
      for (const k of Object.keys(cfg.lock)) if (!LOCK_KEYS.has(k)) errors.push(`lock: unknown key ${k}`);
      for (const k of ['stale_hours', 'heartbeat_min', 'alert_after_hours']) if (cfg.lock[k] !== undefined && !(typeof cfg.lock[k] === 'number' && cfg.lock[k] > 0)) errors.push(`lock.${k} must be a positive number`);
      const l = { stale_hours: 4, heartbeat_min: 5, ...cfg.lock };
      if (typeof l.stale_hours === 'number' && typeof l.heartbeat_min === 'number' && l.heartbeat_min * 3 > l.stale_hours * 60) errors.push('lock.heartbeat_min must be at most a third of lock.stale_hours (a live holder would look stale)');
    }
  }
  if (cfg.github?.status_context !== undefined && !/^[A-Za-z0-9_./ -]{1,80}$/.test(String(cfg.github.status_context))) errors.push('github.status_context must be 1-80 plain characters');
  const sb = cfg.sandbox || {};
  const extraAllow = sb.env_allow || [];
  if (sb.env_allow !== undefined && !(strArray(sb.env_allow) && sb.env_allow.every((k) => /^[A-Z][A-Z0-9_]{0,63}$/.test(k) && !isSensitiveEnvName(k)))) errors.push('sandbox.env_allow must be upper-case variable names that do not look sensitive');
  if (sb.egress_proxy?.allow_domains !== undefined) {
    if (!(Array.isArray(sb.egress_proxy.allow_domains) && sb.egress_proxy.allow_domains.length)) errors.push('sandbox.egress_proxy.allow_domains must be a non-empty array of domain names');
    else for (const d of sb.egress_proxy.allow_domains) if (!validProxyDomain(d)) errors.push(`sandbox.egress_proxy.allow_domains: invalid domain ${JSON.stringify(d)} (plain lower-case names only: no IPs, wildcards or ports)`);
  }
  if (sb.egress_proxy?.allow_fake_ip_dns !== undefined && typeof sb.egress_proxy.allow_fake_ip_dns !== 'boolean') errors.push('sandbox.egress_proxy.allow_fake_ip_dns must be true or false');
  if (sb.pg?.pre_roles !== undefined && !(strArray(sb.pg.pre_roles) && sb.pg.pre_roles.every((r) => /^[a-z_][a-z0-9_]{0,62}$/.test(r)))) errors.push('sandbox.pg.pre_roles must be lower-case SQL identifiers');
  const rv = cfg.review || {};
  // The command is checked even while review is disabled: a config that would run an unhardened reviewer is refused.
  if (rv.command !== undefined) {
    if (!isArgv(rv.command)) errors.push('review.command must be a non-empty argv array');
    else for (const p of reviewCommandProblems(rv.command)) errors.push(`review.command: ${p}`);
  }
  if (rv.enabled) {
    if (!isArgv(rv.command)) errors.push('review.command must be a non-empty argv array when review.enabled is true');
    if (rv.output !== undefined && !['claude-json', 'json'].includes(rv.output)) errors.push('review.output must be claude-json or json');
    if (rv.env_passthrough !== undefined && !strArray(rv.env_passthrough)) errors.push('review.env_passthrough must be a string array');
  }
  if (!cfg.repos || typeof cfg.repos !== 'object' || !Object.keys(cfg.repos).length) errors.push('repos must be a non-empty object');
  for (const [name, r] of Object.entries(cfg.repos || {})) {
    const at = `repos.${name}`;
    if (!r || typeof r !== 'object') { errors.push(`${at} must be an object`); continue; }
    for (const k of Object.keys(r)) if (!REPO_KEYS.has(k)) errors.push(`${at}: unknown key ${k}`);
    if (!(r.owner || cfg.owner) && cfg.platform !== 'local') errors.push(`${at}.owner (or top-level owner) is required`);
    if (!r.base) errors.push(`${at}.base is required (target branch, e.g. main)`);
    if (r.exclude_prs !== undefined && !(Array.isArray(r.exclude_prs) && r.exclude_prs.every(Number.isInteger))) errors.push(`${at}.exclude_prs must be an integer array`);
    if (!strArray(r.gate_paths ?? null)) errors.push(`${at}.gate_paths must be an array (paths whose scripts are taken from the target branch)`);
    for (const k of ['no_run_paths', 'human_review_paths', 'forbidden_paths', 'author_allowlist']) {
      if (r[k] !== undefined && !(Array.isArray(r[k]) && r[k].every((x) => typeof x === 'string' && x))) errors.push(`${at}.${k} must be a string array`);
    }
    if (r.migration !== undefined && !(r.migration && strArray(r.migration.paths))) errors.push(`${at}.migration.paths must be a string array`);
    if (!Array.isArray(r.checks) || r.checks.length === 0) errors.push(`${at}.checks must not be empty`);
    if (r.max_base_failures !== undefined && !(typeof r.max_base_failures === 'number' && r.max_base_failures >= 0)) errors.push(`${at}.max_base_failures must be a non-negative number`);
    if (r.baseline_limits !== undefined) {
      const bl = r.baseline_limits;
      if (!(bl && Number.isInteger(bl.max_new_failures ?? 0) && (bl.max_new_failures ?? 0) >= 0 && (bl.max_total_drift ?? 0) >= 0 && (bl.max_total_drift ?? 0) < 1))
        errors.push(`${at}.baseline_limits must be {max_new_failures: non-negative integer, max_total_drift: 0..1}`);
    }
    if (r.sandbox_tmpfs !== undefined && !(Array.isArray(r.sandbox_tmpfs) && r.sandbox_tmpfs.every((p) => { try { return !!assertTmpfsPath(p); } catch { return false; } })))
      errors.push(`${at}.sandbox_tmpfs must be plain paths under /opt, /var, /srv or /data`);
    const ids = new Set();
    for (const [i, c] of (r.checks || []).entries()) {
      const cat = `${at}.checks[${i}]`;
      if (!c || typeof c !== 'object') { errors.push(`${cat} must be an object`); continue; }
      for (const k of Object.keys(c)) if (!CHECK_KEYS.has(k)) errors.push(`${cat}: unknown key ${k}`);
      if (!ID_RE.test(String(c.id || ''))) errors.push(`${cat}.id must match ${ID_RE}`);
      if (ids.has(c.id)) errors.push(`${cat}.id duplicated: ${c.id}`);
      ids.add(c.id);
      const type = c.type || 'cmd';
      if (!CHECK_TYPES.has(type)) errors.push(`${cat}.type unknown: ${type}`);
      if (type === 'cmd') checkSteps(c.steps, `${cat}.steps`, errors, extraAllow, { required: true });
      if (type === 'junit') {
        checkSteps(c.setup, `${cat}.setup`, errors, extraAllow, { required: false });
        if (!(isArgv(c.run) && c.run.some((a) => a.includes('{junit}')))) errors.push(`${cat}.run must be an argv array containing the {junit} placeholder`);
        if (c.rerun !== undefined && !(isArgv(c.rerun) && c.rerun.some((a) => a.includes('{junit}')))) errors.push(`${cat}.rerun must be an argv array containing {junit}`);
        if (c.min_total_ratio !== undefined && !(c.min_total_ratio > 0 && c.min_total_ratio <= 1)) errors.push(`${cat}.min_total_ratio must be in (0, 1]`);
        if (c.max_missing_tests !== undefined && !(Number.isInteger(c.max_missing_tests) && c.max_missing_tests >= 0)) errors.push(`${cat}.max_missing_tests must be a non-negative integer`);
      }
      if (c.human_exit_code !== undefined && !(type === 'cmd' && Number.isInteger(c.human_exit_code) && c.human_exit_code >= 1 && c.human_exit_code <= 124)) errors.push(`${cat}.human_exit_code must be an integer 1..124 on a cmd check`);
      if (type === 'skip_env' && !c.reason) errors.push(`${cat}.reason is required`);
      checkEnvMap(c.env, `${cat}.env`, errors, extraAllow);
      if (c.services !== undefined && !(Array.isArray(c.services) && c.services.every((x) => x === 'pg'))) errors.push(`${cat}.services only supports ["pg"]`);
      if (c.when !== undefined && c.when !== 'always' && !(c.when && strArray(c.when.changed))) errors.push(`${cat}.when must be "always" or {changed: [glob...]}`);
      if (c.timeout_sec !== undefined && !(c.timeout_sec > 0)) errors.push(`${cat}.timeout_sec must be positive`);
      if (c.cwd !== undefined && (typeof c.cwd !== 'string' || c.cwd.split(/[\\/]/).includes('..') || path.isAbsolute(c.cwd))) errors.push(`${cat}.cwd must be a relative path inside the repository`);
      if (c.finding_regex !== undefined) { try { new RegExp(c.finding_regex); } catch { errors.push(`${cat}.finding_regex is not a valid regular expression`); } }
    }
  }
  return errors;
}

/** Load, validate and fill defaults. Relative directories resolve against the config file's directory. */
export function loadConfig(file) {
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`cannot read config ${file}: ${e.message}`);
  }
  return normalizeConfig(cfg, path.dirname(path.resolve(file)));
}

export function normalizeConfig(cfg, baseDir = process.cwd()) {
  const errors = validateConfig(cfg);
  if (errors.length) throw new Error('invalid gate config:\n- ' + errors.join('\n- '));
  const abs = (p) => (p ? path.resolve(baseDir, p) : p);
  for (const [key, r] of Object.entries(cfg.repos)) {
    r.key = key;
    r.owner = r.owner || cfg.owner || '';
    r.name = r.name || key;
    r.exclude_prs = r.exclude_prs || [];
    r.forbidden_paths = r.forbidden_paths || [];
    r.human_review_paths = r.human_review_paths || [];
    r.no_run_paths = r.no_run_paths || [];
    r.gate_paths = r.gate_paths || [];
    r.author_allowlist = r.author_allowlist || cfg.author_allowlist || [];
    // The local (test-only) platform clones from a local path: resolve it like the other directories.
    if (cfg.platform === 'local' && r.clone_url && !/^[a-z][a-z0-9+.-]*:\/\//i.test(r.clone_url)) r.clone_url = abs(r.clone_url);
    if (r.max_base_failures === undefined) r.max_base_failures = 200;
    // New head -> clear earlier review/test marks (Gitee, local). On by default; turning it off is warned about at start-up.
    if (r.reset_on_new_head === undefined) r.reset_on_new_head = true;
    for (const c of r.checks) {
      c.type = c.type || 'cmd';
      c.when = c.when || 'always';
      c.timeout_sec = c.timeout_sec || 600;
    }
  }
  cfg.locale = cfg.locale || 'en';
  cfg.retry = { max_attempts: 3, backoff_minutes: [10, 30, 90], ...(cfg.retry || {}) };
  cfg.lock = { stale_hours: 4, heartbeat_min: 5, alert_after_hours: 4, ...(cfg.lock || {}) };
  if (cfg.platform === 'github') {
    cfg.github = { status_context: 'phaseleap-gate', ...(cfg.github || {}) };
    if (cfg.github.private_key_file) cfg.github.private_key_file = abs(cfg.github.private_key_file);
  }
  cfg.comment = { tail_lines: 8, title: 'phaseleap-gate', maintainer: '', owners_doc: '', ...(cfg.comment || {}) };
  cfg.review = { enabled: false, output: 'claude-json', timeout_sec: 1200, two_phase: true, ...(cfg.review || {}) };
  cfg.state_dir = abs(cfg.state_dir);
  cfg.work_dir = abs(cfg.work_dir);
  cfg.token_files = (cfg.token_files || []).map(abs);
  if (cfg.accepted_baselines_dir) cfg.accepted_baselines_dir = abs(cfg.accepted_baselines_dir);
  if (cfg.local?.pulls_file) cfg.local.pulls_file = abs(cfg.local.pulls_file);
  if (cfg.local?.outbox_file) cfg.local.outbox_file = abs(cfg.local.outbox_file);
  cfg.config_dir = baseDir;
  return cfg;
}

/** Does this check apply to the changed files? */
export function checkApplies(check, changedFiles) {
  if (!check.when || check.when === 'always') return true;
  return changedFiles.some((f) => matchAny(check.when.changed, f));
}
