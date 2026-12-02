import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATALOGS, LOCALES, makeT } from '../lib/i18n.mjs';

const GATE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sources() {
  const out = [];
  for (const d of ['lib', 'platforms']) for (const f of fs.readdirSync(path.join(GATE, d))) if (f.endsWith('.mjs')) out.push(path.join(GATE, d, f));
  out.push(path.join(GATE, 'gate.mjs'));
  return out;
}

test('every locale has exactly the English keys', () => {
  const en = Object.keys(CATALOGS.en).sort();
  for (const loc of LOCALES) assert.deepEqual(Object.keys(CATALOGS[loc]).sort(), en, `locale ${loc} keys differ`);
});

test('every placeholder used in English also appears in the other locales', () => {
  const ph = (s) => [...s.matchAll(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g)].map((m) => m[1]).sort();
  for (const [k, v] of Object.entries(CATALOGS.en)) {
    for (const loc of LOCALES) assert.deepEqual(ph(CATALOGS[loc][k]), ph(v), `${loc}.${k} placeholders differ`);
  }
});

test('every t() key used in the source exists in the catalog', () => {
  const missing = [];
  for (const f of sources()) {
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(/\bt\('([a-z_.]+)'/g)) if (!(m[1] in CATALOGS.en)) missing.push(`${path.basename(f)}: ${m[1]}`);
  }
  for (const d of ['pass', 'test_only', 'fail', 'human']) if (!(`c.title.${d}` in CATALOGS.en)) missing.push(`c.title.${d}`);
  assert.deepEqual(missing, []);
});

test('interpolation, fallback to English, unknown key returns the key', () => {
  const zh = makeT('zh');
  assert.equal(makeT('en')('steps.failed_one', { n: 2, code: 1 }), 'step 2 exited 1');
  assert.equal(zh('steps.failed_one', { n: 2, code: 1 }), '第 2 步退出码 1');
  assert.equal(makeT('xx')('check.na'), CATALOGS.en['check.na']);
  assert.equal(zh('no.such.key'), 'no.such.key');
  assert.equal(makeT('en')('cmp.same', { base: 'main' }), 'only failures that already exist on main ({n})');
});
