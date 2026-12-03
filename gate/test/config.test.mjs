import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig, normalizeConfig, loadConfig, globToRegExp, matchAny, checkApplies } from '../lib/config.mjs';

const EX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples');

function base(over = {}) {
  return {
    platform: 'github', owner: 'acme', token_env: 'GATE_TOKEN', state_dir: './s', work_dir: './w',
    github: { auth: 'token', accept_forgeable_statuses: true },
    repos: { app: { base: 'main', gate_paths: ['.github/'], checks: [{ id: 'tests', type: 'junit', run: ['node', '--test', '--test-reporter-destination={junit}'] }] } },
    ...over,
  };
}
const repoWith = (r) => base({ repos: { app: { base: 'main', gate_paths: [], checks: [{ id: 'a', steps: [['true']] }], ...r } } });
const hasErr = (cfg, re) => validateConfig(cfg).some((e) => re.test(e));

test('example configs are valid', () => {
  for (const f of ['node.config.json', 'python.config.json']) {
    assert.deepEqual(validateConfig(JSON.parse(fs.readFileSync(path.join(EX, f), 'utf8'))), [], f);
    assert.ok(loadConfig(path.join(EX, f)).repos);
  }
});

test('postgres snippet merges into a valid repo entry', () => {
  const snip = JSON.parse(fs.readFileSync(path.join(EX, 'postgres-migrations.snippet.json'), 'utf8'));
  const cfg = repoWith({ migration: snip.migration, checks: snip.checks });
  cfg.sandbox = snip.sandbox_hint;
  delete cfg.sandbox.$comment;
  assert.deepEqual(validateConfig(cfg), []);
});

test('minimal config is valid and defaults are filled', () => {
  assert.deepEqual(validateConfig(base()), []);
  const c = normalizeConfig(base(), path.resolve('/tmp/x'));
  const r = c.repos.app;
  assert.equal(r.key, 'app');
  assert.equal(r.name, 'app');
  assert.equal(r.owner, 'acme');
  assert.equal(r.max_base_failures, 200);
  assert.deepEqual(r.no_run_paths, []);
  assert.equal(r.checks[0].timeout_sec, 600);
  assert.equal(r.checks[0].when, 'always');
  assert.equal(c.locale, 'en');
  assert.equal(c.retry.max_attempts, 3);
  assert.equal(c.comment.title, 'phaseleap-gate');
  assert.equal(c.review.enabled, false);
  assert.ok(path.isAbsolute(c.state_dir));
});

test('rejects unknown keys at every level', () => {
  assert.ok(hasErr(base({ colour: 1 }), /unknown top-level key: colour/));
  assert.ok(hasErr(repoWith({ typo: 1 }), /unknown key typo/));
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', steps: [['x']], bogus: 1 }] }), /unknown key bogus/));
});

test('rejects bad platform, missing token, missing dirs', () => {
  assert.ok(hasErr(base({ platform: 'gitlab' }), /platform must be one of/));
  assert.ok(hasErr(base({ token_env: undefined }), /token_env or token_files is required/));
  assert.ok(hasErr(base({ token_env: 'not a name' }), /token_env must be/));
  assert.ok(hasErr(base({ state_dir: '' }), /state_dir is required/));
  assert.ok(hasErr(base({ locale: 'fr' }), /locale must be en or zh/));
  assert.ok(hasErr(base({ platform: 'local', token_env: undefined }), /local.pulls_file is required/));
});

test('repo rules: base, gate_paths, check ids and types', () => {
  assert.ok(hasErr(repoWith({ base: undefined }), /base is required/));
  assert.ok(hasErr(repoWith({ gate_paths: undefined }), /gate_paths must be an array/));
  assert.ok(hasErr(repoWith({ checks: [] }), /checks must not be empty/));
  assert.ok(hasErr(repoWith({ checks: [{ id: 'A B', steps: [['x']] }] }), /id must match/));
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', steps: [['x']] }, { id: 'a', steps: [['y']] }] }), /duplicated/));
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', type: 'shell', steps: [['x']] }] }), /type unknown/));
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', type: 'junit', run: ['pytest'] }] }), /\{junit\} placeholder/));
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', type: 'skip_env' }] }), /reason is required/));
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', steps: 'npm test' }] }), /non-empty list of steps/));
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', steps: [{ run: ['x'], network: 'host' }] }] }), /network must be none or egress/));
});

test('check env: sensitive names and non-allow-listed names are refused', () => {
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', steps: [['x']], env: { API_TOKEN: 'x' } }] }), /sensitive-looking/));
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', steps: [['x']], env: { MY_FLAG: '1' } }] }), /not an allowed sandbox variable/));
  const ok = repoWith({ checks: [{ id: 'a', steps: [['x']], env: { MY_FLAG: '1' } }] });
  ok.sandbox = { env_allow: ['MY_FLAG'] };
  assert.deepEqual(validateConfig(ok), []);
  const bad = base({ sandbox: { env_allow: ['DB_PASSWORD'] } });
  assert.ok(hasErr(bad, /env_allow must be/));
});

test('check cwd, services, when, regex and tmpfs are validated', () => {
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', steps: [['x']], cwd: '../up' }] }), /cwd must be a relative path/));
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', steps: [['x']], cwd: '/abs' }] }), /cwd must be a relative path/));
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', steps: [['x']], services: ['redis'] }] }), /services only supports/));
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', steps: [['x']], when: 'sometimes' }] }), /when must be/));
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', steps: [['x']], finding_regex: '(' }] }), /not a valid regular expression/));
  assert.ok(hasErr(repoWith({ sandbox_tmpfs: ['/etc/x'] }), /sandbox_tmpfs/));
  assert.ok(hasErr(repoWith({ baseline_limits: { max_total_drift: 2 } }), /baseline_limits/));
});

test('review.command is required when review is enabled', () => {
  assert.ok(hasErr(base({ review: { enabled: true } }), /review.command/));
  assert.ok(hasErr(base({ review: { enabled: true, command: ['x'], output: 'xml' } }), /review.output/));
  assert.deepEqual(validateConfig(base({ review: { enabled: true, command: ['my-reviewer', '--json'] } })), [], 'other CLIs: isolation is the operator\'s job (README)');
});

const HARDENED = ['claude', '-p', '--output-format', 'json', '--restricted', '--safe-mode', '--strict-mcp-config', '--tools', 'Read,Grep,Glob', '--no-session-persistence', '--add-dir', '{code_dir}'];

test('review.command for Claude Code is refused without the hardening flags (even while review is disabled)', () => {
  assert.deepEqual(validateConfig(base({ review: { enabled: true, command: HARDENED } })), []);
  assert.deepEqual(validateConfig(base({ review: { enabled: true, command: HARDENED.map((a) => (a === '{code_dir}' ? '{add_dir}' : a)) } })), [], '{add_dir} is an alias');
  assert.deepEqual(validateConfig(base({ review: { enabled: true, command: ['C:\\tools\\claude.exe', ...HARDENED.slice(1)] } })), []);
  for (const flag of ['--restricted', '--safe-mode', '--strict-mcp-config', '--no-session-persistence']) {
    const cmd = HARDENED.filter((a) => a !== flag);
    assert.ok(hasErr(base({ review: { enabled: false, command: cmd } }), new RegExp(`missing the hardening flag ${flag}`)), flag);
  }
  assert.ok(hasErr(base({ review: { enabled: true, command: ['claude', '-p'] } }), /hardening flag --restricted/));
  assert.ok(hasErr(base({ review: { enabled: true, command: HARDENED.map((a) => (a === 'Read,Grep,Glob' ? 'Read,Bash' : a)) } }), /--tools limited to Read,Grep,Glob/));
  assert.ok(hasErr(base({ review: { enabled: true, command: [...HARDENED, '--dangerously-skip-permissions'] } }), /must not use --dangerously-skip-permissions/));
  assert.ok(hasErr(base({ review: { enabled: true, command: [...HARDENED, '--settings=x.json'] } }), /must not use --settings/));
  assert.ok(hasErr(base({ review: { enabled: true, command: [...HARDENED, '--add-dir', '/home/me'] } }), /--add-dir may only take \{code_dir\}/));
  assert.ok(hasErr(base({ review: { enabled: true, command: HARDENED.slice(0, -2) } }), /needs --add-dir \{code_dir\}/));
  assert.ok(hasErr(base({ review: { enabled: true, command: ['npx', '@anthropic-ai/claude-code', '-p'] } }), /hardening flag/), 'npx-wrapped Claude Code is recognised');
});

test('review.command for Claude Code: every value of a variadic flag is checked and flags may not repeat', () => {
  const swap = (from, to) => { const i = HARDENED.indexOf(from); return [...HARDENED.slice(0, i), ...to, ...HARDENED.slice(i + 1)]; };
  const cmd = (c) => base({ review: { enabled: true, command: c } });
  // The three bypasses from review r2 (each used to pass with no error).
  assert.ok(hasErr(cmd(swap('Read,Grep,Glob', ['Read', 'Write'])), /--tools limited to Read,Grep,Glob/), '--tools Read Write');
  assert.ok(hasErr(cmd([...HARDENED, '--tools', 'Write,Bash']), /--tools appears 2 times/), '--tools Read ... --tools Write,Bash');
  assert.ok(hasErr(cmd([...HARDENED, '--tools', 'Write,Bash']), /--tools limited to/), 'the second --tools value is checked too');
  assert.ok(hasErr(cmd(swap('{code_dir}', ['{code_dir}', '/home'])), /--add-dir may only take \{code_dir\} \(got "\/home"\)/), '--add-dir {code_dir} /home');
  // Same tricks in other spellings.
  assert.ok(hasErr(cmd(swap('Read,Grep,Glob', ['Read,Grep', 'Bash'])), /--tools limited to/));
  assert.ok(hasErr(cmd([...HARDENED.filter((a) => a !== '--tools' && a !== 'Read,Grep,Glob'), '--tools=Read,Bash']), /--tools limited to/));
  assert.ok(hasErr(cmd([...HARDENED, '--add-dir={code_dir}']), /--add-dir appears 2 times/));
  assert.ok(hasErr(cmd([...HARDENED, '--restricted']), /--restricted appears 2 times/));
  assert.ok(hasErr(cmd(swap('Read,Grep,Glob', [])), /--tools limited to/), '--tools with no value');
  // Still accepted: several read-only tools as separate values, and the "=" form.
  assert.deepEqual(validateConfig(cmd(swap('Read,Grep,Glob', ['Read', 'Grep', 'Glob']))), []);
  assert.deepEqual(validateConfig(cmd([...HARDENED.filter((a) => a !== '--tools' && a !== 'Read,Grep,Glob'), '--tools=Read,Grep'])), []);
});

test('review.command for Claude Code: only allow-listed flags (review r3: short aliases, combined short flags, newer flags)', () => {
  const cmd = (c) => base({ review: { enabled: true, command: c } });
  // The README example is accepted as is.
  const README = ['claude', '-p', '--output-format', 'json', '--json-schema', '{schema}', '--model', '{model}', '--restricted', '--safe-mode',
    '--strict-mcp-config', '--tools', 'Read,Grep,Glob', '--no-session-persistence', '--append-system-prompt', '{system_prompt}',
    '--max-budget-usd', '{max_budget_usd}', '--add-dir', '{code_dir}'];
  assert.deepEqual(validateConfig(cmd(README)), []);
  assert.deepEqual(validateConfig(cmd([...HARDENED.filter((a) => a !== '-p'), '--print', '--max-turns', '30'])), []);
  assert.deepEqual(validateConfig(cmd([
    'claude', '-p', '--output-format=json', '--restricted', '--safe-mode', '--strict-mcp-config',
    '--tools=Read,Grep', '--no-session-persistence', '--add-dir={code_dir}', '--max-turns=20',
  ])), [], 'valid --flag=value combination passes');
  // Bypasses listed in review r3 (each used to return no error).
  assert.ok(hasErr(cmd([...HARDENED, '-c']), /must not use -c/), '-c (= --continue)');
  assert.ok(hasErr(cmd([...HARDENED, '-r', 'abc']), /must not use -r/), '-r abc (= --resume)');
  assert.ok(hasErr(cmd(['claude', '-pc', ...HARDENED.slice(2)]), /must not use -c \(in combined short flags -pc/), '-pc split into -p + -c');
  assert.ok(hasErr(cmd(['claude', '-cp', ...HARDENED.slice(2)]), /must not use -c \(in combined short flags -cp/), '-cp split into -c + -p');
  assert.ok(hasErr(cmd(['claude', '-pp', ...HARDENED.slice(2)]), /--print appears 2 times/), '-pp split repeats --print');
  assert.ok(hasErr(cmd([...HARDENED, '-rabc']), /must not use -r \(in combined short flags -rabc/), '-rabc');
  for (const f of ['--plugin-url', '--from-pr', '--teleport', '--cloud', '--remote-control', '--continue', '--resume', '--ide', '--agents', '--mcp-config', '--setting-sources', '--plugin-dir', '--allowedTools', '--allowed-tools', '--disallowedTools', '--some-future-flag']) {
    assert.ok(hasErr(cmd([...HARDENED, f]), new RegExp(`must not use ${f}`)), f);
    assert.ok(hasErr(cmd([...HARDENED, `${f}=x`]), new RegExp(`must not use ${f}`)), `${f}=x`);
  }
  assert.ok(hasErr(cmd([...HARDENED, '--']), /must not use -- \(/), 'a bare -- is refused too');
  // --permission-mode is refused for every value (same as main).
  for (const m of ['default', 'plan', 'dontAsk', 'bypassPermissions', 'acceptEdits', 'auto']) {
    assert.ok(hasErr(cmd([...HARDENED, '--permission-mode', m]), /must not use --permission-mode/), `--permission-mode ${m}`);
    assert.ok(hasErr(cmd([...HARDENED, `--permission-mode=${m}`]), /must not use --permission-mode/), `--permission-mode=${m}`);
  }
  assert.ok(hasErr(cmd([...HARDENED, '--permission-mode']), /must not use --permission-mode/), 'bare --permission-mode');
  // Aliases count as the same flag.
  assert.ok(hasErr(cmd([...HARDENED, '--print']), /--print appears 2 times/), '-p and --print');
});

test('review.command for Claude Code: wrapper arguments use a dedicated small allow-list', () => {
  const cmd = (c) => base({ review: { enabled: true, command: c } });
  const tail = HARDENED.slice(1);
  // Allowed wrappers and wrapper flags.
  assert.deepEqual(validateConfig(cmd(['npx', '@anthropic-ai/claude-code', ...tail])), [], 'npx bare allowed');
  assert.deepEqual(validateConfig(cmd(['npx', '-y', '@anthropic-ai/claude-code', ...tail])), [], 'npx -y @anthropic-ai/claude-code -p --output-format json ... allowed');
  assert.deepEqual(validateConfig(cmd(['npx', '--yes', '@anthropic-ai/claude-code', ...tail])), [], 'npx --yes allowed');
  assert.deepEqual(validateConfig(cmd(['bunx', '@anthropic-ai/claude-code', ...tail])), [], 'bunx without flags allowed');
  assert.deepEqual(validateConfig(cmd(['pnpm', 'dlx', '@anthropic-ai/claude-code', ...tail])), [], 'pnpm dlx without flags allowed');
  assert.deepEqual(validateConfig(cmd(['node', '/opt/bin/claude.mjs', ...tail])), [], 'node without flags allowed');
  assert.deepEqual(validateConfig(cmd(['node', '--no-warnings', '/opt/node_modules/@anthropic-ai/claude-code/cli.js', ...tail])), [], 'node --no-warnings allowed');
  assert.deepEqual(validateConfig(cmd(['node', '--no-warnings', '/opt/bin/claude.mjs', ...tail])), [], 'node --no-warnings + claude.mjs allowed');
  // Disallowed wrapper flags (shell / code execution / module preloading / extra bunx flags).
  assert.ok(hasErr(cmd(['npx', '-c', 'claude --dangerously-skip-permissions', '@anthropic-ai/claude-code', ...tail]), /wrapper "npx" must not use "-c"/), 'npx -c refused');
  assert.ok(hasErr(cmd(['npx', '--call', 'evil', '@anthropic-ai/claude-code', ...tail]), /wrapper "npx" must not use "--call"/), 'npx --call refused');
  assert.ok(hasErr(cmd(['npx', '--call=evil', '@anthropic-ai/claude-code', ...tail]), /wrapper "npx" must not use "--call=evil"/), 'npx --call= refused');
  assert.ok(hasErr(cmd(['bunx', '--bun', '@anthropic-ai/claude-code', ...tail]), /wrapper "bunx" must not use "--bun"/), 'bunx takes no wrapper flags');
  assert.ok(hasErr(cmd(['pnpm', 'dlx', '--package=x', '@anthropic-ai/claude-code', ...tail]), /wrapper "pnpm dlx" must not take arguments/), 'pnpm dlx takes no extra flags');
  assert.ok(hasErr(cmd(['node', '-e', 'require("child_process")', 'claude', ...tail]), /wrapper "node" must not use "-e"/), 'node -e refused');
  assert.ok(hasErr(cmd(['node', '--eval', 'process.exit(0)', 'claude', ...tail]), /wrapper "node" must not use "--eval"/), 'node --eval refused');
  assert.ok(hasErr(cmd(['node', '--eval=1', 'claude', ...tail]), /wrapper "node" must not use "--eval=1"/), 'node --eval= refused');
  assert.ok(hasErr(cmd(['node', '--import', './x.mjs', 'claude', ...tail]), /wrapper "node" must not use "--import"/), 'node --import refused');
  assert.ok(hasErr(cmd(['node', '--import=./x.mjs', 'claude', ...tail]), /wrapper "node" must not use "--import=\.\/x\.mjs"/), 'node --import= refused');
  assert.ok(hasErr(cmd(['node', '--require', './x.js', 'claude', ...tail]), /wrapper "node" must not use "--require"/), 'node --require refused');
  assert.ok(hasErr(cmd(['node', '--require=./x.js', 'claude', ...tail]), /wrapper "node" must not use "--require=\.\/x\.js"/), 'node --require= refused');
  assert.ok(hasErr(cmd(['node', '-r', './x.js', 'claude', ...tail]), /wrapper "node" must not use "-r"/), 'node -r refused');
  assert.ok(hasErr(cmd(['sh', '-c', 'claude', ...tail]), /wrapper "sh" is not allowed/), 'unknown wrapper refused');
  // Disallowed Claude Code flags after allowed wrappers are still refused.
  assert.ok(hasErr(cmd(['npx', '-y', '@anthropic-ai/claude-code', '-p', '-c', ...tail.slice(1)]), /must not use -c/), 'npx -y still refuses -c after package');
  assert.ok(hasErr(cmd(['bunx', '@anthropic-ai/claude-code', ...tail, '-c']), /must not use -c/), 'bunx still refuses -c after package');
  assert.ok(hasErr(cmd(['node', '--no-warnings', '/opt/node_modules/@anthropic-ai/claude-code/cli.js', ...tail, '--continue']), /must not use --continue/), 'node wrapper still refuses disallowed claude flags');
  assert.ok(hasErr(cmd(['claude', '-c', '--model', 'claude', ...tail]), /must not use -c/), 'repeating claude later cannot skip flags after the first match');
});

test('new keys: allow_domains checked at load, human_exit_code, max_missing_tests, reset_on_new_head defaults to true', () => {
  assert.ok(hasErr(base({ sandbox: { egress_proxy: { allow_domains: ['registry.npmjs.org', 'evil.com:443'] } } }), /invalid domain "evil.com:443"/));
  assert.ok(hasErr(base({ sandbox: { egress_proxy: { allow_domains: ['*.example.com'] } } }), /invalid domain/));
  assert.ok(hasErr(base({ sandbox: { egress_proxy: { allow_domains: [] } } }), /non-empty/));
  assert.ok(hasErr(base({ sandbox: { egress_proxy: { allow_fake_ip_dns: 'yes' } } }), /allow_fake_ip_dns/));
  assert.deepEqual(validateConfig(base({ sandbox: { egress_proxy: { allow_domains: ['pypi.org'], allow_fake_ip_dns: true } } })), []);
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', steps: [['true']], human_exit_code: 0 }] }), /human_exit_code/));
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', type: 'junit', run: ['x', '{junit}'], human_exit_code: 3 }] }), /human_exit_code/));
  assert.deepEqual(validateConfig(repoWith({ checks: [{ id: 'a', steps: [['true']], human_exit_code: 3 }] })), []);
  assert.ok(hasErr(repoWith({ checks: [{ id: 'a', type: 'junit', run: ['x', '{junit}'], max_missing_tests: -1 }] }), /max_missing_tests/));
  assert.equal(normalizeConfig(base(), path.resolve('/tmp/x')).repos.app.reset_on_new_head, true);
  assert.equal(normalizeConfig(repoWith({ reset_on_new_head: false }), path.resolve('/tmp/x')).repos.app.reset_on_new_head, false);
});

test('normalizeConfig throws with every error listed; local paths resolve against the config dir', () => {
  assert.throws(() => normalizeConfig({ platform: 'nope' }), /invalid gate config:[\s\S]*platform[\s\S]*state_dir/);
  const dir = path.resolve('/tmp/cfgdir');
  const c = normalizeConfig({ platform: 'local', local: { pulls_file: 'p.json', outbox_file: 'o.jsonl' }, state_dir: 's', work_dir: 'w',
    repos: { demo: { base: 'main', gate_paths: [], clone_url: './repo', checks: [{ id: 'a', steps: [['x']] }] } } }, dir);
  assert.equal(c.repos.demo.clone_url, path.join(dir, 'repo'));
  assert.equal(c.local.pulls_file, path.join(dir, 'p.json'));
  assert.equal(c.local.outbox_file, path.join(dir, 'o.jsonl'));
});

test('globs: ** crosses directories, * does not, trailing / is a prefix', () => {
  assert.ok(globToRegExp('**/package.json').test('package.json'));
  assert.ok(globToRegExp('**/package.json').test('a/b/package.json'));
  assert.ok(!globToRegExp('src/*.js').test('src/a/b.js'));
  assert.ok(globToRegExp('src/*.js').test('src/b.js'));
  assert.ok(matchAny(['.github/'], '.github/workflows/ci.yml'));
  assert.ok(matchAny(['db/migrations/**'], 'db\\migrations\\001.sql'));
  assert.ok(!matchAny(['docs/'], 'src/docs.md'));
});

test('checkApplies honours when.changed', () => {
  assert.ok(checkApplies({ when: 'always' }, []));
  assert.ok(checkApplies({ when: { changed: ['**/*.py'] } }, ['app/x.py']));
  assert.ok(!checkApplies({ when: { changed: ['**/*.py'] } }, ['web/x.js']));
});

test('lock settings: positive numbers, heartbeat well inside the stale window, defaults filled', () => {
  assert.deepEqual(validateConfig(base({ lock: { stale_hours: 6, heartbeat_min: 10, alert_after_hours: 3 } })), []);
  assert.ok(hasErr(base({ lock: { alert_after_hours: 0 } }), /lock.alert_after_hours must be a positive number/));
  assert.ok(hasErr(base({ lock: { stale_hours: 0.1, heartbeat_min: 5 } }), /heartbeat_min must be at most a third/));
  assert.ok(hasErr(base({ lock: { bogus: 1 } }), /lock: unknown key bogus/));
  assert.deepEqual(normalizeConfig(base(), path.resolve('/tmp/x')).lock, { stale_hours: 4, heartbeat_min: 5, alert_after_hours: 4 });
});