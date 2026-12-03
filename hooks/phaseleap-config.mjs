// Shared configuration loader for PhaseLeap (zero dependencies).
//
// Used by hooks/git-guard.mjs, hooks/session-preflight.mjs and scripts/install-core.mjs.
// Lookup order (first hit wins):
//   1) $PHASELEAP_CONFIG (explicit path)
//   2) <dir of this file>/phaseleap.config.json
//   3) <parent dir of this file>/phaseleap.config.json   (repo root in a clone; ~/.<id>/ once installed)
//   4) built-in DEFAULTS (with .manifest.json language fallback when $PHASELEAP_CONFIG is unset)
// Hook message language precedence (see resolveLanguage):
//   $PHASELEAP_LANG ("en" | "zh-CN") > loaded config language > default "en".
// Keys that are missing fall back to DEFAULTS. Hooks never fail because of a bad config file: they
// log to stderr and keep the defaults. The installer uses `validateConfig` and refuses to install.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CONFIG_FILE = 'phaseleap.config.json';
export const CONFIG_ENV = 'PHASELEAP_CONFIG';
export const LANG_ENV = 'PHASELEAP_LANG';
export const VALID_LANGUAGES = Object.freeze(['en', 'zh-CN']);
const MANIFEST_FILE = '.manifest.json';

export const DEFAULTS = Object.freeze({
  // Install id: ~/.<id>/ payload dir, <!-- <id>:begin --> marker blocks, Antigravity plugin name, Cursor .mdc name.
  id: 'phaseleap',
  // Name prefix for installed commands / agents / skills (keeps them apart from your own files).
  prefix: 'team-',
  // Rule and hook message language ("en" or "zh-CN").
  language: 'en',
  // Default integration branch used in preflight messages and as the "behind" baseline.
  mainBranch: 'main',
  // Remote used for the "behind" baseline.
  remote: 'origin',
  // Pushing to these branches asks for confirmation. A trailing or embedded `*` is a simple glob.
  protectedBranches: ['main', 'master'],
  // Expected `core.hooksPath` of your repositories ("" disables the check and treats every change as risky).
  hooksPath: '.githooks',
  // Ref-name prefixes treated like release/deploy tags (pushing them asks).
  deployRefPrefixes: ['deploy-'],
  // Preflight warns when FETCH_HEAD is older than this.
  fetchStaleHours: 24,
});

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PREFIX_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const BRANCH_RE = /^[A-Za-z0-9._/*-]+$/;

export function validateConfig(cfg) {
  const errors = [];
  const known = new Set(Object.keys(DEFAULTS));
  for (const k of Object.keys(cfg)) if (!known.has(k) && !k.startsWith('$')) errors.push(`unknown key "${k}"`);
  const c = { ...DEFAULTS, ...cfg };
  if (typeof c.id !== 'string' || !ID_RE.test(c.id)) errors.push('id must match /^[a-z0-9][a-z0-9-]*$/');
  if (typeof c.prefix !== 'string' || !PREFIX_RE.test(c.prefix)) errors.push('prefix must be non-empty and match /^[a-z0-9][a-z0-9_-]*$/');
  if (typeof c.language !== 'string' || !VALID_LANGUAGES.includes(c.language)) {
    errors.push(`language must be one of: ${VALID_LANGUAGES.join(', ')}`);
  }
  if (typeof c.mainBranch !== 'string' || !BRANCH_RE.test(c.mainBranch) || c.mainBranch.includes('*')) errors.push('mainBranch must be a plain branch name');
  if (typeof c.remote !== 'string' || !/^[A-Za-z0-9._-]+$/.test(c.remote)) errors.push('remote must be a plain remote name');
  if (!Array.isArray(c.protectedBranches) || c.protectedBranches.some((b) => typeof b !== 'string' || !BRANCH_RE.test(b))) {
    errors.push('protectedBranches must be an array of branch names / globs');
  }
  if (typeof c.hooksPath !== 'string' || /[\s"'`$]/.test(c.hooksPath)) errors.push('hooksPath must be a string without spaces or quotes');
  if (!Array.isArray(c.deployRefPrefixes) || c.deployRefPrefixes.some((p) => typeof p !== 'string' || !/^[A-Za-z0-9._-]+$/.test(p))) {
    errors.push('deployRefPrefixes must be an array of plain prefixes');
  }
  if (typeof c.fetchStaleHours !== 'number' || !(c.fetchStaleHours > 0)) errors.push('fetchStaleHours must be a positive number');
  return errors;
}

// Canonical, stable JSON (fixed key order, no volatile fields) so reinstalling is byte-identical.
export function serializeConfig(cfg) {
  const out = {};
  for (const k of Object.keys(DEFAULTS)) out[k] = cfg[k];
  return JSON.stringify(out, null, 2) + '\n';
}

export function readConfigFile(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('config root must be a JSON object');
  return parsed;
}

function readManifestLanguage(here) {
  for (const file of [path.join(here, MANIFEST_FILE), path.join(here, '..', MANIFEST_FILE)]) {
    if (!fs.existsSync(file)) continue;
    try {
      const m = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof m?.language === 'string' && VALID_LANGUAGES.includes(m.language)) return m.language;
    } catch {
      // ignore unreadable manifest
    }
  }
  return null;
}

// Lenient loader for hooks: never throws.
export function loadConfig() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const explicitEnv = process.env[CONFIG_ENV];
  const candidates = [explicitEnv, path.join(here, CONFIG_FILE), path.join(here, '..', CONFIG_FILE)].filter(Boolean);
  const fallback = () => {
    const manifestLang = explicitEnv ? null : readManifestLanguage(here);
    return manifestLang ? { ...DEFAULTS, language: manifestLang } : { ...DEFAULTS };
  };
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = readConfigFile(file);
      const errors = validateConfig(raw);
      if (errors.length) {
        process.stderr.write(`[phaseleap] ignoring invalid config ${file}: ${errors.join('; ')}\n`);
        return fallback();
      }
      const merged = { ...DEFAULTS, ...raw };
      if (!explicitEnv && !Object.hasOwn(raw, 'language')) {
        const manifestLang = readManifestLanguage(here);
        if (manifestLang) merged.language = manifestLang;
      }
      return merged;
    } catch (err) {
      process.stderr.write(`[phaseleap] ignoring unreadable config ${file}: ${err?.message || err}\n`);
      return fallback();
    }
  }
  return fallback();
}

// Resolve hook output language: PHASELEAP_LANG > loaded config language > DEFAULTS.language ("en").
export function resolveLanguage(cfg) {
  const envLang = (process.env[LANG_ENV] || '').trim();
  if (envLang) {
    if (VALID_LANGUAGES.includes(envLang)) return envLang;
    process.stderr.write(`[phaseleap] ignoring invalid ${LANG_ENV}="${envLang}" (expected: ${VALID_LANGUAGES.join(', ')})\n`);
  }
  if (cfg && typeof cfg.language === 'string' && VALID_LANGUAGES.includes(cfg.language)) {
    return cfg.language;
  }
  return DEFAULTS.language;
}

// Branch-name matcher for protectedBranches entries (`*` matches any run of characters).
export function branchMatcher(patterns) {
  const res = patterns.map((p) => new RegExp(`^${p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`));
  return (name) => Boolean(name) && res.some((re) => re.test(name));
}
