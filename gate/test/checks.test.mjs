import test from 'node:test';
import assert from 'node:assert/strict';
import { runSteps, extractFindings, compareWithBaseline, envFingerprint, expandEnv, pgEnv, junitArgv, blindSpotCount, describeCommand, runChecks } from '../lib/checks.mjs';
import { parseJunit, toNodeId, normFile } from '../lib/junit.mjs';
import { decide } from '../lib/verdict.mjs';
import { fakeSandbox, memStore, junitXml } from './helpers.mjs';

const TREE = { volume: 'plgate-v', image: 'img:1' };
const rc = (ctx) => runChecks(ctx, () => {});

test('runSteps: pass, first failure stops, continue_on_fail collects', async () => {
  const sb = fakeSandbox((argv) => ({ code: argv[0] === 'bad' ? 2 : 0, output: argv.join(' ') }));
  assert.equal((await runSteps(sb, TREE, [['a'], ['b']], { timeoutSec: 60 })).status, 'pass');
  const f = await runSteps(sb, TREE, [['a'], ['bad'], ['c']], { timeoutSec: 60 });
  assert.deepEqual([f.status, f.note, f.skippedSteps], ['fail', 'step 2 exited 2', 1]);
  const m = await runSteps(sb, TREE, [['a'], ['bad'], ['bad'], ['c']], { timeoutSec: 60, continueOnFail: true });
  assert.deepEqual([m.status, m.note], ['fail', 'steps 2, 3 failed']);
});

test('runSteps: egress failures, timeouts and sandbox errors are environment-class', async () => {
  const egress = fakeSandbox(() => ({ code: 1 }));
  const r1 = await runSteps(egress, TREE, [{ run: ['npm', 'ci'], network: 'egress' }], { timeoutSec: 60 });
  assert.deepEqual([r1.status, r1.transient], ['error', true]);
  assert.equal(egress.calls[0].opts.network, 'egress');
  const r2 = await runSteps(fakeSandbox(() => ({ code: 137, timedOut: true })), TREE, [['x']], { timeoutSec: 5 });
  assert.deepEqual([r2.status, r2.transient], ['error', true]);
  const r3 = await runSteps(fakeSandbox(() => ({ code: 125, sandboxError: true })), TREE, [['x']], { timeoutSec: 5 });
  assert.deepEqual([r3.status, r3.transient], ['error', true]);
});

test('runSteps: offline steps get network none; a pg network is passed through', async () => {
  const sb = fakeSandbox(() => ({ code: 0 }));
  await runSteps(sb, TREE, [['a']], { timeoutSec: 60 });
  await runSteps(sb, TREE, [['a']], { timeoutSec: 60, network: 'plgate-pgnet' });
  assert.deepEqual(sb.calls.map((c) => c.opts.network), ['none', 'plgate-pgnet']);
});

test('extractFindings: with and without finding_regex', () => {
  const out = '$ eslint .\n/work/src/a.js:3:1: no-unused-vars x\n/work/src/b.js:10:2: semi\n[exit 1]';
  assert.deepEqual(extractFindings(out, { regex: '^<root>/(\\S+?):\\d+:\\d+: (\\S+)', roots: ['/work/src'] }).sort(), ['a.js|no-unused-vars', 'b.js|semi']);
  assert.deepEqual(extractFindings('err at line 12\nerr at line 13'), ['err at line #']);
});

test('compareWithBaseline', () => {
  assert.equal(compareWithBaseline({ prFindings: ['x'], base: { code: 0, findings: [] }, hasRegex: true }).status, 'fail');
  assert.equal(compareWithBaseline({ prFindings: ['x'], base: { code: 1, findings: ['x'] }, hasRegex: true }).status, 'pass');
  assert.equal(compareWithBaseline({ prFindings: ['x', 'y'], base: { code: 1, findings: ['x'] }, hasRegex: true }).status, 'fail');
  assert.equal(compareWithBaseline({ prFindings: [], base: { code: 1, findings: ['x'] }, hasRegex: true }).status, 'error');
  assert.equal(compareWithBaseline({ prFindings: ['x'], base: { code: 1, findings: ['x'] }, hasRegex: false }).status, 'error');
});

test('envFingerprint changes with the image, the pg image (only when used) and the command', () => {
  const check = { id: 't', type: 'junit', run: ['a'] };
  const a = envFingerprint({ imageId: 'i1', pgImage: 'p1', check });
  assert.equal(a, envFingerprint({ imageId: 'i1', pgImage: 'p2', check }));
  assert.notEqual(a, envFingerprint({ imageId: 'i2', pgImage: 'p1', check }));
  assert.notEqual(a, envFingerprint({ imageId: 'i1', pgImage: 'p1', check: { ...check, run: ['b'] } }));
  const pg = { ...check, services: ['pg'] };
  assert.notEqual(envFingerprint({ imageId: 'i1', pgImage: 'p1', check: pg }), envFingerprint({ imageId: 'i1', pgImage: 'p2', check: pg }));
});

test('expandEnv, pgEnv, junitArgv, describeCommand, blindSpotCount', () => {
  assert.deepEqual(expandEnv({ DATABASE: 'postgresql://{pg_user}@{pg_host}:{pg_port}/{pg_database}' }, { host: 'pg', port: 5432, user: 'gate', database: 'db' }), { DATABASE: 'postgresql://gate@pg:5432/db' });
  assert.equal(expandEnv({ X: '{pg_host}' }).X, '{pg_host}');
  assert.equal(pgEnv({ host: 'pg', port: 5432, user: 'u', database: 'd' }).PGPORT, '5432');
  assert.deepEqual(junitArgv(['pytest', '--junitxml={junit}'], 'pr', ['t::a']), ['pytest', '--junitxml=/work/out/pr.xml', 't::a']);
  assert.equal(describeCommand({ steps: [['npm', 'ci'], { run: ['npm', 'test'] }] }), 'npm ci && npm test');
  assert.equal(blindSpotCount({ sandbox_only: ['a'] }, { failures: ['a', 'b'] }), 1);
});

test('parseJunit: node reporter nesting, pytest wrapper suite, de-duplication, node ids', () => {
  const node = '<testsuites><testsuite name="math"><testcase name="adds" classname="test"/><testcase name="subs" classname="test"><failure>x</failure></testcase></testsuite><testcase name="top" classname="test"><failure/></testcase></testsuites>';
  const r = parseJunit(node);
  assert.equal(r.total, 3);
  assert.deepEqual(r.failures.map((f) => f.key), ['|test|math > subs', '|test|top']);
  const py = '<testsuites><testsuite name="pytest"><testcase classname="tests.test_a" name="test_x" file="/work/src/tests/test_a.py"><error/></testcase><testcase classname="tests.test_a" name="test_x" file="/work/src/tests/test_a.py"><error/></testcase></testsuite></testsuites>';
  const p = parseJunit(py);
  assert.equal(p.failures.length, 1);
  assert.equal(p.failures[0].key, 'tests/test_a.py|tests.test_a|test_x');
  assert.equal(p.failures[0].nodeid, 'tests/test_a.py::test_x');
  assert.equal(toNodeId({ file: 'tests/t.py', classname: 'tests.t.TestK', name: 'test_y' }), 'tests/t.py::TestK::test_y');
  assert.equal(normFile('/work/src/a/b.py'), 'a/b.py');
});

function junitCtx(sb, { accepted = {}, dryRun = true, check = {} } = {}) {
  return {
    sandbox: sb, mirror: '/m', hooksDir: '/h', repo: 'demo', baseSha: 'b'.repeat(40), mergedTree: 't'.repeat(40), changed: ['src/a.js'],
    repoCfg: { name: 'demo', base: 'main', max_base_failures: 50, checks: [{ id: 'tests', type: 'junit', run: ['node', '--test', '--test-reporter-destination={junit}'], timeout_sec: 60, when: 'always', ...check }] },
    store: memStore(accepted), dryRun, memBaselines: {}, log: () => {},
  };
}

test('junit check: only failures new versus the base fail the PR', async () => {
  const sb = fakeSandbox((argv, opts, tree) => {
    const xmlName = argv.find((a) => a.includes('/work/out/')).split('/work/out/')[1].replace(/^.*?=/, '');
    const cases = tree.merged ? [{ name: 'a' }, { name: 'old', fail: true }, { name: 'new', fail: true }] : [{ name: 'a' }, { name: 'old', fail: true }];
    return { code: 1, files: { [`out/${xmlName}`]: junitXml(cases) } };
  });
  const [r] = await rc(junitCtx(sb));
  assert.equal(r.status, 'fail');
  assert.match(r.note, /main 2 tests \/ 1 failing; merge 3 tests \/ 2 failing; new failures 1/);
  assert.match(r.output, /\|test\|new/);
  assert.equal(r.unaccepted, true);
});

test('junit check: existing failures only -> pass; accepted baseline makes it relative', async () => {
  const sb = fakeSandbox((argv, opts, tree) => {
    const out = argv.find((a) => a.includes('/work/out/')).split('/work/out/')[1];
    return { code: 1, files: { [`out/${out}`]: junitXml([{ name: 'a' }, { name: 'old', fail: true }]) } };
  });
  const [r] = await rc(junitCtx(sb, { accepted: { tests: { failures: ['|test|old'], total: 2, source: 'seed' } } }));
  assert.equal(r.status, 'pass');
  assert.equal(r.unaccepted, false);
});

test('junit check: unhealthy baseline and missing report are environment problems, never a pass', async () => {
  const unhealthy = fakeSandbox((argv) => {
    const out = argv.find((a) => a.includes('/work/out/')).split('/work/out/')[1];
    return { code: 1, files: { [`out/${out}`]: junitXml([]) } };
  });
  const [r1] = await rc(junitCtx(unhealthy));
  assert.deepEqual([r1.status, r1.transient], ['error', true]);
  assert.match(r1.note, /0 tests/);
  const noReport = fakeSandbox(() => ({ code: 1 }));
  const [r2] = await rc(junitCtx(noReport));
  assert.deepEqual([r2.status, r2.transient], ['error', true]);
});

test('junit check: the merge running far fewer tests is an error', async () => {
  const sb = fakeSandbox((argv, opts, tree) => {
    const out = argv.find((a) => a.includes('/work/out/')).split('/work/out/')[1];
    const n = tree.merged ? 2 : 10;
    return { code: 0, files: { [`out/${out}`]: junitXml(Array.from({ length: n }, (_, i) => ({ name: `t${i}` }))) } };
  });
  const [r] = await rc(junitCtx(sb));
  assert.equal(r.status, 'error');
  assert.match(r.note, /merge ran 2 tests vs 10/);
});

test('junit check: baselines are cached only outside dry-run', async () => {
  const mk = () => fakeSandbox((argv) => {
    const out = argv.find((a) => a.includes('/work/out/')).split('/work/out/')[1];
    return { code: 0, files: { [`out/${out}`]: junitXml([{ name: 'a' }]) } };
  });
  const dry = junitCtx(mk(), { dryRun: true });
  await rc(dry);
  assert.equal(Object.keys(dry.store.baselines).length, 0);
  assert.equal(Object.keys(dry.memBaselines).length, 1);
  const live = junitCtx(mk(), { dryRun: false });
  await rc(live);
  assert.equal(Object.keys(live.store.baselines).length, 1);
  assert.match(Object.keys(live.store.baselines)[0], /^tests@b{40}@sbx@[0-9a-f]{12}$/);
});

test('runChecks: no sandbox -> transient skip_env; missing image -> skip_env; not affected -> na; skip_env type', async () => {
  const ctx = junitCtx(fakeSandbox(() => ({}), { probeOk: false }));
  const [r1] = await rc(ctx);
  assert.deepEqual([r1.status, r1.transient], ['skip_env', true]);
  const ctx2 = junitCtx(fakeSandbox(() => ({}), { images: { default: 'other:1' } }), { check: { image: 'missing' } });
  assert.equal((await rc(ctx2))[0].status, 'skip_env');
  const ctx3 = junitCtx(fakeSandbox(() => ({})), { check: { when: { changed: ['docs/**'] } } });
  assert.equal((await rc(ctx3))[0].status, 'na');
  const ctx4 = junitCtx(fakeSandbox(() => ({})));
  ctx4.repoCfg.checks = [{ id: 'e2e', type: 'skip_env', reason: 'needs a browser', when: 'always' }];
  const [r4] = await rc(ctx4);
  assert.deepEqual([r4.status, r4.transient], ['skip_env', false]);
});

test('cmd check with baseline: same findings as base pass, new findings fail', async () => {
  const mk = (prOut) => fakeSandbox((argv, opts, tree) => ({ code: 1, output: tree.merged ? prOut : '/work/src/a.js:1:1: semi' }));
  const ctx = (sb) => ({ ...junitCtx(sb), repoCfg: { name: 'demo', base: 'main', checks: [{ id: 'lint', type: 'cmd', steps: [['eslint', '.']], baseline: true, finding_regex: '^<root>/(\\S+?):\\d+:\\d+: (\\S+)', timeout_sec: 60, when: 'always' }] } });
  assert.equal((await rc(ctx(mk('/work/src/a.js:9:9: semi'))))[0].status, 'pass');
  const [r] = await rc(ctx(mk('/work/src/a.js:9:9: semi\n/work/src/b.js:2:2: eqeqeq')));
  assert.equal(r.status, 'fail');
  assert.match(r.note, /b\.js\|eqeqeq/);
});

test('cmd check: services pg wires the pg network and PG* variables', async () => {
  const sb = fakeSandbox(() => ({ code: 0, output: 'ok' }));
  const c = junitCtx(sb);
  c.repoCfg.checks = [{ id: 'mig', type: 'cmd', services: ['pg'], steps: [['psql', '-f', 'x.sql']], timeout_sec: 60, when: 'always', env: { PYTEST_ADDOPTS: '--db={pg_host}' } }];
  const [r] = await rc(c);
  assert.equal(r.status, 'pass');
  assert.equal(sb.calls[0].opts.network, 'plgate-fake-pgnet');
  assert.equal(sb.calls[0].opts.env.PGHOST, 'pg');
  assert.equal(sb.calls[0].opts.env.PYTEST_ADDOPTS, '--db=pg');
});

// ---------- review fixes: passes that rest on "the target branch fails too", reserved exit codes, vanished tests ----------

test('cmd check: base and merge failing with the same environment error -> pass, but "tests passed" is NOT marked', async () => {
  // Reproduces the review finding: base and PR print the same environment error; before the fix this was pass review=false test=true.
  const sb = fakeSandbox(() => ({ code: 2, output: 'psql: error: connection to server failed: Connection refused' }));
  const ctx = { ...junitCtx(sb), repoCfg: { name: 'demo', base: 'main', checks: [{ id: 'mig', type: 'cmd', steps: [['sh', '-c', 'x']], baseline: true, finding_regex: '^psql: error: (.+)$', timeout_sec: 60, when: 'always' }] } };
  const [r] = await rc(ctx);
  assert.equal(r.status, 'pass');
  assert.equal(r.unaccepted, 'base_failed');
  const d = decide({ checks: [r], reviewRequired: false, baseName: 'main' });
  assert.deepEqual([d.decision, d.markReview, d.markTest], ['pass', false, false], 'test=true became test=false');
  assert.match(d.reasons.map((x) => x.text).join('\n'), /mig passed only because main fails the same way: "tests passed" is not marked/);
  const withHuman = decide({ checks: [r], reviewRequired: false, humanHits: ['src/auth/a.js'] });
  assert.deepEqual([withHuman.decision, withHuman.markTest], ['test_only', false]);
  const clean = decide({ checks: [{ id: 'mig', status: 'pass' }], reviewRequired: false });
  assert.equal(clean.markTest, true, 'a real pass still marks tests');
});

test('cmd check: human_exit_code makes the check "needs a maintainer" (not a failure, not transient)', async () => {
  const sb = fakeSandbox(() => ({ code: 3, output: 'existing migration db/migrations/001.sql failed' }));
  const ctx = { ...junitCtx(sb), repoCfg: { name: 'demo', base: 'main', checks: [{ id: 'mig', type: 'cmd', steps: [['sh', '-c', 'x']], human_exit_code: 3, timeout_sec: 60, when: 'always' }] } };
  const [r] = await rc(ctx);
  assert.deepEqual([r.status, r.transient], ['error', false]);
  assert.match(r.note, /step 1 exited 3, the code this check reserves/);
  assert.equal(decide({ checks: [r], reviewRequired: false }).decision, 'human');
  const sb2 = fakeSandbox(() => ({ code: 1, output: 'ERROR: syntax error' }));
  const [r2] = await rc({ ...ctx, sandbox: sb2 });
  assert.equal(r2.status, 'fail', 'other exit codes still fail the PR');
});

test('parseJunit: skipped cases are counted and are not "ran"', () => {
  const xml = '<testsuites><testcase name="a" classname="t"/><testcase name="b" classname="t"><skipped/></testcase><testcase name="c" classname="t"><failure/></testcase></testsuites>';
  const r = parseJunit(xml);
  assert.deepEqual([r.total, r.skipped, r.ran], [3, 1, ['|t|a', '|t|c']]);
});

test('junit check: tests that ran on the base but vanish or become skipped on the merge -> pass without "tests passed" (listed)', async () => {
  const mk = (mergedCases) => fakeSandbox((argv, opts, tree) => {
    const out = argv.find((a) => a.includes('/work/out/')).split('/work/out/')[1];
    const baseCases = Array.from({ length: 40 }, (_, i) => ({ name: `t${i}` }));
    return { code: 0, files: { [`out/${out}`]: junitXml(tree.merged ? mergedCases : baseCases) } };
  });
  const minus = (n) => Array.from({ length: 40 - n }, (_, i) => ({ name: `t${i}` }));
  const [r] = await rc(junitCtx(mk(minus(1))));
  assert.equal(r.status, 'pass', 'a vanished test no longer sends the PR to a maintainer as a whole');
  assert.deepEqual(r.missing, ['|test|t39'], 'one vanished test is enough by default (old ratio rule needed > 20%)');
  assert.match(r.note, /1 tests that ran on main did not run on the merge/);
  assert.match(r.note, /\|test\|t39/);
  // The verdict: review marked as usual, tests not marked, the comment names the missing test (same as base_failed).
  const d = decide({ checks: [{ ...r, unaccepted: false }], review: { status: 'ok', verdict: 'PASS', p0: [], p1: [] }, reviewRequired: true, baseName: 'main' });
  assert.deepEqual([d.decision, d.markReview, d.markTest], ['pass', true, false]);
  assert.match(d.reasons.map((x) => x.text).join('\n'), /1 tests that ran on main did not run on the merge[\s\S]*\|test\|t39/);
  const dRev = decide({ checks: [{ ...r, unaccepted: false }], review: null, reviewRequired: false, baseName: 'main' });
  assert.deepEqual([dRev.decision, dRev.markTest], ['pass', false]);
  const skipped = fakeSandbox((argv, opts, tree) => {
    const out = argv.find((a) => a.includes('/work/out/')).split('/work/out/')[1];
    const cases = Array.from({ length: 40 }, (_, i) => `<testcase name="t${i}" classname="test">${tree.merged && i === 5 ? '<skipped/>' : ''}</testcase>`).join('');
    return { code: 0, files: { [`out/${out}`]: `<testsuites>${cases}</testsuites>` } };
  });
  const [s] = await rc(junitCtx(skipped));
  assert.equal(s.status, 'pass');
  assert.deepEqual(s.missing, ['|test|t5'], 'a test switched to skip is caught too');
  const [ok2] = await rc(junitCtx(mk(minus(2)), { check: { max_missing_tests: 2 } }));
  assert.equal(ok2.status, 'pass', 'max_missing_tests is configurable');
  assert.equal(ok2.missing, undefined, 'within the limit nothing is withheld');
  assert.equal(decide({ checks: [{ ...ok2, unaccepted: false }], reviewRequired: false }).markTest, true);
  const [many] = await rc(junitCtx(mk(minus(3)), { check: { max_missing_tests: 100 } }));
  assert.equal(many.status, 'error', 'the total-count ratio (default 0.95) still applies');
  assert.match(many.note, /merge ran 37 tests vs 40/);
});