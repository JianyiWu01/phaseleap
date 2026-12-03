#!/usr/bin/env node
// Compare byte sizes and heuristic token estimates across rule languages (zero dependencies).
// Heuristic (LF-normalized): CJK characters (~1 char/token) + non-CJK characters (~4 chars/token).
// This is an approximation for relative budgeting, not an exact model tokenizer.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

// CJK ideographs, punctuation, and fullwidth forms.
export const CJK_RE = /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/g;

// Baseline from commit aaabb92 rules/GLOBAL_RULES.md (LF-normalized: 6913 bytes, 1773 CJK + 1568 non-CJK).
export const BASELINE_AAABB92 = Object.freeze({ bytes: 6913, estTokens: 2165 });

export function estimateTokens(text) {
  const norm = text.replace(/\r\n/g, '\n');
  const cjk = (norm.match(CJK_RE) || []).length;
  const nonCjk = norm.length - cjk;
  return Math.ceil(cjk + nonCjk / 4);
}

export function countRuleItems(text) {
  const norm = text.replace(/\r\n/g, '\n');
  return (norm.match(/^\d+\.\s+/gm) || []).length;
}

export function measureFile(filePath) {
  const norm = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  const cjk = (norm.match(CJK_RE) || []).length;
  const nonCjk = norm.length - cjk;
  return {
    bytes: Buffer.byteLength(norm, 'utf8'),
    chars: norm.length,
    cjk,
    nonCjk,
    estTokens: Math.ceil(cjk + nonCjk / 4),
    rules: countRuleItems(norm),
  };
}

function formatTable(rows) {
  const headers = ['File', 'Lang', 'Bytes (LF)', 'Chars', 'Est. tokens'];
  const grid = [headers, ...rows.map((r) => [r.rel, r.lang, String(r.bytes), String(r.chars), String(r.estTokens)])];
  const widths = headers.map((_, i) => Math.max(...grid.map((row) => row[i].length)));
  const fmt = (row, alignRight = false) =>
    '| ' +
    row
      .map((cell, i) => (alignRight && i >= 2 ? cell.padStart(widths[i]) : cell.padEnd(widths[i])))
      .join(' | ') +
    ' |';
  const sep = '| ' + widths.map((w, i) => (i >= 2 ? '-'.repeat(Math.max(w - 1, 1)) + ':' : '-'.repeat(w))).join(' | ') + ' |';
  return [fmt(grid[0]), sep, ...grid.slice(1).map((r) => fmt(r, true))].join('\n');
}

function main() {
  const targets = [
    { rel: 'rules/GLOBAL_RULES.md', lang: 'en (default)' },
    { rel: 'rules/GLOBAL_RULES.zh-CN.md', lang: 'zh-CN' },
    { rel: 'rules/LESSONS_STARTER.md', lang: 'en (default)' },
    { rel: 'rules/LESSONS_STARTER.zh-CN.md', lang: 'zh-CN' },
  ];

  const rows = targets.map((t) => ({
    ...t,
    ...measureFile(path.join(REPO_ROOT, t.rel)),
  }));

  console.log('PhaseLeap Rules Footprint (heuristic token estimate)\n');
  console.log(formatTable(rows));

  const enGlobal = rows[0];
  const zhGlobal = rows[1];
  const bytePct = (((zhGlobal.bytes - enGlobal.bytes) / zhGlobal.bytes) * 100).toFixed(1);
  const tokPct = (((zhGlobal.estTokens - enGlobal.estTokens) / zhGlobal.estTokens) * 100).toFixed(1);
  const tokSaved = zhGlobal.estTokens - enGlobal.estTokens;
  console.log('');
  console.log(
    `GLOBAL_RULES (en vs zh-CN): -${bytePct}% bytes (${enGlobal.bytes} vs ${zhGlobal.bytes}), -${tokPct}% est. tokens (${enGlobal.estTokens} vs ${zhGlobal.estTokens}, ~${tokSaved} tokens saved/session, ${enGlobal.rules} rules).`
  );
  console.log(
    `Baseline (aaabb92 GLOBAL_RULES.md): ${BASELINE_AAABB92.bytes} bytes, ~${BASELINE_AAABB92.estTokens} est. tokens.`
  );
  console.log('Note: estimates use CJK ~1 char/token and non-CJK ~4 chars/token (LF-normalized); actual model tokenizers vary.');
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(__filename);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isMainModule()) main();
