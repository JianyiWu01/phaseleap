// Shared test helpers: a local fake HTTP API server and a fake sandbox.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ip4 } from '../lib/sandbox.mjs';

/**
 * Start a fake API on localhost. handler(req, body) returns { status, json } (or undefined for 404).
 * Every request is recorded as { method, url, headers, body }.
 */
export async function fakeApi(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      const rec = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(rec);
      const out = (await handler(rec)) || { status: 404, json: { message: 'not found' } };
      // Connection: close avoids a keep-alive socket being reused just as the server closes it (flaky 'fetch failed').
      res.writeHead(out.status || 200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(out.json === undefined ? '' : JSON.stringify(out.json));
    });
  });
  // Loopback by number, not 'localhost' (which may resolve to IPv6 or IPv4 depending on the machine).
  const host = ip4(127, 0, 0, 1);
  await new Promise((r) => server.listen(0, host, r));
  const { port } = server.address();
  return { base: `http://${host}:${port}`, requests, close: () => new Promise((r) => server.close(r)) };
}

export function tmpDir(tag = 'gate-test') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `plgate-${tag}-`));
}

/**
 * Fake sandbox for check-runner tests. script(argv, opts, tree) returns { code, output, timedOut?, sandboxError?, files? };
 * files ({ 'out/x.xml': '...' }) are stored per tree and returned by readFile.
 */
export function fakeSandbox(script, { probeOk = true, images = { default: 'img:1' } } = {}) {
  const calls = [];
  const trees = [];
  return {
    cfg: { images, pg: { image: 'pg@sha256:abc' } },
    calls,
    trees,
    probe: () => (probeOk ? { ok: true, note: 'fake' } : { ok: false, note: 'no docker' }),
    imageExists: (img) => Object.values(images).includes(img),
    imageId: (img) => `id-${img}`,
    async createTree(opts) {
      const tree = { ...opts, files: {}, merged: !!opts.mergedTree };
      trees.push(tree);
      return tree;
    },
    async exec(tree, argv, opts = {}) {
      calls.push({ argv, opts, merged: tree.merged });
      const r = script(argv, opts, tree) || { code: 0, output: '' };
      tree.files ||= {};
      Object.assign(tree.files, r.files || {});
      return { code: r.code ?? 0, output: r.output || '', seconds: 1, timedOut: !!r.timedOut, sandboxError: !!r.sandboxError };
    },
    readFile: (tree, rel) => tree.files[rel] ?? null,
    destroy: () => {},
    async withPg(prefix, fn) { return fn('plgate-fake-pgnet', 'pg', { user: 'gate', database: 'gate_test' }); },
  };
}

/** Minimal in-memory state store with the StateStore interface used by checks.mjs. */
export function memStore(accepted = {}) {
  const baselines = {};
  return {
    baselines,
    getBaseline: (repo, k) => baselines[k] || null,
    putBaseline: (repo, k, v) => { baselines[k] = v; },
    getAccepted: (repo, id) => accepted[id] || null,
  };
}

/** JUnit XML in the node --test reporter shape. cases: [{ name, fail }] */
export function junitXml(cases) {
  const body = cases.map((c) => `<testcase name="${c.name}" time="0.001" classname="test">${c.fail ? '<failure type="testCodeFailure" message="boom">boom</failure>' : ''}</testcase>`).join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n${body}\n</testsuites>\n`;
}
