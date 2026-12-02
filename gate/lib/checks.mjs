import crypto from 'node:crypto';
import { checkApplies, normStep } from './config.mjs';
import { parseJunit } from './junit.mjs';
import { newFailures, assessBaseline } from './verdict.mjs';
import { makeT } from './i18n.mjs';

// Check runner. Every command runs in the Docker sandbox (lib/sandbox.mjs); there is no host execution path.
// Sandbox unavailable -> skip_env (transient: silent retries, then a maintainer); never a fallback to the host.
//
// ctx: { sandbox, mirror, hooksDir, repo, repoCfg, baseSha, mergedTree, changed[], store, dryRun, memBaselines, log, t }
// result: { id, status, note, output, seconds, command, transient, unaccepted }
//   transient=true marks environment-class problems (network, Docker, timeouts, unhealthy baselines).

const T_EN = makeT('en');
const tOf = (ctx) => ctx.t || T_EN;
const baseOf = (ctx) => ctx.repoCfg?.base || 'base';

/** Run steps. continueOnFail=true keeps going after failures past step 1 (the install step). */
export async function runSteps(sandbox, tree, steps, { cwd, timeoutSec, continueOnFail = false, extraEnv = {}, network = null, humanExitCode = null, t = T_EN }) {
  const deadline = Date.now() + timeoutSec * 1000;
  let output = '';
  let seconds = 0;
  const failedSteps = [];
  for (const [i, raw] of steps.entries()) {
    const step = normStep(raw);
    const left = Math.max(5, Math.round((deadline - Date.now()) / 1000));
    const net = step.network === 'egress' ? 'egress' : (network || 'none');
    const r = await sandbox.exec(tree, step.run, { cwd, network: net, env: { ...extraEnv, ...(step.env || {}) }, caches: step.caches || [], timeoutSec: left });
    output += `$ ${step.run.join(' ')}${net !== 'none' ? `   [network: ${net === 'egress' ? 'egress' : 'internal'}]` : ''}\n${r.output}\n[exit ${r.code}${r.timedOut ? ' TIMEOUT' : ''}]\n`;
    seconds += r.seconds;
    const rest = { output, seconds, failedSteps: [...failedSteps, i], skippedSteps: steps.length - i - 1 };
    if (r.sandboxError) return { status: 'error', transient: true, note: t('steps.sandbox_error', { n: i + 1 }), ...rest };
    if (r.timedOut) return { status: 'error', transient: true, note: t('steps.timeout', { s: timeoutSec }), ...rest };
    // Networked steps (npm ci, pip download, gradle dependency resolution) only execute target-branch install logic
    // (lockfile/build-script changes are blocked by no_run_paths). Their failures are usually network or registry
    // problems, so they are environment-class, never a PR failure. Offline steps (build, test) fail normally.
    // A check can reserve one exit code for "cannot judge this, a maintainer must look" (e.g. an existing migration fails).
    if (humanExitCode != null && r.code === humanExitCode) return { status: 'error', transient: false, note: t('steps.human_exit', { n: i + 1, code: r.code }), ...rest };
    if (r.code !== 0 && step.network === 'egress') return { status: 'error', transient: true, note: t('steps.egress_failed', { n: i + 1, code: r.code }), ...rest };
    if (r.code !== 0) {
      failedSteps.push(i);
      if (!continueOnFail || i === 0) return { status: 'fail', note: t('steps.failed_one', { n: i + 1, code: r.code }), output, seconds, failedSteps, skippedSteps: steps.length - i - 1 };
    }
  }
  if (failedSteps.length) return { status: 'fail', note: t('steps.failed_many', { list: failedSteps.map((i) => i + 1).join(', ') }), output, seconds, failedSteps, skippedSteps: 0 };
  return { status: 'pass', output, seconds, failedSteps, skippedSteps: 0 };
}

/**
 * Extract a "finding" set from output, for comparison with the baseline.
 * With finding_regex: every matching line contributes the joined capture groups (do not capture line numbers).
 * Without: every non-empty line with digits normalized to # and checkout roots to <root> (coarse).
 */
export function extractFindings(output, { regex = null, roots = [] } = {}) {
  let text = String(output || '').replace(/\r/g, '').replace(/\\/g, '/');
  for (const r of roots) if (r) text = text.split(String(r).replace(/\\/g, '/')).join('<root>');
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !/^\$ |^\[exit /.test(l));
  if (regex) {
    const re = new RegExp(regex);
    const out = new Set();
    for (const l of lines) { const m = l.match(re); if (m) out.add(m.slice(1).join('|')); }
    return [...out];
  }
  return [...new Set(lines.map((l) => l.replace(/\d+(\.\d+)?/g, '#')))];
}

/**
 * The merged tree failed: compare with the target-branch baseline. Returns { status, note }.
 *   baseline passes -> fail (new failure)
 *   baseline fails too: with finding_regex -> new findings fail / none new pass (existing);
 *                       without regex -> error (needs a maintainer): failing the same way may just mean a broken environment
 */
export function compareWithBaseline({ prFindings, base, hasRegex, t = T_EN, baseName = 'base' }) {
  if (base.code === 0) return { status: 'fail', note: t('cmp.base_pass', { base: baseName }) };
  const baseSet = new Set(base.findings);
  const added = prFindings.filter((f) => !baseSet.has(f));
  if (hasRegex && prFindings.length === 0) return { status: 'error', note: t('cmp.no_findings', { base: baseName }) };
  if (!hasRegex) return { status: 'error', note: t('cmp.no_regex', { base: baseName, baseN: base.findings.length, addN: added.length }) };
  if (!added.length) return { status: 'pass', note: t('cmp.same', { base: baseName, n: base.findings.length }) };
  return { status: 'fail', note: t('cmp.added', { n: added.length, base: baseName, items: added.slice(0, 5).join('; ') }) };
}

/** Is the sandbox image ready? Returns { image, kind } or a skip_env result. */
export function imageGate(ctx, check) {
  const t = tOf(ctx);
  const kind = check.image || ctx.repoCfg.sandbox_image || 'default';
  const image = ctx.sandbox.cfg.images[kind];
  if (!image) return { status: 'skip_env', transient: false, note: t('check.image_unset', { kind }) };
  ctx.imageCache ||= {};
  if (!(image in ctx.imageCache)) ctx.imageCache[image] = ctx.sandbox.imageExists(image);
  if (!ctx.imageCache[image]) return { status: 'skip_env', transient: false, note: t('check.no_image', { image }) };
  return { image, kind };
}

/**
 * Environment fingerprint for the baseline cache (pure): image ID + Postgres image (when the pg service is used) +
 * the check's command configuration. Any change -> new cache key -> baseline rebuilt. Accepted baselines are keyed
 * by check id only and are not affected.
 */
export function envFingerprint({ imageId, pgImage, check }) {
  const cmd = { type: check.type, steps: check.steps, setup: check.setup, run: check.run, env: check.env, cwd: check.cwd, services: check.services, image: check.image, finding_regex: check.finding_regex };
  const h = crypto.createHash('sha256');
  h.update(JSON.stringify({ imageId: imageId || null, pg: check.services?.includes('pg') ? pgImage || null : null, cmd }));
  return h.digest('hex').slice(0, 12);
}

/** Baseline cache key: `<check id>@<base sha>@sbx@<fingerprint>`. */
export function baselineKey(ctx, check, image) {
  ctx.imageIdCache ||= {};
  if (!(image in ctx.imageIdCache)) ctx.imageIdCache[image] = ctx.sandbox.imageId ? ctx.sandbox.imageId(image) : null;
  const fp = envFingerprint({ imageId: ctx.imageIdCache[image], pgImage: ctx.sandbox.cfg?.pg?.image, check });
  return `${check.id}@${ctx.baseSha}@sbx@${fp}`;
}

/** Substitute {pg_host} {pg_port} {pg_user} {pg_database} in check env values (pure). */
export function expandEnv(env = {}, pg = null) {
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    out[k] = String(v).replace(/\{pg_(host|port|user|database)\}/g, (m, f) => (pg ? String(pg[f]) : m));
  }
  return out;
}

/** Environment injected when a check declares services: ["pg"] (standard libpq names + GATE_PG_*). */
export function pgEnv(pg) {
  return {
    PGHOST: pg.host, PGPORT: String(pg.port), PGUSER: pg.user, PGDATABASE: pg.database,
    GATE_PG_HOST: pg.host, GATE_PG_PORT: String(pg.port), GATE_PG_USER: pg.user, GATE_PG_DATABASE: pg.database,
  };
}

async function withTree(ctx, check, image, { merged }, fn) {
  const tree = await ctx.sandbox.createTree({
    prefix: `${String(ctx.repoCfg.name || ctx.repo).slice(0, 12)}-${check.id}-${merged ? 'pr' : 'base'}`,
    image, mirror: ctx.mirror, hooksDir: ctx.hooksDir,
    baseTree: ctx.baseSha, mergedTree: merged ? ctx.mergedTree : null,
    tmpfs: ctx.repoCfg.sandbox_tmpfs || [],
  });
  try {
    if (check.services?.includes('pg')) {
      return await ctx.sandbox.withPg(`${String(ctx.repoCfg.name || ctx.repo).slice(0, 12)}-${check.id}`, (net, host, db = {}) => {
        const pg = { host, port: 5432, user: db.user || 'gate', database: db.database || 'gate_test' };
        return fn(tree, { network: net, extraEnv: { ...pgEnv(pg), ...expandEnv(check.env, pg) } });
      });
    }
    return await fn(tree, { network: null, extraEnv: expandEnv(check.env) });
  } finally {
    ctx.sandbox.destroy(tree);
  }
}

async function runCmdCheck(check, ctx, image) {
  const t = tOf(ctx);
  const baseName = baseOf(ctx);
  const opts = (o) => ({ cwd: check.cwd || '.', timeoutSec: check.timeout_sec, continueOnFail: !!check.continue_on_fail, humanExitCode: check.human_exit_code ?? null, t, ...o });
  const r = await withTree(ctx, check, image, { merged: true }, (tree, o) => runSteps(ctx.sandbox, tree, check.steps, opts(o)));
  if (r.status === 'pass' && check.require_output && !new RegExp(check.require_output).test(r.output)) {
    return { ...r, status: 'error', note: t('cmd.require_output', { re: check.require_output }) };
  }
  if (r.status !== 'fail' || !check.baseline) return r;

  // Failed after merge: compare with the target-branch baseline (cached per base sha + environment fingerprint).
  const key = baselineKey(ctx, check, image);
  let base = ctx.store.getBaseline(ctx.repo, key) || ctx.memBaselines[key];
  let extra = 0;
  if (!base) {
    const b = await withTree(ctx, check, image, { merged: false }, (tree, o) => runSteps(ctx.sandbox, tree, check.steps, opts(o)));
    extra = b.seconds;
    if (b.status === 'error') return { ...r, status: 'error', transient: true, note: t('cmd.base_error', { base: baseName, note: b.note }), seconds: r.seconds + extra };
    base = { code: b.status === 'pass' ? 0 : 1, findings: extractFindings(b.output, { regex: check.finding_regex, roots: ['/work/src'] }), at: new Date().toISOString() };
    if (ctx.dryRun) ctx.memBaselines[key] = base;
    else ctx.store.putBaseline(ctx.repo, key, base);
  }
  const prFindings = extractFindings(r.output, { regex: check.finding_regex, roots: ['/work/src'] });
  let cmp = compareWithBaseline({ prFindings, base, hasRegex: !!check.finding_regex, t, baseName });
  if (cmp.status === 'pass' && r.skippedSteps > 0) cmp = { status: 'error', note: t('cmp.partial', { note: cmp.note, step: r.failedSteps[0] + 1, left: r.skippedSteps }) };
  // A pass here only means "the target branch fails the same way": the verdict may pass, but "tests passed" is never
  // marked on it (the shared failure may be a broken environment that hides everything the PR changed).
  const unaccepted = cmp.status === 'pass' ? 'base_failed' : undefined;
  return { ...r, status: cmp.status, note: cmp.note, unaccepted, seconds: r.seconds + extra, output: r.output + `\n[${baseName} baseline] ${base.code === 0 ? 'pass' : `fail, ${base.findings.length} findings`}\n` };
}

// ---------- junit: run a test command that writes JUnit XML; judge only failures that are new versus the baseline ----------

export function junitArgv(argv, junitName, extra = []) {
  return [...argv.map((a) => a.split('{junit}').join(`/work/out/${junitName}.xml`)), ...extra];
}

/** setup steps (optional, e.g. npm ci via egress) then the test command; returns { r, parsed, command, setupFail }. */
async function junitIn(ctx, tree, check, junitName, o = {}, { argv = check.run, extra = [], skipSetup = false } = {}) {
  const t = tOf(ctx);
  let setupOut = '';
  let seconds = 0;
  if (check.setup?.length && !skipSetup) {
    const s = await runSteps(ctx.sandbox, tree, check.setup, { cwd: check.cwd || '.', timeoutSec: check.timeout_sec, network: o.network, extraEnv: o.extraEnv, t });
    setupOut = s.output;
    seconds += s.seconds;
    if (s.status !== 'pass') return { setupFail: s, r: { output: setupOut, seconds }, parsed: null, command: '' };
  }
  const full = junitArgv(argv, junitName, extra);
  const r = await ctx.sandbox.exec(tree, full, { cwd: check.cwd || '.', timeoutSec: check.timeout_sec, network: o.network || 'none', env: o.extraEnv || {} });
  r.seconds += seconds;
  const xml = ctx.sandbox.readFile(tree, `out/${junitName}.xml`);
  return { r, parsed: xml ? parseJunit(xml) : null, command: full.join(' ') };
}

function tail(text, n) {
  return String(text || '').replace(/\r/g, '').split('\n').filter((l) => l.trim()).slice(-n).join('\n');
}

/**
 * One baseline run of a junit check on the target-branch tree (no caching, no health judgement; callers decide).
 * Returns { base, command, output, seconds } or { error, transient, command, output, seconds }.
 */
export async function runBaseBaseline(ctx, check, image) {
  const t = tOf(ctx);
  const baseName = baseOf(ctx);
  const b = await withTree(ctx, check, image, { merged: false }, (tree, o) => junitIn(ctx, tree, check, 'base', o));
  const output = `[${baseName} ${String(ctx.baseSha).slice(0, 10)} baseline] $ ${b.command}\n${tail(b.r.output, 15)}\n`;
  if (b.setupFail) return { error: t('junit.base_error', { base: baseName, why: ` (${b.setupFail.note})` }), transient: true, command: b.command, output, seconds: b.r.seconds };
  if (b.r.sandboxError || b.r.timedOut || !b.parsed) {
    const why = b.r.timedOut ? t('junit.why_timeout') : b.r.sandboxError ? t('junit.why_sandbox') : t('junit.why_nojunit');
    return { error: t('junit.base_error', { base: baseName, why }), transient: true, command: b.command, output, seconds: b.r.seconds };
  }
  return { base: { failures: b.parsed.failures.map((f) => f.key), total: b.parsed.total, ran: b.parsed.ran, at: new Date().toISOString() }, command: b.command, output, seconds: b.r.seconds };
}

/** Accepted-baseline "sandbox only" blind spots that still fail in this baseline (noted in the comment). */
export function blindSpotCount(accepted, base) {
  const blind = new Set(accepted?.sandbox_only || []);
  if (!blind.size || !base) return 0;
  return base.failures.filter((k) => blind.has(k)).length;
}

async function runJunitCheck(check, ctx, image) {
  const t = tOf(ctx);
  const baseName = baseOf(ctx);
  const { store, repo, baseSha, repoCfg } = ctx;
  const key = baselineKey(ctx, check, image);
  const accepted = store.getAccepted ? store.getAccepted(repo, check.id) : null;
  const judge = (b) => assessBaseline(b, { accepted, hardCap: check.max_base_failures ?? repoCfg.max_base_failures, limits: repoCfg.baseline_limits || {}, t, baseName });
  let base = store.getBaseline(repo, key) || ctx.memBaselines[key];
  let out = '';
  let seconds = 0;
  if (base && !judge(base).healthy) {
    out += `[${baseName} baseline] cached baseline is unhealthy, discarded\n`;
    base = null;
  }
  if (!base) {
    const b = await runBaseBaseline(ctx, check, image);
    seconds += b.seconds;
    out += b.output;
    if (b.error) return { status: 'error', transient: true, note: b.error, output: out, seconds, command: b.command };
    // Judge health first; cache only healthy baselines. Unhealthy -> environment-class retry (re-runs the baseline).
    const h = judge(b.base);
    if (!h.healthy) {
      out += `[baseline] unhealthy: ${h.reasons.join('; ')}${h.added.length ? `\nnew vs accepted (first 20):\n${h.added.slice(0, 20).map((k) => '  - ' + k).join('\n')}` : ''}\n`;
      return { status: 'error', transient: true, note: t('junit.base_unhealthy', { base: baseName, reasons: h.reasons.join('; ') }), output: out, seconds };
    }
    base = b.base;
    if (!ctx.dryRun) store.putBaseline(repo, key, base);
    else ctx.memBaselines[key] = base;
  } else {
    out += `[${baseName} ${String(baseSha).slice(0, 10)} baseline] cached: ${base.total} tests, ${base.failures.length} failing\n`;
  }
  const h = judge(base);
  out += h.relative
    ? `[baseline] healthy: vs accepted (${accepted.total} tests / ${accepted.failures.length} failing, ${accepted.source}) new ${h.added.length}, gone ${h.removed.length}\n`
    : `[baseline] healthy (no accepted baseline, absolute cap only; consider --accept-baseline --repo ${repo})\n`;
  const blind = blindSpotCount(accepted, base);
  const blindNote = blind ? t('junit.blind', { n: blind }) : '';

  return withTree(ctx, check, image, { merged: true }, async (tree, o) => {
    const p = await junitIn(ctx, tree, check, 'pr', o);
    seconds += p.r.seconds;
    if (p.setupFail) return { ...p.setupFail, output: out + p.setupFail.output, seconds };
    out += `[merged] $ ${p.command}\n${tail(p.r.output, 20)}\n`;
    if (p.r.sandboxError || p.r.timedOut || !p.parsed) {
      const why = p.r.timedOut ? t('junit.why_timeout') : p.r.sandboxError ? t('junit.why_sandbox') : t('junit.why_nojunit');
      return { status: 'error', transient: !!(p.r.sandboxError || p.r.timedOut), note: t('junit.pr_error', { why }), output: out, seconds, command: p.command };
    }
    let added = newFailures(base.failures, p.parsed.failures.map((f) => f.key));
    const flaky = [];
    if (check.rerun && added.length && added.length <= 60) {
      const ids = p.parsed.failures.filter((f) => added.includes(f.key) && f.nodeid).map((f) => f.nodeid);
      if (ids.length) {
        const rr = await junitIn(ctx, tree, check, 'rerun', o, { argv: check.rerun, extra: ids, skipSetup: true });
        seconds += rr.r.seconds;
        if (rr.parsed) {
          const still = new Set(rr.parsed.failures.map((f) => f.key));
          for (const k of added) if (!still.has(k)) flaky.push(k);
          added = added.filter((k) => still.has(k));
        }
        out += `[re-ran ${ids.length} new failures] still failing ${added.length}, flaky ${flaky.length}\n`;
      }
    }
    const summary = t('junit.summary', { base: baseName, bt: base.total, bf: base.failures.length, pt: p.parsed.total, pf: p.parsed.failures.length, n: added.length, flaky: flaky.length ? t('junit.flaky', { n: flaky.length }) : '', blind: blindNote });
    out += summary + '\n';
    if (added.length) out += 'new failures:\n' + added.slice(0, 30).map((k) => '  - ' + k).join('\n') + '\n';
    // Tests that ran on the base but not on the merge (deleted, renamed or newly skipped) cannot be judged by failures
    // alone. A large drop of the total stays "needs a maintainer". Above max_missing_tests (default 0) individual missing
    // tests are treated like a base that fails too: the verdict stands (review is marked as usual) but "tests passed" is
    // not marked, and the comment lists the missing tests. Older cached baselines without `ran` use the ratio only.
    const ratio = check.min_total_ratio ?? 0.95;
    if (p.parsed.total < base.total * ratio) {
      return { status: 'error', note: t('junit.dropped', { pt: p.parsed.total, bt: base.total, pct: Math.round((1 - ratio) * 100) }), output: out, seconds };
    }
    let missing = [];
    if (Array.isArray(base.ran) && !added.length) {
      const maxMissing = check.max_missing_tests ?? 0;
      const gone = newFailures(p.parsed.ran || [], base.ran);
      if (gone.length > maxMissing) {
        missing = gone;
        out += `tests that ran on the base but not on the merge (first 30):\n${gone.slice(0, 30).map((k) => '  - ' + k).join('\n')}\n`;
      }
    }
    const note = summary + (h.relative ? '' : t('junit.unaccepted_suffix'))
      + (missing.length ? ' ' + t('junit.missing', { n: missing.length, base: baseName, max: check.max_missing_tests ?? 0, items: missing.slice(0, 5).join('; ') }) : '');
    return { status: added.length ? 'fail' : 'pass', note, output: out, seconds, command: p.command, unaccepted: !h.relative, ...(missing.length ? { missing } : {}) };
  });
}

export function describeCommand(check) {
  if (check.type === 'junit') return check.run.join(' ');
  if (!check.steps) return check.type;
  return check.steps.map((s) => normStep(s).run.join(' ')).join(' && ');
}

/** Run every check of the repo; results in config order. */
export async function runChecks(ctx, log = console.log) {
  const t = tOf(ctx);
  const results = [];
  const probe = ctx.sandbox.probe();
  for (const check of ctx.repoCfg.checks) {
    if (!checkApplies(check, ctx.changed)) {
      results.push({ id: check.id, status: 'na', note: t('check.na') });
      continue;
    }
    log(`  [check] ${check.id} ...`);
    let r;
    try {
      if (check.type === 'skip_env') r = { status: 'skip_env', transient: false, note: t('check.skip_env', { reason: check.reason }) };
      else if (!probe.ok) r = { status: 'skip_env', transient: true, note: t('check.no_sandbox', { note: probe.note }) };
      else {
        const ig = imageGate(ctx, check);
        if (ig.status) r = ig;
        else if (check.type === 'junit') r = await runJunitCheck(check, ctx, ig.image);
        else r = await runCmdCheck(check, ctx, ig.image);
      }
    } catch (e) {
      r = { status: 'error', transient: !!e.envClass, note: t('check.exception', { msg: String(e.message).slice(0, 200) }) };
    }
    results.push({ id: check.id, ...r, command: r.command || describeCommand(check) });
    log(`  [check] ${check.id} -> ${r.status}${r.note ? ' (' + r.note + ')' : ''}${r.transient ? ' [env]' : ''}`);
  }
  return results;
}
