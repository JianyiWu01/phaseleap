// JUnit XML parser (pytest xunit1/xunit2, node --test junit reporter, Maven Surefire, Jest junit, ...).
// Returns failed/errored test cases keyed for set comparison against the target-branch baseline.
//
// key = "<file>|<classname>|<suite path > name>": file is the `file` attribute with the sandbox
// checkout prefix stripped (empty when absent); the enclosing <testsuite> names are included because
// some reporters (node --test) use a constant classname and rely on nesting for identity.
// pytest's single wrapper suite named "pytest" is not part of the key.

function unescapeXml(s) {
  return String(s).replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([A-Za-z_:][\w:.-]*)="([^"]*)"/g)) out[m[1]] = unescapeXml(m[2]);
  return out;
}

export function normFile(file, roots = ['/work/src/']) {
  if (!file) return '';
  let f = String(file).replace(/\\/g, '/');
  for (const r of roots) if (f.startsWith(r)) f = f.slice(r.length);
  return f;
}

/** pytest node id from a junit testcase (used to re-run only the new failures). null when unknown. */
export function toNodeId({ file, classname, name }) {
  if (!file || !/\.py$/.test(file)) return null;
  const f = normFile(file);
  const mod = f.replace(/\.py$/, '').replace(/\//g, '.');
  let cls = '';
  if (classname && classname.startsWith(mod + '.')) cls = classname.slice(mod.length + 1);
  return f + (cls ? '::' + cls.split('.').join('::') : '') + '::' + name;
}

// Failures are de-duplicated by key: pytest-xdist reports the same collection error once per worker.
// ran: keys of every test case that executed (not skipped), used to notice tests that vanish or become skipped.
export function parseJunit(xml) {
  const failures = [];
  const seen = new Set();
  const ran = new Set();
  let total = 0;
  let skipped = 0;
  const stack = [];
  const re = /<testsuite\b([^>]*?)(\/?)>|<\/testsuite>|<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const m of String(xml).matchAll(re)) {
    if (m[0].startsWith('</testsuite')) { stack.pop(); continue; }
    if (m[0].startsWith('<testsuite') && !m[0].startsWith('<testsuites')) {
      if (m[2] !== '/') stack.push(attrs(m[1]).name || '');
      continue;
    }
    if (!m[0].startsWith('<testcase')) continue;
    total++;
    const a = attrs(m[3]);
    const body = m[5] || '';
    const suites = stack.filter((s) => s && s !== 'pytest');
    const key = `${normFile(a.file)}|${a.classname || ''}|${[...suites, a.name || ''].join(' > ')}`;
    const failed = /<(failure|error)\b/.test(body);
    if (!failed && /<skipped\b/.test(body)) { skipped++; continue; }
    ran.add(key);
    if (failed) {
      if (seen.has(key)) continue;
      seen.add(key);
      failures.push({ key, nodeid: toNodeId(a), classname: a.classname, name: a.name, file: normFile(a.file) });
    }
  }
  return { total, failures, skipped, ran: [...ran].sort() };
}
