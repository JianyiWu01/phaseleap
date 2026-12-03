#!/usr/bin/env node
// phaseleap-gate: a required-check runner for pull requests (GitHub, Gitee; a local test platform).
// It comments and marks (Gitee review/test gates, GitHub commit statuses); it never merges or deploys.
// See gate/README.md.
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './lib/config.mjs';
import { StateStore, shouldProcess, priorPassOnOtherHead, acquireLock, nextRetry, trackLockWait } from './lib/state.mjs';
import { createPlatform, readToken } from './platforms/index.mjs';
import { Workspace } from './lib/workspace.mjs';
import { runChecks, runBaseBaseline, imageGate, baselineKey } from './lib/checks.mjs';
import { assessBaseline, newFailures, decide, buildComment, forbiddenHits, listSome, fenceSafe, mdInline } from './lib/verdict.mjs';
import { aiReview } from './lib/review.mjs';
import { authorAllowed, pathHits, classifyMigrations, newEnvKeys, injectionHits, injectionCorpus } from './lib/policy.mjs';
import { Sandbox, PREFIX, RUN_LABEL, ip4, fakeIpDnsVerdict } from './lib/sandbox.mjs';
import { isEnvError } from './lib/errors.mjs';
import { redact } from './lib/redact.mjs';
import { makeT } from './lib/i18n.mjs';

const USAGE = `node gate/gate.mjs --config <file> [options]

  --once                 one polling round, then exit (default: loop every poll_minutes)
  --dry-run              zero platform writes and no state writes; planned writes are logged
  --shadow               comment only, never mark (use for the first days on a repository)
  --repo <key> [--pr <n>]  only this repository (and PR)
  --force                re-check even when this head was already processed
  --include-closed       with --dry-run and --pr: also check a closed PR
  --no-review            with --dry-run: skip the AI review (checks still need it in real runs)
  --sandbox-selfcheck    prove the sandbox isolation on this machine (Docker required)
  --accept-baseline --repo <key> [--check <id>] [--dry-run]
                         run junit checks on the target branch and record the result as the accepted baseline`;

export function parseArgs(argv) {
  const o = { once: false, dryRun: false, shadow: false, repo: null, pr: null, force: false, includeClosed: false, config: path.resolve('gate.config.json'), noReview: false, selfcheck: false, acceptBaseline: false, check: null, help: false };
  const val = (i, a) => {
    const v = argv[i];
    if (v === undefined || String(v).startsWith('--')) throw new Error(`${a} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--once') o.once = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--shadow') o.shadow = true;
    else if (a === '--force') o.force = true;
    else if (a === '--include-closed') o.includeClosed = true;
    else if (a === '--no-review') o.noReview = true;
    else if (a === '--sandbox-selfcheck') o.selfcheck = true;
    else if (a === '--accept-baseline') o.acceptBaseline = true;
    else if (a === '--check') o.check = val(++i, a);
    else if (a === '--repo') o.repo = val(++i, a);
    else if (a === '--pr') {
      o.pr = Number(val(++i, a));
      if (!Number.isInteger(o.pr) || o.pr <= 0) throw new Error('--pr must be a positive integer');
    } else if (a === '--config') o.config = path.resolve(val(++i, a));
    else if (a === '-h' || a === '--help') o.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (o.pr && !o.repo) throw new Error('--pr needs --repo');
  if (o.includeClosed && !o.dryRun) throw new Error('--include-closed only works with --dry-run');
  if (o.noReview && !o.dryRun) throw new Error('--no-review only works with --dry-run (real verdicts need the AI review)');
  if (o.acceptBaseline && !o.repo) throw new Error('--accept-baseline needs --repo');
  if (o.acceptBaseline && (o.pr || o.shadow || o.force || o.includeClosed || o.selfcheck)) throw new Error('--accept-baseline cannot be combined with --pr/--shadow/--force/--include-closed/--sandbox-selfcheck');
  if (o.check && !o.acceptBaseline) throw new Error('--check is only for --accept-baseline');
  return o;
}

/** Logger: console + <state_dir>/logs/<UTC date>.log; every line is redacted; timestamps are UTC ISO. */
export function makeLogger(stateDir, { now = () => new Date(), out = console.log } = {}) {
  const dir = path.join(stateDir, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${now().toISOString().slice(0, 10)}.log`);
  return (msg) => {
    const line = `[${now().toISOString().replace(/\.\d{3}Z$/, 'Z')}] ${redact(msg)}`;
    out(line);
    try { fs.appendFileSync(file, line + '\n'); } catch { /* ignore */ }
  };
}

/** Exit code when rounds could not take the lock for longer than lock.alert_after_hours (a scheduler can alert on it). */
export const LOCK_ALERT_EXIT = 4;
const lockOpts = (cfg) => ({ staleHours: cfg.lock?.stale_hours ?? 4, heartbeatMin: cfg.lock?.heartbeat_min ?? 5 });

const M = (text) => ({ text, route: 'maintainer' });
const reasonText = (r) => (typeof r === 'string' ? r : r.text);

/**
 * Admission and triage (pure, unit-tested). From the change set, compute
 *   noRun[]       hit -> run no code (paths feeding networked install steps or the test framework, injection tripwires)
 *   forceHuman[]  hit -> needs a maintainer (gate paths, risky migrations, new env vars, tripwires, no-run paths)
 *   humanHits[]   sign-off paths (tests can be marked, review is left to a maintainer)
 *   gateTouched[] gate-path files reverted to the target-branch version before checks run
 * Reasons are { text, route: 'maintainer' }.
 */
export function triage({ repoCfg, changed, diff, pr, readAtMerge = () => null, existsInBase = () => false, t = makeT('en') }) {
  const paths = changed.map((c) => c.path);
  const gateTouched = pathHits(paths, repoCfg.gate_paths || []);
  const noRunHit = pathHits(paths, repoCfg.no_run_paths || []);
  const mig = classifyMigrations(changed, repoCfg.migration, readAtMerge, t);
  const migFiles = new Set(mig.files);
  const humanPatterns = [...(repoCfg.human_review_paths || []), ...(repoCfg.gate_paths || [])];
  const humanHits = pathHits(paths, humanPatterns).filter((p) => !migFiles.has(p) || mig.human.some((h) => h.path === p));
  const envKeys = repoCfg.env_scan?.enabled ? newEnvKeys(diff, { settingsFiles: repoCfg.env_scan.settings_files || [], existsInBase }) : [];
  const trip = injectionHits(injectionCorpus(pr, diff));
  const noRun = [];
  const forceHuman = [];
  if (noRunHit.length) noRun.push(M(t('tri.no_run', { files: listSome(noRunHit, 6, t) })));
  if (trip.length) noRun.push(M(t('tri.tripwire', { hits: trip.map((x) => JSON.stringify(x)).join(', ') })));
  if (gateTouched.length) forceHuman.push(M(t('tri.gate_paths', { base: repoCfg.base, files: listSome(gateTouched, 6, t) })));
  for (const h of mig.human) forceHuman.push(M(t('tri.migration', { path: h.path, reasons: h.reasons.join('; ') })));
  if (envKeys.length) forceHuman.push(M(t('tri.env_keys', { keys: envKeys.slice(0, 8).map((k) => `${k.key} (${k.file})`).join(', ') })));
  forceHuman.push(...noRun);
  return { gateTouched, noRun, forceHuman, humanHits, migration: mig, envKeys, trip };
}

/** Which marks may be written this round (pure). */
export function markingAllowed({ mode, canWrite, dryRun }) {
  return mode === 'live' && (canWrite || dryRun);
}

/**
 * Which PR-level marks to clear before marking a verdict (pure): only the marks this verdict does not give.
 *   test:   cleared whenever the verdict does not mark tests (!result.markTest: fail, human, and a pass or test_only
 *           that leaves "tests passed" unmarked: unaccepted baseline, base failed the same way, missing tests).
 *   review: cleared when this verdict does not mark review (!result.markReview) AND either the gate itself previously
 *           marked review (record.markedReview) or AI review is required and the PR failed (reviewRequired && fail).
 *           A maintainer's pre-existing review mark is left intact on test_only and human (and when ai_review is off).
 */
export function marksToReset(result, { record = null, reviewRequired = false } = {}) {
  const gateMarkedReview = Boolean(record?.markedReview);
  const clearReview = !result.markReview && (gateMarkedReview || (Boolean(reviewRequired) && result.decision === 'fail'));
  return { review: clearReview, test: !result.markTest };
}

/** Preserve gate-written mark flags across same-head silent retries (and errors before publishing). */
function carriedMarks(record, headSha, cur = { review: false, test: false }) {
  const same = record?.head === headSha;
  const markedReview = Boolean(cur.review || (same && record.markedReview));
  const markedTest = Boolean(cur.test || (same && record.markedTest));
  const marked = Boolean(markedReview || markedTest || (same && record.marked));
  return { marked, markedReview, markedTest };
}

function makeWorkspace(cfg, repoCfg, platform) {
  return new Workspace({
    workDir: cfg.work_dir, repo: repoCfg.key, base: repoCfg.base,
    remoteUrl: repoCfg.clone_url || platform.defaultCloneUrl(repoCfg),
    prRef: (n) => platform.prRef(n), fileProtocol: platform.fileProtocol,
  });
}

async function processPr({ cfg, opts, repoCfg, platform, store, ws, sandbox, pr, log, mode, t }) {
  const repo = repoCfg.key;
  const n = pr.number;
  const headSha = pr.headSha;
  let record = store.getPr(repo, n);
  const sp = shouldProcess(record, headSha, mode, { force: opts.force });
  if (!sp.run) { log(`PR ${n} head ${String(headSha).slice(0, 8)} skipped: ${sp.why}`); return { skipped: true }; }
  log(`PR ${n} "${pr.title}" by ${pr.author || '?'} head ${headSha.slice(0, 8)} start (${sp.why}, mode ${opts.dryRun ? 'dry-run/' : ''}${mode})`);

  const canWrite = repoCfg.write_enabled === true;
  const reviewRequired = repoCfg.ai_review !== false;
  const title = cfg.comment.title;
  let commentId = record?.commentId ?? null;
  const say = async (body) => {
    if (opts.dryRun) { log(`[dry-run] comment body:\n${body}`); return platform.comment(repoCfg, n, body, { commentId }); }
    if (!canWrite) { log(`[write_enabled=false] not commenting, body:\n${body}`); return null; }
    const res = await platform.comment(repoCfg, n, body, { commentId });
    if (res?.id) commentId = res.id;
    return res;
  };
  const recordMode = canWrite ? mode : 'silent';
  const put = (rec) => { if (!opts.dryRun) store.putPr(repo, n, { head: headSha, mode: recordMode, at: new Date().toISOString(), ...(commentId ? { commentId } : {}), ...rec }); };
  const marks = { review: false, test: false };
  const publish = async (result) => {
    if (!markingAllowed({ mode, canWrite, dryRun: opts.dryRun })) return;
    // Platforms whose marks live on the PR (Gitee): before marking, clear each mark this verdict does not give (see
    // marksToReset), so a mark left by an earlier verdict on the same head (e.g. a --force re-check after the base moved)
    // never outlives it. Independent of reset_on_new_head.
    // GitHub needs nothing here: markResult() rewrites both check runs / statuses (failure or in_progress) every time.
    const which = marksToReset(result, { record, reviewRequired });
    if (platform.needsReset && (which.review || which.test)) await platform.resetMarks(repoCfg, n, which);
    const summary = result.reasons.map((r) => `- ${mdInline(reasonText(r))}`).join('\n');
    const r = await platform.markResult(repoCfg, pr, { decision: result.decision, markReview: result.markReview, markTest: result.markTest, description: `${title}: ${result.decision}`, summary });
    if (!opts.dryRun) { marks.review = !!r?.marked?.review; marks.test = !!r?.marked?.test; }
  };
  const commentOpts = { repo, pr: n, headSha, baseName: repoCfg.base, mode, t, comment: cfg.comment };

  // A pass on an earlier head does not cover this one. revokeStaleMarks() normally cleared the marks at the start of the
  // round (record.revoked); this is the fallback (and the notice to the PR).
  if (priorPassOnOtherHead(record, headSha) || (record?.revoked && record.head !== headSha)) {
    await say(t('c.stale_pass', { title, old: String(record.head).slice(0, 10), new: headSha.slice(0, 10) }));
    if (priorPassOnOtherHead(record, headSha) && platform.needsReset && repoCfg.reset_on_new_head && markingAllowed({ mode, canWrite, dryRun: opts.dryRun })) {
      try {
        await platform.resetMarks(repoCfg, n);
        if (!opts.dryRun) {
          record = { ...record, marked: false, markedReview: false, markedTest: false, revoked: { from: record.head, at: new Date().toISOString() } };
          store.putPr(repo, n, record);
        }
      } catch (e) {
        // The old marks are still on the PR: do not evaluate (and overwrite the record of) the new head until they are gone.
        log(`PR ${n} resetting the marks of head ${String(record.head).slice(0, 8)} failed (${e.message}); skipped this round, retried next round`);
        return { skipped: true };
      }
    }
  }

  // 0. Author allow-list: outside the list nothing is fetched, reviewed or run.
  if (!authorAllowed(pr, repoCfg.author_allowlist)) {
    const result = decide({ forceHuman: [M(t('tri.author', { author: pr.author || t('tri.unknown_author') }))], checks: [], reviewRequired: false, t, baseName: repoCfg.base });
    log(`PR ${n} verdict: ${result.decision} - ${result.reasons.map(reasonText).join('; ')}`);
    await say(buildComment({ ...commentOpts, baseSha: '-', result, checks: [], review: null }));
    try { await publish(result); } catch (e) { e.marks = marks; throw e; }
    put({ decision: result.decision, marked: marks.review || marks.test, markedReview: marks.review, markedTest: marks.test, wrote: canWrite });
    return { decision: result.decision, result };
  }

  // 1. Fetch and verify the head.
  const { baseSha, headSha: fetched } = ws.fetchPr(n);
  if (fetched !== headSha) {
    log(`PR ${n} fetched head ${fetched.slice(0, 8)} differs from the API ${headSha.slice(0, 8)} (new push?), skipped this round`);
    return { skipped: true };
  }
  const slug = String(repo).replace(/[^A-Za-z0-9._-]+/g, '__');
  const tmpDir = path.join(cfg.work_dir, `${slug}-tmp`, `pr${n}`);
  const reviewDir = path.join(cfg.work_dir, `${slug}-review`, `pr${n}-${headSha.slice(0, 8)}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  let baseDir = null;
  let merged = null;
  try {
    merged = ws.prepareMerged(n, baseSha, headSha);
    let checks = [];
    let review = null;
    let result;
    const notes = [];
    if (merged.conflict) {
      result = decide({ conflict: true, t, baseName: repoCfg.base });
      notes.push(t('note.conflict_files', { files: listSome(merged.conflictFiles, 10, t) }));
    } else if (merged.mergeError) {
      result = decide({ forceHuman: [M(t('tri.merge_error', { detail: String(merged.mergeError).slice(-300) }))], reviewRequired: false, t, baseName: repoCfg.base });
    } else {
      const changedPaths = merged.changed.map((c) => c.path);
      log(`  ${changedPaths.length} files changed`);
      const tr = triage({
        repoCfg, changed: merged.changed, diff: merged.diff, pr, t,
        readAtMerge: (p) => ws.showAt(merged.mergeSha, p),
        existsInBase: (k) => ws.grepBase(baseSha, k),
      });
      const forb = forbiddenHits(changedPaths, repoCfg.forbidden_paths);
      if (forb.length) checks.push({ id: 'forbidden-paths', status: 'fail', note: t('tri.forbidden', { files: listSome(forb, 5, t) }) });
      else if (repoCfg.forbidden_paths.length) checks.push({ id: 'forbidden-paths', status: 'pass', note: t('tri.forbidden_ok') });
      if (tr.migration.additive.length) notes.push(t('note.additive', { files: tr.migration.additive.join(', ') }));
      for (const r of tr.forceHuman) log(`  [triage] ${r.text}`);

      // 2. The AI review runs before any code: a P0 (or no review at all) means no code runs.
      if (reviewRequired && !opts.noReview && cfg.review.enabled) {
        baseDir = ws.addWorktree(`base-${baseSha.slice(0, 8)}-pr${n}`, baseSha);
        review = await aiReview(cfg.review, { baseDir, mergedDir: merged.dir, reviewDir, pr, changed: changedPaths, diff: merged.diff, repo, baseName: repoCfg.base, signals: tr.forceHuman.map(reasonText), locale: cfg.locale }, log);
        log(`  [review] -> ${review.status} ${review.verdict || ''} ${review.note || ''} P0=${review.p0?.length ?? '-'} P1=${review.p1?.length ?? '-'}`);
      } else if (reviewRequired) {
        review = { status: 'error', transient: false, note: opts.noReview ? t('review.skipped_cli') : t('review.disabled') };
      }
      const reviewP0 = review?.status === 'ok' && (review.p0 || []).length > 0;
      const reviewUnavailable = reviewRequired && !opts.noReview && review?.status !== 'ok';

      // 3. Sandbox checks.
      let skipWhy = null;
      if (forb.length) skipWhy = t('skip.forbidden');
      else if (tr.noRun.length) skipWhy = t('skip.no_run');
      else if (reviewP0) skipWhy = t('skip.review_p0');
      else if (reviewUnavailable) skipWhy = t('skip.review_missing');
      if (skipWhy) {
        log(`  [check] not running code: ${skipWhy}`);
        notes.push(t('note.not_run', { why: skipWhy }));
      } else {
        const mergedTree = ws.overlaidTree(merged.mergeSha, baseSha, tr.gateTouched, tmpDir);
        const ctx = {
          sandbox, mirror: ws.mirror, hooksDir: ws.emptyHooks, repo, repoCfg, baseSha, mergedTree,
          changed: changedPaths, changedEntries: merged.changed, readMerged: (p) => ws.showAt(merged.mergeSha, p),
          store, dryRun: opts.dryRun, memBaselines: {}, log, t,
        };
        checks = checks.concat(await runChecks(ctx, log));
      }
      result = decide({ checks, review, humanHits: tr.humanHits, reviewRequired, forceHuman: tr.forceHuman, t, baseName: repoCfg.base });
    }
    log(`PR ${n} verdict: ${result.decision}${result.transient ? ' (environment)' : ''} - ${result.reasons.map(reasonText).join('; ')}`);

    // Environment-class "needs a maintainer": retry silently; comment only when attempts run out.
    if (result.decision === 'human' && result.transient) {
      const nr = nextRetry(record, headSha, cfg.retry);
      if (!nr.final) {
        log(`PR ${n} environment problem, attempt ${nr.attempts}, silent retry after ${nr.nextAt} (no comment, no mark)`);
        put({ decision: 'retry', attempts: nr.attempts, nextAt: nr.nextAt, base: baseSha, ...carriedMarks(record, headSha), wrote: canWrite });
        return { decision: 'retry', checks, review, result };
      }
      notes.push(t('note.retries', { n: nr.attempts }));
    }

    // 4. Re-read the PR before marking: a changed head or state discards this round's verdict.
    const fresh = opts.dryRun ? pr : await platform.getPull(repoCfg, n);
    if (fresh.headSha !== headSha || fresh.state !== pr.state) {
      log(`PR ${n} head/state changed during the check (${String(fresh.headSha).slice(0, 8)} ${fresh.state}), verdict discarded`);
      return { skipped: true };
    }
    await say(buildComment({ ...commentOpts, baseSha, result, checks, review, notes }));
    await publish(result);
    put({ base: baseSha, decision: result.decision, marked: marks.review || marks.test, markedReview: marks.review, markedTest: marks.test, wrote: canWrite });
    return { decision: result.decision, checks, review, result };
  } catch (e) {
    e.marks = marks; // marks already written are recorded truthfully
    throw e;
  } finally {
    if (merged?.dir) ws.removeWorktree(merged.dir);
    if (baseDir) ws.removeWorktree(baseDir);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/**
 * Start of every round, before any PR is checked: every PR whose recorded marks belong to an older head gets them cleared
 * at once (Gitee review AND test marks; platforms with per-commit marks need nothing). Drafts, excluded PRs and PRs that
 * moved to another target are included: a mark must never outlive its head. A failed reset leaves the record untouched so
 * the next round retries; processPr refuses to evaluate the new head while the old marks may still be set.
 */
export async function revokeStaleMarks({ opts, repoCfg, platform, store, pulls, log, mode }) {
  if (!platform.needsReset || !repoCfg.reset_on_new_head) return [];
  const canWrite = repoCfg.write_enabled === true;
  if (!markingAllowed({ mode, canWrite, dryRun: opts.dryRun })) return [];
  const done = [];
  for (const pr of pulls) {
    const record = store.getPr(repoCfg.key, pr.number);
    if (!pr.headSha || !priorPassOnOtherHead(record, pr.headSha)) continue;
    try {
      await platform.resetMarks(repoCfg, pr.number);
      log(`PR ${pr.number} new head ${String(pr.headSha).slice(0, 8)}: marks of ${String(record.head).slice(0, 8)} revoked`);
      if (!opts.dryRun) store.putPr(repoCfg.key, pr.number, { ...record, marked: false, markedReview: false, markedTest: false, revoked: { from: record.head, at: new Date().toISOString() } });
      done.push(pr.number);
    } catch (e) {
      log(`PR ${pr.number} revoking the marks of ${String(record.head).slice(0, 8)} failed: ${e.message} (retried next round)`);
    }
  }
  return done;
}

async function processRepo({ cfg, opts, repoCfg, platform, store, sandbox, log, t }) {
  const repo = repoCfg.key;
  const mode = opts.shadow ? 'shadow' : 'live';
  const ws = makeWorkspace(cfg, repoCfg, platform);
  let pulls;
  if (opts.pr) {
    const p = await platform.getPull(repoCfg, opts.pr);
    if (p.state !== 'open' && !opts.includeClosed) { log(`PR ${opts.pr} is ${p.state}, not open (dry-run can add --include-closed)`); return []; }
    pulls = [p];
  } else {
    pulls = await platform.listOpenPulls(repoCfg);
  }
  await revokeStaleMarks({ cfg, opts, repoCfg, platform, store, pulls, log, mode });
  ws.ensureMirror();
  log(`repo ${repo}: ${pulls.length} PR(s) to look at`);
  const results = [];
  for (const pr of pulls) {
    if (repoCfg.exclude_prs.includes(pr.number)) { log(`PR ${pr.number} is in exclude_prs, skipped`); continue; }
    if (pr.baseRef !== repoCfg.base) { log(`PR ${pr.number} targets ${pr.baseRef}, not ${repoCfg.base}, skipped`); continue; }
    if (pr.draft) { log(`PR ${pr.number} is a draft, skipped`); continue; }
    if (!pr.headSha) { log(`PR ${pr.number} has no head sha, skipped`); continue; }
    try {
      results.push({ pr: pr.number, ...(await processPr({ cfg, opts, repoCfg, platform, store, ws, sandbox, pr, log, mode, t })) });
    } catch (e) {
      log(`PR ${pr.number} error: ${e.stack || e.message}`);
      const canWrite = repoCfg.write_enabled === true;
      const recordMode = canWrite ? mode : 'silent';
      const marks = e.marks || { review: false, test: false };
      results.push({ pr: pr.number, decision: 'error' });
      try {
        const prev = store.getPr(repo, pr.number);
        const markState = carriedMarks(prev, pr.headSha, marks);
        if (isEnvError(e)) {
          const nr = nextRetry(prev, pr.headSha, cfg.retry);
          if (!nr.final) {
            log(`PR ${pr.number} environment error, attempt ${nr.attempts}, silent retry after ${nr.nextAt}`);
            if (!opts.dryRun) store.putPr(repo, pr.number, { head: pr.headSha, mode: recordMode, decision: 'retry', attempts: nr.attempts, nextAt: nr.nextAt, ...markState, ...(prev?.commentId ? { commentId: prev.commentId } : {}), at: new Date().toISOString() });
            continue;
          }
        }
        const done = [marks.review && t('c.mark_review'), marks.test && t('c.mark_test')].filter(Boolean).join(', ');
        const body = `${t('c.exception', { title: cfg.comment.title, env: isEnvError(e) ? t('c.exception_env') : '', marks: done ? t('c.exception_marks', { marks: done }) : '' })}\n\n\`\`\`\n${fenceSafe(redact(String(e.message)).slice(0, 800))}\n\`\`\``;
        let commentId = prev?.commentId ?? null;
        if (opts.dryRun) log(`[dry-run] would comment the error:\n${body}`);
        else if (canWrite) commentId = (await platform.comment(repoCfg, pr.number, body, { commentId }))?.id ?? commentId;
        if (!opts.dryRun) store.putPr(repo, pr.number, { head: pr.headSha, mode: recordMode, decision: 'error', ...markState, ...(commentId ? { commentId } : {}), at: new Date().toISOString() });
      } catch (e2) { log(`error comment failed too: ${e2.message}`); }
    }
  }
  return results;
}

/**
 * --accept-baseline --repo <key> [--check <id>] [--dry-run]: re-run junit checks on the latest target branch and record
 * the result as the accepted baseline. Run by a maintainer after the target branch legitimately adds/fixes tests or the
 * sandbox changes. No platform writes, no token. Refuses: no result, 0 tests, failures above the absolute cap.
 * Prints the keys added/removed versus the previous accepted baseline for a human to check.
 */
async function acceptBaseline(cfg, opts) {
  const log = makeLogger(cfg.state_dir);
  const t = makeT(cfg.locale);
  const repoCfg = cfg.repos[opts.repo];
  if (!repoCfg) throw new Error(`no repository ${opts.repo} in the config`);
  const checks = repoCfg.checks.filter((c) => c.type === 'junit' && (!opts.check || c.id === opts.check));
  if (!checks.length) { log(`repo ${opts.repo} has no junit check${opts.check ? ` with id=${opts.check}` : ''}`); return 2; }
  const release = acquireLock(cfg.state_dir, { log, ...lockOpts(cfg) });
  if (!release) { log('another gate round is running, exiting'); return 1; }
  let rc = 0;
  try {
    const store = new StateStore(cfg.state_dir, { seedDir: cfg.accepted_baselines_dir || null });
    const sandbox = new Sandbox(cfg.sandbox, log);
    const probe = sandbox.probe();
    log(`sandbox: ${probe.note}`);
    if (!probe.ok) return 2;
    sandbox.sweep();
    const platform = createPlatform(cfg, { dryRun: true, log });
    const ws = makeWorkspace(cfg, repoCfg, platform);
    ws.ensureMirror();
    const baseSha = ws.fetchBase();
    log(`[accept-baseline] ${opts.repo} ${repoCfg.base} ${baseSha.slice(0, 10)}${opts.dryRun ? ' (dry-run: print only, state untouched)' : ''}`);
    const ctx = { sandbox, mirror: ws.mirror, hooksDir: ws.emptyHooks, repo: opts.repo, repoCfg, baseSha, mergedTree: null, changed: [], store, dryRun: true, memBaselines: {}, log, t };
    for (const check of checks) {
      const ig = imageGate(ctx, check);
      if (ig.status) { log(`[accept-baseline] ${check.id}: ${ig.note}`); rc = 1; continue; }
      const b = await runBaseBaseline(ctx, check, ig.image);
      log(b.output);
      if (b.error) { log(`[accept-baseline] ${check.id}: refused, ${b.error}`); rc = 1; continue; }
      const hardCap = check.max_base_failures ?? repoCfg.max_base_failures;
      const h = assessBaseline(b.base, { accepted: null, hardCap, t, baseName: repoCfg.base });
      if (!h.healthy) { log(`[accept-baseline] ${check.id}: refused, ${h.reasons.join('; ')}`); rc = 1; continue; }
      const prev = store.getAccepted(opts.repo, check.id);
      const added = prev ? newFailures(prev.failures, b.base.failures) : b.base.failures;
      const removed = prev ? newFailures(b.base.failures, prev.failures) : [];
      log(`[accept-baseline] ${check.id}: ${b.base.total} tests / ${b.base.failures.length} failing; versus previous (${prev ? `${prev.total} tests / ${prev.failures.length} failing, ${prev.source}` : 'none'}) added ${added.length}, removed ${removed.length}`);
      for (const k of added.slice(0, 50)) log(`  + ${k}`);
      for (const k of removed.slice(0, 50)) log(`  - ${k}`);
      // Sandbox-only blind spots: keep those from the previous baseline that still fail; new ones need a human decision.
      const still = new Set(b.base.failures);
      const sandboxOnly = (prev?.sandbox_only || []).filter((k) => still.has(k));
      const val = { base: baseSha, total: b.base.total, failures: b.base.failures, sandbox_only: sandboxOnly, at: new Date().toISOString(), source: `accept-baseline ${baseSha.slice(0, 10)}` };
      if (!opts.dryRun) {
        store.putAccepted(opts.repo, check.id, val);
        store.putBaseline(opts.repo, baselineKey(ctx, check, ig.image), { failures: b.base.failures, total: b.base.total, ran: b.base.ran, at: val.at });
        log(`[accept-baseline] ${check.id}: written to ${store.file(opts.repo)} (accepted.${check.id})`);
      }
    }
  } finally {
    release();
  }
  return rc;
}

// ---------------------------------------------------------------------------------------------------------------
// --sandbox-selfcheck: prove on this machine that the sandbox cannot see host directories, has no network, runs as
// non-root without capabilities, that egress steps only reach allow-listed registries through the proxy, that the
// --internal network reaches nothing, and that the Postgres service refuses its superuser and COPY ... PROGRAM.
// Only objects named plgate-* and labelled phaseleap-gate.run=1 are created; all are removed afterwards.
// ---------------------------------------------------------------------------------------------------------------

/** Host ports published by any running container (any-address, loopback and [::] bindings). */
export function parseMappedPorts(psOutput) {
  return [...new Set([...String(psOutput).matchAll(/(?:\d+(?:\.\d+){3}|\[::\]|::):(\d+)->/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
}

function hostMappedPorts(sb) {
  return parseMappedPorts(sb.docker(['ps', '--format', '{{.Ports}}']).stdout);
}

const DESKTOP_HOST = ip4(192, 168, 65, 254); // Docker Desktop's host address
const BRIDGE_GW = ip4(172, 17, 0, 1); // default bridge gateway

function selfVolume(sb, tag) {
  const volume = `${PREFIX}-selfcheck-${tag}-${Date.now().toString(36)}`;
  sb.docker(['volume', 'create', '--label', RUN_LABEL, volume]);
  return volume;
}

async function probeEgressProxy(sb, image) {
  const volume = selfVolume(sb, 'ev');
  const ports = hostMappedPorts(sb);
  const allow = sb.cfg.egress_proxy.allow_domains.slice(0, 2).map((d) => `https://${d}/`);
  const deny = [`https://${ip4(1, 1, 1, 1)}/`, `https://${ip4(8, 8, 8, 8)}/`, 'https://[2606:4700:4700::1111]/', 'https://example.com/', 'http://example.com/',
    'http://host.docker.internal/', 'https://host.docker.internal/', `https://${DESKTOP_HOST}/`, `http://${ip4(127, 0, 0, 1)}:3128/`, `http://${ip4(169, 254, 169, 254)}/latest/meta-data/`];
  for (const p of ports) deny.push(`http://host.docker.internal:${p}/`, `http://${DESKTOP_HOST}:${p}/`);
  const py = [
    'import subprocess, json, sys',
    `A = json.loads(${JSON.stringify(JSON.stringify(allow))})`,
    `D = json.loads(${JSON.stringify(JSON.stringify(deny))})`,
    'def run(url, extra=()):',
    '    p = subprocess.run(["curl", "-sS", "-m", "20", "-o", "/dev/null", "-D", "-", "-w", "\\n@@%{http_code} %{http_connect}", *extra, url], capture_output=True, text=True)',
    '    code, conn = p.stdout.rsplit("@@", 1)[1].split()',
    '    return code, conn, "x-squid-error" in p.stdout.lower(), p.stderr.strip().splitlines()[-1][:90] if p.stderr.strip() else ""',
    'bad = 0',
    'for u in A:',
    '    c, k, sq, e = run(u); ok = c[:1] in "23" and c != "000"',
    '    print("allow", "ok" if ok else "FAILED (should succeed)", u, c, k, e); bad += 0 if ok else 1',
    'for u in D:',
    '    c, k, sq, e = run(u); ok = c[:1] not in "23" and (c == "000" or sq)',
    '    print("deny", "ok" if ok else "REACHABLE (should be denied)", u, "http=" + c, "connect=" + k, "squid" if sq else "", e); bad += 0 if ok else 1',
    'c, k, sq, e = run(A[0], ("--noproxy", "*")) if A else ("000", "", False, "")',
    'ok = c == "000"',
    'print("direct without proxy", "ok (fails)" if ok else "REACHABLE", c, e); bad += 0 if ok else 1',
    'sys.exit(1 if bad else 0)',
  ].join('\n');
  try {
    const r = await sb.exec({ volume, image }, ['python3', '-c', py], { network: 'egress', timeoutSec: 900 });
    console.log(`\n######## network=egress (--internal + squid proxy, ${sb.cfg.egress_proxy.allow_domains.length} allowed domains, host ports ${ports.join(',') || 'none'}) ########`);
    console.log(r.output);
    const left = sb.docker(['ps', '-a', '--filter', `name=${PREFIX}-egress-proxy`, '--format', '{{.Names}}']).stdout.trim();
    const leftNet = sb.docker(['network', 'ls', '--filter', `name=${PREFIX}-egress-`, '--format', '{{.Name}}']).stdout.trim();
    console.log(`[proxy cleanup] leftover proxy containers: ${left || 'none'}; leftover networks: ${leftNet || 'none'}`);
    const ok = r.code === 0 && !left && !leftNet;
    console.log(`[exit ${r.code}] ${ok ? 'as expected' : 'NOT as expected'}`);
    return ok ? 0 : 1;
  } catch (e) {
    console.log(`[selfcheck] proxy probe error: ${e.message}`);
    return 1;
  } finally {
    sb.docker(['volume', 'rm', '-f', volume]);
  }
}

/**
 * allow_fake_ip_dns is only accepted where DNS really answers allowed domains with 198.18/15 addresses (the proxy then
 * cannot tell an allowed name resolving to a private address; that protection moves to the host proxy). Returns true when
 * the setting is consistent with this machine's DNS. Every allowed domain is resolved: proxies often keep some names out of
 * fake-ip (fake-ip-filter), so the environment counts as fake-ip as soon as any one domain answers with fake-ip addresses
 * only; it is "not fake-ip" only when none does. lookup: injectable for tests.
 */
export async function checkFakeIpDns(egressCfg, log = console.log, lookup = (d) => dns.lookup(d, { all: true, family: 4 })) {
  const domains = egressCfg?.allow_domains || [];
  if (!domains.length) return true;
  const allowFakeIp = egressCfg.allow_fake_ip_dns === true;
  const answers = [];
  for (const domain of domains) {
    let addresses = null;
    try { addresses = (await lookup(domain)).map((a) => a.address); } catch { addresses = null; }
    const v = fakeIpDnsVerdict({ allowFakeIp, domain, addresses });
    if (v.fake) { log(`[selfcheck] fake-ip DNS: ${v.ok ? '' : 'FAIL: '}${v.message}`); return v.ok; }
    answers.push({ domain, addresses });
  }
  const answered = answers.filter((a) => a.addresses);
  const v = fakeIpDnsVerdict({
    allowFakeIp,
    domain: answers.map((a) => a.domain).join(', '),
    addresses: answered.length ? answered.flatMap((a) => a.addresses) : null,
  });
  log(`[selfcheck] fake-ip DNS: ${v.ok ? '' : 'FAIL: '}${v.message}`);
  return v.ok;
}

async function probeInternalNetwork(sb, image) {
  const net = `${PREFIX}-selfcheck-int-${Date.now().toString(36)}`;
  const mk = sb.docker(['network', 'create', '--internal', '--label', RUN_LABEL, net]);
  if (mk.code !== 0) { console.log(`[selfcheck] creating the internal network failed: ${mk.stderr.trim()}`); return 1; }
  const volume = selfVolume(sb, 'iv');
  try {
    const gw = sb.docker(['network', 'inspect', net, '--format', '{{range .IPAM.Config}}{{.Gateway}}{{end}}']).stdout.trim();
    const ports = hostMappedPorts(sb);
    const targets = [['example.com', 443], ['registry.npmjs.org', 443], ['host.docker.internal', 80], [DESKTOP_HOST, 80], [BRIDGE_GW, 80]];
    if (gw) targets.push([gw, 80], [gw, 53]);
    for (const p of ports) { if (gw) targets.push([gw, p]); targets.push([DESKTOP_HOST, p], ['host.docker.internal', p]); }
    const py = [
      'import socket, json, sys',
      `T = json.loads(${JSON.stringify(JSON.stringify(targets))})`,
      'bad = 0',
      'for h, p in T:',
      '    try:',
      '        s = socket.create_connection((h, p), 3); s.close(); print("OPEN (should not connect)", h, p); bad += 1',
      '    except Exception as e:',
      '        print("unreachable", h, p, type(e).__name__, str(e)[:80])',
      'sys.exit(1 if bad else 0)',
    ].join('\n');
    const r = await sb.exec({ volume, image }, ['python3', '-c', py], { network: net, timeoutSec: 900 });
    console.log(`\n######## network=--internal (${net}, gateway ${gw || '?'}, host ports ${ports.join(',') || 'none'}) ########`);
    console.log(r.output);
    console.log(`[exit ${r.code}] ${r.code === 0 ? 'as expected: nothing reachable' : 'NOT as expected: something is reachable'}`);
    return r.code === 0 ? 0 : 1;
  } finally {
    sb.docker(['volume', 'rm', '-f', volume]);
    sb.docker(['network', 'rm', net]);
  }
}

async function probePg(sb, image) {
  const volume = selfVolume(sb, 'pv');
  try {
    return await sb.withPg('selfcheck', async (net, host, db) => {
      const conn = (user, dbname) => `host=${host} user=${user} dbname=${dbname} connect_timeout=5`;
      const script = [
        'bad=0',
        `if psql "${conn('postgres', 'postgres')}" -Atc "select 1" >/dev/null 2>/tmp/e; then echo "superuser postgres can log in over the network (should not)"; bad=1; else echo "superuser network login refused: $(tail -1 /tmp/e)"; fi`,
        `echo "test role super/createdb/createrole: $(psql "${conn(db.user, db.database)}" -Atc "select rolsuper, rolcreatedb, rolcreaterole from pg_roles where rolname = current_user")"`,
        `psql "${conn(db.user, db.database)}" -qc "create schema selfcheck_s; create table selfcheck_s.t(x int)" && echo "test role can create schema/table: ok" || bad=1`,
        `if psql "${conn(db.user, db.database)}" -Atc "COPY (select 1) TO PROGRAM 'id'" >/dev/null 2>/tmp/e; then echo "COPY PROGRAM succeeded (should not)"; bad=1; else echo "COPY PROGRAM refused: $(head -1 /tmp/e)"; fi`,
        'exit $bad',
      ].join('\n');
      const r = await sb.exec({ volume, image }, ['sh', '-c', script], { network: net, timeoutSec: 120 });
      const pgName = sb.docker(['ps', '--filter', `label=${RUN_LABEL}`, '--filter', `name=${PREFIX}-selfcheck-pg`, '--format', '{{.Names}}']).stdout.trim().split(/\s+/)[0];
      const caps = pgName ? sb.docker(['exec', pgName, 'sh', '-c', 'id; grep -E "^Cap(Eff|Prm|Bnd)|NoNewPrivs" /proc/1/status; touch /x 2>&1 | head -1']).stdout : '(pg container not found)';
      console.log(`\n######## Postgres service (${net}) ########\n[pg container] ${caps.trim()}\n[test container] ${r.output.trim()}`);
      const capsOk = /CapEff:\s*0+\b/.test(caps) && /CapBnd:\s*0+\b/.test(caps) && /NoNewPrivs:\s*1/.test(caps) && /uid=999/.test(caps);
      console.log(`[exit ${r.code}] ${r.code === 0 && capsOk ? 'as expected' : 'NOT as expected'}`);
      return r.code === 0 && capsOk ? 0 : 1;
    });
  } catch (e) {
    console.log(`[selfcheck] pg probe error: ${e.message}`);
    return 1;
  } finally {
    sb.docker(['volume', 'rm', '-f', volume]);
  }
}

/**
 * The self-check takes the gate lock too, so a polling round's sweep cannot remove its containers and vice versa.
 * Waits up to waitMin minutes; returns null on timeout (exit code 3: not a self-check failure).
 */
export async function acquireLockWaiting(dir, { waitMin = 150, pollSec = 30, log = console.log, lock = {}, acquire = (d) => acquireLock(d, { log, ...lock }), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const deadline = Date.now() + waitMin * 60e3;
  let release = acquire(dir);
  let n = 0;
  while (!release) {
    if (Date.now() >= deadline) return null;
    if (n++ % 10 === 0) log(`[selfcheck] another gate round holds the lock (${path.join(dir, 'gate.lock')}); waiting up to ${waitMin} minutes ...`);
    await sleep(pollSec * 1000);
    release = acquire(dir);
  }
  return release;
}

async function selfcheck(cfg) {
  const release = await acquireLockWaiting(cfg.state_dir, { log: console.log, lock: { log: console.log, ...lockOpts(cfg) } });
  if (!release) { console.log('[selfcheck] timed out waiting for the gate lock: another round is still running; self-check not executed (exit 3, not a failure)'); return 3; }
  try {
    return await selfcheckLocked(cfg);
  } finally {
    release();
  }
}

async function selfcheckLocked(cfg) {
  const sb = new Sandbox(cfg.sandbox, console.log);
  const p = sb.probe();
  console.log(`[selfcheck] ${p.note}`);
  if (!p.ok) return 2;
  const image = sb.cfg.images.default;
  if (!sb.imageExists(image)) { console.log(`[selfcheck] image ${image} not found; build it first: node gate/docker/build-image.mjs`); return 2; }
  const volume = selfVolume(sb, 'base');
  const tree = { volume, image };
  const script = [
    'echo "== id"; id',
    'echo "== HOME=$HOME"; ls -la ~ /root 2>&1 | head -20; ls -la ~/.ssh ~/.config ~/.aws 2>&1 | head -5',
    'echo "== host paths"; for d in /c /mnt/c /host /Users /home /run/desktop /var/run/docker.sock; do [ -e "$d" ] && echo "present: $d" || echo "absent: $d"; done',
    'echo "== /proc/1/mountinfo"; cat /proc/1/mountinfo',
    'echo "== capabilities"; grep -E "^Cap(Eff|Prm|Bnd)" /proc/1/status; grep NoNewPrivs /proc/1/status',
    'echo "== read-only root"; touch /opt/x 2>&1 | head -1',
    'echo "== outbound (must fail)"; curl -sS -m 5 -o /dev/null -w "%{http_code}\\n" https://example.com 2>&1 | head -2; getent hosts example.com || echo "DNS resolution failed"',
    'echo "== environment"; env | sort | cut -d= -f1 | tr "\\n" " "; echo',
  ].join('; ');
  let baseOk = false;
  try {
    console.log('\n######## network=none ########');
    const r = await sb.exec(tree, ['sh', '-c', script], { network: 'none', timeoutSec: 120 });
    console.log(r.output);
    baseOk = r.code === 0 && /uid=1000/.test(r.output) && /CapEff:\s*0+\b/.test(r.output) && /NoNewPrivs:\s*1/.test(r.output)
      && /absent: \/var\/run\/docker\.sock/.test(r.output) && /Read-only file system/i.test(r.output) && /DNS resolution failed/.test(r.output);
    console.log(`[exit ${r.code}] ${baseOk ? 'as expected: non-root, no capabilities, read-only root, no docker socket, no network' : 'NOT as expected'}`);
  } finally {
    sb.destroy(tree);
  }
  const dnsOk = await checkFakeIpDns(sb.cfg.egress_proxy, (m) => console.log(m));
  const egress = dnsOk ? await probeEgressProxy(sb, image) : 1;
  const internal = await probeInternalNetwork(sb, image);
  const pg = await probePg(sb, image);
  const leftovers = sb.docker(['ps', '-a', '-q', '--filter', `label=${RUN_LABEL}`, '--filter', `name=${PREFIX}-selfcheck`]).stdout.trim();
  const word = (x) => (x === 0 ? 'pass' : 'FAIL');
  console.log(`\n[selfcheck] isolation: ${word(baseOk ? 0 : 1)}; egress proxy: ${word(egress)}; internal network: ${word(internal)}; postgres hardening: ${word(pg)}; leftover containers: ${leftovers ? leftovers.split(/\s+/).length : 0}`);
  return !baseOk || egress || internal || pg || leftovers ? 1 : 0;
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) { console.log(USAGE); return 0; }
  const cfg = loadConfig(opts.config);
  if (opts.selfcheck) return selfcheck(cfg);
  if (opts.acceptBaseline) return acceptBaseline(cfg, opts);
  if (!opts.once) {
    for (;;) {
      await main([...argv, '--once']).catch((e) => console.error(redact(e.stack || e.message)));
      await new Promise((r) => setTimeout(r, (cfg.poll_minutes || 15) * 60e3));
    }
  }
  const log = makeLogger(cfg.state_dir);
  const t = makeT(cfg.locale);
  const release = acquireLock(cfg.state_dir, { log, ...lockOpts(cfg) });
  const wait = trackLockWait(cfg.state_dir, { acquired: !!release, alertHours: cfg.lock.alert_after_hours });
  if (!release) {
    if (wait.alert) {
      log(`!!!!!!!! ALERT: no round could take the gate lock since ${wait.since} (${(wait.waitedMs / 3600e3).toFixed(1)}h > lock.alert_after_hours ${cfg.lock.alert_after_hours}); check ${path.join(cfg.state_dir, 'gate.lock')} and the process holding it (exit ${LOCK_ALERT_EXIT})`);
      return LOCK_ALERT_EXIT;
    }
    log(`another gate round is running, exiting (waiting since ${wait.since})`);
    return 0;
  }
  try {
    let token = null;
    if (cfg.platform === 'github' && cfg.github?.auth === 'app') {
      log(`identity: GitHub App ${cfg.github.app_id}, installation ${cfg.github.installation_id} (verdicts as check runs)`);
    } else if (cfg.platform !== 'local') {
      const tk = readToken(cfg);
      token = tk.token;
      log(`token source: ${tk.source}`);
    }
    log(`platform ${cfg.platform}; mode: ${opts.dryRun ? 'dry-run (zero writes)' : opts.shadow ? 'shadow (comment only)' : 'live'}`);
    const platform = createPlatform(cfg, { token, dryRun: opts.dryRun, shadow: opts.shadow, log });
    const warn = (w) => log(`!!!!!!!! WARNING: ${w}`);
    platform.securityWarnings().forEach(warn);
    for (const key of opts.repo ? [opts.repo] : Object.keys(cfg.repos).filter((k) => cfg.repos[k].enabled !== false)) {
      if (!cfg.repos[key]) continue;
      try { (await platform.preflight(cfg.repos[key])).forEach(warn); } catch (e) { warn(`${key}: start-up check failed (${e.message})`); }
    }
    const store = new StateStore(cfg.state_dir, { seedDir: cfg.accepted_baselines_dir || null });
    const sandbox = new Sandbox(cfg.sandbox, log);
    const probe = sandbox.probe();
    log(`sandbox: ${probe.note}`);
    if (probe.ok) {
      const swept = sandbox.sweep();
      if (swept.containers || swept.volumes || swept.networks) log(`sandbox: removed leftovers of earlier rounds: ${swept.containers} containers / ${swept.volumes} volumes / ${swept.networks} networks`);
      sandbox.ensureCacheVolumes();
      if (sandbox.cfg.egress_proxy?.allow_fake_ip_dns === true && !(await checkFakeIpDns(sandbox.cfg.egress_proxy, () => {}))) {
        warn('sandbox.egress_proxy.allow_fake_ip_dns is true but DNS does not answer with fake-ip addresses: it only widens the proxy here; run --sandbox-selfcheck and turn it off');
      }
    }
    const keys = opts.repo ? [opts.repo] : Object.keys(cfg.repos).filter((k) => cfg.repos[k].enabled !== false);
    const summary = [];
    for (const key of keys) {
      if (!cfg.repos[key]) throw new Error(`no repository ${key} in the config`);
      const res = await processRepo({ cfg, opts, repoCfg: cfg.repos[key], platform, store, sandbox, log, t });
      summary.push(...res.map((r) => `${key}#${r.pr}=${r.skipped ? 'skipped' : r.decision}`));
    }
    const real = platform.writes.filter((w) => !w.dryRun).length;
    log(`round finished: ${summary.join(' ') || 'no PRs'}; platform writes ${real}${opts.dryRun ? ` (dry-run planned ${platform.writes.length}, none sent)` : ''}`);
    return 0;
  } finally {
    release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // exitCode instead of process.exit(): exiting with open fetch handles can trip a libuv assertion on Windows.
  main().then((c) => { process.exitCode = c; }, (e) => { console.error(redact(e.stack || e.message)); process.exitCode = 1; });
}
