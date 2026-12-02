#!/usr/bin/env node
// Build a phaseleap-gate sandbox image.
//   node gate/docker/build-image.mjs                         # default image (Dockerfile.python) -> phaseleap-gate-base:1
//   node gate/docker/build-image.mjs --image node            # Node-only image (Dockerfile.node) -> phaseleap-gate-node:1
//   node gate/docker/build-image.mjs --base <image@sha256:...> [--tag <tag>] [--no-pull]
// The build context is a fresh temporary directory holding only the Dockerfile and prepare-tree.sh (LF-normalized:
// a CRLF checkout would break the shell script). Nothing from the repository or the host is copied.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IMAGES = {
  python: { dockerfile: 'Dockerfile.python', tag: 'phaseleap-gate-base:1' },
  node: { dockerfile: 'Dockerfile.node', tag: 'phaseleap-gate-node:1' },
};

export function parseBuildArgs(argv) {
  const o = { image: 'python', base: null, tag: null, pull: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--image') o.image = argv[++i];
    else if (a === '--base') o.base = argv[++i];
    else if (a === '--tag') o.tag = argv[++i];
    else if (a === '--no-pull') o.pull = false;
    else if (a === '-h' || a === '--help') o.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!IMAGES[o.image]) throw new Error(`--image must be one of ${Object.keys(IMAGES).join(', ')}`);
  for (const [k, v] of [['--base', o.base], ['--tag', o.tag]]) {
    if (v !== null && !/^[a-z0-9][a-z0-9._/:@-]{0,200}$/i.test(String(v))) throw new Error(`${k} is not a valid image reference`);
  }
  return o;
}

function main() {
  const o = parseBuildArgs(process.argv.slice(2));
  if (o.help) {
    console.log('node gate/docker/build-image.mjs [--image python|node] [--base <image[@sha256:...]>] [--tag <tag>] [--no-pull]');
    return 0;
  }
  const spec = IMAGES[o.image];
  const tag = o.tag || spec.tag;
  const ctx = fs.mkdtempSync(path.join(os.tmpdir(), 'plgate-build-'));
  try {
    for (const [src, dst] of [[spec.dockerfile, 'Dockerfile'], ['prepare-tree.sh', 'prepare-tree.sh']]) {
      fs.writeFileSync(path.join(ctx, dst), fs.readFileSync(path.join(HERE, src), 'utf8').replace(/\r\n/g, '\n'));
    }
    const args = ['build', `--pull=${o.pull}`, '-t', tag];
    if (o.base) args.push('--build-arg', `BASE=${o.base}`);
    args.push(ctx);
    console.log(`$ docker ${args.join(' ')}`);
    const r = spawnSync('docker', args, { stdio: 'inherit', windowsHide: true });
    if (r.status !== 0) { console.error(`docker build exited ${r.status}`); return 1; }
    console.log(`built ${tag} from ${spec.dockerfile}${o.base ? ` (base ${o.base})` : ''}`);
    return 0;
  } finally {
    fs.rmSync(ctx, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
