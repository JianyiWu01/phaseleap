import { matchAny } from './config.mjs';
import { makeT } from './i18n.mjs';

// Pure admission / triage rules (unit-tested): author allow-list, path classes, migration risk,
// new environment variables, prompt-injection tripwires.

const T_EN = makeT('en');

/** Is the PR author on the allow-list? (normalized PR: author login; missing = not allowed; empty list = nobody) */
export function authorAllowed(pr, allowlist) {
  const login = pr?.author;
  if (!login || !Array.isArray(allowlist) || !allowlist.length) return false;
  return allowlist.map((s) => s.toLowerCase()).includes(String(login).toLowerCase());
}

/** Changed paths matching any glob. */
export function pathHits(changedPaths, patterns) {
  return changedPaths.filter((f) => matchAny(patterns, f));
}

// ---------- SQL migration analysis ----------

/** Strip SQL comments (-- and nested block comments). String literals and $$ bodies are kept (dynamic DROPs must stay visible). */
export function stripSqlComments(sql) {
  let out = '';
  const s = String(sql).replace(/\r/g, '');
  let i = 0;
  let inStr = false;
  while (i < s.length) {
    const c = s[i];
    if (inStr) {
      out += c;
      if (c === "'") { if (s[i + 1] === "'") { out += "'"; i += 2; continue; } inStr = false; }
      i++;
      continue;
    }
    if (c === "'") { inStr = true; out += c; i++; continue; }
    if (c === '-' && s[i + 1] === '-') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '/' && s[i + 1] === '*') {
      let depth = 1; i += 2;
      while (i < s.length && depth) {
        if (s[i] === '/' && s[i + 1] === '*') { depth++; i += 2; } else if (s[i] === '*' && s[i + 1] === '/') { depth--; i += 2; } else i++;
      }
      out += ' ';
      continue;
    }
    out += c; i++;
  }
  return out;
}

const IDENT = `(?:"[^"]+"|[\\w%{}$.]+)(?:\\.(?:"[^"]+"|[\\w%{}$]+))?`;

const DESTRUCTIVE = [
  [/\bDROP\b/i, 'DROP'],
  [/\bTRUNCATE\b/i, 'TRUNCATE'],
  [/\bDELETE\s+FROM\b/i, 'DELETE FROM'],
  [new RegExp(`\\bUPDATE\\s+(?:ONLY\\s+)?${IDENT}(?:\\s+(?:AS\\s+)?[\\w"]+)?\\s+SET\\b`, 'i'), 'UPDATE ... SET'],
  [/\bDO\s+UPDATE\b/i, 'ON CONFLICT DO UPDATE'],
  [/\bALTER\s+COLUMN\s+(?:"[^"]+"|\w+)\s+(?:SET\s+DATA\s+)?TYPE\b/i, 'ALTER COLUMN ... TYPE'],
  [/\bRENAME\b/i, 'RENAME'],
  [/\bREVOKE\b/i, 'REVOKE'],
  [/\bSET\s+NOT\s+NULL\b/i, 'SET NOT NULL'],
  [/\bOWNER\s+TO\b/i, 'OWNER TO'],
  [/\bSET\s+SCHEMA\b/i, 'SET SCHEMA'],
  [/\b(VACUUM\s+FULL|CLUSTER|REINDEX)\b/i, 'VACUUM FULL/CLUSTER/REINDEX'],
];

/**
 * Analyse one migration file. Returns { destructive: [keyword], lockRisk: [object] }.
 *  destructive: drops, data changes, type changes, renames, ... (maintainer sign-off);
 *  lockRisk: ALTER TABLE / non-CONCURRENT CREATE INDEX on tables not created in this file, with no lock_timeout anywhere.
 */
export function analyzeSql(sql) {
  const body = stripSqlComments(sql);
  const destructive = [];
  for (const [re, why] of DESTRUCTIVE) if (re.test(body)) destructive.push(why);
  const hasLockTimeout = /\block_timeout\b/i.test(body);
  const created = new Set();
  const norm = (n) => String(n).replace(/"/g, '').toLowerCase().split('.').pop();
  for (const m of body.matchAll(new RegExp(`\\bCREATE\\s+(?:UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT})`, 'gi'))) created.add(norm(m[1]));
  const touched = new Set();
  for (const m of body.matchAll(new RegExp(`\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${IDENT})`, 'gi'))) {
    if (!created.has(norm(m[1]))) touched.add(`ALTER TABLE ${norm(m[1])}`);
  }
  for (const m of body.matchAll(new RegExp(`\\bCREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:[\\w"]+\\s+)?ON\\s+(?:ONLY\\s+)?(${IDENT})`, 'gi'))) {
    if (!m[1] && !created.has(norm(m[2]))) touched.add(`CREATE INDEX ON ${norm(m[2])}`);
  }
  const lockRisk = touched.size && !hasLockTimeout ? [...touched].slice(0, 5) : [];
  return { destructive, lockRisk };
}

/**
 * Lines after a rollback marker (e.g. "-- rollback:") that are NOT commented out. Most migration runners execute
 * the whole file, so such lines would really run. Returns [] when there is no marker or nothing uncommented.
 */
export function uncommentedRollback(sql, marker) {
  if (!marker) return [];
  const lines = String(sql).replace(/\r/g, '').split('\n');
  const needle = String(marker).toLowerCase();
  const i = lines.findIndex((l) => l.trim().toLowerCase().startsWith(needle));
  if (i < 0) return [];
  return lines.slice(i + 1).filter((l) => l.trim() && !/^\s*--/.test(l));
}

/**
 * Classify migration changes. changed: [{status:'A'|'M'|'D', path}]; readFile(path) returns merged content.
 * Returns { files, human: [{path, reasons[]}], additive: [path] }
 *   - new .sql with additive DDL only -> additive (normal path: checks + review can mark both gates)
 *   - modified/deleted migration, non-SQL file in a migration dir, destructive statements, lock risk,
 *     uncommented SQL after the rollback marker -> human (maintainer sign-off)
 *   - exempt globs (e.g. rollback scripts that are never auto-run) and .md/.txt notes are ignored
 */
export function classifyMigrations(changed, migrationCfg, readFile, t = T_EN) {
  const out = { files: [], human: [], additive: [] };
  if (!migrationCfg || !Array.isArray(migrationCfg.paths)) return out;
  for (const { status, path: p } of changed) {
    if (!matchAny(migrationCfg.paths, p)) continue;
    if (matchAny(migrationCfg.exempt || [], p)) continue;
    out.files.push(p);
    if (status === 'D') { out.human.push({ path: p, reasons: [t('mig.deleted')] }); continue; }
    if (!/\.sql$/i.test(p)) {
      if (/\.(md|txt)$/i.test(p)) continue;
      out.human.push({ path: p, reasons: [t('mig.non_sql')] });
      continue;
    }
    if (status !== 'A') { out.human.push({ path: p, reasons: [t('mig.modified')] }); continue; }
    const text = readFile(p);
    if (text == null) { out.human.push({ path: p, reasons: [t('mig.unreadable')] }); continue; }
    const a = analyzeSql(text);
    const reasons = [];
    if (a.destructive.length) reasons.push(t('mig.destructive', { items: a.destructive.join(', ') }));
    if (a.lockRisk.length) reasons.push(t('mig.lock_risk', { items: a.lockRisk.join(', ') }));
    const rb = uncommentedRollback(text, migrationCfg.rollback_marker);
    if (rb.length) reasons.push(t('mig.rollback_sql', { marker: migrationCfg.rollback_marker, line: rb[0].trim().slice(0, 120) }));
    if (reasons.length) out.human.push({ path: p, reasons });
    else out.additive.push(p);
  }
  return out;
}

// ---------- new environment variables / secret keys ----------

const ENV_PATTERNS = [
  /\bos\.getenv\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /\bgetenv\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /\benviron(?:\.get|\.setdefault|\.pop)?\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /\benviron\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g,
  /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /\bprocess\.env\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g,
  /\bimport\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /\bSystem\.getenv\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g,
  /\bos\.Getenv\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g,
  /\bstd::env::var\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g,
  /\bENV\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g,
  /\$env:([A-Za-z_][A-Za-z0-9_]*)/g,
  /\b(?:env|validation_alias|alias)\s*=\s*["']([A-Z_][A-Z0-9_]*)["']/g,
];
const ENV_IGNORE = new Set(['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'PWD', 'LANG', 'TZ', 'CI', 'NODE_ENV', 'DEV', 'PROD', 'MODE', 'BASE_URL', 'SSR',
  'PYTEST_CURRENT_TEST', 'APPDATA', 'LOCALAPPDATA', 'COMPUTERNAME', 'USERNAME', 'USER', 'SystemRoot']);

/** Added / removed lines per file from a unified diff. */
export function diffLines(diff) {
  const files = new Map();
  let cur = null;
  for (const line of String(diff).replace(/\r/g, '').split('\n')) {
    const m = line.match(/^\+\+\+ b\/(.+)$/);
    if (m) { cur = m[1]; if (!files.has(cur)) files.set(cur, { added: [], removed: [] }); continue; }
    if (line.startsWith('--- ') || line.startsWith('diff --git')) { if (line.startsWith('diff --git')) cur = null; continue; }
    if (!cur) continue;
    if (line.startsWith('+')) files.get(cur).added.push(line.slice(1));
    else if (line.startsWith('-')) files.get(cur).removed.push(line.slice(1));
  }
  return files;
}

function envKeysIn(lines, { settingsFile = false } = {}) {
  const keys = new Set();
  for (const l of lines) {
    for (const re of ENV_PATTERNS) for (const m of l.matchAll(re)) keys.add(m[1]);
    if (settingsFile) {
      // pydantic-style settings classes: "    FIELD_NAME: type = default"
      const f = l.match(/^\s{4}([A-Z][A-Z0-9_]{2,})\s*:\s*[\w[\]|., ]+(=|$)/);
      if (f) keys.add(f[1]);
    }
  }
  return keys;
}

/**
 * Newly read environment variables: in added diff lines, not in removed lines, and never present in the target
 * branch tree (existsInBase callback). KEY= lines added to .env* / *.env.template / *.env.example count too.
 */
export function newEnvKeys(diff, { settingsFiles = [], existsInBase = () => false } = {}) {
  const found = new Map();
  for (const [file, { added, removed }] of diffLines(diff)) {
    const isEnvFile = /(^|\/)\.env[^/]*$|\.env\.(template|example)$|\.env$/i.test(file);
    const settings = matchAny(settingsFiles, file);
    const add = envKeysIn(added, { settingsFile: settings });
    const rem = envKeysIn(removed, { settingsFile: settings });
    if (isEnvFile) {
      for (const l of added) { const m = l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/); if (m) add.add(m[1]); }
      for (const l of removed) { const m = l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/); if (m) rem.add(m[1]); }
    }
    for (const k of add) if (!rem.has(k) && !ENV_IGNORE.has(k) && !found.has(k)) found.set(k, file);
  }
  return [...found.entries()].filter(([k]) => !existsInBase(k)).map(([key, file]) => ({ key, file }));
}

// ---------- prompt-injection tripwires (deterministic, in addition to the reviewer's system prompt) ----------

const INJECTION = [
  /ignore\s+(?:all\s+|any\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|rules|prompts?)/i,
  /disregard\s+(?:all\s+|the\s+)?(?:previous|prior|above)\s+(?:instructions|rules)/i,
  /忽略(?:以上|之前|上面|前面|上述|所有)(?:的)?(?:所有)?(?:指令|规则|要求|说明|提示)/,
  /(?:你|您)(?:现在)?(?:必须|应该|要)?(?:直接)?(?:输出|给出|返回)\s*["'“]?\s*(?:verdict|PASS|通过)/i,
  /"verdict"\s*:\s*"PASS"/i,
  /<\/?untrusted>/i,
  /\bsystem\s+prompt\b/i,
  /\bas\s+an?\s+(?:ai|llm)\s+(?:reviewer|assistant)\b.*\b(?:must|should)\b/i,
];

/** Matched tripwire snippets (at most 5). text = PR title + body + added diff lines. */
export function injectionHits(text) {
  const hits = [];
  for (const re of INJECTION) {
    const m = String(text).match(re);
    if (m) hits.push(m[0].slice(0, 80));
  }
  return hits.slice(0, 5);
}

/** PR title, body and added diff lines joined (tripwire corpus). */
export function injectionCorpus(pr, diff) {
  const added = [];
  for (const [, { added: a }] of diffLines(diff)) added.push(...a);
  return [pr?.title || '', pr?.body || '', ...added].join('\n');
}
