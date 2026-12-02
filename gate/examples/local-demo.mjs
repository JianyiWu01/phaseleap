#!/usr/bin/env node
// Creates a self-contained demo for the "local platform in 5 minutes" quickstart:
//   <dir>/repo              a git repository: main has one known failing test; two PR branches
//   <dir>/pulls.json        the PRs (platform "local" reads PRs from this file instead of a hosting API)
//   <dir>/gate.config.json  platform "local", AI review off, one junit check (node --test)
//
// Usage:  node gate/examples/local-demo.mjs [dir]        (default ./gate-demo; refuses a non-empty dir)
// Then:   node gate/gate.mjs --config <dir>/gate.config.json --dry-run --once
// Expect: PR 1 = pass (it fixes nothing and breaks nothing; the known failure exists on main too)
//         PR 2 = fail (it adds a new failing test)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const dir = path.resolve(process.argv[2] || 'gate-demo');
if (fs.existsSync(dir) && fs.readdirSync(dir).length) {
  console.error(`${dir} is not empty; pass a new directory`);
  process.exit(2);
}
const repo = path.join(dir, 'repo');
fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
fs.mkdirSync(path.join(repo, 'test'), { recursive: true });

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=demo', '-c', 'user.email=demo@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const write = (f, s) => fs.writeFileSync(path.join(repo, f), s);
const commitAll = (msg) => { git('add', '-A'); git('commit', '-q', '-m', msg); };

git('init', '-q', '-b', 'main');
write('src/math.mjs', 'export const add = (a, b) => a + b;\nexport const half = (n) => Math.floor(n / 2);\n');
write('test/math.test.mjs', [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { add, half } from '../src/math.mjs';",
  "test('add', () => assert.equal(add(2, 3), 5));",
  "test('half of an odd number (known failure on main)', () => assert.equal(half(3), 1.5));",
  '',
].join('\n'));
commitAll('main: add() and half(), one known failing test');

git('checkout', '-q', '-b', 'add-mul');
write('src/math.mjs', 'export const add = (a, b) => a + b;\nexport const half = (n) => Math.floor(n / 2);\nexport const mul = (a, b) => a * b;\n');
fs.appendFileSync(path.join(repo, 'test/math.test.mjs'), "test('mul', async () => assert.equal((await import('../src/math.mjs')).mul(2, 3), 6));\n");
commitAll('add mul() with a passing test');
git('checkout', '-q', 'main');

git('checkout', '-q', '-b', 'buggy-sub');
write('src/math.mjs', 'export const add = (a, b) => a + b;\nexport const half = (n) => Math.floor(n / 2);\nexport const sub = (a, b) => b - a;\n');
fs.appendFileSync(path.join(repo, 'test/math.test.mjs'), "test('sub', async () => assert.equal((await import('../src/math.mjs')).sub(5, 3), 2));\n");
commitAll('add sub() (with a bug)');
git('checkout', '-q', 'main');

const pulls = [
  { number: 1, title: 'Add mul()', body: 'Multiplication helper with a test.', author: 'alice', head_ref: 'add-mul', base: 'main', state: 'open', draft: false },
  { number: 2, title: 'Add sub()', body: 'Subtraction helper with a test.', author: 'alice', head_ref: 'buggy-sub', base: 'main', state: 'open', draft: false },
];
fs.writeFileSync(path.join(dir, 'pulls.json'), JSON.stringify({ pulls }, null, 2) + '\n');

const config = {
  $comment: 'Demo for platform "local". AI review is off (review.enabled false, ai_review false); see the README section "AI review isolation" to turn it on.',
  platform: 'local',
  local: { pulls_file: './pulls.json', outbox_file: './outbox.jsonl' },
  state_dir: './state',
  work_dir: './work',
  locale: 'en',
  author_allowlist: ['alice'],
  review: { enabled: false },
  repos: {
    demo: {
      clone_url: './repo',
      base: 'main',
      write_enabled: true,
      ai_review: false,
      gate_paths: [],
      no_run_paths: ['**/package.json', '**/.npmrc'],
      checks: [{ id: 'tests', type: 'junit', run: ['node', '--test', '--test-reporter=junit', '--test-reporter-destination={junit}'], timeout_sec: 300 }],
    },
  },
};
fs.writeFileSync(path.join(dir, 'gate.config.json'), JSON.stringify(config, null, 2) + '\n');

console.log(`demo created in ${dir}`);
console.log(`next: node gate/gate.mjs --config ${path.join(dir, 'gate.config.json')} --dry-run --once`);
