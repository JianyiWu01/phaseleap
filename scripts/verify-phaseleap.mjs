#!/usr/bin/env node
// Self-test suite for PhaseLeap:
//   1) Open-source guard: structural leak patterns (user-profile paths, IPs, private keys, emails, token shapes)
//      + optional local plain-text denylist (.oss-denylist.local, git-ignored) over every file and file path;
//      the committed .oss-denylist must stay a comment-only template
//   2) Line-ending check (install.sh / *.mjs must be pure LF)
//   3) Config: defaults file matches built-in defaults, validation, installer rejects bad config
//   4) Installer: strict args, dry-run, idempotency, upgrade-overwrite, CODEX_HOME, Cursor .mdc, --uninstall,
//      custom config (id / prefix renaming)
//   5) git-guard.mjs dual protocol: bypass / false-positive matrix + real-repo push target resolution + custom config
//   6) session-preflight.mjs: unborn repo, detached HEAD, hooksPath variants, behind remote, stale FETCH_HEAD, custom config
// Everything runs inside a temp HOME with an isolated git config; nothing outside the temp dir is touched.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_ENV, DEFAULTS, LANG_ENV, validateConfig } from '../hooks/phaseleap-config.mjs';
import { BASELINE_AAABB92, countRuleItems, estimateTokens } from './rule-tokens.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BEGIN = `<!-- ${DEFAULTS.id}:begin -->`;
const PB_DIR = `.${DEFAULTS.id}`;

let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
  passed++;
}
const toPosix = (p) => p.replace(/\\/g, '/');

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1) Open-source guard
// ---------------------------------------------------------------------------
const DENYLIST_TEMPLATE = '.oss-denylist';
const LOCAL_DENYLIST = '.oss-denylist.local';

const activeLines = (text) =>
  text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));

// Real terms live only in the git-ignored local file; returns null when it does not exist.
function loadLocalDenylist() {
  const local = path.join(REPO_ROOT, LOCAL_DENYLIST);
  if (!fs.existsSync(local)) return null;
  return [...new Set(activeLines(fs.readFileSync(local, 'utf8')).map((s) => s.toLowerCase()))];
}

function denylistHits(text, terms) {
  const lower = text.toLowerCase();
  return terms.filter((term) => lower.includes(term));
}

function testOpenSourceGuard() {
  const files = walkFiles(REPO_ROOT).filter((f) => path.basename(f) !== LOCAL_DENYLIST);
  const rules = [
    { name: 'Windows user-profile path', re: /[A-Za-z]:[\\/]+Users[\\/]/i },
    { name: 'macOS user path', re: /\/Users\/[A-Za-z0-9._-]+\// },
    { name: 'Linux home path', re: /\/home\/[A-Za-z0-9._-]+\// },
    { name: 'IPv4 address', re: /\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/ },
    { name: 'Private key header', re: /BEGIN [A-Z ]*PRIVATE KEY/ },
    { name: 'Credentials file reference', re: /\.credentials\.json/ },
    { name: 'Email address', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
    { name: 'Token-looking secret', re: /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/ },
    { name: 'Section reference into an external CONTRIBUTING', re: /CONTRIBUTING(?:\.md)?\s*§/ },
  ];
  // The committed template must never carry real terms again (hashed or not).
  const template = path.join(REPO_ROOT, DENYLIST_TEMPLATE);
  assert(fs.existsSync(template), `${DENYLIST_TEMPLATE} template missing`);
  const templateActive = activeLines(fs.readFileSync(template, 'utf8'));
  assert(templateActive.length === 0, `${DENYLIST_TEMPLATE} must be comment-only; move real terms to ${LOCAL_DENYLIST}: ${templateActive.join(', ')}`);
  const ignored = activeLines(fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8'));
  assert(ignored.includes(LOCAL_DENYLIST), `${LOCAL_DENYLIST} must be listed in .gitignore`);
  const terms = loadLocalDenylist();
  const scanTerms = terms || [];
  const hits = [];
  for (const file of files) {
    const rel = toPosix(path.relative(REPO_ROOT, file));
    for (const term of denylistHits(rel, scanTerms)) hits.push(`${rel} [local denylist term in file path: ${term}]`);
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split(/\r?\n/);
    lines.forEach((line, idx) => {
      for (const rule of rules) {
        if (rule.re.test(line)) hits.push(`${rel}:${idx + 1} [${rule.name}] ${line.trim()}`);
      }
      for (const term of denylistHits(line, scanTerms)) hits.push(`${rel}:${idx + 1} [local denylist term: ${term}] ${line.trim()}`);
    });
  }
  assert(hits.length === 0, `Open-source guard failed:\n${hits.join('\n')}`);
  // Community files: reports go through the host's private channel, no personal contact details.
  const coc = fs.readFileSync(path.join(REPO_ROOT, 'CODE_OF_CONDUCT.md'), 'utf8');
  assert(/Contributor Covenant, version 2\.1/.test(coc), 'CODE_OF_CONDUCT.md must adopt Contributor Covenant 2.1');
  const sec = fs.readFileSync(path.join(REPO_ROOT, 'SECURITY.md'), 'utf8');
  assert(/private vulnerability reporting/i.test(sec), 'SECURITY.md must point to private vulnerability reporting');
  // The scanner itself must work: a listed term hits case-insensitively, a near miss does not.
  assert(denylistHits('x PROBE-Term y', ['probe-term']).length === 1 && denylistHits('x probe term y', ['probe-term']).length === 0, 'denylist scanner self-check failed');
  if (terms) {
    console.log(`[PASS] Open-source guard (${files.length} files x ${rules.length} patterns + ${terms.length} local denylist terms, 0 leaks)`);
  } else {
    console.log(`[PASS] Open-source guard (${files.length} files x ${rules.length} patterns, 0 leaks)`);
    console.log(`[INFO] No ${LOCAL_DENYLIST} found: only generic leak shapes were scanned. Put the names you must never publish in ${LOCAL_DENYLIST} (git-ignored, one term per line).`);
  }
}

// ---------------------------------------------------------------------------
// 2) Line endings
// ---------------------------------------------------------------------------
function testLineEndings() {
  const targets = [path.join(REPO_ROOT, 'install.sh'), ...walkFiles(REPO_ROOT).filter((f) => f.endsWith('.mjs'))];
  for (const f of targets) {
    assert(!fs.readFileSync(f).includes(0x0d), `${path.relative(REPO_ROOT, f)} contains CR (CRLF); must be pure LF`);
  }
  console.log(`[PASS] LF line endings (install.sh + ${targets.length - 1} .mjs)`);
}

// ---------------------------------------------------------------------------
// Sandbox helpers
// ---------------------------------------------------------------------------
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'phaseleap-test-'));
const gitCfg = path.join(tmpRoot, 'gitconfig');
fs.writeFileSync(gitCfg, '[user]\n\tname = phaseleap-test\n\temail = test\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = master\n');

function sandboxEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: gitCfg, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  delete env.CODEX_HOME;
  delete env[CONFIG_ENV];
  delete env[LANG_ENV];
  return { ...env, ...extra };
}

function run(args, { home, cwd, input, extraEnv } = {}) {
  return spawnSync(process.execPath, args, {
    cwd: cwd || tmpRoot,
    input,
    encoding: 'utf8',
    env: sandboxEnv(home || tmpRoot, extraEnv),
  });
}

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: sandboxEnv(tmpRoot) });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${r.stderr}`);
  return r.stdout.trim();
}

function snapshot(dir) {
  const out = {};
  for (const f of walkFiles(dir)) out[toPosix(path.relative(dir, f))] = fs.readFileSync(f, 'utf8');
  return out;
}

// Custom config used by the installer / git-guard / preflight customisation tests.
const CUSTOM = {
  id: 'acme-kit',
  prefix: 'acme-',
  mainBranch: 'trunk',
  remote: 'origin',
  protectedBranches: ['trunk', 'release/*'],
  hooksPath: '.husky',
  deployRefPrefixes: ['ship-'],
  fetchStaleHours: 2,
};
const customCfgFile = path.join(tmpRoot, 'custom.config.json');
fs.writeFileSync(customCfgFile, JSON.stringify(CUSTOM, null, 2));

// ---------------------------------------------------------------------------
// 3) Config
// ---------------------------------------------------------------------------
function testConfig() {
  const shipped = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'phaseleap.config.json'), 'utf8'));
  assert(JSON.stringify(shipped) === JSON.stringify({ ...DEFAULTS }), 'phaseleap.config.json must equal the built-in DEFAULTS');
  assert(validateConfig(shipped).length === 0, 'shipped config must validate');
  assert(validateConfig(CUSTOM).length === 0, `custom test config must validate: ${validateConfig(CUSTOM)}`);
  const bad = [{ prefix: '' }, { id: 'Bad Id' }, { language: 'fr' }, { language: '' }, { protectedBranches: 'main' }, { fetchStaleHours: 0 }, { typo: 1 }, { hooksPath: 'a b' }];
  for (const b of bad) assert(validateConfig(b).length > 0, `config ${JSON.stringify(b)} must be rejected`);

  const installer = path.join(REPO_ROOT, 'scripts', 'install-core.mjs');
  const home = path.join(tmpRoot, 'cfg-home');
  fs.mkdirSync(home);
  const badFile = path.join(tmpRoot, 'bad.config.json');
  fs.writeFileSync(badFile, JSON.stringify({ prefix: '' }));
  let r = run([installer, '--home', home, '--config', badFile], { home });
  assert(r.status === 2 && /prefix/.test(r.stderr), `installer must reject empty prefix: ${r.status} ${r.stderr}`);
  fs.writeFileSync(badFile, '{not json');
  r = run([installer, '--home', home, '--config', badFile], { home });
  assert(r.status === 2, 'installer must reject unparsable config');
  r = run([installer, '--home', home, '--config', path.join(tmpRoot, 'missing.json')], { home });
  assert(r.status === 2, 'installer must reject a missing --config file');
  assert(walkFiles(home).length === 0, 'config errors must not write files');
  console.log('[PASS] Config: shipped file == defaults, validation rejects bad values, installer refuses bad config');
}

// ---------------------------------------------------------------------------
// 4) Installer
// ---------------------------------------------------------------------------
function testInstaller() {
  // Use a copy of the repo as the installer source so we can simulate an upstream upgrade.
  const src = path.join(tmpRoot, 'src');
  fs.cpSync(REPO_ROOT, src, { recursive: true, filter: (p) => !p.includes(`${path.sep}.git${path.sep}`) && !p.endsWith(`${path.sep}.git`) && !p.endsWith(LOCAL_DENYLIST) });
  const installer = path.join(src, 'scripts', 'install-core.mjs');
  const home = path.join(tmpRoot, 'home');
  fs.mkdirSync(home, { recursive: true });
  const pb = path.join(home, PB_DIR);
  const inst = (args, extraEnv) => run([installer, '--home', home, ...args], { home, extraEnv });

  // --- strict args
  let r = inst(['--dryrun']);
  assert(r.status !== 0 && /unknown argument/.test(r.stderr), `unknown arg should fail: ${r.status} ${r.stderr}`);
  r = inst(['--client']);
  assert(r.status !== 0 && /missing value/.test(r.stderr), `--client without value should fail: ${r.stderr}`);
  r = inst(['--client', 'vscode']);
  assert(r.status !== 0, 'unknown client should fail');
  assert(walkFiles(home).length === 0, 'arg errors must not write files');

  // --- seed user's own config (must survive install + uninstall)
  const userClaudeMd = '# my rules\n- keep me\n';
  const userSettings = {
    model: 'user-choice',
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node ~/.claude/scripts/git-guard.mjs' }] }] },
  };
  fs.mkdirSync(path.join(home, '.claude', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), userClaudeMd);
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(userSettings, null, 2));
  fs.writeFileSync(path.join(home, '.claude', 'commands', 'commit.md'), 'user own commit command\n');
  fs.mkdirSync(path.join(pb, 'local'), { recursive: true });
  fs.writeFileSync(path.join(pb, 'local', 'lessons.local.md'), 'personal lesson\n');
  const seeded = snapshot(home);

  // --- dry-run writes nothing
  r = inst(['--client', 'all', '--dry-run']);
  assert(r.status === 0, `dry-run failed: ${r.stderr}`);
  assert(JSON.stringify(snapshot(home)) === JSON.stringify(seeded), 'dry-run modified files');

  // --- install twice (idempotent)
  r = inst(['--client', 'all']);
  assert(r.status === 0, `first install failed: ${r.stderr || r.stdout}`);
  const bakCount = () => walkFiles(home).filter((f) => /\.bak-\d{8}-\d{6}(-\d+)?$/.test(f)).length;
  const baks1 = bakCount();
  const afterFirst = snapshot(home);
  r = inst(['--client', 'all']);
  assert(r.status === 0, `second install failed: ${r.stderr}`);
  assert(!/\[(UPDATE|CREATE|BACKUP|COPY)\]/.test(r.stdout), `second install not idempotent:\n${r.stdout}`);
  assert(bakCount() === baks1, 'idempotent run created extra backups');
  const s2 = snapshot(home);
  delete s2[`${PB_DIR}/.manifest.json`];
  const s1 = { ...afterFirst };
  delete s1[`${PB_DIR}/.manifest.json`];
  assert(JSON.stringify(s1) === JSON.stringify(s2), 'second install changed files');

  // Installed config & default English rules
  const installedCfg = JSON.parse(fs.readFileSync(path.join(pb, 'phaseleap.config.json'), 'utf8'));
  assert(JSON.stringify(installedCfg) === JSON.stringify({ ...DEFAULTS }), 'installed phaseleap.config.json must equal the resolved config');
  const installedRuleFiles = fs.readdirSync(path.join(pb, 'rules')).sort();
  assert(
    JSON.stringify(installedRuleFiles) === JSON.stringify(['GLOBAL_RULES.md', 'LESSONS_STARTER.md']),
    `installed rules/ must contain only canonical filenames: ${installedRuleFiles.join(', ')}`
  );
  const defaultGlobal = fs.readFileSync(path.join(pb, 'rules', 'GLOBAL_RULES.md'), 'utf8');
  const defaultLessons = fs.readFileSync(path.join(pb, 'rules', 'LESSONS_STARTER.md'), 'utf8');
  assert(defaultGlobal.startsWith('# PhaseLeap Global Rules') && !defaultGlobal.includes('AI 高效研发工作法'), 'default install must install English GLOBAL_RULES.md');
  assert(defaultLessons.startsWith('# Lessons Starter') && !defaultLessons.includes('避坑起步库'), 'default install must install English LESSONS_STARTER.md');

  // Claude
  const claudeMd = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
  assert(claudeMd.startsWith(userClaudeMd), 'user CLAUDE.md content lost');
  assert(claudeMd.split(BEGIN).length === 2, 'CLAUDE.md block duplicated');
  assert(claudeMd.includes(`@~/${PB_DIR}/rules/GLOBAL_RULES.md`), `Claude import must use @~/${PB_DIR}`);
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert(settings.model === 'user-choice', 'user settings key lost');
  const pre = settings.hooks.PreToolUse.flatMap((g) => g.hooks.map((h) => h.command));
  assert(pre.includes('node ~/.claude/scripts/git-guard.mjs'), 'user same-name git-guard hook lost');
  assert(pre.filter((c) => c.includes(`${PB_DIR}/hooks/git-guard.mjs`)).length === 1, 'managed git-guard hook missing/duplicated (same-name personal hook must not block it)');
  const ss = settings.hooks.SessionStart.filter((g) => g.hooks.some((h) => h.command.includes(`${PB_DIR}/hooks/`)));
  assert(ss.length === 1 && ss[0].matcher.split('|').includes('compact'), 'SessionStart matcher must include compact');
  assert(fs.readFileSync(path.join(home, '.claude', 'commands', 'commit.md'), 'utf8') === 'user own commit command\n', 'user commit.md overwritten');
  for (const f of ['commands/team-commit.md', 'commands/team-commit-push-pr.md', 'agents/team-code-reviewer.md', 'skills/team-pg-rules/SKILL.md']) {
    assert(fs.existsSync(path.join(home, '.claude', f)), `Claude ${f} missing`);
  }
  // Antigravity
  const agyDir = path.join(home, '.gemini', 'config', 'plugins', DEFAULTS.id);
  const agyHooks = JSON.parse(fs.readFileSync(path.join(agyDir, 'hooks.json'), 'utf8'));
  assert(Array.isArray(agyHooks['git-guard']?.PreToolUse?.[0]?.hooks), 'AGY PreToolUse must stay grouped');
  assert(agyHooks['session-preflight']?.SessionStart?.[0]?.command, 'AGY SessionStart must stay flat');
  assert(JSON.parse(fs.readFileSync(path.join(agyDir, 'plugin.json'), 'utf8')).name === DEFAULTS.id, 'AGY plugin name must be the config id');
  assert(!fs.readFileSync(path.join(agyDir, 'rules', 'AGENTS.md'), 'utf8').includes('__PHASELEAP_HOME__'), 'AGY placeholder not replaced');
  for (const f of ['scripts/git-guard.mjs', 'scripts/session-preflight.mjs', 'scripts/phaseleap-config.mjs', 'phaseleap.config.json']) {
    assert(fs.existsSync(path.join(agyDir, f)), `AGY plugin ${f} missing`);
  }
  const skillsJson = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'skills.json'), 'utf8'));
  assert(skillsJson.entries.length === 1 && skillsJson.entries[0].path === toPosix(path.join(pb, 'workflows', 'skills')), `skills.json path must follow --home: ${JSON.stringify(skillsJson)}`);
  // Codex (CODEX_HOME unset -> <home>/.codex)
  const codexMd = fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8');
  assert(codexMd.split(BEGIN).length === 2 && codexMd.includes('git add -A'), 'Codex AGENTS.md must inline rules once');
  assert(!fs.existsSync(path.join(home, '.agents', 'AGENTS.md')), 'Codex rules must not go to ~/.agents/AGENTS.md');
  assert(fs.existsSync(path.join(home, '.agents', 'skills', 'team-pg-rules', 'SKILL.md')), 'Codex skill missing');
  // Cursor
  const mdc = fs.readFileSync(path.join(pb, 'cursor', `${DEFAULTS.id}.mdc`), 'utf8');
  assert(mdc.includes('alwaysApply: true') && mdc.includes('git add -A'), 'Cursor .mdc must inline core rules');
  for (const bad of [toPosix(home), home, toPosix(tmpRoot), '/Users/', '/home/']) assert(!mdc.includes(bad), `Cursor .mdc leaks path ${bad}`);
  assert(!/[A-Za-z]:[\\/]/.test(mdc), 'Cursor .mdc contains a drive-letter absolute path');
  console.log('[PASS] Installer: strict args, dry-run, 2x idempotent, namespacing, config/hooks/skills/Codex/Cursor placement');

  // --- CODEX_HOME honoured
  const customCodex = path.join(tmpRoot, 'custom-codex-home');
  r = inst(['--client', 'codex'], { CODEX_HOME: customCodex });
  assert(r.status === 0, `codex install with CODEX_HOME failed: ${r.stderr}`);
  assert(fs.readFileSync(path.join(customCodex, 'AGENTS.md'), 'utf8').includes(BEGIN), 'CODEX_HOME/AGENTS.md not written');
  r = inst(['--client', 'codex', '--uninstall'], { CODEX_HOME: customCodex });
  assert(r.status === 0 && !fs.existsSync(path.join(customCodex, 'AGENTS.md')), 'codex uninstall under CODEX_HOME failed');
  r = inst(['--client', 'codex']);
  assert(r.status === 0, 'codex reinstall failed');
  console.log('[PASS] Codex writes $CODEX_HOME/AGENTS.md (default ~/.codex)');

  // --- upgrade: tamper installed copies + change upstream source, rerun -> everything refreshed
  fs.writeFileSync(path.join(home, '.claude', 'commands', 'team-commit.md'), 'tampered\n');
  fs.writeFileSync(path.join(pb, 'rules', 'stale-old-file.md'), 'stale\n');
  const tamperedMd = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8').replace('## PhaseLeap', '## OLD BLOCK BODY');
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), tamperedMd);
  const st = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  for (const g of st.hooks.SessionStart) {
    if (g.hooks.some((h) => h.command.includes(`${PB_DIR}/hooks/`))) {
      g.matcher = 'startup|resume|clear';
      g.hooks[0].command = `node "${toPosix(pb)}/hooks/session-preflight.mjs"`;
    }
  }
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(st, null, 2));
  const marker = `UPGRADE-MARKER-${Date.now()}`;
  fs.appendFileSync(path.join(src, 'rules', 'GLOBAL_RULES.md'), `\n- ${marker}\n`);
  fs.appendFileSync(path.join(src, 'workflows', 'commands', 'team-commit.md'), `\n${marker}\n`);

  r = inst(['--client', 'all']);
  assert(r.status === 0, `upgrade install failed: ${r.stderr}`);
  assert(fs.readFileSync(path.join(pb, 'rules', 'GLOBAL_RULES.md'), 'utf8').includes(marker), 'core payload not upgraded');
  assert(!fs.existsSync(path.join(pb, 'rules', 'stale-old-file.md')), 'stale core file not cleared');
  assert(fs.existsSync(path.join(pb, 'phaseleap.config.json')), 'upgrade must keep the installed config');
  assert(fs.readFileSync(path.join(home, '.claude', 'commands', 'team-commit.md'), 'utf8').includes(marker), 'team command not refreshed');
  assert(fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8').includes(marker), 'Codex block not refreshed');
  assert(fs.readFileSync(path.join(pb, 'cursor', `${DEFAULTS.id}.mdc`), 'utf8').includes(marker), 'Cursor .mdc not refreshed');
  const md2 = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
  assert(!md2.includes('OLD BLOCK BODY') && md2.split(BEGIN).length === 2, 'CLAUDE.md block not replaced in place');
  const st2 = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  const ss2 = st2.hooks.SessionStart.filter((g) => g.hooks.some((h) => h.command.includes(`${PB_DIR}/hooks/`)));
  assert(ss2.length === 1 && ss2[0].matcher.includes('compact') && ss2[0].hooks[0].command.includes('--format claude'), 'managed hook not refreshed in place');
  assert(st2.hooks.PreToolUse.length === 2, 'PreToolUse groups changed unexpectedly');
  assert(bakCount() > baks1, 'changed settings/CLAUDE.md were not backed up');
  console.log('[PASS] Upgrade: rerun overwrites core/commands/blocks/hooks, clears stale files, backs up changed configs');

  // --- uninstall: clean rollback (only .bak-* backups may remain besides the user's own files)
  r = inst(['--client', 'all', '--uninstall']);
  assert(r.status === 0, `uninstall failed: ${r.stderr}`);
  const left = snapshot(home);
  for (const k of Object.keys(left)) if (/\.bak-\d{8}-\d{6}(-\d+)?$/.test(k)) delete left[k];
  const expected = {
    '.claude/CLAUDE.md': userClaudeMd,
    '.claude/commands/commit.md': 'user own commit command\n',
    [`${PB_DIR}/local/lessons.local.md`]: 'personal lesson\n',
  };
  const settingsLeft = JSON.parse(left['.claude/settings.json'] || 'null');
  delete left['.claude/settings.json'];
  assert(JSON.stringify(settingsLeft) === JSON.stringify(userSettings), `settings.json not restored: ${JSON.stringify(settingsLeft)}`);
  const sorted = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b))));
  assert(sorted(left) === sorted(expected), `uninstall left artifacts / content mismatch:\n${JSON.stringify(left, null, 1)}`);
  console.log('[PASS] --uninstall: user files intact, settings restored, no managed artifacts left (local/ kept)');

  // --- clean home: no backups of installer-created files, per-client cursor uninstall, empty dirs removed
  const home3 = path.join(tmpRoot, 'home-clean');
  fs.mkdirSync(home3);
  const pb3 = path.join(home3, PB_DIR);
  const inst3 = (args) => run([installer, '--home', home3, ...args], { home: home3 });
  const allEntries = (dir) => {
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        out.push(toPosix(path.relative(dir, full)) + (e.isDirectory() ? '/' : ''));
        if (e.isDirectory()) walk(full);
      }
    };
    walk(dir);
    return out;
  };
  const baks3 = () => walkFiles(home3).filter((f) => /\.bak-\d{8}-\d{6}(-\d+)?$/.test(f));
  r = inst3(['--client', 'all']);
  assert(r.status === 0, `clean install failed: ${r.stderr}`);
  // Upgrade an installer-created CLAUDE.md that holds only the managed block: refreshed without a backup.
  const cm3 = path.join(home3, '.claude', 'CLAUDE.md');
  fs.writeFileSync(cm3, fs.readFileSync(cm3, 'utf8').replace('## PhaseLeap', '## OLD BLOCK BODY'));
  r = inst3(['--client', 'all']);
  assert(r.status === 0 && !fs.readFileSync(cm3, 'utf8').includes('OLD BLOCK BODY'), 'clean-home block not refreshed');
  assert(baks3().length === 0, `installer-created files must not be backed up: ${baks3().join(', ')}`);
  // Cursor-only uninstall removes just the .mdc and leaves the other clients installed.
  const mdc3 = path.join(pb3, 'cursor', `${DEFAULTS.id}.mdc`);
  assert(fs.existsSync(mdc3), 'clean-home .mdc missing');
  r = inst3(['--client', 'cursor', '--uninstall']);
  assert(r.status === 0, `cursor uninstall failed: ${r.stderr}`);
  assert(!fs.existsSync(mdc3) && !fs.existsSync(path.join(pb3, 'cursor')), '--uninstall --client cursor must remove the .mdc');
  assert(fs.existsSync(cm3) && fs.existsSync(path.join(pb3, 'rules', 'GLOBAL_RULES.md')), 'cursor uninstall must not touch other clients / core');
  // User adds own text to an installer-created file: from then on it is backed up before changes.
  fs.appendFileSync(cm3, '\n# my own notes\n');
  r = inst3(['--client', 'claude', '--uninstall']);
  assert(r.status === 0 && fs.readFileSync(cm3, 'utf8').includes('# my own notes') && !fs.readFileSync(cm3, 'utf8').includes(BEGIN), 'claude uninstall must keep user text in created CLAUDE.md');
  assert(baks3().length === 1, `created file with user text must be backed up once: ${baks3().join(', ')}`);
  fs.rmSync(cm3);
  for (const b of baks3()) fs.rmSync(b);
  r = inst3(['--client', 'all', '--uninstall']);
  assert(r.status === 0, `clean full uninstall failed: ${r.stderr}`);
  const left3 = allEntries(home3);
  assert(left3.length === 0, `clean install + uninstall must leave nothing behind (no .bak-*, no empty dirs): ${left3.join(', ')}`);
  console.log('[PASS] Clean home: no backups of installer-created files, --client cursor uninstall, empty dirs removed');

  // --- custom config: id / prefix renaming end to end
  const home2 = path.join(tmpRoot, 'home-custom');
  fs.mkdirSync(home2);
  const inst2 = (args) => run([installer, '--home', home2, '--config', customCfgFile, ...args], { home: home2 });
  r = inst2(['--client', 'all']);
  assert(r.status === 0, `custom-config install failed: ${r.stderr || r.stdout}`);
  r = inst2(['--client', 'all']);
  assert(!/\[(UPDATE|CREATE|BACKUP|COPY)\]/.test(r.stdout), `custom-config reinstall not idempotent:\n${r.stdout}`);
  const pb2 = path.join(home2, `.${CUSTOM.id}`);
  assert(!fs.existsSync(path.join(home2, PB_DIR)), 'custom id must not create the default payload dir');
  assert(JSON.parse(fs.readFileSync(path.join(pb2, 'phaseleap.config.json'), 'utf8')).hooksPath === '.husky', 'custom config not installed');
  for (const f of ['commands/acme-commit.md', 'commands/acme-commit-push-pr.md', 'commands/acme-prune-gone.md', 'agents/acme-code-reviewer.md', 'skills/acme-pg-rules/SKILL.md']) {
    assert(fs.existsSync(path.join(home2, '.claude', f)), `custom prefix: ${f} missing`);
  }
  assert(!fs.existsSync(path.join(home2, '.claude', 'commands', 'team-commit.md')), 'custom prefix must not install team-* files');
  const skill2 = fs.readFileSync(path.join(home2, '.claude', 'skills', 'acme-pg-rules', 'SKILL.md'), 'utf8');
  assert(/^name: acme-pg-rules$/m.test(skill2), 'frontmatter name not renamed');
  const pr2 = fs.readFileSync(path.join(home2, '.claude', 'commands', 'acme-commit-push-pr.md'), 'utf8');
  assert(pr2.includes('acme-commit') && !/(?<![A-Za-z0-9_-])team-[a-z]/.test(pr2), 'cross-references not renamed');
  assert(fs.existsSync(path.join(home2, '.agents', 'skills', 'acme-pg-rules', 'SKILL.md')), 'Codex custom-prefix skill missing');
  const md3 = fs.readFileSync(path.join(home2, '.claude', 'CLAUDE.md'), 'utf8');
  assert(md3.includes(`<!-- ${CUSTOM.id}:begin -->`) && md3.includes(`/.${CUSTOM.id}/rules/GLOBAL_RULES.md`), 'custom id marker/import missing');
  const gl3 = fs.readFileSync(path.join(pb2, 'rules', 'GLOBAL_RULES.md'), 'utf8');
  assert(gl3.includes(`~/.${CUSTOM.id}/local/`) && !gl3.includes(`~/${PB_DIR}/`), 'payload docs must point at the custom id dir');
  const st3 = JSON.parse(fs.readFileSync(path.join(home2, '.claude', 'settings.json'), 'utf8'));
  assert(st3.hooks.PreToolUse[0].hooks[0].command.includes(`.${CUSTOM.id}/hooks/git-guard.mjs`), 'custom id hook path missing');
  const agy2 = path.join(home2, '.gemini', 'config', 'plugins', CUSTOM.id);
  assert(JSON.parse(fs.readFileSync(path.join(agy2, 'phaseleap.config.json'), 'utf8')).prefix === 'acme-', 'AGY plugin config missing');
  assert(fs.existsSync(path.join(pb2, 'cursor', `${CUSTOM.id}.mdc`)), 'custom .mdc name missing');
  r = inst2(['--client', 'all', '--uninstall']);
  assert(r.status === 0, `custom uninstall failed: ${r.stderr}`);
  const left2 = fs.readdirSync(home2);
  assert(left2.length === 0, `custom uninstall left files or dirs: ${left2.join(', ')}`);
  console.log('[PASS] Custom config: id dir/marker/plugin/.mdc, prefix renames files+dirs+frontmatter+refs, clean uninstall');

  // --- language selection: --lang zh-CN, config language, CLI precedence, invalid language errors
  const homeLangErr = path.join(tmpRoot, 'home-lang-err');
  fs.mkdirSync(homeLangErr);
  r = run([installer, '--home', homeLangErr, '--lang', 'fr'], { home: homeLangErr });
  assert(r.status === 2 && /unknown language/.test(r.stderr), `invalid --lang must fail with exit 2: ${r.status} ${r.stderr}`);
  r = run([installer, '--home', homeLangErr, '--lang'], { home: homeLangErr });
  assert(r.status === 2 && /missing value/.test(r.stderr), `--lang without value must fail with exit 2: ${r.status} ${r.stderr}`);
  const badLangCfg = path.join(tmpRoot, 'bad-lang.config.json');
  fs.writeFileSync(badLangCfg, JSON.stringify({ language: 'ja' }));
  r = run([installer, '--home', homeLangErr, '--config', badLangCfg], { home: homeLangErr });
  assert(r.status === 2 && /language/.test(r.stderr), `invalid config language must fail with exit 2: ${r.status} ${r.stderr}`);
  assert(walkFiles(homeLangErr).length === 0, 'invalid language errors must not write files');

  // --lang zh-CN installs Chinese under canonical filenames + idempotent + clean uninstall
  const homeZh = path.join(tmpRoot, 'home-zh');
  fs.mkdirSync(homeZh);
  const pbZh = path.join(homeZh, PB_DIR);
  const instZh = (args) => run([installer, '--home', homeZh, ...args], { home: homeZh });
  r = instZh(['--client', 'all', '--lang', 'zh-CN']);
  assert(r.status === 0, `--lang zh-CN install failed: ${r.stderr || r.stdout}`);
  assert(JSON.stringify(fs.readdirSync(path.join(pbZh, 'rules')).sort()) === JSON.stringify(['GLOBAL_RULES.md', 'LESSONS_STARTER.md']), 'zh-CN install must keep canonical rule filenames');
  assert(fs.readFileSync(path.join(pbZh, 'rules', 'GLOBAL_RULES.md'), 'utf8').includes('AI 高效研发工作法'), '--lang zh-CN must install Chinese GLOBAL_RULES.md');
  assert(fs.readFileSync(path.join(pbZh, 'rules', 'LESSONS_STARTER.md'), 'utf8').includes('避坑起步库'), '--lang zh-CN must install Chinese LESSONS_STARTER.md');
  assert(fs.readFileSync(path.join(homeZh, '.claude', 'CLAUDE.md'), 'utf8').includes(`@~/${PB_DIR}/rules/GLOBAL_RULES.md`), 'zh-CN Claude import path must stay unchanged');
  assert(fs.readFileSync(path.join(homeZh, '.codex', 'AGENTS.md'), 'utf8').includes('开工先勘察'), '--lang zh-CN Codex AGENTS.md must inline Chinese rules');
  assert(fs.readFileSync(path.join(pbZh, 'cursor', `${DEFAULTS.id}.mdc`), 'utf8').includes('开工先勘察'), '--lang zh-CN Cursor .mdc must inline Chinese rules');
  assert(fs.readFileSync(path.join(homeZh, '.gemini', 'config', 'plugins', DEFAULTS.id, 'rules', 'AGENTS.md'), 'utf8').includes('Antigravity 插件入口'), '--lang zh-CN AGY entry must be Chinese');
  assert(JSON.parse(fs.readFileSync(path.join(pbZh, 'phaseleap.config.json'), 'utf8')).language === 'zh-CN', 'installed config must record language zh-CN');
  r = instZh(['--client', 'all', '--lang', 'zh-CN']);
  assert(r.status === 0 && !/\[(UPDATE|CREATE|BACKUP|COPY)\]/.test(r.stdout), `--lang zh-CN reinstall not idempotent:\n${r.stdout}`);
  r = instZh(['--client', 'all', '--uninstall']);
  assert(r.status === 0 && fs.readdirSync(homeZh).length === 0, 'zh-CN uninstall must leave clean home');

  // Config language takes effect; CLI --lang overrides config language
  const zhCfgFile = path.join(tmpRoot, 'zh.config.json');
  fs.writeFileSync(zhCfgFile, JSON.stringify({ language: 'zh-CN' }));
  const homeCfgLang = path.join(tmpRoot, 'home-cfg-lang');
  fs.mkdirSync(homeCfgLang);
  const pbCfgLang = path.join(homeCfgLang, PB_DIR);
  r = run([installer, '--home', homeCfgLang, '--client', 'all', '--config', zhCfgFile], { home: homeCfgLang });
  assert(r.status === 0, `config language zh-CN install failed: ${r.stderr}`);
  assert(fs.readFileSync(path.join(pbCfgLang, 'rules', 'GLOBAL_RULES.md'), 'utf8').includes('AI 高效研发工作法'), 'config language zh-CN must take effect');
  assert(fs.readFileSync(path.join(homeCfgLang, '.codex', 'AGENTS.md'), 'utf8').includes('开工先勘察'), 'config language zh-CN must apply to Codex');
  r = run([installer, '--home', homeCfgLang, '--client', 'all', '--config', zhCfgFile, '--lang', 'en'], { home: homeCfgLang });
  assert(r.status === 0, `CLI --lang en override failed: ${r.stderr}`);
  const overriddenGlobal = fs.readFileSync(path.join(pbCfgLang, 'rules', 'GLOBAL_RULES.md'), 'utf8');
  assert(overriddenGlobal.startsWith('# PhaseLeap Global Rules') && !overriddenGlobal.includes('AI 高效研发工作法'), 'CLI --lang en must override config language zh-CN');
  assert(JSON.parse(fs.readFileSync(path.join(pbCfgLang, 'phaseleap.config.json'), 'utf8')).language === 'en', 'CLI --lang en must be reflected in installed config');
  assert(fs.readFileSync(path.join(homeCfgLang, '.gemini', 'config', 'plugins', DEFAULTS.id, 'rules', 'AGENTS.md'), 'utf8').includes('Antigravity Plugin Entry'), 'CLI --lang en must apply to AGY entry');

  // Upgrade language preservation: zh-CN stays zh-CN without --lang, explicit --lang switches with notice,
  // and switching languages in the same HOME still uninstalls cleanly.
  const homeKeepLang = path.join(tmpRoot, 'home-keep-lang');
  fs.mkdirSync(homeKeepLang);
  const pbKeep = path.join(homeKeepLang, PB_DIR);
  const instKeep = (args) => run([installer, '--home', homeKeepLang, ...args], { home: homeKeepLang });
  r = instKeep(['--client', 'all', '--lang', 'zh-CN']);
  assert(r.status === 0, `keep-lang initial zh-CN install failed: ${r.stderr}`);
  r = instKeep(['--client', 'all']);
  assert(r.status === 0, `keep-lang upgrade without --lang failed: ${r.stderr}`);
  assert(!/\[(UPDATE|CREATE|BACKUP|COPY)\]/.test(r.stdout), `keep-lang upgrade without --lang must stay idempotent:\n${r.stdout}`);
  assert(!/Switching rule language/.test(r.stdout), `keep-lang upgrade must not report a language switch:\n${r.stdout}`);
  assert(JSON.parse(fs.readFileSync(path.join(pbKeep, 'phaseleap.config.json'), 'utf8')).language === 'zh-CN', 'upgrade without --lang must preserve installed language zh-CN');
  assert(fs.readFileSync(path.join(pbKeep, 'rules', 'GLOBAL_RULES.md'), 'utf8').includes('AI 高效研发工作法'), 'upgrade without --lang must keep Chinese GLOBAL_RULES.md');
  r = instKeep(['--client', 'all', '--lang', 'en']);
  assert(r.status === 0, `keep-lang switch to en failed: ${r.stderr}`);
  assert(/Switching rule language:\s*zh-CN\s*->\s*en/.test(r.stdout), `switching zh-CN -> en must log notice:\n${r.stdout}`);
  assert(JSON.parse(fs.readFileSync(path.join(pbKeep, 'phaseleap.config.json'), 'utf8')).language === 'en', 'explicit --lang en must update installed config language');
  assert(fs.readFileSync(path.join(pbKeep, 'rules', 'GLOBAL_RULES.md'), 'utf8').startsWith('# PhaseLeap Global Rules'), 'explicit --lang en must switch GLOBAL_RULES.md to English');
  r = instKeep(['--client', 'all', '--lang', 'zh-CN']);
  assert(r.status === 0, `keep-lang switch back to zh-CN failed: ${r.stderr}`);
  assert(/Switching rule language:\s*en\s*->\s*zh-CN/.test(r.stdout), `switching en -> zh-CN must log notice:\n${r.stdout}`);
  assert(fs.readFileSync(path.join(pbKeep, 'rules', 'GLOBAL_RULES.md'), 'utf8').includes('AI 高效研发工作法'), 'switching back to zh-CN must restore Chinese rules');
  r = instKeep(['--client', 'all', '--uninstall']);
  assert(r.status === 0, `post-switch uninstall failed: ${r.stderr}`);
  const leftKeep = allEntries(homeKeepLang);
  assert(leftKeep.length === 0, `uninstall after language switches must leave empty HOME: ${leftKeep.join(', ')}`);

  // Legacy install (pre-i18n: neither installed config nor manifest has a language field, rules are Chinese) ->
  // keeps zh-CN with notice on bare upgrade, and explicit --lang en switches to English.
  const homeLegacy = path.join(tmpRoot, 'home-legacy-lang');
  fs.mkdirSync(homeLegacy);
  const pbLegacy = path.join(homeLegacy, PB_DIR);
  const instLegacy = (args) => run([installer, '--home', homeLegacy, ...args], { home: homeLegacy });
  r = instLegacy(['--client', 'all', '--lang', 'zh-CN']);
  assert(r.status === 0, `legacy setup install failed: ${r.stderr}`);
  const legacyCfgPath = path.join(pbLegacy, 'phaseleap.config.json');
  const legacyCfg = JSON.parse(fs.readFileSync(legacyCfgPath, 'utf8'));
  delete legacyCfg.language;
  fs.writeFileSync(legacyCfgPath, JSON.stringify(legacyCfg, null, 2) + '\n', 'utf8');
  const legacyManifestPath = path.join(pbLegacy, '.manifest.json');
  const legacyManifest = JSON.parse(fs.readFileSync(legacyManifestPath, 'utf8'));
  delete legacyManifest.language;
  fs.writeFileSync(legacyManifestPath, JSON.stringify(legacyManifest, null, 2) + '\n', 'utf8');
  r = instLegacy(['--client', 'all']);
  assert(r.status === 0, `legacy bare upgrade failed: ${r.stderr}`);
  assert(r.stdout.includes('keeping zh-CN; pass --lang en to switch'), `legacy upgrade must print keeping zh-CN notice:\n${r.stdout}`);
  assert(fs.readFileSync(path.join(pbLegacy, 'rules', 'GLOBAL_RULES.md'), 'utf8').includes('AI 高效研发工作法'), 'legacy bare upgrade must keep Chinese GLOBAL_RULES.md');
  assert(JSON.parse(fs.readFileSync(legacyCfgPath, 'utf8')).language === 'zh-CN', 'legacy upgrade must persist language zh-CN');
  assert(JSON.parse(fs.readFileSync(legacyManifestPath, 'utf8')).language === 'zh-CN', 'legacy upgrade must persist language zh-CN in manifest');
  r = instLegacy(['--client', 'all']);
  assert(r.status === 0 && !/\[(UPDATE|CREATE|BACKUP|COPY)\]/.test(r.stdout), `post-legacy rerun must be idempotent:\n${r.stdout}`);
  assert(!r.stdout.includes('keeping zh-CN; pass --lang en to switch'), 'legacy notice must not repeat after language is recorded');
  r = instLegacy(['--client', 'all', '--lang', 'en']);
  assert(r.status === 0, `legacy explicit --lang en switch failed: ${r.stderr}`);
  assert(/Switching rule language:\s*zh-CN\s*->\s*en/.test(r.stdout), `legacy switch to en must log notice:\n${r.stdout}`);
  assert(fs.readFileSync(path.join(pbLegacy, 'rules', 'GLOBAL_RULES.md'), 'utf8').startsWith('# PhaseLeap Global Rules'), 'legacy explicit --lang en must switch rules to English');
  assert(JSON.parse(fs.readFileSync(legacyCfgPath, 'utf8')).language === 'en', 'legacy switch must record language en');
  assert(JSON.parse(fs.readFileSync(legacyManifestPath, 'utf8')).language === 'en', 'legacy switch must record language en in manifest');
  r = instLegacy(['--client', 'all', '--uninstall']);
  assert(r.status === 0 && allEntries(homeLegacy).length === 0, 'legacy home uninstall must leave empty HOME');

  // Broken/missing/invalid/empty installed config after an en install must stay en (never misclassified as legacy zh-CN),
  // both when manifest records language (priority 1) and when manifest lacks language (priority 3: rules content inspection).
  const homeBroken = path.join(tmpRoot, 'home-broken-cfg-lang');
  fs.mkdirSync(homeBroken);
  const pbBroken = path.join(homeBroken, PB_DIR);
  const instBroken = (args) => run([installer, '--home', homeBroken, ...args], { home: homeBroken });
  r = instBroken(['--client', 'all']);
  assert(r.status === 0, `broken-cfg initial en install failed: ${r.stderr}`);
  const brokenCfgPath = path.join(pbBroken, 'phaseleap.config.json');
  const brokenManifestPath = path.join(pbBroken, '.manifest.json');
  assert(JSON.parse(fs.readFileSync(brokenManifestPath, 'utf8')).language === 'en', 'en install must record language en in manifest');
  const breakCases = [
    ['corrupt JSON', () => fs.writeFileSync(brokenCfgPath, '{ not json', 'utf8')],
    ['deleted', () => fs.rmSync(brokenCfgPath, { force: true })],
    ['invalid language ja', () => fs.writeFileSync(brokenCfgPath, JSON.stringify({ language: 'ja' }), 'utf8')],
    ['empty file', () => fs.writeFileSync(brokenCfgPath, '', 'utf8')],
  ];
  for (const stripManifest of [false, true]) {
    for (const [label, corrupt] of breakCases) {
      corrupt();
      if (stripManifest) {
        const m = JSON.parse(fs.readFileSync(brokenManifestPath, 'utf8'));
        delete m.language;
        fs.writeFileSync(brokenManifestPath, JSON.stringify(m, null, 2) + '\n', 'utf8');
      }
      r = instBroken(['--client', 'all']);
      const tag = `${label} (manifest ${stripManifest ? 'without lang' : 'with lang'})`;
      assert(r.status === 0, `en rerun with ${tag} failed: ${r.stderr}`);
      assert(r.stdout.includes('Lang   : en'), `en rerun with ${tag} must keep en:\n${r.stdout}`);
      assert(!r.stdout.includes('keeping zh-CN') && !r.stdout.includes('Switching rule language'), `en rerun with ${tag} must not print legacy/switch notice:\n${r.stdout}`);
      const g = fs.readFileSync(path.join(pbBroken, 'rules', 'GLOBAL_RULES.md'), 'utf8');
      assert(g.startsWith('# PhaseLeap Global Rules') && !g.includes('AI 高效研发工作法'), `en rerun with ${tag} must keep English GLOBAL_RULES.md`);
      assert(JSON.parse(fs.readFileSync(brokenCfgPath, 'utf8')).language === 'en', `en rerun with ${tag} must restore config language en`);
      assert(JSON.parse(fs.readFileSync(brokenManifestPath, 'utf8')).language === 'en', `en rerun with ${tag} must record manifest language en`);
    }
  }
  r = instBroken(['--client', 'all', '--uninstall']);
  assert(r.status === 0 && allEntries(homeBroken).length === 0, 'broken-cfg home uninstall must leave empty HOME');

  // Corrupt manifest falls back to installed config language (priority 2) without printing legacy notice.
  const homeCorruptManifest = path.join(tmpRoot, 'home-corrupt-manifest');
  fs.mkdirSync(homeCorruptManifest);
  const pbCorruptManifest = path.join(homeCorruptManifest, PB_DIR);
  const instCorruptManifest = (args) => run([installer, '--home', homeCorruptManifest, ...args], { home: homeCorruptManifest });
  r = instCorruptManifest(['--client', 'all', '--lang', 'zh-CN']);
  assert(r.status === 0, `corrupt-manifest setup zh-CN failed: ${r.stderr}`);
  fs.writeFileSync(path.join(pbCorruptManifest, '.manifest.json'), '{ not json', 'utf8');
  r = instCorruptManifest(['--client', 'all']);
  assert(r.status === 0 && r.stdout.includes('Lang   : zh-CN'), `corrupt manifest must fall back to installed config zh-CN:\n${r.stdout}`);
  assert(!r.stdout.includes('keeping zh-CN'), `installed config zh-CN fallback must not print legacy notice:\n${r.stdout}`);
  assert(JSON.parse(fs.readFileSync(path.join(pbCorruptManifest, '.manifest.json'), 'utf8')).language === 'zh-CN', 'corrupt manifest must be rewritten with language zh-CN');

  console.log('[PASS] Language selection: default en, --lang zh-CN, config/CLI/installed precedence, legacy keep zh-CN, switch + clean uninstall');
}

// ---------------------------------------------------------------------------
// 4b) Rule footprint & conciseness budget
// ---------------------------------------------------------------------------
function testRuleFootprint() {
  const enGlobal = fs.readFileSync(path.join(REPO_ROOT, 'rules', 'GLOBAL_RULES.md'), 'utf8');
  const zhGlobal = fs.readFileSync(path.join(REPO_ROOT, 'rules', 'GLOBAL_RULES.zh-CN.md'), 'utf8');
  const enTokens = estimateTokens(enGlobal);
  const zhTokens = estimateTokens(zhGlobal);
  const enRuleCount = countRuleItems(enGlobal);
  assert(enTokens < zhTokens, `English GLOBAL_RULES est. tokens (${enTokens}) must be < zh-CN (${zhTokens})`);
  assert(enTokens < BASELINE_AAABB92.estTokens, `English GLOBAL_RULES est. tokens (${enTokens}) must be < aaabb92 baseline (${BASELINE_AAABB92.estTokens})`);
  assert(enRuleCount >= 1 && enRuleCount <= 14, `English GLOBAL_RULES must have 1..14 numbered rules, got ${enRuleCount}`);
  const r = run([path.join(REPO_ROOT, 'scripts', 'rule-tokens.mjs')]);
  assert(r.status === 0 && r.stdout.includes('rules/GLOBAL_RULES.md') && r.stdout.includes('rules/GLOBAL_RULES.zh-CN.md'), `rule-tokens.mjs failed: ${r.status} ${r.stderr}`);
  console.log(`[PASS] Rule footprint: en=${enTokens} est. tokens (${enRuleCount} rules) < zh-CN=${zhTokens} & baseline=${BASELINE_AAABB92.estTokens}`);
}

// ---------------------------------------------------------------------------
// 5) git-guard
// ---------------------------------------------------------------------------
function guard(gitGuard, cmd, cwd, extraEnv) {
  const ra = run([gitGuard, '--format', 'antigravity'], {
    input: JSON.stringify({ hookEventName: 'PreToolUse', cwd, toolCall: { name: 'run_command', args: { CommandLine: cmd } } }),
    extraEnv,
  });
  assert(ra.status === 0, `AGY git-guard exit ${ra.status}: ${ra.stderr}`);
  const agyJson = JSON.parse(ra.stdout);
  const agy = agyJson.decision;
  const rc = run([gitGuard, '--format', 'claude'], { input: JSON.stringify({ cwd, tool_input: { command: cmd } }), extraEnv });
  assert(rc.status === 0, `Claude git-guard exit ${rc.status}`);
  const claudeJson = rc.stdout.trim() ? JSON.parse(rc.stdout) : null;
  const claude = claudeJson ? claudeJson.hookSpecificOutput.permissionDecision : 'allow';
  return {
    agy,
    claude,
    agyReason: agyJson.reason || '',
    claudeReason: claudeJson ? claudeJson.hookSpecificOutput.permissionDecisionReason || '' : '',
    stderr: ra.stderr + rc.stderr,
  };
}

function makeRepoWithOrigin(name, branch = 'master') {
  const bare = path.join(tmpRoot, `${name}-origin.git`);
  const repo = path.join(tmpRoot, name);
  git(tmpRoot, 'init', '--bare', '-b', branch, bare);
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', branch);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'push', '-q', '-u', 'origin', branch);
  return { repo, bare };
}

const EXPECT = { allow: ['allow', 'allow'], deny: ['deny', 'deny'], ask: ['force_ask', 'ask'] };

function testGitGuard() {
  const gitGuard = path.join(REPO_ROOT, 'hooks', 'git-guard.mjs');
  const nonRepo = path.join(tmpRoot, 'not-a-repo');
  fs.mkdirSync(nonRepo, { recursive: true });

  const staticCases = [
    ['status', 'git status --short', 'allow'],
    ['feat push explicit', 'git push -u origin feat/invoice', 'allow'],
    ['feat/master-plan explicit', 'git push -u origin feat/master-plan', 'allow'],
    ['add specific', 'git add src/a.py src/b.py', 'allow'],
    ['commit msg mentions add -A', 'git commit -m "do not use git add -A"', 'allow'],
    ['commit msg mentions -a', "git commit -m 'fix -a flag; git add .'", 'allow'],
    ['multi-line ls -A', 'git add a.py\nls -A', 'allow'],
    ['commit -ma (message "a")', 'git commit -ma', 'allow'],
    ['push dry-run -n', 'git push -n origin feat/x', 'allow'],
    ['add -A', 'git add -A', 'deny'],
    ['add --all', 'git add --all', 'deny'],
    ['add .', 'git add .', 'deny'],
    ['add -- .', 'git add -- .', 'deny'],
    ['add :/', 'git add :/', 'deny'],
    ['add -u', 'git add -u', 'deny'],
    ['add --update', 'git add --update', 'deny'],
    ['add -Av', 'git add -Av', 'deny'],
    ['add -v .', 'git add -v .', 'deny'],
    ['stage -A', 'git stage -A', 'deny'],
    ['-C add -A', 'git -C repo add -A', 'deny'],
    ['-c add -A', 'git -c core.quotepath=off add -A', 'deny'],
    ['--git-dir add -A', 'git --git-dir=.git --work-tree . add -A', 'deny'],
    ['PS call operator', '& git add -A', 'deny'],
    ['chained after cd', 'cd repo && git add .', 'deny'],
    ['commit -am', 'git commit -am "wip"', 'deny'],
    ['commit -qa', 'git commit -qa', 'deny'],
    ['commit -va', 'git commit -va', 'deny'],
    ['commit -sam', 'git commit -sam "x"', 'deny'],
    ['commit --all', 'git commit --all -m x', 'deny'],
    ['commit --no-verify', 'git commit --no-verify -m x', 'ask'],
    ['commit -n', 'git commit -n -m x', 'ask'],
    ['push --no-verify', 'git push --no-verify origin feat/x', 'ask'],
    ['push master', 'git push origin master', 'ask'],
    ['push main', 'git push origin main', 'ask'],
    ['push HEAD:master', 'git push origin HEAD:master', 'ask'],
    ['push refs/heads/main', 'git push origin feat/x:refs/heads/main', 'ask'],
    ['push master 2>&1', 'git push origin master 2>&1', 'ask'],
    ['force push', 'git push --force origin feat/x', 'ask'],
    ['force-with-lease', 'git push --force-with-lease=feat/x origin feat/x', 'ask'],
    ['push -fu', 'git push -fu origin feat/x', 'ask'],
    ['push -uf', 'git push -uf origin feat/x', 'ask'],
    ['+refspec', 'git push origin +feat/x', 'ask'],
    ['delete', 'git push origin --delete feat/x', 'ask'],
    [':refspec', 'git push origin :feat/x', 'ask'],
    ['push --tags', 'git push --tags', 'ask'],
    ['deploy tag', 'git push origin deploy-v1-test', 'ask'],
    ['refs/tags', 'git push origin refs/tags/v1', 'ask'],
    ['variable refspec', 'git push origin "$DEPLOY_TAG"', 'ask'],
    ['bare push outside repo (fail-safe)', 'git push', 'ask'],
    ['bash -c add -A', 'bash -c "git add -A"', 'deny'],
    ['sh -lc commit -am', "sh -lc 'cd x && git commit -am wip'", 'deny'],
    ['pwsh -Command force push', 'pwsh -NoProfile -Command "git push --force origin feat/x"', 'ask'],
    ['cmd /c status', 'cmd /c "git status"', 'allow'],
    ['-c core.hooksPath bypass', 'git -c core.hooksPath=/dev/null commit -m x', 'ask'],
    ['config hooksPath elsewhere', 'git config core.hooksPath /tmp/nohooks', 'ask'],
    ['config --unset hooksPath', 'git config --unset core.hooksPath', 'ask'],
    ['config hooksPath .githooks', 'git config core.hooksPath .githooks', 'allow'],
    ['config hooksPath ./.githooks/', 'git config core.hooksPath ./.githooks/', 'allow'],
    ['config get hooksPath', 'git config --get core.hooksPath', 'allow'],
  ];
  for (const [label, cmd, exp] of staticCases) {
    const got = guard(gitGuard, cmd, nonRepo);
    assert(got.agy === EXPECT[exp][0] && got.claude === EXPECT[exp][1], `git-guard [${label}] ${JSON.stringify(cmd)}: expected ${exp}, got AGY=${got.agy} Claude=${got.claude}`);
  }

  // Real repo: resolve bare push / HEAD targets
  const { repo } = makeRepoWithOrigin('guard-repo');
  const repoCases = [];
  const check = (label, cmd, exp) => {
    const got = guard(gitGuard, cmd, repo);
    assert(got.agy === EXPECT[exp][0] && got.claude === EXPECT[exp][1], `git-guard repo [${label}]: expected ${exp}, got AGY=${got.agy} Claude=${got.claude}`);
    repoCases.push(label);
  };
  check('bare push on master', 'git push', 'ask');
  {
    const got = guard(gitGuard, `cd "${repo}" && git push`, nonRepo);
    assert(got.agy === 'force_ask' && got.claude === 'ask', `cd <repo> && git push from elsewhere must resolve in <repo>: AGY=${got.agy}`);
    repoCases.push('cd repo && bare push');
  }
  check('push origin HEAD on master', 'git push origin HEAD', 'ask');
  check('push -u origin HEAD on master', 'git push -u origin HEAD', 'ask');
  git(repo, 'checkout', '-q', '-b', 'feat/master-plan');
  git(repo, 'push', '-q', '-u', 'origin', 'feat/master-plan');
  check('bare push on feat/master-plan', 'git push', 'allow');
  check('push origin HEAD on feat/master-plan', 'git push origin HEAD', 'allow');
  check('push HEAD:master from feat', 'git push origin HEAD:master', 'ask');
  // feat branch tracking origin/master + push.default=upstream -> bare push writes master
  git(repo, 'checkout', '-q', '-b', 'feat/tracks-master', '--track', 'origin/master');
  git(repo, 'config', 'push.default', 'upstream');
  check('bare push, upstream=origin/master', 'git push', 'ask');
  git(repo, 'config', '--unset', 'push.default');
  git(repo, 'checkout', '-q', 'feat/master-plan');
  git(repo, 'tag', 'v1.2');
  check('bare local tag name', 'git push origin v1.2', 'ask');
  git(repo, 'checkout', '-q', '--detach');
  check('bare push on detached HEAD', 'git push', 'ask');

  // Fail-safe protocol cases
  let r = run([gitGuard, '--format', 'antigravity'], { input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: {} } }) });
  assert(JSON.parse(r.stdout).decision === 'force_ask' && /fail-safe/.test(r.stderr), `AGY empty args should force_ask: ${r.stdout}`);
  r = run([gitGuard, '--format', 'antigravity'], { input: '{not json' });
  assert(JSON.parse(r.stdout).decision === 'force_ask', `AGY bad JSON should force_ask: ${r.stdout}`);
  r = run([gitGuard, '--format', 'claude'], { input: '{not json' });
  assert(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision === 'ask' && /fail-safe/.test(r.stderr), `Claude bad JSON should ask: ${r.stdout}`);
  r = run([gitGuard], { input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } }) });
  assert(JSON.parse(r.stdout).decision === 'allow', 'auto-detected AGY allow must emit {"decision":"allow"}');

  const total = staticCases.length + repoCases.length;
  console.log(`[PASS] git-guard.mjs (${total} commands x 2 protocols = ${total * 2} cases + 4 fail-safe/protocol cases)`);

  // Custom config via env override
  const env = { [CONFIG_ENV]: customCfgFile };
  const customCases = [
    ['custom: push trunk', 'git push origin trunk', 'ask'],
    ['custom: push release/* glob', 'git push origin release/2.0', 'ask'],
    ['custom: push master no longer protected', 'git push origin master', 'allow'],
    ['custom: deploy- no longer special', 'git push origin deploy-x', 'allow'],
    ['custom: ship- prefix', 'git push origin ship-v1', 'ask'],
    ['custom: hooksPath .husky allowed', 'git config core.hooksPath .husky', 'allow'],
    ['custom: hooksPath .githooks asks', 'git config core.hooksPath .githooks', 'ask'],
    ['custom: add -A still denied', 'git add -A', 'deny'],
  ];
  for (const [label, cmd, exp] of customCases) {
    const got = guard(gitGuard, cmd, nonRepo, env);
    assert(got.agy === EXPECT[exp][0] && got.claude === EXPECT[exp][1], `git-guard [${label}]: expected ${exp}, got AGY=${got.agy} Claude=${got.claude}`);
  }
  // Invalid config -> defaults (stricter) + warning, never a crash.
  const badCfg = path.join(tmpRoot, 'bad-hook.config.json');
  fs.writeFileSync(badCfg, '{not json');
  const got = guard(gitGuard, 'git push origin master', nonRepo, { [CONFIG_ENV]: badCfg });
  assert(got.agy === 'force_ask' && got.claude === 'ask' && /ignoring unreadable config/.test(got.stderr), `bad hook config must fall back to defaults: ${JSON.stringify(got)}`);

  // Hook message language: default English, PHASELEAP_LANG=zh-CN, config language, env > config precedence, invalid env fallback, manifest fallback.
  const enAdd = guard(gitGuard, 'git add -A', nonRepo);
  assert(enAdd.agyReason.includes('bulk staging') && enAdd.claudeReason.includes('bulk staging') && !enAdd.claudeReason.includes('批量暂存'), `default git-guard add reason must be English: ${enAdd.claudeReason}`);
  const enCommit = guard(gitGuard, 'git commit -am "x"', nonRepo);
  assert(enCommit.agyReason.includes('bulk commit') && enCommit.claudeReason.includes('bulk commit') && !enCommit.claudeReason.includes('批量提交'), `default git-guard commit reason must be English: ${enCommit.claudeReason}`);
  const enPush = guard(gitGuard, 'git push origin master', nonRepo);
  assert(enPush.agyReason.includes('direct push to master') && enPush.claudeReason.includes('direct push to master') && !enPush.claudeReason.includes('直推'), `default git-guard push reason must be English: ${enPush.claudeReason}`);

  const zhEnv = { [LANG_ENV]: 'zh-CN' };
  const zhAdd = guard(gitGuard, 'git add -A', nonRepo, zhEnv);
  assert(zhAdd.agyReason.includes('批量暂存') && zhAdd.claudeReason.includes('批量暂存'), `PHASELEAP_LANG=zh-CN add reason must be Chinese: ${zhAdd.claudeReason}`);
  const zhCommit = guard(gitGuard, 'git commit -am "x"', nonRepo, zhEnv);
  assert(zhCommit.agyReason.includes('批量提交') && zhCommit.claudeReason.includes('批量提交'), `PHASELEAP_LANG=zh-CN commit reason must be Chinese: ${zhCommit.claudeReason}`);
  const zhPush = guard(gitGuard, 'git push origin master', nonRepo, zhEnv);
  assert(zhPush.agyReason.includes('直推 master') && zhPush.claudeReason.includes('直推 master'), `PHASELEAP_LANG=zh-CN push reason must be Chinese: ${zhPush.claudeReason}`);

  const zhCfg = path.join(tmpRoot, 'guard-zh.config.json');
  fs.writeFileSync(zhCfg, JSON.stringify({ language: 'zh-CN' }));
  const cfgZhAdd = guard(gitGuard, 'git add -A', nonRepo, { [CONFIG_ENV]: zhCfg });
  assert(cfgZhAdd.claudeReason.includes('批量暂存'), `config language zh-CN must output Chinese hook message: ${cfgZhAdd.claudeReason}`);
  const envOverridesCfg = guard(gitGuard, 'git add -A', nonRepo, { [CONFIG_ENV]: zhCfg, [LANG_ENV]: 'en' });
  assert(envOverridesCfg.claudeReason.includes('bulk staging') && !envOverridesCfg.claudeReason.includes('批量暂存'), `PHASELEAP_LANG=en must override config language zh-CN: ${envOverridesCfg.claudeReason}`);
  const invalidLang = guard(gitGuard, 'git add -A', nonRepo, { [LANG_ENV]: 'fr' });
  assert(invalidLang.claudeReason.includes('bulk staging') && /ignoring invalid PHASELEAP_LANG/.test(invalidLang.stderr), `invalid PHASELEAP_LANG must warn and fall back to en: ${invalidLang.stderr}`);

  // Installed hook picks up language from installed config, and falls back to .manifest.json when config is absent.
  const hookHome = path.join(tmpRoot, 'home-hook-lang');
  fs.mkdirSync(hookHome);
  const instR = run([path.join(REPO_ROOT, 'scripts', 'install-core.mjs'), '--home', hookHome, '--client', 'claude', '--lang', 'zh-CN'], { home: hookHome });
  assert(instR.status === 0, `hook-lang install failed: ${instR.stderr}`);
  const installedGuard = path.join(hookHome, PB_DIR, 'hooks', 'git-guard.mjs');
  assert(guard(installedGuard, 'git add -A', nonRepo).claudeReason.includes('批量暂存'), 'installed zh-CN hook must default to Chinese');
  fs.rmSync(path.join(hookHome, PB_DIR, 'phaseleap.config.json'));
  assert(guard(installedGuard, 'git add -A', nonRepo).claudeReason.includes('批量暂存'), 'installed hook must fall back to .manifest.json language when config is absent');
  assert(guard(installedGuard, 'git add -A', nonRepo, { [LANG_ENV]: 'en' }).claudeReason.includes('bulk staging'), 'PHASELEAP_LANG=en must override installed manifest language');

  console.log(`[PASS] git-guard.mjs custom config & i18n (${customCases.length} custom x 2 + invalid-config + en/zh-CN/config/manifest precedence)`);
}

// ---------------------------------------------------------------------------
// 6) session-preflight
// ---------------------------------------------------------------------------
function preflight(cwd, format = 'claude', extraEnv) {
  const pf = path.join(REPO_ROOT, 'hooks', 'session-preflight.mjs');
  const r = run([pf, '--format', format], { input: JSON.stringify({ hookEventName: 'SessionStart', cwd, workspacePaths: [cwd] }), extraEnv });
  assert(r.status === 0, `preflight exit ${r.status}: ${r.stderr}`);
  const j = JSON.parse(r.stdout);
  return format === 'claude' ? j.hookSpecificOutput.additionalContext + '\n' + (j.systemMessage || '') : j.injectSteps[0].systemMessage.systemMessage;
}

function testPreflight() {
  const zhEnv = { [LANG_ENV]: 'zh-CN' };

  // Unborn repo with .githooks but no hooksPath
  const empty = path.join(tmpRoot, 'empty-repo');
  fs.mkdirSync(path.join(empty, '.githooks'), { recursive: true });
  git(empty, 'init', '-b', 'master');
  for (const fmt of ['claude', 'antigravity']) {
    // Existing Chinese assertions (explicit PHASELEAP_LANG=zh-CN)
    const mZh = preflight(empty, fmt, zhEnv);
    assert(mZh.includes('empty-repo') && mZh.includes('空仓'), `[${fmt}] unborn branch not recognised: ${mZh}`);
    assert(mZh.includes('当前位于 master'), `[${fmt}] protected-branch warning missing on unborn repo: ${mZh}`);
    assert(mZh.includes('未启用仓库 .githooks'), `[${fmt}] hooks warning missing: ${mZh}`);
    // Default English assertions
    const mEn = preflight(empty, fmt);
    assert(mEn.includes('Session preflight (empty-repo):') && mEn.includes('unborn repo'), `[${fmt}] English unborn branch not recognised: ${mEn}`);
    assert(mEn.includes('currently on protected branch master'), `[${fmt}] English protected-branch warning missing: ${mEn}`);
    assert(mEn.includes('repo hooks .githooks not enabled'), `[${fmt}] English hooks warning missing: ${mEn}`);
  }

  // hooksPath variants resolved relative to repo root
  for (const v of ['./.githooks', '.githooks/', toPosix(path.join(empty, '.githooks'))]) {
    git(empty, 'config', 'core.hooksPath', v);
    const mZh = preflight(empty, 'claude', zhEnv);
    assert(!mZh.includes('未启用仓库 .githooks'), `hooksPath=${v} wrongly reported as disabled: ${mZh}`);
    const mEn = preflight(empty);
    assert(!mEn.includes('repo hooks .githooks not enabled'), `English hooksPath=${v} wrongly reported as disabled: ${mEn}`);
  }
  git(empty, 'config', 'core.hooksPath', 'hooks-elsewhere');
  assert(preflight(empty, 'claude', zhEnv).includes('未启用仓库 .githooks'), 'wrong hooksPath not reported');
  assert(preflight(empty).includes('repo hooks .githooks not enabled'), 'English wrong hooksPath not reported');

  // Behind origin/master + FETCH_HEAD freshness
  const { repo, bare } = makeRepoWithOrigin('pf-repo');
  git(repo, 'checkout', '-q', '-b', 'feat/x', '--no-track', 'origin/master');
  const other = path.join(tmpRoot, 'pf-other');
  git(tmpRoot, 'clone', '-q', bare, other);
  fs.writeFileSync(path.join(other, 'b.txt'), 'b\n');
  git(other, 'add', 'b.txt');
  git(other, 'commit', '-m', 'upstream change');
  git(other, 'push', '-q', 'origin', 'master');
  let m = preflight(repo, 'claude', zhEnv);
  assert(m.includes('从未 fetch'), `missing never-fetched warning: ${m}`);
  assert(preflight(repo).includes('never fetched'), 'English missing never-fetched warning');
  git(repo, 'fetch', '-q', 'origin');
  m = preflight(repo, 'claude', zhEnv);
  assert(/落后 origin\/master 共 1 个提交/.test(m), `behind origin/master not reported: ${m}`);
  assert(!m.includes('超过 24 小时'), `fresh FETCH_HEAD reported stale: ${m}`);
  let mEn = preflight(repo);
  assert(/1 commit behind origin\/master/.test(mEn) && !mEn.includes('over 24h ago'), `English behind/fresh FETCH_HEAD mismatch: ${mEn}`);
  const fh = path.join(repo, '.git', 'FETCH_HEAD');
  const old = new Date(Date.now() - 48 * 3600 * 1000);
  fs.utimesSync(fh, old, old);
  m = preflight(repo, 'antigravity', zhEnv);
  assert(m.includes('超过 24 小时'), `stale FETCH_HEAD not reported: ${m}`);
  mEn = preflight(repo, 'antigravity');
  assert(mEn.includes('over 24h ago'), `English stale FETCH_HEAD not reported: ${mEn}`);

  // Detached HEAD
  git(repo, 'checkout', '-q', '--detach');
  m = preflight(repo, 'claude', zhEnv);
  assert(m.includes('detached HEAD'), `detached HEAD not reported: ${m}`);
  mEn = preflight(repo);
  assert(mEn.includes('currently on detached HEAD'), `English detached HEAD not reported: ${mEn}`);

  // Config language zh-CN & PHASELEAP_LANG=en override
  const pfZhCfg = path.join(tmpRoot, 'pf-zh.config.json');
  fs.writeFileSync(pfZhCfg, JSON.stringify({ language: 'zh-CN' }));
  assert(preflight(repo, 'claude', { [CONFIG_ENV]: pfZhCfg }).includes('开工工作区预检'), 'preflight config language zh-CN must output Chinese');
  assert(preflight(repo, 'claude', { [CONFIG_ENV]: pfZhCfg, [LANG_ENV]: 'en' }).includes('Session preflight'), 'preflight PHASELEAP_LANG=en must override config language zh-CN');

  // Non-repo -> empty output (Claude) / {} (AGY)
  const pf = path.join(REPO_ROOT, 'hooks', 'session-preflight.mjs');
  const nr = path.join(tmpRoot, 'not-a-repo');
  const rc = run([pf, '--format', 'claude'], { input: JSON.stringify({ cwd: nr }) });
  const ra = run([pf, '--format', 'antigravity'], { input: JSON.stringify({ cwd: nr }) });
  assert(rc.stdout === '' && ra.stdout === '{}', 'non-repo preflight should be silent');
  console.log('[PASS] session-preflight.mjs (en + zh-CN; unborn, hooksPath variants, behind origin/master, FETCH_HEAD age, detached, non-repo; dual protocol)');

  // Custom config: mainBranch trunk, hooksPath .husky, fetchStaleHours 2
  const envEn = { [CONFIG_ENV]: customCfgFile };
  const envZh = { [CONFIG_ENV]: customCfgFile, [LANG_ENV]: 'zh-CN' };
  const c = makeRepoWithOrigin('pf-custom', 'trunk');
  fs.mkdirSync(path.join(c.repo, '.husky'));
  m = preflight(c.repo, 'claude', envZh);
  assert(m.includes('当前位于 trunk') && m.includes('未启用仓库 .husky'), `custom protected branch / hooksPath not reported: ${m}`);
  mEn = preflight(c.repo, 'claude', envEn);
  assert(mEn.includes('currently on protected branch trunk') && mEn.includes('repo hooks .husky not enabled'), `English custom protected branch / hooksPath not reported: ${mEn}`);
  git(c.repo, 'config', 'core.hooksPath', '.husky');
  git(c.repo, 'checkout', '-q', '-b', 'feat/y', '--no-track', 'origin/trunk');
  git(c.repo, 'fetch', '-q', 'origin');
  const fh2 = path.join(c.repo, '.git', 'FETCH_HEAD');
  const old2 = new Date(Date.now() - 3 * 3600 * 1000);
  fs.utimesSync(fh2, old2, old2);
  m = preflight(c.repo, 'antigravity', envZh);
  assert(!m.includes('未启用仓库') && !m.includes('当前位于'), `custom config false positive: ${m}`);
  assert(/落后 origin\/trunk 0 个提交/.test(m) && m.includes('超过 2 小时'), `custom mainBranch / fetchStaleHours not used: ${m}`);
  mEn = preflight(c.repo, 'antigravity', envEn);
  assert(!mEn.includes('not enabled') && !mEn.includes('currently on protected branch'), `English custom config false positive: ${mEn}`);
  assert(/0 commits behind origin\/trunk/.test(mEn) && mEn.includes('over 2h ago'), `English custom mainBranch / fetchStaleHours not used: ${mEn}`);
  console.log('[PASS] session-preflight.mjs custom config (en + zh-CN: mainBranch, hooksPath, fetchStaleHours)');
}

// ---------------------------------------------------------------------------
// 7) PR gate (gate/): its own node --test suite (no Docker, no network; fake HTTP servers and a local git platform)
// ---------------------------------------------------------------------------
function testGate() {
  const testDir = path.join(REPO_ROOT, 'gate', 'test');
  const files = fs.readdirSync(testDir).filter((f) => f.endsWith('.test.mjs')).map((f) => path.join(testDir, f));
  assert(files.length > 0, 'gate/test has no *.test.mjs files');
  const r = spawnSync(process.execPath, ['--test', ...files], { cwd: REPO_ROOT, encoding: 'utf8', env: sandboxEnv(tmpRoot) });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  const summary = out.split(/\r?\n/).filter((l) => /^\S+ (tests|pass|fail) \d+/.test(l)).join(', ');
  assert(r.status === 0, `gate tests failed (exit ${r.status}):\n${out.split(/\r?\n/).slice(-60).join('\n')}`);
  console.log(`[PASS] gate/ node --test (${files.length} files; ${summary})`);
}

// ---------------------------------------------------------------------------
// 8) Demo (demo/run-demo.mjs) and early-results docs
// ---------------------------------------------------------------------------
function probeDockerAndImage(image) {
  const info = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  if (info.error || info.status !== 0) return { dockerOk: false, imageOk: false };
  const img = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  return { dockerOk: true, imageOk: !img.error && img.status === 0 };
}

function testDemoAndDocs() {
  const demoScript = path.join(REPO_ROOT, 'demo', 'run-demo.mjs');
  assert(fs.existsSync(demoScript), 'demo/run-demo.mjs missing');

  // Invalid CLI flag / lang -> exit 2
  const bad = run([demoScript, '--lang', 'fr'], { cwd: REPO_ROOT });
  assert(bad.status === 2 && /unknown language/.test(bad.stderr), `demo invalid --lang must exit 2: ${bad.status} ${bad.stderr}`);

  // Missing git on PATH -> clear single-line error and non-zero exit (en & zh-CN)
  const emptyBin = path.join(tmpRoot, 'empty-bin');
  fs.mkdirSync(emptyBin, { recursive: true });
  const noPathEnv = sandboxEnv(tmpRoot);
  for (const k of Object.keys(noPathEnv)) if (k.toLowerCase() === 'path') delete noPathEnv[k];
  noPathEnv.PATH = emptyBin;
  const noGitEn = spawnSync(process.execPath, [demoScript], { cwd: REPO_ROOT, encoding: 'utf8', env: noPathEnv, windowsHide: true });
  assert(noGitEn.status !== 0 && /Git not found on PATH/i.test(noGitEn.stderr), `demo without git (en) must report missing Git: exit=${noGitEn.status} stderr=${noGitEn.stderr}`);
  const noGitZh = spawnSync(process.execPath, [demoScript, '--lang', 'zh-CN'], { cwd: REPO_ROOT, encoding: 'utf8', env: noPathEnv, windowsHide: true });
  assert(noGitZh.status !== 0 && noGitZh.stderr.includes('未找到 Git'), `demo without git (zh-CN) must report missing Git: exit=${noGitZh.status} stderr=${noGitZh.stderr}`);

  const forceDocker = process.env.PHASELEAP_VERIFY_DOCKER === '1';
  const probe = probeDockerAndImage('phaseleap-gate-base:1');
  const expectAct2Run = forceDocker || (probe.dockerOk && probe.imageOk);

  // Default English run in an isolated temp dir so cleanup is proven deterministically.
  const demoTmpEn = path.join(tmpRoot, 'demo-tmp-en');
  fs.mkdirSync(demoTmpEn, { recursive: true });
  const ren = run([demoScript], {
    cwd: REPO_ROOT,
    extraEnv: { TMPDIR: demoTmpEn, TEMP: demoTmpEn, TMP: demoTmpEn },
  });
  assert(ren.status === 0, `demo/run-demo.mjs failed (exit ${ren.status}): ${ren.stderr || ren.stdout}`);
  assert(ren.stdout.includes('git add -A') && ren.stdout.includes('git commit -am "x"') && ren.stdout.includes('BLOCKED (deny)'), `demo Act 1 block output missing:\n${ren.stdout}`);
  assert(ren.stdout.includes('git add src/app.js') && ren.stdout.includes('ALLOWED (allow)'), `demo Act 1 allow output missing:\n${ren.stdout}`);
  assert(
    ren.stdout.includes('bulk staging is blocked') && ren.stdout.includes('bulk commit is blocked') && !ren.stdout.includes('批量暂存'),
    `demo Act 1 default English hook messages missing:\n${ren.stdout}`
  );
  if (expectAct2Run) {
    assert(ren.stdout.includes('demo#1=pass') && ren.stdout.includes('demo#2=fail'), `demo Act 2 verdicts missing:\n${ren.stdout}`);
    assert(/PR #1 \(Add mul\(\)\) -> PASS \(.*new failures 0\)/.test(ren.stdout), `demo Act 2 PR #1 pass line missing:\n${ren.stdout}`);
    assert(/PR #2 \(Add sub\(\)\) -> FAIL \(.*new failures 1\)/.test(ren.stdout), `demo Act 2 PR #2 fail line missing:\n${ren.stdout}`);
    assert(ren.stdout.includes('-> "sub" (|test|sub)') && /dry-run,\s*0 platform writes/i.test(ren.stdout), `demo Act 2 failure test id / dry-run note missing:\n${ren.stdout}`);
  } else {
    assert(ren.stdout.includes('[SKIP]') && ren.stdout.includes('build-image.mjs'), `demo Act 2 skip guidance missing:\n${ren.stdout}`);
  }
  assert(fs.readdirSync(demoTmpEn).length === 0, `demo/run-demo.mjs left temp files behind: ${fs.readdirSync(demoTmpEn).join(', ')}`);

  // Chinese (--lang zh-CN) run in its own isolated temp dir.
  const demoTmpZh = path.join(tmpRoot, 'demo-tmp-zh');
  fs.mkdirSync(demoTmpZh, { recursive: true });
  const rzh = run([demoScript, '--lang', 'zh-CN'], {
    cwd: REPO_ROOT,
    extraEnv: { TMPDIR: demoTmpZh, TEMP: demoTmpZh, TMP: demoTmpZh },
  });
  assert(rzh.status === 0, `demo/run-demo.mjs --lang zh-CN failed (exit ${rzh.status}): ${rzh.stderr || rzh.stdout}`);
  assert(rzh.stdout.includes('第 1 幕') && rzh.stdout.includes('拦截（deny）') && rzh.stdout.includes('放行（allow）'), `demo zh-CN Act 1 output missing:\n${rzh.stdout}`);
  assert(rzh.stdout.includes('禁止批量暂存') && rzh.stdout.includes('禁止批量提交'), `demo zh-CN Act 1 Chinese hook messages missing:\n${rzh.stdout}`);
  if (expectAct2Run) {
    assert(rzh.stdout.includes('第 2 幕') && rzh.stdout.includes('demo#1=pass') && rzh.stdout.includes('demo#2=fail') && rzh.stdout.includes('零平台写操作'), `demo zh-CN Act 2 output missing:\n${rzh.stdout}`);
    assert(/PR #1（Add mul\(\)）-> 通过（pass） \[.*new failures 0\]/.test(rzh.stdout), `demo zh-CN Act 2 PR #1 pass line missing:\n${rzh.stdout}`);
    assert(/PR #2（Add sub\(\)）-> 不通过（fail） \[.*new failures 1\]/.test(rzh.stdout), `demo zh-CN Act 2 PR #2 fail line missing:\n${rzh.stdout}`);
    assert(rzh.stdout.includes('-> "sub" (|test|sub)'), `demo zh-CN Act 2 failure test id missing:\n${rzh.stdout}`);
  } else {
    assert(rzh.stdout.includes('第 2 幕') && rzh.stdout.includes('[跳过]') && rzh.stdout.includes('build-image.mjs'), `demo zh-CN Act 2 skip guidance missing:\n${rzh.stdout}`);
  }
  assert(fs.readdirSync(demoTmpZh).length === 0, `demo/run-demo.mjs --lang zh-CN left temp files behind: ${fs.readdirSync(demoTmpZh).join(', ')}`);

  // Demo docs and early-results docs exist and carry consistent metrics.
  for (const rel of ['docs/demo.md', 'docs/demo.zh-CN.md', 'docs/early-results.md', 'docs/early-results.zh-CN.md']) {
    assert(fs.existsSync(path.join(REPO_ROOT, rel)), `${rel} missing`);
  }
  for (const rel of ['docs/early-results.md', 'docs/early-results.zh-CN.md']) {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert(/\b47064\b/.test(text), `${rel} must include baseline test count 47064`);
    assert(/\b47077\b/.test(text), `${rel} must include post-merge test count 47077`);
    assert(/\b1,?104\b/.test(text), `${rel} must include English rule token estimate 1,104/1104`);
    assert(/\b2,?165\b/.test(text), `${rel} must include Chinese rule token estimate 2,165/2165`);
    assert(/\b1,?061\b/.test(text), `${rel} must include token savings 1,061/1061`);
    assert(/\b32\b/.test(text) && /\b180\b/.test(text) && /(?<![\d.])0\.1(?![\d.])/.test(text), `${rel} missing key early-results figures (32 / 180 / 0.1)`);
  }
  const act2Note = expectAct2Run
    ? 'Act 1 + Act 2'
    : probe.dockerOk
      ? 'Act 1 + Act 2 skipped (no sandbox image)'
      : 'Act 1 + Act 2 skipped (no Docker)';
  console.log(`[PASS] Demo (en + zh-CN, ${act2Note}, temp cleanup) & docs/early-results metrics`);
}

try {
  testOpenSourceGuard();
  testLineEndings();
  testConfig();
  testInstaller();
  testRuleFootprint();
  testGitGuard();
  testPreflight();
  testGate();
  testDemoAndDocs();
  console.log(`\n[ALL PASSED] ${passed} assertions. PhaseLeap is clean and ready to share.`);
} catch (err) {
  console.error(`\n[FAIL] ${err.message}`);
  process.exitCode = 1;
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
