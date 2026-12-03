import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// State: per repo + PR number + head SHA. --dry-run never writes state.
// Mode strength: silent (writes disabled) < shadow (comment only) < live (comment + mark).
// A head already processed in an equal or stronger mode is skipped; a head processed only in shadow
// is re-run when switching to live, otherwise it would never be marked after the shadow period.
// Environment-class failures: decision='retry' with attempts and nextAt; re-run when due, and only
// record "needs a maintainer" after max_attempts.

const MODE_RANK = { silent: 0, shadow: 1, live: 2 };

export function shouldProcess(record, headSha, mode, { force = false, now = Date.now() } = {}) {
  if (force) return { run: true, why: 'force' };
  if (!record) return { run: true, why: 'new-pr' };
  if (record.head !== headSha) return { run: true, why: 'new-head' };
  if (record.decision === 'retry') {
    if (!record.nextAt || now >= Date.parse(record.nextAt)) return { run: true, why: `retry-${(record.attempts || 0) + 1}` };
    return { run: false, why: `retry-backoff-until-${record.nextAt}` };
  }
  if ((MODE_RANK[mode] || 0) > (MODE_RANK[record.mode] || 0)) return { run: true, why: `upgrade-${record.mode}-to-${mode}` };
  return { run: false, why: `already-${record.mode}-${record.decision}` };
}

/**
 * Next step after an environment-class failure. prev is the previous record (may be null).
 * Returns { final, attempts, nextAt }; final=true means attempts are exhausted.
 */
export function nextRetry(prev, headSha, { max_attempts = 3, backoff_minutes = [10, 30, 90] } = {}, now = Date.now()) {
  const attempts = (prev && prev.head === headSha && prev.decision === 'retry' ? prev.attempts || 0 : 0) + 1;
  if (attempts >= max_attempts) return { final: true, attempts, nextAt: null };
  const mins = backoff_minutes[Math.min(attempts - 1, backoff_minutes.length - 1)] ?? 30;
  return { final: false, attempts, nextAt: new Date(now + mins * 60e3).toISOString() };
}

/** On a new head: was the previous head marked passing on any gate (needs a "stale pass" notice)? */
export function priorPassOnOtherHead(record, headSha) {
  return !!(record && record.head !== headSha && (record.marked || record.markedReview || record.markedTest));
}

/** State file name for a repo key ("owner/name" -> "owner__name.json"). */
export function stateFileName(repo) {
  return String(repo).replace(/[^A-Za-z0-9._-]+/g, '__') + '.json';
}

export class StateStore {
  /**
   * dir: runtime state directory; seedDir: optional directory of committed "accepted baseline" seeds
   * (<repo-file>.json). Lookup order for accepted baselines: state file accepted[checkId]
   * (written by --accept-baseline), then the seed. accepted lives at top level, not in `baselines`
   * (which keeps only the 10 newest).
   */
  constructor(dir, { seedDir = null } = {}) {
    this.dir = dir;
    this.seedDir = seedDir;
  }
  file(repo) {
    return path.join(this.dir, stateFileName(repo));
  }
  load(repo) {
    try {
      return JSON.parse(fs.readFileSync(this.file(repo), 'utf8'));
    } catch {
      return { prs: {}, baselines: {} };
    }
  }
  save(repo, data) {
    fs.mkdirSync(this.dir, { recursive: true });
    const f = this.file(repo);
    fs.writeFileSync(f + '.tmp', JSON.stringify(data, null, 2));
    fs.renameSync(f + '.tmp', f);
  }
  getAccepted(repo, checkId) {
    const live = this.load(repo).accepted?.[checkId];
    if (live) return { ...live, source: live.source || 'state' };
    if (!this.seedDir) return null;
    try {
      const seed = JSON.parse(fs.readFileSync(path.join(this.seedDir, stateFileName(repo)), 'utf8'))[checkId];
      return seed ? { ...seed, source: seed.source || 'seed' } : null;
    } catch {
      return null;
    }
  }
  putAccepted(repo, checkId, val) {
    const d = this.load(repo);
    d.accepted = d.accepted || {};
    d.accepted[checkId] = val;
    this.save(repo, d);
  }
  getPr(repo, n) {
    return this.load(repo).prs?.[String(n)] || null;
  }
  putPr(repo, n, rec) {
    const d = this.load(repo);
    d.prs = d.prs || {};
    d.prs[String(n)] = rec;
    this.save(repo, d);
  }
  getBaseline(repo, key) {
    return this.load(repo).baselines?.[key] || null;
  }
  putBaseline(repo, key, val) {
    const d = this.load(repo);
    d.baselines = d.baselines || {};
    const keys = Object.keys(d.baselines);
    if (keys.length >= 10) {
      keys.sort((a, b) => (d.baselines[a].at || '').localeCompare(d.baselines[b].at || ''));
      for (const k of keys.slice(0, keys.length - 9)) delete d.baselines[k];
    }
    d.baselines[key] = val;
    this.save(repo, d);
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Decide whether an existing lock may be taken over (pure). holder: parsed lock body or null (unreadable). */
export function lockTakeover(holder, { host, pid, now, staleHours, alive }) {
  if (!holder) return { takeover: true, why: 'unreadable lock' };
  const age = now - (holder.at || 0);
  if (holder.host == null || holder.host === host) { // locks of older versions carry no host: they were written here
    // Same machine: a dead holder is replaced at once. A live pid is replaced only when its heartbeat (refreshed every few
    // minutes by a running gate) is older than staleHours: the pid then belongs to another process (pid reuse after a
    // crash) or to a hung gate. Locks without a heartbeat (older versions) keep the live-pid rule.
    if (holder.pid === pid) return { takeover: true, why: 'our own lock' };
    if (!alive(holder.pid)) return { takeover: true, why: `holder pid ${holder.pid} is gone` };
    if (holder.at > 0 && age > staleHours * 3600e3) return { takeover: true, why: `pid ${holder.pid} is alive but its gate heartbeat stopped ${(age / 3600e3).toFixed(1)}h ago (pid reused or hung)` };
    return { takeover: false, why: `held by live pid ${holder.pid} on this host` };
  }
  // Another machine (shared state directory): its pid cannot be checked; the holder refreshes `at` every few minutes
  // while it runs, so only a lock without a heartbeat for staleHours is taken over. A future-dated heartbeat never
  // triggers takeover (it may be a live peer whose clock is ahead); alert_after_hours (exit 4) surfaces stuck locks.
  return age > staleHours * 3600e3
    ? { takeover: true, why: `no heartbeat from ${holder.host || 'unknown host'} for ${(age / 3600e3).toFixed(1)}h` }
    : { takeover: false, why: `held by pid ${holder.pid} on ${holder.host || 'unknown host'}` };
}

function readLock(f) {
  try {
    const raw = fs.readFileSync(f, 'utf8').trim();
    if (!raw.startsWith('{')) return { pid: Number(raw), host: null, at: 0, raw };
    const j = JSON.parse(raw);
    return { pid: Number(j.pid), host: j.host ?? null, at: Date.parse(j.at) || 0, token: j.token, raw };
  } catch {
    return null;
  }
}

/**
 * Single-instance lock: { pid, host, at, token }. A lock is taken over only when its holder is provably gone (see
 * lockTakeover): same host and the pid is dead or its heartbeat (`at`, refreshed every heartbeatMin while held) is older
 * than staleHours, or another host without a heartbeat for staleHours. A future-dated lock heartbeat is warned about and
 * not taken over (to avoid stealing a live lock under clock skew).
 * Takeovers are serialised by an O_EXCL claim file (gate.lock.takeover; a claim older than claimStaleMin or more than
 * claimStaleMin in the future is removed): under the claim the lock is re-read, renamed away, checked to be the lock
 * judged stale, and re-created with O_EXCL. A fresh start can only create the lock while no lock file exists, so two
 * contenders can no longer both believe they took over. Returns a release function, or null when the lock is held.
 */
export function acquireLock(dir, { staleHours = 4, heartbeatMin = 5, claimStaleMin = 10, now = Date.now(), host = os.hostname(), pid = process.pid, alive = pidAlive, log = () => {} } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'gate.lock');
  const token = crypto.randomBytes(8).toString('hex');
  const body = (t) => JSON.stringify({ pid, host, at: new Date(t).toISOString(), token });
  const create = () => {
    try {
      const fd = fs.openSync(f, 'wx');
      fs.writeSync(fd, body(now));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      return false;
    }
  };
  if (!create()) {
    const holder = readLock(f);
    const d = lockTakeover(holder, { host, pid, now, staleHours, alive });
    if (!d.takeover) {
      const futureMs = holder && holder.at > 0 ? holder.at - now : 0;
      if (futureMs > claimStaleMin * 60e3) {
        log(`WARNING: lock heartbeat from ${holder.host || host} is in the future (${new Date(holder.at).toISOString()}, ${(futureMs / 60e3).toFixed(1)}m ahead of local clock; possible clock skew); not taking over`);
      }
      return null;
    }
    const claim = claimTakeover(f, { now, claimStaleMin, token, log });
    if (!claim) return null; // another contender is taking over right now
    try {
      const current = readLock(f);
      if (holder && current && current.raw !== holder.raw) return null; // replaced since we judged it: not stale any more
      const aside = `${f}.stale-${pid}-${token}`;
      try { fs.renameSync(f, aside); } catch (e) { if (e.code === 'ENOENT') return create() ? release() : null; throw e; }
      const moved = readLock(aside);
      if (holder && moved && moved.raw !== holder.raw) {
        // Only possible when a crashed contender's claim was broken: put the lock back (link fails if one exists) and give up.
        try { fs.linkSync(aside, f); } catch { /* a newer lock exists */ }
        try { fs.unlinkSync(aside); } catch { /* ignore */ }
        return null;
      }
      try { fs.unlinkSync(aside); } catch { /* ignore */ }
      if (!create()) return null;
      log(`lock taken over: ${d.why}`);
    } finally {
      claim();
    }
  }
  return release();

  function release() {
    const mine = () => readLock(f)?.token === token;
    const timer = heartbeatMin > 0 ? setInterval(() => {
      try { if (mine()) fs.writeFileSync(f, body(Date.now())); } catch { /* next beat */ }
    }, heartbeatMin * 60e3) : null;
    timer?.unref?.();
    return () => {
      if (timer) clearInterval(timer);
      try { if (mine()) fs.unlinkSync(f); } catch { /* ignore */ }
    };
  }
}

/**
 * O_EXCL takeover claim next to the lock; returns a release function or null.
 * A claim older than claimStaleMin is removed. A claim whose timestamp is more than claimStaleMin in the future
 * (clock ahead on a crashed peer sharing state_dir) is treated as invalid with a warning and removed too.
 */
function claimTakeover(lockFile, { now, claimStaleMin, token, log = () => {} }) {
  const c = `${lockFile}.takeover`;
  const maxMs = claimStaleMin * 60e3;
  const tryCreate = () => {
    try {
      const fd = fs.openSync(c, 'wx');
      fs.writeSync(fd, JSON.stringify({ token, at: new Date(now).toISOString() }));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      return false;
    }
  };
  if (!tryCreate()) {
    let at = 0;
    let rawAt = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(c, 'utf8'));
      rawAt = parsed?.at;
      at = Date.parse(rawAt) || fs.statSync(c).mtimeMs;
    } catch {
      try { at = fs.statSync(c).mtimeMs; } catch { at = 0; }
    }
    if (at - now > maxMs) {
      log(`WARNING: ignoring future-dated takeover claim (${rawAt || new Date(at).toISOString()}, ${((at - now) / 60e3).toFixed(1)}m ahead of local clock); taking over`);
    } else if (now - at <= maxMs) {
      return null;
    }
    try { fs.unlinkSync(c); } catch { /* someone else removed it */ }
    if (!tryCreate()) return null;
  }
  return () => {
    try { if (JSON.parse(fs.readFileSync(c, 'utf8')).token === token) fs.unlinkSync(c); } catch { /* ignore */ }
  };
}

/**
 * How long have rounds been unable to get the lock? Kept in <dir>/gate.lock.waiting-since (first failed attempt).
 * acquired=true clears it. Returns { since, waitedMs, alert } where alert = waited longer than alertHours, so a scheduler
 * gets a non-zero exit code instead of an endless series of silent "another round is running" exits.
 */
export function trackLockWait(dir, { acquired, now = Date.now(), alertHours = 4 } = {}) {
  const f = path.join(dir, 'gate.lock.waiting-since');
  if (acquired) {
    try { fs.unlinkSync(f); } catch { /* not waiting */ }
    return { since: null, waitedMs: 0, alert: false };
  }
  let since = NaN;
  try { since = Date.parse(fs.readFileSync(f, 'utf8').trim()); } catch { /* first miss */ }
  if (!Number.isFinite(since) || since > now) {
    since = now;
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, new Date(now).toISOString()); } catch { /* best effort */ }
  }
  const waitedMs = now - since;
  return { since: new Date(since).toISOString(), waitedMs, alert: waitedMs > alertHours * 3600e3 };
}