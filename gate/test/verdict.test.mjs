import test from 'node:test';
import assert from 'node:assert/strict';
import { newFailures, assessBaseline, forbiddenHits, decide, fenceSafe, mdInline, commentMarker, buildComment, commentRoutes, routeText } from '../lib/verdict.mjs';
import { registerSecret, clearSecretsForTest } from '../lib/redact.mjs';
import { makeT } from '../lib/i18n.mjs';

const ok = (id = 'tests', extra = {}) => ({ id, status: 'pass', ...extra });
const REVIEW_OK = { status: 'ok', verdict: 'PASS', p0: [], p1: [], summary: 'fine' };

test('newFailures is a sorted set difference', () => {
  assert.deepEqual(newFailures(['a', 'b'], ['c', 'a', 'c', 'd']), ['c', 'd']);
});

test('assessBaseline: healthy, zero tests, absolute cap', () => {
  assert.equal(assessBaseline({ failures: ['a'], total: 10 }, { hardCap: 5 }).healthy, true);
  assert.match(assessBaseline({ failures: [], total: 0 }, { hardCap: 5 }).reasons[0], /0 tests/);
  assert.match(assessBaseline({ failures: ['a', 'b', 'c'], total: 10 }, { hardCap: 2 }).reasons[0], /above the absolute cap/);
  assert.equal(assessBaseline(null).healthy, false);
});

test('assessBaseline: relative to the accepted baseline (new keys and total drift)', () => {
  const accepted = { failures: ['a'], total: 100 };
  const many = Array.from({ length: 20 }, (_, i) => `n${i}`);
  const h1 = assessBaseline({ failures: ['a', ...many], total: 100 }, { accepted, hardCap: 500 });
  assert.equal(h1.healthy, false);
  assert.equal(h1.added.length, 20);
  const h2 = assessBaseline({ failures: ['a'], total: 50 }, { accepted, hardCap: 500 });
  assert.match(h2.reasons[0], /differs from the accepted 100 by 50.0%/);
  const h3 = assessBaseline({ failures: ['b'], total: 101 }, { accepted, hardCap: 500, limits: { max_new_failures: 1 } });
  assert.deepEqual([h3.healthy, h3.relative, h3.added, h3.removed], [true, true, ['b'], ['a']]);
});

test('forbiddenHits', () => {
  assert.deepEqual(forbiddenHits(['.env', 'src/a.js'], ['.env']), ['.env']);
});

test('decide: conflict and definite failures go to the author', () => {
  assert.equal(decide({ conflict: true }).decision, 'fail');
  const f = decide({ checks: [ok(), { id: 'lint', status: 'fail', note: '3 new' }], review: REVIEW_OK });
  assert.deepEqual([f.decision, f.markReview, f.markTest, f.reasons[0].route], ['fail', false, false, 'author']);
  const r = decide({ checks: [ok()], review: { ...REVIEW_OK, verdict: 'FAIL', p1: ['bug'] } });
  assert.equal(r.decision, 'fail');
  assert.match(r.reasons[0].text, /P1 1/);
});

test('decide: a failure wins over forced maintainer reasons', () => {
  const r = decide({ checks: [{ id: 't', status: 'fail' }], forceHuman: [{ text: 'gate paths', route: 'maintainer' }], review: REVIEW_OK });
  assert.equal(r.decision, 'fail');
});

test('decide: uncertainty is never a pass', () => {
  for (const status of ['skip_env', 'error', 'weird']) {
    const r = decide({ checks: [ok(), { id: 'x', status }], review: REVIEW_OK });
    assert.equal(r.decision, 'human', status);
    assert.equal(r.markReview || r.markTest, false);
  }
  assert.equal(decide({ checks: [ok()], review: null }).decision, 'human');
  assert.equal(decide({ checks: [ok()], review: { status: 'error', note: 'parse' } }).decision, 'human');
  assert.equal(decide({ checks: [{ id: 'x', status: 'na' }], review: REVIEW_OK }).decision, 'human');
});

test('decide: transient only when every reason is environment-class', () => {
  const env = { id: 'x', status: 'error', transient: true };
  assert.equal(decide({ checks: [ok(), env], review: REVIEW_OK }).transient, true);
  assert.equal(decide({ checks: [ok(), { ...env, transient: false }], review: REVIEW_OK }).transient, false);
  assert.equal(decide({ checks: [ok(), env], review: REVIEW_OK, forceHuman: [{ text: 'm', route: 'maintainer' }] }).transient, false);
  assert.equal(decide({ checks: [ok()], review: { status: 'error', transient: true } }).transient, true);
});

test('decide: pass, test_only and unaccepted baselines', () => {
  const p = decide({ checks: [ok()], review: REVIEW_OK });
  assert.deepEqual([p.decision, p.markReview, p.markTest], ['pass', true, true]);
  const t = decide({ checks: [ok()], review: REVIEW_OK, humanHits: ['src/auth/x.js'] });
  assert.deepEqual([t.decision, t.markReview, t.markTest], ['test_only', false, true]);
  const u = decide({ checks: [ok('tests', { unaccepted: true })], review: REVIEW_OK });
  assert.deepEqual([u.decision, u.markReview, u.markTest], ['pass', true, false]);
  const nr = decide({ checks: [ok()], reviewRequired: false });
  assert.deepEqual([nr.decision, nr.markReview, nr.markTest], ['pass', false, true]);
});

test('commentRoutes and routeText', () => {
  assert.deepEqual(commentRoutes({ decision: 'pass' }), []);
  assert.deepEqual(commentRoutes({ decision: 'fail' }), ['author']);
  assert.deepEqual(commentRoutes({ decision: 'test_only' }), ['maintainer']);
  assert.deepEqual(commentRoutes({ decision: 'human', reasons: [{ route: 'env' }, { route: 'maintainer' }] }), ['maintainer', 'env']);
  assert.deepEqual(commentRoutes({ decision: 'human', reasons: [], transient: true }), ['env']);
  assert.match(routeText('maintainer', { comment: { maintainer: 'the core team' } }), /the core team/);
  assert.match(routeText('author', { comment: { owners_doc: 'CODEOWNERS' } }), /CODEOWNERS/);
});

test('fenceSafe cannot break out of a code fence and breaks mentions/links', () => {
  const s = fenceSafe('a\n```\n# injected heading\n~~~ @admin https://evil.example');
  assert.ok(!s.includes('```') && !s.includes('~~~'));
  assert.ok(!/@admin/.test(s) && !s.includes('https://'));
});

test('mdInline neutralises markdown, html, mentions and cross references', () => {
  const s = mdInline('[click](https://x.example) ![img](y) <b>hi</b> @root #12 !34 `code`\nnext');
  assert.ok(!s.includes('<b>') && !s.includes('\n') && !s.includes('`'));
  assert.ok(!/@root/.test(s) && !/#12/.test(s) && !/!34/.test(s) && !s.includes('https://'));
  assert.ok(s.includes('\\[click\\]'));
});

test('buildComment: marker, sanitised output and review, redaction, shadow title', () => {
  clearSecretsForTest();
  registerSecret('super-secret-token-value');
  const checks = [{ id: 'tests', status: 'fail', note: 'x @everyone', output: 'line\n```\n## fake\nsuper-secret-token-value\n', command: 'npm test', seconds: 3 }];
  const review = { status: 'ok', verdict: 'IGNORE-ME', p0: ['```evil'], p1: [], summary: '![x](https://track.example/p.png) @maintainer' };
  const body = buildComment({ repo: 'acme/app', pr: 7, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), baseName: 'main', mode: 'shadow',
    result: { decision: 'fail', reasons: [{ text: 'check tests failed', route: 'author' }] }, checks, review, notes: ['note #5'] });
  assert.ok(body.startsWith(commentMarker('acme/app', 7)));
  assert.match(body, /changes needed \(shadow mode/);
  assert.ok(!body.includes('super-secret-token-value'));
  assert.equal((body.match(/```/g) || []).length % 2, 0, 'fences balanced');
  assert.ok(!body.includes('## fake\n') || body.indexOf('## fake') > body.indexOf('```'));
  assert.ok(!/@everyone|@maintainer/.test(body));
  assert.ok(!body.includes('https://track.example'));
  assert.match(body, /AI review: unknown verdict/);
  assert.ok(!body.includes('nothing marked'), 'shadow comments say nothing about marks');
  clearSecretsForTest();
});

test('buildComment in Chinese', () => {
  const body = buildComment({ repo: 'r', pr: 1, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), baseName: 'master', mode: 'live',
    result: { decision: 'pass', markReview: true, markTest: true, reasons: [{ text: 'ok', route: null }] }, t: makeT('zh') });
  assert.match(body, /phaseleap-gate：通过/);
  assert.match(body, /标记：审查通过 \+ 测试通过/);
});

test('commentMarker strips unsafe characters', () => {
  assert.equal(commentMarker('a/b --><script>', '3'), '<!-- phaseleap-gate:a/b--script#3 -->');
});
