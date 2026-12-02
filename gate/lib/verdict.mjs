import { matchAny } from './config.mjs';
import { redact } from './redact.mjs';
import { makeT } from './i18n.mjs';

// Check status:
//   pass      passed
//   na        not affected by this change (neither failure nor uncertainty)
//   fail      definite failure (back to the author)
//   skip_env  environment not available, did not run -> needs a maintainer
//   error     execution error / timeout / baseline problem -> needs a maintainer
export const CHECK_STATUS = ['pass', 'na', 'fail', 'skip_env', 'error'];
export const ROUTES = ['maintainer', 'author', 'env'];
const T_EN = makeT('en');

/** New failures = PR failure set - baseline failure set. */
export function newFailures(baseFailures, prFailures) {
  const base = new Set(baseFailures);
  return [...new Set(prFailures)].filter((f) => !base.has(f)).sort();
}

/** Default relative-health thresholds (repo baseline_limits overrides). */
export const BASELINE_LIMITS = { max_new_failures: 15, max_total_drift: 0.05 };

/**
 * Is this target-branch baseline healthy? Unhealthy baselines are never cached and are retried as environment problems.
 *   base: { failures: key[], total }; accepted: accepted baseline or null; hardCap: absolute failure cap.
 * Healthy = failures <= hardCap and total > 0, and (with an accepted baseline) at most max_new_failures keys not in the
 * accepted set and total within max_total_drift of the accepted total. A broken environment shows up as a sudden change
 * of the failure set (many new keys, or far fewer tests) while the count may still be under the cap, hence set comparison.
 */
export function assessBaseline(base, { accepted = null, hardCap, limits = {}, t = T_EN, baseName = 'base' } = {}) {
  const lim = { ...BASELINE_LIMITS, ...limits };
  const reasons = [];
  if (!base || !Array.isArray(base.failures) || !(base.total >= 0)) return { healthy: false, reasons: [t('base.incomplete')], added: [], removed: [], relative: false };
  if (base.total === 0) reasons.push(t('base.zero', { base: baseName }));
  if (typeof hardCap === 'number' && base.failures.length > hardCap) reasons.push(t('base.cap', { n: base.failures.length, cap: hardCap }));
  let added = [];
  let removed = [];
  const relative = !!(accepted && Array.isArray(accepted.failures) && accepted.total > 0);
  if (relative) {
    added = newFailures(accepted.failures, base.failures);
    removed = newFailures(base.failures, accepted.failures);
    if (added.length > lim.max_new_failures) reasons.push(t('base.added', { n: added.length, max: lim.max_new_failures }));
    const drift = Math.abs(base.total - accepted.total) / accepted.total;
    if (drift > lim.max_total_drift) reasons.push(t('base.drift', { total: base.total, acc: accepted.total, pct: (drift * 100).toFixed(1), max: (lim.max_total_drift * 100).toFixed(0) }));
  }
  return { healthy: reasons.length === 0, reasons, added, removed, relative };
}

/** Changed paths matching forbidden globs. */
export function forbiddenHits(changedFiles, forbidden) {
  return changedFiles.filter((f) => matchAny(forbidden, f));
}

const R = (text, route) => ({ text, route });
const suffix = (note) => (note ? ` (${note})` : '');

/**
 * Final decision. Returns { decision, markReview, markTest, reasons: [{text, route}], transient }
 *   decision: 'pass' | 'test_only' | 'fail' | 'human'
 * Only pass marks both review and tests; test_only (sign-off paths) marks tests and leaves review to a human.
 * Any uncertainty (skip_env / error / review error / parse failure) becomes human, never a pass.
 * forceHuman: [{text, route}] from triage (author not allowed, gate paths, risky migrations, new env vars, tripwires, merge errors).
 * transient=true: every human reason is environment-class; the gate retries silently and comments only when retries run out.
 */
export function decide({ conflict = false, checks = [], review = null, humanHits = [], reviewRequired = true, forceHuman = [], t = T_EN, baseName = 'base' }) {
  const reasons = [];
  const NO = { markReview: false, markTest: false };
  if (conflict) return { decision: 'fail', ...NO, transient: false, reasons: [R(t('decide.conflict', { base: baseName }), 'author')] };
  const failed = checks.filter((c) => c.status === 'fail');
  const uncertain = checks.filter((c) => c.status === 'skip_env' || c.status === 'error');
  const unknown = checks.filter((c) => !CHECK_STATUS.includes(c.status));
  for (const c of failed) reasons.push(R(t('decide.check_failed', { id: c.id, note: suffix(c.note) }), 'author'));
  const reviewOk = review && review.status === 'ok';
  const reviewBad = reviewOk && (review.verdict !== 'PASS' || (review.p0 || []).length || (review.p1 || []).length);
  if (reviewRequired && reviewBad) reasons.push(R(t('decide.review_failed', { verdict: review.verdict, p0: (review.p0 || []).length, p1: (review.p1 || []).length }), 'author'));
  // Definite failures first: the author has to change code before anything else matters.
  if (failed.length || (reviewRequired && reviewBad)) return { decision: 'fail', ...NO, transient: false, reasons };

  for (const r of forceHuman) reasons.push(typeof r === 'string' ? R(r, 'maintainer') : r);
  for (const c of [...uncertain, ...unknown]) reasons.push(R(t('decide.check_uncertain', { id: c.id, status: c.status, note: suffix(c.note) }), 'env'));
  const reviewMissing = reviewRequired && !reviewOk;
  if (reviewMissing) reasons.push(R(t('decide.review_missing', { note: suffix(review?.note) }), 'env'));
  const noneRan = !checks.some((c) => c.status === 'pass');
  if (noneRan && !forceHuman.length && !uncertain.length && !unknown.length) reasons.push(R(t('decide.none_ran'), 'maintainer'));
  if (forceHuman.length || uncertain.length || unknown.length || reviewMissing || noneRan) {
    const transient = !forceHuman.length && !unknown.length && !(noneRan && !uncertain.length && !reviewMissing)
      && uncertain.every((c) => c.transient === true)
      && (!reviewMissing || review?.transient === true);
    return { decision: 'human', ...NO, transient, reasons };
  }
  // Every pass that rests on "the target branch fails too" leaves "tests passed" unmarked:
  //   junit checks without an accepted baseline (health judged by the absolute cap only, environment drift may hide in the
  //   existing failures) -> until a maintainer runs --accept-baseline;
  //   cmd checks whose merge failed and passed only because the base failed the same way (unaccepted: 'base_failed').
  const passIds = (pred) => checks.filter((c) => c.status === 'pass' && pred(c.unaccepted)).map((c) => c.id);
  const noAccepted = passIds((u) => u && u !== 'base_failed');
  const baseFailed = passIds((u) => u === 'base_failed');
  const testNotes = [];
  if (noAccepted.length) testNotes.push(R(t('decide.unaccepted', { ids: noAccepted.join(', ') }), 'maintainer'));
  if (baseFailed.length) testNotes.push(R(t('decide.base_failed', { ids: baseFailed.join(', '), base: baseName }), 'maintainer'));
  //   junit checks where tests that ran on the base did not run on the merge (deleted, renamed, newly skipped): `missing`.
  for (const c of checks.filter((x) => x.status === 'pass' && Array.isArray(x.missing) && x.missing.length)) {
    testNotes.push(R(t('decide.missing_tests', { id: c.id, n: c.missing.length, base: baseName, items: listSome(c.missing, 10, t) }), 'maintainer'));
  }
  const markTest = testNotes.length === 0;
  if (humanHits.length) {
    reasons.push(R(t('decide.human_paths', { files: listSome(humanHits, 8, t) }), 'maintainer'));
    reasons.push(...testNotes);
    return { decision: 'test_only', markReview: false, markTest, transient: false, reasons };
  }
  const out = [R(t('decide.pass', { review: reviewRequired ? t('decide.pass_review') : '' }), null), ...testNotes];
  return { decision: 'pass', markReview: reviewRequired, markTest, transient: false, reasons: out };
}

export function listSome(items, n, t = T_EN) {
  return `${items.slice(0, n).join(', ')}${items.length > n ? t('etc') : ''}`;
}

const ZW = '​';

/**
 * Text placed inside a fenced code block: cannot break out of the fence (``` and ~~~), and @mentions and URL
 * autolinks are broken (some renderers linkify inside code blocks).
 */
export function fenceSafe(text) {
  return String(text ?? '').replace(/\r/g, '')
    .replace(/`{3,}/g, "'''").replace(/~{3,}/g, '~~')
    .replace(/@/g, `@${ZW}`).replace(/:\/\//g, `:/${ZW}/`);
}

/**
 * Short PR-influenced text in Markdown body/tables (test names, paths, notes): no @mentions, links, images, HTML,
 * issue/PR cross-references (#123, !123, #I...) or line breaks.
 */
export function mdInline(text) {
  return String(text ?? '').replace(/\r?\n/g, ' ')
    .replace(/@/g, `@${ZW}`).replace(/:\/\//g, `:/${ZW}/`)
    .replace(/[[\]<>`]/g, (c) => ({ '[': '\\[', ']': '\\]', '<': '&lt;', '>': '&gt;', '`': "'" }[c]))
    .replace(/!(?=\\\[)/g, '\\!')
    .replace(/([#!])(?=[0-9A-Za-z])/g, `$1${ZW}`);
}

function tailBlock(text, n) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return fenceSafe(lines.slice(-n).join('\n'));
}

/** Hidden marker identifying the gate's comment on a PR (the GitHub adapter updates the comment carrying it). */
export function commentMarker(repo, pr) {
  return `<!-- phaseleap-gate:${String(repo).replace(/[^A-Za-z0-9._/-]/g, '')}#${Number(pr)} -->`;
}

/**
 * PR comment body (Markdown); the whole body passes through redact().
 * opts: { repo, pr, headSha, baseSha, baseName, mode, result, checks, review, notes, t, comment: {tail_lines, title, maintainer, owners_doc} }
 */
export function buildComment({ repo, pr, headSha, baseSha, baseName = 'base', mode, result, checks = [], review = null, notes = [], t = T_EN, comment = {} }) {
  const title = mdInline(comment.title || 'phaseleap-gate');
  const tailLines = comment.tail_lines || 8;
  const out = [commentMarker(repo, pr)];
  out.push(`### ${t(`c.title.${result.decision}`, { title })}${mode === 'shadow' ? ' ' + t('c.shadow') : ''}`);
  out.push('');
  out.push(`- ${t('c.head', { pr, head: String(headSha).slice(0, 10), base: mdInline(baseName), baseSha: String(baseSha).slice(0, 10) })}`);
  for (const r of result.reasons) out.push(`- ${mdInline(typeof r === 'string' ? r : r.text)}`);
  for (const n of notes) out.push(`- ${mdInline(n)}`);
  if (mode !== 'shadow') {
    if (result.markReview || result.markTest) out.push(`- ${t('c.will_mark', { marks: [result.markReview && t('c.mark_review'), result.markTest && t('c.mark_test')].filter(Boolean).join(' + ') })}`);
    else out.push(`- ${t('c.no_mark')}`);
  }
  out.push('');
  if (checks.length) {
    out.push(t('c.table'));
    out.push('|---|---|---|');
    for (const c of checks) out.push(`| ${mdInline(c.id)} | ${c.status}${c.note ? ': ' + mdInline(c.note).replace(/\|/g, '/') : ''} | ${c.seconds != null ? c.seconds + 's' : '-'} |`);
  }
  for (const c of checks) {
    if (c.status === 'na' || !c.output) continue;
    out.push('');
    out.push(`<details><summary>${mdInline(c.id)}: ${c.status} <code>${mdInline(String(c.command || '').slice(0, 200))}</code></summary>`);
    out.push('');
    out.push('```');
    out.push(tailBlock(c.output, tailLines));
    out.push('```');
    out.push('</details>');
  }
  if (review) {
    out.push('');
    // The reviewer reads PR content and may be steered into emitting links, images, @mentions or fake headings:
    // the verdict comes from an allow-list, everything else goes into a code block (fenceSafe).
    const verdictText = review.status === 'ok' ? (['PASS', 'FAIL'].includes(review.verdict) ? review.verdict : t('c.review_unknown')) : t('c.review_error', { note: mdInline(review.note || '') });
    out.push(t('c.review_title', { verdict: verdictText }));
    const body = [];
    if (review.summary) body.push(String(review.summary).slice(0, 1500));
    const list = (heading, items) => {
      if (!items || !items.length) return;
      body.push('', `${heading}:`);
      for (const it of items.slice(0, 10)) body.push(`- ${typeof it === 'string' ? it : JSON.stringify(it)}`.slice(0, 600));
    };
    list('P0', review.p0);
    list('P1', review.p1);
    list(t('c.p2'), review.p2);
    if (body.length) out.push('', '```text', fenceSafe(body.join('\n').replace(/^\n+/, '')), '```');
  }
  const guide = commentRoutes(result).map((r) => routeText(r, { t, comment }));
  if (guide.length) {
    out.push('');
    out.push(t('c.next'));
    for (const g of guide) out.push(`- ${g}`);
  }
  out.push('');
  out.push(t('c.footer', { title, base: mdInline(baseName) }));
  return redact(out.join('\n'));
}

/** Footer routing line for one route; maintainer title and owners doc come from config. */
export function routeText(route, { t = T_EN, comment = {} } = {}) {
  const maintainer = mdInline(comment.maintainer || t('route.default_maintainer'));
  const owners = comment.owners_doc ? t('route.owners', { doc: mdInline(comment.owners_doc) }) : '';
  if (route === 'maintainer') return t('route.maintainer', { maintainer });
  if (route === 'author') return t('route.author', { owners });
  return t('route.env');
}

/**
 * Where does the PR go next (pure)? Returns an ordered, de-duplicated subset of ['maintainer','author','env'].
 *   pass -> none; test_only -> maintainer; fail -> author;
 *   human -> per reason route, plus env when transient (and env as the fallback).
 */
export function commentRoutes(result) {
  const d = result?.decision;
  if (d === 'pass') return [];
  if (d === 'test_only') return ['maintainer'];
  if (d === 'fail') return ['author'];
  const set = new Set();
  for (const r of result?.reasons || []) if (r && ROUTES.includes(r.route)) set.add(r.route);
  if (result?.transient) set.add('env');
  if (!set.size) set.add('env');
  return ROUTES.filter((k) => set.has(k));
}
