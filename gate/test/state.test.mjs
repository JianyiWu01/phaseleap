import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shouldProcess, nextRetry, priorPassOnOtherHead, stateFileName, StateStore, acquireLock, lockTakeover, trackLockWait } from '../lib/state.mjs';
import { redact, registerSecret, clearSecretsForTest } from '../lib/redact.mjs';
import { sanitizeEnv, isSensitiveEnvName } from '../lib/env.mjs';
import { isEnvError, EnvError } from '../lib/errors.mjs';
import { tmpDir } from './helpers.mjs';

test('shouldProcess: new PR, new head, same head, mode upgrade, retry backoff, force', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(shouldProcess(null, 'h1', 'live').why, 'new-pr');
  assert.equal(shouldProcess({ head: 'h0' }, 'h1', 'live').why, 'new-head');
  assert.equal(shouldProcess({ head: 'h1', mode: 'live', decision: 'pass' }, 'h1', 'live').run, false);
  assert.equal(shouldProcess({ head: 'h1', mode: 'shadow', decision: 'pass' }, 'h1', 'live').run, true);
  assert.equal(shouldProcess({ head: 'h1', mode: 'live', decision: 'pass' }, 'h1', 'shadow').run, false);
  assert.equal(shouldProcess({ head: 'h1', mode: 'silent', decision: 'pass' }, 'h1', 'shadow').run, true);
  assert.equal(shouldProcess({ head: 'h1', decision: 'retry', nextAt: '2026-01-01T01:00:00Z' }, 'h1', 'live', { now }).run, false);
  assert.equal(shouldProcess({ head: 'h1', decision: 'retry', attempts: 1, nextAt: '2025-12-31T23:00:00Z' }, 'h1', 'live', { now }).why, 'retry-2');
  assert.equal(shouldProcess({ head: 'h1', mode: 'live', decision: 'pass' }, 'h1', 'live', { force: true }).run, true);
});

test('nextRetry counts attempts per head and stops at max_attempts', () => {
  const now = 0;
  const a = nextRetry(null, 'h', { max_attempts: 3, backoff_minutes: [10, 30] }, now);
  assert.deepEqual([a.final, a.attempts, a.nextAt], [false, 1, new Date(10 * 60e3).toISOString()]);
  const b = nextRetry({ head: 'h', decision: 'retry', attempts: 1 }, 'h', { max_attempts: 3, backoff_minutes: [10, 30] }, now);
  assert.equal(b.nextAt, new Date(30 * 60e3).toISOString());
  assert.equal(nextRetry({ head: 'h', decision: 'retry', attempts: 2 }, 'h', { max_attempts: 3 }, now).final, true);
  assert.equal(nextRetry({ head: 'other', decision: 'retry', attempts: 2 }, 'h', { max_attempts: 3 }, now).attempts, 1);
});

test('priorPassOnOtherHead only for marked results on a different head', () => {
  assert.ok(priorPassOnOtherHead({ head: 'a', markedTest: true }, 'b'));
  assert.ok(!priorPassOnOtherHead({ head: 'a', marked: false }, 'b'));
  assert.ok(!priorPassOnOtherHead({ head: 'b', marked: true }, 'b'));
});

test('StateStore: PR records, accepted baselines (state before seed), baseline cache keeps 10', () => {
  const dir = tmpDir('state');
  const seed = tmpDir('seed');
  fs.writeFileSync(path.join(seed, stateFileName('acme/app')), JSON.stringify({ tests: { failures: ['x'], total: 5 } }));
  const s = new StateStore(dir, { seedDir: seed });
  assert.equal(stateFileName('acme/app'), 'acme__app.json');
  assert.equal(s.getAccepted('acme/app', 'tests').source, 'seed');
  s.putAccepted('acme/app', 'tests', { failures: [], total: 6, source: 'accept-baseline abc' });
  assert.equal(s.getAccepted('acme/app', 'tests').total, 6);
  s.putPr('acme/app', 3, { head: 'h', decision: 'pass' });
  assert.equal(s.getPr('acme/app', 3).decision, 'pass');
  for (let i = 0; i < 12; i++) s.putBaseline('acme/app', `k${i}`, { at: new Date(i * 1000).toISOString() });
  const keys = Object.keys(s.load('acme/app').baselines);
  assert.equal(keys.length, 10);
  assert.ok(!keys.includes('k0') && keys.includes('k11'));
  assert.equal(s.getAccepted('acme/app', 'tests').total, 6, 'accepted survives baseline pruning');
});

test('acquireLock: a live holder on this host with a fresh heartbeat blocks; a dead one is taken over', () => {
  const dir = tmpDir('lock');
  const f = path.join(dir, 'gate.lock');
  const release = acquireLock(dir);
  assert.ok(release);
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).host, os.hostname());
  assert.equal(acquireLock(dir, { pid: process.pid + 1, alive: () => true }), null, 'held by us, seen from another process');
  release();
  assert.ok(!fs.existsSync(f));
  fs.writeFileSync(f, JSON.stringify({ pid: process.ppid, host: os.hostname(), at: new Date().toISOString() }));
  assert.equal(acquireLock(dir), null, 'live holder blocks');
  assert.equal(acquireLock(dir, { now: Date.now() + 3 * 3600e3 }), null, 'a live holder within staleHours of its heartbeat blocks');
  fs.writeFileSync(f, JSON.stringify({ pid: process.ppid, at: new Date().toISOString() }));
  assert.equal(acquireLock(dir), null, 'a lock without host (older version) counts as this host');
  fs.writeFileSync(f, JSON.stringify({ pid: 999999999, host: os.hostname(), at: new Date().toISOString() }));
  const r2 = acquireLock(dir);
  assert.ok(r2, 'dead holder is taken over');
  assert.deepEqual(fs.readdirSync(dir).filter((x) => x.includes('stale')), [], 'the renamed stale lock is cleaned up');
  r2();
  assert.ok(!fs.existsSync(f));
});

test('acquireLock: another host is judged by its heartbeat only; release never deletes a lock that is not ours', () => {
  const dir = tmpDir('lock2');
  const f = path.join(dir, 'gate.lock');
  fs.writeFileSync(f, JSON.stringify({ pid: 1, host: 'other-box', at: new Date().toISOString() }));
  assert.equal(acquireLock(dir, { alive: () => false }), null, 'remote pid cannot be checked: fresh heartbeat blocks');
  const r = acquireLock(dir, { now: Date.now() + 5 * 3600e3, alive: () => false });
  assert.ok(r, 'no heartbeat for staleHours: taken over');
  fs.writeFileSync(f, JSON.stringify({ pid: 2, host: 'third-box', at: new Date().toISOString(), token: 'theirs' }));
  r();
  assert.ok(fs.existsSync(f), 'a lock re-created by someone else survives our release');
  assert.deepEqual(lockTakeover(null, { host: 'h', pid: 1, now: 0, staleHours: 4, alive: () => true }).takeover, true);
  assert.deepEqual(lockTakeover({ pid: 5, host: 'h', at: 0 }, { host: 'h', pid: 1, now: 9e12, staleHours: 4, alive: () => true }).takeover, false);
});

test('redact: registered secrets and token shapes; commit SHAs survive', () => {
  clearSecretsForTest();
  registerSecret('my-very-secret-value');
  const sha = 'a'.repeat(40);
  const out = redact(`x my-very-secret-value Authorization: Bearer abcdefghijklmnop ghp_${'A'.repeat(30)} https://u:p@host/x access_token=zzz password=hunter22 ${sha}`);
  assert.ok(!out.includes('my-very-secret-value') && !out.includes('abcdefghijklmnop') && !out.includes('ghp_A') && !out.includes('u:p@') && !out.includes('zzz') && !out.includes('hunter22'));
  assert.ok(out.includes(sha));
  assert.equal(redact('0123456789abcdef0123456789abcdef'), '***');
  clearSecretsForTest();
});

test('sanitizeEnv strips secrets but keeps explicit passthrough', () => {
  const env = sanitizeEnv({ PATH: '/bin', GITHUB_TOKEN: 't', ANTHROPIC_API_KEY: 'k', MY_PASSWORD: 'p', CLAUDECODE: '1' }, { passthrough: ['ANTHROPIC_API_KEY'] });
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_API_KEY', 'GIT_TERMINAL_PROMPT', 'PATH']);
  assert.ok(isSensitiveEnvName('aws_access_key_id'));
  assert.ok(!isSensitiveEnvName('NODE_ENV'));
});

test('isEnvError recognises environment-class failures', () => {
  assert.ok(isEnvError(new EnvError('x')));
  assert.ok(isEnvError(new Error('GET /pulls -> HTTP 503: busy')));
  assert.ok(isEnvError(new Error('connect ECONNRESET')));
  assert.ok(!isEnvError(new Error('TypeError: x is undefined')));
});

test('acquireLock: same host, pid alive but heartbeat stale (pid reused after a crash) -> taken over; legacy locks keep the pid rule', () => {
  const dir = tmpDir('lock-reuse');
  const f = path.join(dir, 'gate.lock');
  const old = new Date(Date.now() - 5 * 3600e3).toISOString();
  fs.writeFileSync(f, JSON.stringify({ pid: process.ppid, host: os.hostname(), at: old, token: 'crashed' }));
  const logs = [];
  const r = acquireLock(dir, { log: (m) => logs.push(m) });
  assert.ok(r, 'the live pid no longer pins the lock once its heartbeat is older than staleHours');
  assert.match(logs.join('\n'), /alive but its gate heartbeat stopped 5\.0h ago/);
  r();
  assert.equal(acquireLock(dir, { staleHours: 6 }) !== null, true, 'free again after release');
  // lockTakeover (pure): heartbeat decides for a live pid; a lock without heartbeat (old format: bare pid) does not.
  const opts = { host: 'h', pid: 1, now: 10 * 3600e3, staleHours: 4, alive: () => true };
  assert.equal(lockTakeover({ pid: 5, host: 'h', at: 9 * 3600e3 }, opts).takeover, false);
  assert.equal(lockTakeover({ pid: 5, host: 'h', at: 5 * 3600e3 }, opts).takeover, true);
  assert.equal(lockTakeover({ pid: 5, host: null, at: 0 }, opts).takeover, false, 'bare-pid lock of an older version');
});

test('acquireLock: two contenders on the same stale lock -> exactly one takes over (serialised by the claim file)', () => {
  const dir = tmpDir('lock-race');
  const f = path.join(dir, 'gate.lock');
  fs.writeFileSync(f, JSON.stringify({ pid: 999999999, host: os.hostname(), at: new Date().toISOString(), token: 'dead' }));
  // Contender B holds the takeover claim (it is between its rename and its create): C must not take over too.
  fs.writeFileSync(f + '.takeover', JSON.stringify({ token: 'b', at: new Date().toISOString() }));
  assert.equal(acquireLock(dir, { pid: 4242 }), null, 'a fresh claim of another contender blocks the takeover');
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).token, 'dead', 'the lock is untouched');
  // A claim left by a crashed contender expires.
  fs.writeFileSync(f + '.takeover', JSON.stringify({ token: 'b', at: new Date(Date.now() - 11 * 60e3).toISOString() }));
  const c = acquireLock(dir, { pid: 4242 });
  assert.ok(c, 'stale claim removed, takeover done');
  assert.ok(!fs.existsSync(f + '.takeover'), 'our claim is released');
  // Now a third contender sees a live lock (ours) and gives up; the dead-pid lock is gone.
  assert.equal(acquireLock(dir, { pid: 4343, alive: (p) => p === 4242 }), null);
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).pid, 4242);
  c();
  // Sequential contenders on one stale lock: the first wins, the second finds a live holder.
  fs.writeFileSync(f, JSON.stringify({ pid: 999999999, host: os.hostname(), at: new Date().toISOString(), token: 'dead2' }));
  const alive = (p) => p === 5001;
  const first = acquireLock(dir, { pid: 5001, alive });
  const second = acquireLock(dir, { pid: 5002, alive });
  assert.ok(first);
  assert.equal(second, null);
  first();
});

test('trackLockWait: remembers the first miss, alerts after alertHours, clears on success', () => {
  const dir = tmpDir('lock-wait');
  const t0 = Date.parse('2026-01-01T00:00:00Z');
  const a = trackLockWait(dir, { acquired: false, now: t0, alertHours: 2 });
  assert.deepEqual([a.since, a.alert], ['2026-01-01T00:00:00.000Z', false]);
  const b = trackLockWait(dir, { acquired: false, now: t0 + 90 * 60e3, alertHours: 2 });
  assert.deepEqual([b.since, b.alert], ['2026-01-01T00:00:00.000Z', false]);
  const c = trackLockWait(dir, { acquired: false, now: t0 + 121 * 60e3, alertHours: 2 });
  assert.equal(c.alert, true);
  trackLockWait(dir, { acquired: true, now: t0 + 122 * 60e3 });
  assert.ok(!fs.existsSync(path.join(dir, 'gate.lock.waiting-since')));
  assert.equal(trackLockWait(dir, { acquired: false, now: t0 + 200 * 60e3, alertHours: 2 }).alert, false, 'a new wait starts from zero');
});

test('acquireLock: future-dated takeover claim (> 10 min ahead) is ignored with a warning and taken over', () => {
  const dir = tmpDir('lock-future-claim');
  const f = path.join(dir, 'gate.lock');
  const now = Date.parse('2026-06-01T12:00:00Z');
  // Stale-heartbeat lock held by a live pid (heartbeat 5h ago).
  fs.writeFileSync(f, JSON.stringify({ pid: process.ppid, host: os.hostname(), at: new Date(now - 5 * 3600e3).toISOString(), token: 'hung' }));
  // Claim dated 5 min in the future (minor clock skew <= 10 min): still respected.
  fs.writeFileSync(f + '.takeover', JSON.stringify({ token: 'peer-skew', at: new Date(now + 5 * 60e3).toISOString() }));
  const logs1 = [];
  assert.equal(acquireLock(dir, { now, pid: 7001, log: (m) => logs1.push(m) }), null, 'minor future skew (<= 10m) still blocks');
  assert.deepEqual(logs1, []);
  // Claim dated 20 min in the future (> 10 min): treated as invalid, warning logged, stale lock taken over.
  fs.writeFileSync(f + '.takeover', JSON.stringify({ token: 'peer-future', at: new Date(now + 20 * 60e3).toISOString() }));
  const logs2 = [];
  const rel = acquireLock(dir, { now, pid: 7001, log: (m) => logs2.push(m) });
  assert.ok(rel, 'stale lock with future-dated (> 10m) claim is taken over');
  assert.ok(!fs.existsSync(f + '.takeover'), 'claim file cleaned up after takeover');
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).pid, 7001);
  assert.match(logs2.join('\n'), /WARNING: ignoring future-dated takeover claim.*20\.0m ahead/);
  assert.match(logs2.join('\n'), /lock taken over:/);
  rel();
});

test('acquireLock & lockTakeover: future-dated lock heartbeat warns and does not take over (same host and remote)', () => {
  const now = Date.parse('2026-06-01T12:00:00Z');
  const opts = { host: 'hostB', pid: 2222, now, staleHours: 4, alive: () => true };

  // Pure lockTakeover: future heartbeats (+5m, +11m, +60m) never trigger takeover on same host or remote host.
  for (const skewMin of [5, 11, 60]) {
    assert.equal(lockTakeover({ pid: 1111, host: 'hostB', at: now + skewMin * 60e3 }, opts).takeover, false, `same host +${skewMin}m`);
    assert.equal(lockTakeover({ pid: 1111, host: 'hostA', at: now + skewMin * 60e3 }, opts).takeover, false, `remote host +${skewMin}m`);
  }
  // Live remote peer whose clock is +16m ahead heartbeating every 1-5m must never be taken over.
  for (const hbAge of [1, 3, 5]) {
    assert.equal(
      lockTakeover({ pid: 1111, host: 'hostA', at: now - hbAge * 60e3 + 16 * 60e3 }, opts).takeover,
      false,
      `remote +16m clock skew, heartbeat ${hbAge}m old`,
    );
  }

  // acquireLock end-to-end: cross-host live peer with +5m, +11m, +60m skew -> never taken over; >10m logs a warning.
  for (const [skewMin, expectWarn] of [[5, false], [11, true], [60, true]]) {
    const dir = tmpDir(`lock-future-rem-${skewMin}`);
    const f = path.join(dir, 'gate.lock');
    const relA = acquireLock(dir, { now: now + skewMin * 60e3, host: 'hostA', pid: 1111, heartbeatMin: 0 });
    assert.ok(relA);
    const logs = [];
    const relB = acquireLock(dir, { now, host: 'hostB', pid: 2222, heartbeatMin: 0, alive: () => true, log: (m) => logs.push(m) });
    assert.equal(relB, null, `cross-host +${skewMin}m must not take over`);
    const lock = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.deepEqual([lock.host, lock.pid], ['hostA', 1111], `cross-host +${skewMin}m keeps original holder`);
    if (expectWarn) {
      assert.match(logs.join('\n'), new RegExp(`WARNING: lock heartbeat from hostA is in the future.*${skewMin}\\.0m ahead.*not taking over`));
    } else {
      assert.deepEqual(logs, []);
    }
    relA();
  }

  // acquireLock end-to-end: same host live pid with +9m, +11m, +60m future heartbeat (e.g. clock stepped back) -> never taken over.
  for (const [skewMin, expectWarn] of [[9, false], [11, true], [60, true]]) {
    const dir = tmpDir(`lock-future-same-${skewMin}`);
    const f = path.join(dir, 'gate.lock');
    const relA = acquireLock(dir, { now: now + skewMin * 60e3, host: 'hostB', pid: 1111, heartbeatMin: 0 });
    assert.ok(relA);
    const logs = [];
    const relB = acquireLock(dir, { now, host: 'hostB', pid: 2222, heartbeatMin: 0, alive: () => true, log: (m) => logs.push(m) });
    assert.equal(relB, null, `same-host live pid +${skewMin}m must not take over`);
    const lock = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.deepEqual([lock.host, lock.pid], ['hostB', 1111], `same-host live pid +${skewMin}m keeps original holder`);
    if (expectWarn) {
      assert.match(logs.join('\n'), new RegExp(`WARNING: lock heartbeat from hostB is in the future.*${skewMin}\\.0m ahead.*not taking over`));
    } else {
      assert.deepEqual(logs, []);
    }
    relA();
  }
});