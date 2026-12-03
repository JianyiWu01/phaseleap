import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { PlatformBase } from './base.mjs';
import { redact } from '../lib/redact.mjs';

// Test-only "local" adapter: PRs are described in a JSON file and live as branches of a local git repository.
// Used for end-to-end dry runs and tests without any hosting platform. It enables git's file protocol for the
// mirror clone/fetch (the hosted adapters never do). Non-dry-run writes are appended to local.outbox_file (JSON lines).
//
// pulls_file: { "pulls": [ { "number": 1, "title": "...", "body": "...", "author": "alice",
//                             "head_ref": "feature-x", "base": "main", "state": "open", "draft": false } ] }

export class LocalPlatform extends PlatformBase {
  constructor(opts = {}) {
    super(opts);
    this.name = 'local';
    this.fileProtocol = true;
    this.pullsFile = opts.pullsFile;
    this.outboxFile = opts.outboxFile || null;
    this.refs = new Map();
    this.needsReset = true;
  }

  defaultCloneUrl(repoCfg) {
    throw new Error(`repos.${repoCfg.key}.clone_url (a local repository path) is required for platform "local"`);
  }

  prRef(n) {
    const ref = this.refs.get(Number(n));
    if (!ref) throw new Error(`unknown local PR ${n}`);
    return ref;
  }

  load() {
    const j = JSON.parse(fs.readFileSync(this.pullsFile, 'utf8'));
    return Array.isArray(j.pulls) ? j.pulls : [];
  }

  normalize(repoCfg, p) {
    if (!/^[A-Za-z0-9._/-]+$/.test(String(p.head_ref || ''))) throw new Error(`local PR ${p.number}: invalid head_ref`);
    const ref = `refs/heads/${p.head_ref}`;
    this.refs.set(Number(p.number), ref);
    const r = spawnSync('git', ['-C', repoCfg.clone_url, 'rev-parse', ref], { encoding: 'utf8', windowsHide: true });
    return {
      number: Number(p.number), title: p.title || '', body: p.body || '', state: p.state || 'open', draft: !!p.draft,
      headSha: r.status === 0 ? r.stdout.trim() : null, baseRef: p.base || repoCfg.base, author: p.author || null, url: null,
    };
  }

  async listOpenPulls(repoCfg) {
    return this.load().map((p) => this.normalize(repoCfg, p)).filter((p) => p.state === 'open');
  }

  async getPull(repoCfg, n) {
    const p = this.load().find((x) => Number(x.number) === Number(n));
    if (!p) throw new Error(`local PR ${n} not found`);
    return this.normalize(repoCfg, p);
  }

  record(repoCfg, rec) {
    if (!this.planWrite(repoCfg.key, rec)) return { dryRun: true };
    if (this.outboxFile) fs.appendFileSync(this.outboxFile, JSON.stringify({ ...rec, at: new Date().toISOString() }) + '\n');
    return { ok: true };
  }

  comment(repoCfg, n, body) {
    const text = redact(body);
    return this.record(repoCfg, { method: 'POST', path: `local/${repoCfg.key}/pulls/${n}/comments`, what: `PR ${n} comment ${text.length} chars`, body: text });
  }

  async markResult(repoCfg, pull, r) {
    this.noShadow(`marking PR ${pull.number}`);
    this.record(repoCfg, { method: 'POST', path: `local/${repoCfg.key}/pulls/${pull.number}/result`, what: `PR ${pull.number} ${r.decision} review=${!!r.markReview} test=${!!r.markTest}` });
    return { marked: { review: !!r.markReview, test: !!r.markTest } };
  }

  resetMarks(repoCfg, n, { review = true, test = true } = {}) {
    this.noShadow(`resetting marks on PR ${n}`);
    return this.record(repoCfg, { method: 'PATCH', path: `local/${repoCfg.key}/pulls/${n}/reset`, what: `PR ${n} reset marks review=${!!review} test=${!!test}` });
  }
}
