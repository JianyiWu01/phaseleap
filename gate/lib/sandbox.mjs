import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { run, gitSpawn } from './proc.mjs';
import { sanitizeEnv, isSensitiveEnvName } from './env.mjs';
import { EnvError } from './errors.mjs';

// Docker sandbox. Every step that runs PR code (or a target-branch script on the PR tree) runs here:
//   - one throwaway container per step: non-root (1000:1000), --cap-drop ALL, no-new-privileges,
//     read-only root filesystem, tmpfs /tmp, pids and memory limits;
//   - --network none by default. Only steps that declare network: "egress" get network access, and only
//     through a fresh --internal network plus a squid proxy that allows CONNECT :443 to configured package
//     registries, denying private ranges and IP literals. A Postgres service lives on its own --internal network;
//   - code enters through `git archive` piped into a fresh named volume (one per check, removed afterwards);
//     no host directory and no docker socket is ever mounted;
//   - container environment = image defaults + explicitly declared, allow-listed variables. Nothing from the host.
// If Docker is unavailable the caller marks checks "needs a maintainer"; it never falls back to the host.

export const PREFIX = 'plgate';
export const RUN_LABEL = 'phaseleap-gate.run=1';
export const CACHE_LABEL = 'phaseleap-gate.cache=1';

/** Dotted IPv4 from octets (kept out of string literals on purpose; see the repo's open-source guard). */
export const ip4 = (...o) => o.join('.');

export const SANDBOX_DEFAULTS = {
  docker: 'docker',
  user: '1000:1000',
  memory: '4g',
  cpus: null,
  pids_limit: 4096,
  tmpfs_size: '2g',
  egress_proxy: {
    image: 'ubuntu/squid@sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029',
    allow_domains: ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'],
  },
  // Pinned by digest: the gate's own service containers never float with a tag. Debian-based on purpose (uid 999).
  pg: { image: 'postgres:16-bookworm@sha256:cd0e9518bda5f2ea667ff84d22795d089720c883f288e215d97ce57437e8ef37', pre_roles: [] },
  images: { default: 'phaseleap-gate-base:1' },
  caches: {
    npm: { volume: `${PREFIX}-cache-npm`, target: '/cache/npm' },
    pip: { volume: `${PREFIX}-cache-pip`, target: '/cache/pip' },
    gradle: { volume: `${PREFIX}-cache-gradle`, target: '/cache/gradle' },
  },
  env_allow: [],
};

export function sandboxConfig(cfg = {}) {
  return {
    ...SANDBOX_DEFAULTS, ...cfg,
    images: { ...SANDBOX_DEFAULTS.images, ...(cfg.images || {}) },
    caches: { ...SANDBOX_DEFAULTS.caches, ...(cfg.caches || {}) },
    egress_proxy: { ...SANDBOX_DEFAULTS.egress_proxy, ...(cfg.egress_proxy || {}) },
    pg: { ...SANDBOX_DEFAULTS.pg, ...(cfg.pg || {}) },
    env_allow: cfg.env_allow || [],
  };
}

// ---------- egress proxy ----------
export const PROXY_ALIAS = 'egress-proxy';
export const PROXY_PORT = 3128;
export const PROXY_URL = `http://${PROXY_ALIAS}:${PROXY_PORT}`;
export const PROXY_USER = '13:13'; // the "proxy" user in the ubuntu/squid image
export const PROXY_CONF_ENV = 'PLGATE_SQUID_CONF';
const PROXY_TMPFS = new Set(['/tmp', '/var/spool/squid', '/var/log/squid', '/run']);
const PROXY_CMD = ['-c', `printf "%s\\n" "$${PROXY_CONF_ENV}" > /tmp/squid.conf && exec /usr/sbin/squid -N -f /tmp/squid.conf`];
// Denied destinations (squid's dst resolves names, so an allowed domain resolving to a private address is denied too).
export const PROXY_DENY_DST = [
  // IPv4: this-network, private, CGNAT, loopback, link-local, IETF protocol assignments, documentation (TEST-NETs),
  // benchmarking (198.18/15), 6to4 relay anycast, multicast (224/4), reserved and broadcast (240/4).
  `${ip4(0, 0, 0, 0)}/8`, `${ip4(10, 0, 0, 0)}/8`, `${ip4(100, 64, 0, 0)}/10`, `${ip4(127, 0, 0, 0)}/8`, `${ip4(169, 254, 0, 0)}/16`,
  `${ip4(172, 16, 0, 0)}/12`, `${ip4(192, 0, 0, 0)}/24`, `${ip4(192, 0, 2, 0)}/24`, `${ip4(192, 88, 99, 0)}/24`, `${ip4(192, 168, 0, 0)}/16`,
  `${ip4(198, 18, 0, 0)}/15`, `${ip4(198, 51, 100, 0)}/24`, `${ip4(203, 0, 113, 0)}/24`, `${ip4(224, 0, 0, 0)}/4`, `${ip4(240, 0, 0, 0)}/4`,
  // IPv6: unspecified, loopback, IPv4-mapped (::ffff:0:0/96) and IPv4-translated, NAT64 (64:ff9b::/96 and the local-use
  // 64:ff9b:1::/48, which embed IPv4 addresses), discard, 6to4 (2002::/16 embeds IPv4), documentation, ULA, link-local, multicast.
  '::/128', '::1', '::ffff:0:0/96', '::ffff:0:0:0/96', '64:ff9b::/96', '64:ff9b:1::/48', '100::/64', '2001:db8::/32', '2002::/16',
  'fc00::/7', 'fe80::/10', 'ff00::/8',
];
// IP-literal destinations: digits and dots (including decimal-integer IPv4), bracketed or colon-bearing IPv6.
export const PROXY_IP_LITERAL_RE = ['^[0-9.]+$', '^\\[', ':'];
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Is this a plain lower-case DNS name the proxy may allow (no IP literals, wildcards or ports)? Also used by config validation. */
export function validProxyDomain(d) {
  return typeof d === 'string' && DOMAIN_RE.test(d);
}

/** The benchmarking range (198.18/15), which local proxy tools use for "fake-ip" DNS answers. */
export const FAKE_IP_RANGE = `${ip4(198, 18, 0, 0)}/15`;

/** Is this IPv4 address inside the fake-ip range 198.18/15 (pure)? */
export function inFakeIpRange(addr) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(addr));
  return !!m && Number(m[1]) === 198 && (Number(m[2]) === 18 || Number(m[2]) === 19);
}

/**
 * allow_fake_ip_dns may only be on where DNS really answers with fake-ip addresses (pure).
 * addresses: IPv4 answers for an allowed domain (null = lookup failed). Returns { ok, fake, message }.
 */
export function fakeIpDnsVerdict({ allowFakeIp, domain, addresses }) {
  const got = Array.isArray(addresses) ? addresses : null;
  const fake = !!got && got.length > 0 && got.every(inFakeIpRange);
  const list = got ? got.join(', ') || 'no answer' : 'lookup failed';
  if (allowFakeIp) {
    if (fake) return { ok: true, fake, message: `DNS answers ${domain} with fake-ip addresses (${list}): allow_fake_ip_dns is justified; private destinations must be blocked by the host proxy (gate/README.md)` };
    return { ok: false, fake, message: `allow_fake_ip_dns is true but DNS does not answer ${domain} with fake-ip addresses only (${list}): turn allow_fake_ip_dns off, it would only widen the proxy` };
  }
  if (fake) return { ok: true, fake, message: `DNS answers ${domain} with fake-ip addresses (${list}): the egress probe will fail unless sandbox.egress_proxy.allow_fake_ip_dns is true (read its README entry first)` };
  return { ok: true, fake, message: `DNS answers ${domain} with ${list}` };
}

/**
 * squid config (pure): allow only CONNECT :443 to allow-listed domains; deny private/reserved ranges and IP literals.
 * opts.allowFakeIp (sandbox.egress_proxy.allow_fake_ip_dns): drop 198.18/15 from the denied ranges on
 * machines whose DNS answers with fake-ip addresses (allowed domains would otherwise resolve into a denied range).
 */
export function squidConf(domains, { allowFakeIp = false } = {}) {
  if (!Array.isArray(domains) || !domains.length) throw new Error('egress_proxy.allow_domains must not be empty');
  for (const d of domains) if (!validProxyDomain(d)) throw new Error(`egress_proxy.allow_domains: invalid domain ${d}`);
  return [
    `http_port ${PROXY_PORT}`,
    'pid_filename none',
    'pinger_enable off',
    'cache deny all',
    'cache_mem 8 MB',
    'cache_log stdio:/dev/stderr',
    'access_log stdio:/dev/stdout',
    'logfile_rotate 0',
    'coredump_dir /tmp',
    'via off',
    'forwarded_for delete',
    `acl to_private dst ${PROXY_DENY_DST.filter((r) => !(allowFakeIp && r === FAKE_IP_RANGE)).join(' ')}`,
    // -n: no reverse DNS (otherwise CONNECT to a public IP whose PTR fakes an allowed domain would pass)
    `acl allowed dstdomain -n ${domains.join(' ')}`,
    `acl ip_literal dstdom_regex -n ${PROXY_IP_LITERAL_RE.join(' ')}`,
    'acl SSL_ports port 443',
    'http_access deny !SSL_ports',
    'http_access deny ip_literal',
    'http_access deny !allowed',
    'http_access deny to_private',
    'http_access allow allowed',
    'http_access deny all',
  ].join('\n');
}

/** docker run args for the proxy (pure): non-root, zero capabilities, read-only root, tmpfs, no port mapping. */
export function buildProxyRunArgs({ name, network, image, conf }, scfg = SANDBOX_DEFAULTS) {
  if (!NAME_RE.test(name)) throw new Error(`invalid proxy container name: ${name}`);
  if (!NAME_RE.test(network)) throw new Error(`invalid proxy network: ${network}`);
  if (typeof image !== 'string' || !image || image.startsWith('-')) throw new Error(`invalid proxy image: ${image}`);
  const args = ['run', '-d', '--name', name, '--label', RUN_LABEL,
    '--network', network,
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--user', PROXY_USER,
    '--read-only',
    '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m',
    '--tmpfs', '/var/spool/squid:rw,noexec,nosuid,nodev,size=64m,uid=13,gid=13',
    '--tmpfs', '/var/log/squid:rw,noexec,nosuid,nodev,size=64m,uid=13,gid=13',
    '--tmpfs', '/run:rw,noexec,nosuid,nodev,size=16m,uid=13,gid=13',
    '--pids-limit', String(scfg.proxy_pids_limit || 256),
    '--memory', String(scfg.proxy_memory || '256m'),
    '-e', `${PROXY_CONF_ENV}=${conf}`,
    '--entrypoint', 'sh',
  ];
  const imageIndex = args.length;
  args.push(image, ...PROXY_CMD);
  assertSafeRunArgs(args, imageIndex + 1, { mode: 'proxy', scfg });
  return args;
}

/** Proxy variables injected into egress steps (values pinned to the proxy container, checked by ENV_VALUE). */
export function proxyEnv(env = {}) {
  const java = `-Dhttps.proxyHost=${PROXY_ALIAS} -Dhttps.proxyPort=${PROXY_PORT} -Dhttp.proxyHost=${PROXY_ALIAS} -Dhttp.proxyPort=${PROXY_PORT}`;
  return {
    ...env,
    HTTPS_PROXY: PROXY_URL, HTTP_PROXY: PROXY_URL, https_proxy: PROXY_URL, http_proxy: PROXY_URL,
    NPM_CONFIG_PROXY: PROXY_URL, NPM_CONFIG_HTTPS_PROXY: PROXY_URL, PIP_PROXY: PROXY_URL,
    JAVA_TOOL_OPTIONS: env.JAVA_TOOL_OPTIONS ? `${env.JAVA_TOOL_OPTIONS} ${java}` : java,
  };
}

const NAME_RE = new RegExp(`^${PREFIX}-[a-z0-9][a-z0-9_.-]{0,120}$`);
// Variables that may be injected into step containers. Sensitive-looking names are always refused
// (the Postgres service uses trust auth, so no password variable is ever needed). Operators can add
// names through sandbox.env_allow.
const ENV_BASE = new Set(['CI', 'TZ', 'LANG', 'LC_ALL', 'NODE_ENV', 'NODE_OPTIONS', 'PYTEST_ADDOPTS', 'GRADLE_OPTS', 'JAVA_TOOL_OPTIONS', 'MAVEN_OPTS',
  'NPM_CONFIG_CACHE', 'NPM_CONFIG_OFFLINE', 'NPM_CONFIG_PREFER_OFFLINE', 'PIP_CACHE_DIR', 'PIP_DISABLE_PIP_VERSION_CHECK', 'PIP_ONLY_BINARY',
  'GRADLE_USER_HOME', 'GRADLE_RO_DEP_CACHE', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NPM_CONFIG_PROXY', 'NPM_CONFIG_HTTPS_PROXY', 'PIP_PROXY',
  'PGHOST', 'PGPORT', 'PGUSER', 'PGDATABASE', 'GATE_PG_HOST', 'GATE_PG_PORT', 'GATE_PG_USER', 'GATE_PG_DATABASE']);
const PROXY_VALUE = new RegExp(`^http://${PROXY_ALIAS}:${PROXY_PORT}$`);
const ENV_VALUE = {
  GRADLE_USER_HOME: /^\/tmp\/[A-Za-z0-9._-]+$/,
  GRADLE_RO_DEP_CACHE: /^\/cache\/[A-Za-z0-9._/-]+$/,
  HTTPS_PROXY: PROXY_VALUE, HTTP_PROXY: PROXY_VALUE, https_proxy: PROXY_VALUE, http_proxy: PROXY_VALUE,
  NPM_CONFIG_PROXY: PROXY_VALUE, NPM_CONFIG_HTTPS_PROXY: PROXY_VALUE, PIP_PROXY: PROXY_VALUE,
};

export function envNameAllowed(name, extra = []) {
  const k = String(name);
  if (isSensitiveEnvName(k)) return false;
  return ENV_BASE.has(k) || (Array.isArray(extra) && extra.includes(k));
}

// Postgres service (buildPgRunArgs): uid 999 is "postgres" in the official Debian images; data, socket and /tmp are tmpfs.
export const PG_USER = '999:999';
export const PG_TEST_USER = 'gate';
export const PG_TEST_DB = 'gate_test';
export function pgSetupSql(preRoles = []) {
  for (const r of preRoles) if (!/^[a-z_][a-z0-9_]{0,62}$/.test(r)) throw new Error(`invalid pg pre_role: ${r}`);
  return [
    ...preRoles.map((r) => `CREATE ROLE ${r} NOLOGIN;`),
    `CREATE ROLE ${PG_TEST_USER} LOGIN NOSUPERUSER CREATEDB NOCREATEROLE NOREPLICATION;`,
    `CREATE DATABASE ${PG_TEST_DB} OWNER ${PG_TEST_USER} TEMPLATE template0 ENCODING 'UTF8';`,
    '',
  ].join('\n');
}
export const PG_HBA = 'local all all trust\nhost all postgres all reject\nhost all all all trust\n';
const PG_TMPFS = new Set(['/var/lib/postgresql/data', '/var/run/postgresql', '/tmp']);

export function sanitizeName(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

export function uniqueName(prefix) {
  return `${PREFIX}-${sanitizeName(prefix)}-${crypto.randomBytes(4).toString('hex')}`;
}

// Extra tmpfs mounts are only allowed for plain paths under /opt /var /srv /data (for scripts that write to a
// hard-coded log directory); never over /work, system directories, or the image's own tool directories.
const TMPFS_RE = /^\/(opt|var|srv|data)\/[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
const TMPFS_DENY = /^\/opt\/(venv|gate|node|pwsh|android|gradle|java)(\/|$)|^\/var\/(run|lib)(\/|$)/;

export function assertTmpfsPath(p) {
  if (typeof p !== 'string' || !TMPFS_RE.test(p) || p.split('/').includes('..') || TMPFS_DENY.test(p)) throw new Error(`invalid sandbox tmpfs path: ${p}`);
  return p;
}

/** docker run args for a step container (pure). opts: { name, image, volume, workdir, network, env, caches, argv, interactive, tmpfs } */
export function buildRunArgs(opts, scfg = SANDBOX_DEFAULTS) {
  const { name, image, volume, workdir = '/work/src', network = 'none', env = {}, caches = [], argv, interactive = false, tmpfs = [] } = opts;
  if (!NAME_RE.test(name)) throw new Error(`invalid sandbox container name: ${name}`);
  if (!NAME_RE.test(volume)) throw new Error(`invalid sandbox volume (named volumes only, never host paths): ${volume}`);
  if (!(network === 'none' || NAME_RE.test(network))) throw new Error(`invalid sandbox network: ${network}`);
  if (!Array.isArray(argv) || !argv.length) throw new Error('empty sandbox command');
  if (!path.posix.isAbsolute(workdir) || !workdir.startsWith('/work')) throw new Error(`sandbox workdir must be under /work: ${workdir}`);
  const args = ['run', '--rm', '--name', name, '--label', RUN_LABEL,
    '--network', network,
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--user', scfg.user,
    '--read-only',
    '--tmpfs', `/tmp:rw,exec,nosuid,nodev,size=${scfg.tmpfs_size}`,
    '--pids-limit', String(scfg.pids_limit),
    '--memory', String(scfg.memory),
  ];
  for (const p of tmpfs) args.push('--tmpfs', `${assertTmpfsPath(p)}:rw,noexec,nosuid,nodev,size=256m,uid=1000,gid=1000`);
  if (scfg.cpus) args.push('--cpus', String(scfg.cpus));
  if (interactive) args.push('-i');
  args.push('-v', `${volume}:/work`);
  for (const c of caches) {
    // 'npm' (writable) or 'gradle:ro' (read-only: build steps cannot poison the shared cache)
    const [cname, mode, ...rest] = String(c).split(':');
    if (rest.length || (mode !== undefined && mode !== 'ro')) throw new Error(`invalid cache spec: ${c}`);
    const spec = scfg.caches[cname];
    if (!spec) throw new Error(`unknown cache volume: ${c}`);
    if (!NAME_RE.test(spec.volume) || !path.posix.isAbsolute(spec.target) || !spec.target.startsWith('/cache/')) throw new Error(`invalid cache volume config: ${c}`);
    args.push('-v', `${spec.volume}:${spec.target}${mode === 'ro' ? ':ro' : ''}`);
  }
  args.push('-w', workdir);
  for (const [k, v] of Object.entries(env)) {
    if (!envNameAllowed(k, scfg.env_allow)) throw new Error(`sandbox variable not allowed: ${k}`);
    if (ENV_VALUE[k] && !ENV_VALUE[k].test(String(v))) throw new Error(`sandbox variable value not allowed: ${k}=${v}`);
    args.push('-e', `${k}=${v}`);
  }
  if (typeof image !== 'string' || !image || image.startsWith('-')) throw new Error(`invalid sandbox image: ${image}`);
  const imageIndex = args.length;
  args.push(image, ...argv);
  // Only docker's own options (and the image) are validated; what follows the image is the in-container command.
  assertSafeRunArgs(args, imageIndex + 1, { scfg });
  return args;
}

/**
 * docker run args for the Postgres service (pure): uid 999, --cap-drop ALL with nothing added back, no-new-privileges,
 * read-only root, tmpfs data/socket/tmp, pids and memory limits, --internal network only, no port mapping.
 * POSTGRES_HOST_AUTH_METHOD=trust is only for initdb; withPg rewrites pg_hba to reject the superuser over the network.
 */
export function buildPgRunArgs({ name, network, image }, scfg = SANDBOX_DEFAULTS) {
  if (!NAME_RE.test(name)) throw new Error(`invalid pg container name: ${name}`);
  if (!NAME_RE.test(network)) throw new Error(`invalid pg network: ${network}`);
  if (typeof image !== 'string' || !image || image.startsWith('-')) throw new Error(`invalid pg image: ${image}`);
  const args = ['run', '-d', '--name', name, '--label', RUN_LABEL,
    '--network', network, '--network-alias', 'pg',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--user', PG_USER,
    '--read-only',
    '--tmpfs', '/var/lib/postgresql/data:rw,nosuid,nodev,size=2g,uid=999,gid=999,mode=0700',
    '--tmpfs', '/var/run/postgresql:rw,nosuid,nodev,size=16m,uid=999,gid=999',
    '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=256m',
    '--pids-limit', String(scfg.pg_pids_limit || 512),
    '--memory', String(scfg.pg_memory || '2g'),
    '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
  ];
  const imageIndex = args.length;
  args.push(image);
  assertSafeRunArgs(args, imageIndex + 1, { mode: 'pg', scfg });
  return args;
}

const SOCKET_RE = /docker\.sock|\/var\/run\/docker|\\\\\.\\pipe\\docker_engine|npipe:/i;
const SIZE_RE = /^\d+(\.\d+)?[bkmg]?$/i;

function deny(msg) { throw new Error(msg); }

function checkVolume(spec, scfg) {
  // Only the two shapes buildRunArgs produces: <this check's named volume>:/work, or <configured cache>:<its /cache/ target>[:ro]
  const parts = String(spec).split(':');
  const [src, dst, mode] = parts;
  if (!NAME_RE.test(src || '')) deny(`sandbox allows named volumes only: ${spec}`);
  if (parts.length > 3 || (parts.length === 3 && mode !== 'ro')) deny(`invalid sandbox volume option (only :ro): ${spec}`);
  if (dst === '/work') { if (parts.length !== 2) deny(`work volume takes no options: ${spec}`); return; }
  const cache = Object.values(scfg.caches || {}).find((c) => c.volume === src && c.target === dst);
  if (!cache || !dst.startsWith('/cache/')) deny(`sandbox may mount only the work volume or configured caches: ${spec}`);
}

function checkTmpfs(spec, mode) {
  const i = String(spec).indexOf(':');
  const p = i < 0 ? spec : spec.slice(0, i);
  const opts = i < 0 ? [] : spec.slice(i + 1).split(',');
  if (!opts.includes('nosuid') || !opts.includes('nodev')) deny(`sandbox tmpfs must be nosuid,nodev: ${spec}`);
  for (const o of opts) {
    if (!/^(rw|exec|noexec|nosuid|nodev|size=\d+[kmg]?|uid=\d+|gid=\d+|mode=0?[0-7]{3,4})$/.test(o)) deny(`invalid sandbox tmpfs option: ${o}`);
  }
  if (mode === 'pg') { if (!PG_TMPFS.has(p)) deny(`invalid pg tmpfs path: ${p}`); return; }
  if (mode === 'proxy') { if (!PROXY_TMPFS.has(p) || !opts.includes('noexec')) deny(`invalid proxy tmpfs: ${spec}`); return; }
  if (p === '/tmp') return;
  assertTmpfsPath(p);
  if (!opts.includes('noexec')) deny(`extra sandbox tmpfs must be noexec: ${spec}`);
}

function checkUser(v, mode) {
  const m = /^(\d+):(\d+)$/.exec(String(v));
  if (!m || Number(m[1]) === 0 || Number(m[2]) === 0) deny(`sandbox --user must be a non-zero uid:gid: ${v}`);
  if (mode === 'pg' && v !== PG_USER) deny(`pg --user must be ${PG_USER}: ${v}`);
  if (mode === 'proxy' && v !== PROXY_USER) deny(`proxy --user must be ${PROXY_USER}: ${v}`);
}

function checkEnv(v, mode, scfg) {
  const s = String(v);
  const eq = s.indexOf('=');
  if (eq <= 0) deny(`sandbox -e must be KEY=VALUE (a bare -e KEY passes the host value through): ${s}`);
  const k = s.slice(0, eq);
  if (mode === 'pg') { if (s !== 'POSTGRES_HOST_AUTH_METHOD=trust') deny(`pg variable not allowed: ${k}`); return; }
  if (mode === 'proxy') {
    if (k !== PROXY_CONF_ENV) deny(`proxy variable not allowed: ${k}`);
    const conf = s.slice(eq + 1);
    // Only the shape squidConf produces: allow rules only for the allow-list, private + IP-literal denies, ends with deny all.
    if (!/^http_access deny to_private$/m.test(conf) || !/^http_access deny ip_literal$/m.test(conf) || !/^acl allowed dstdomain -n /m.test(conf)
      || !/\nhttp_access deny all$/.test(conf) || /http_access allow (?!allowed$)/m.test(conf) || /^\s*(include|http_port .*(intercept|tproxy))/im.test(conf)) deny('proxy config is not in the shape squidConf produces');
    return;
  }
  if (!envNameAllowed(k, scfg.env_allow)) deny(`sandbox variable not allowed: ${k}`);
  if (ENV_VALUE[k] && !ENV_VALUE[k].test(s.slice(eq + 1))) deny(`sandbox variable value not allowed: ${s}`);
}

/**
 * Allow-list validation of docker run args: only the flags and value shapes buildRunArgs / buildPgRunArgs /
 * buildProxyRunArgs produce. Everything else is refused: `--volume=...`, glued `-v/c:/h`, `--network=host`, `--net`,
 * bare `-e NAME`, `--env-file`, any `--security-opt` other than no-new-privileges, `--user 0`, `--cgroupns/--pid/--ipc/--uts`,
 * `--device`, `--privileged`, `--volumes-from`, `--cap-add`, `--mount`, `--add-host`, `-p`, ...
 * Required: --cap-drop ALL, --security-opt no-new-privileges, --user, --read-only, --network, --pids-limit, --memory, --label.
 * end: args[0..end) are docker options + image (image at end-1).
 */
export function assertSafeRunArgs(args, end = undefined, { mode = 'step', scfg = SANDBOX_DEFAULTS } = {}) {
  const limit = end === undefined ? args.length : Math.min(Math.max(0, Number(end) || 0), args.length);
  if (limit === 0 && args.length) deny('assertSafeRunArgs: empty range');
  for (let i = 0; i < limit; i++) if (SOCKET_RE.test(String(args[i]))) deny('sandbox args reference the docker socket');
  if (end === undefined) for (let i = limit; i < args.length; i++) if (SOCKET_RE.test(String(args[i]))) deny('sandbox args reference the docker socket');
  if (String(args[0]) !== 'run') deny(`sandbox args must start with run: ${args[0]}`);
  const pg = mode === 'pg';
  const proxy = mode === 'proxy';
  const detached = pg || proxy;
  const noValue = new Set(['--rm', '--read-only', detached ? '-d' : '-i']);
  const single = {
    '--name': (v) => NAME_RE.test(v) || deny(`invalid sandbox container name: ${v}`),
    '--label': (v) => v === RUN_LABEL || deny(`invalid sandbox label: ${v}`),
    '--network': (v) => {
      if (/^(host|container:|default$|bridge$)/i.test(v)) deny(`sandbox refuses host/container/bridge networks: ${v}`);
      if (detached ? !NAME_RE.test(v) : !(v === 'none' || NAME_RE.test(v))) deny(`invalid sandbox network: ${v}`);
    },
    ...(proxy ? { '--entrypoint': (v) => v === 'sh' || deny(`invalid proxy --entrypoint: ${v}`) } : {}),
    '--cap-drop': (v) => v === 'ALL' || deny(`sandbox requires --cap-drop ALL: ${v}`),
    '--security-opt': (v) => v === 'no-new-privileges' || deny(`sandbox --security-opt allows only no-new-privileges: ${v}`),
    '--user': (v) => checkUser(v, mode),
    '--pids-limit': (v) => (/^\d+$/.test(v) && Number(v) > 0) || deny(`invalid sandbox --pids-limit: ${v}`),
    '--memory': (v) => SIZE_RE.test(v) || deny(`invalid sandbox --memory: ${v}`),
    ...(pg ? { '--network-alias': (v) => v === 'pg' || deny(`invalid pg --network-alias: ${v}`) }
      : proxy ? {} : {
        '--cpus': (v) => /^\d+(\.\d+)?$/.test(v) || deny(`invalid sandbox --cpus: ${v}`),
        '-w': (v) => (path.posix.isAbsolute(v) && (v === '/work' || v.startsWith('/work/')) && !v.split('/').includes('..')) || deny(`sandbox workdir must be under /work: ${v}`),
      }),
  };
  const multi = {
    '--tmpfs': (v) => checkTmpfs(v, mode),
    '-e': (v) => checkEnv(v, mode, scfg),
    ...(detached ? {} : { '-v': (v) => checkVolume(v, scfg) }),
  };
  const seen = new Set();
  let image = -1;
  for (let i = 1; i < limit; i++) {
    const a = String(args[i]);
    if (!a.startsWith('-')) { image = i; break; }
    if (noValue.has(a)) { if (seen.has(a)) deny(`duplicate sandbox arg: ${a}`); seen.add(a); continue; }
    const fn = single[a] || multi[a];
    if (!fn) deny(`sandbox arg not allowed: ${a}`);
    if (single[a]) { if (seen.has(a)) deny(`duplicate sandbox arg: ${a}`); seen.add(a); }
    if (i + 1 >= limit) deny(`sandbox arg missing a value: ${a}`);
    fn(String(args[++i]));
  }
  if (image < 0) deny('sandbox args: image not found');
  if (end !== undefined && image !== limit - 1) deny(`sandbox args: extra content before the image (position ${image}, expected ${limit - 1})`);
  for (const req of ['--cap-drop', '--security-opt', '--user', '--read-only', '--network', '--pids-limit', '--memory', '--label']) {
    if (!seen.has(req)) deny(`sandbox args missing required flag: ${req}`);
  }
  return true;
}

export const SWEEP_MAX_AGE_HOURS = 3;

/** Parse `docker <kind> inspect --format '{{.Id}} {{json .Created}}'` into [{ id, created(ms|NaN) }] (pure). */
export function parseCreatedRows(out) {
  const rows = [];
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = /^(\S+)\s+"([^"]*)"\s*$/.exec(line.trim());
    if (m) rows.push({ id: m[1], created: Date.parse(m[2]) });
  }
  return rows;
}

/** Only objects older than maxAgeHours; unparseable creation times are kept (never delete something that may be running). */
export function selectStale(rows, now = Date.now(), maxAgeHours = SWEEP_MAX_AGE_HOURS) {
  return rows.filter((r) => Number.isFinite(r.created) && now - r.created > maxAgeHours * 3600e3).map((r) => r.id);
}

export class Sandbox {
  constructor(cfg = {}, log = () => {}) {
    this.cfg = sandboxConfig(cfg);
    this.log = log;
    this.env = sanitizeEnv(process.env);
    this._probe = null;
  }

  docker(args, { timeoutSec = 120, input } = {}) {
    const r = spawnSync(this.cfg.docker, args, { env: this.env, encoding: 'utf8', windowsHide: true, timeout: timeoutSec * 1000, maxBuffer: 256 * 1024 * 1024, input });
    if (r.error) return { code: -1, stdout: '', stderr: String(r.error.message), timedOut: r.error.code === 'ETIMEDOUT' };
    return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  }

  /** Is Docker usable (cached per run)? */
  probe() {
    if (this._probe) return this._probe;
    const r = this.docker(['version', '--format', '{{.Server.Version}}'], { timeoutSec: 30 });
    this._probe = r.code === 0 && r.stdout.trim()
      ? { ok: true, note: `Docker ${r.stdout.trim()}` }
      : { ok: false, note: `sandbox unavailable: docker version failed (${(r.stderr || r.stdout).trim().slice(0, 160)})` };
    return this._probe;
  }

  imageExists(image) {
    return this.docker(['image', 'inspect', '--format', '{{.Id}}', image], { timeoutSec: 30 }).code === 0;
  }

  /** Image content ID (part of the baseline cache fingerprint); null when unavailable. */
  imageId(image) {
    const r = this.docker(['image', 'inspect', '--format', '{{.Id}}', image], { timeoutSec: 30 });
    return r.code === 0 ? r.stdout.trim() || null : null;
  }

  /**
   * Remove leftovers of earlier runs: only objects labelled RUN_LABEL and older than maxAgeHours (default 3).
   * Cache volumes carry a different label. The age floor keeps a concurrent self-check or run safe.
   */
  sweep({ now = Date.now(), maxAgeHours = SWEEP_MAX_AGE_HOURS } = {}) {
    const ids = (out) => out.split(/\s+/).map((s) => s.trim()).filter(Boolean);
    const stale = (kind, list, field) => {
      if (!list.length) return [];
      const r = this.docker([kind, 'inspect', '--format', `{{${kind === 'volume' ? '.Name' : '.Id'}}} {{json .${field}}}`, ...list]);
      return selectStale(parseCreatedRows(r.stdout), now, maxAgeHours);
    };
    const c = stale('container', ids(this.docker(['ps', '-aq', '--no-trunc', '--filter', `label=${RUN_LABEL}`]).stdout), 'Created');
    if (c.length) this.docker(['rm', '-f', ...c]);
    const v = stale('volume', ids(this.docker(['volume', 'ls', '-q', '--filter', `label=${RUN_LABEL}`]).stdout), 'CreatedAt');
    if (v.length) this.docker(['volume', 'rm', '-f', ...v]);
    const n = stale('network', ids(this.docker(['network', 'ls', '-q', '--no-trunc', '--filter', `label=${RUN_LABEL}`]).stdout), 'Created');
    if (n.length) this.docker(['network', 'rm', ...n]);
    return { containers: c.length, volumes: v.length, networks: n.length };
  }

  ensureCacheVolumes() {
    for (const spec of Object.values(this.cfg.caches)) {
      if (spec && NAME_RE.test(spec.volume)) this.docker(['volume', 'create', '--label', CACHE_LABEL, spec.volume]);
    }
  }

  /** Load git trees into a fresh volume: base (committed as HEAD), then optionally merged (becomes the index). */
  async createTree({ prefix, image, mirror, baseTree, mergedTree = null, hooksDir, tmpfs = [] }) {
    for (const p of tmpfs) assertTmpfsPath(p);
    const volume = uniqueName(`${prefix}-vol`);
    const mk = this.docker(['volume', 'create', '--label', RUN_LABEL, volume]);
    if (mk.code !== 0) throw new EnvError(`sandbox volume create failed: ${mk.stderr.trim().slice(0, 200)}`);
    const tree = { volume, image, tmpfs };
    try {
      await this._load(tree, mirror, baseTree, 'base', hooksDir);
      if (mergedTree) await this._load(tree, mirror, mergedTree, 'merged', hooksDir);
    } catch (e) {
      this.destroy(tree);
      throw e;
    }
    return tree;
  }

  async _load(tree, mirror, treeish, phase, hooksDir) {
    const name = uniqueName(`load-${phase}`);
    const args = buildRunArgs({ name, image: tree.image, volume: tree.volume, workdir: '/work', interactive: true, argv: ['/opt/gate/prepare-tree.sh', phase] }, this.cfg);
    const archive = gitSpawn(['archive', '--format=tar', treeish], { cwd: mirror, hooksDir });
    let archErr = '';
    archive.stderr.on('data', (d) => { archErr += d; });
    const archDone = new Promise((res) => archive.on('close', (code) => res(code)));
    const r = await run([this.cfg.docker, ...args], { env: this.env, timeoutSec: 600, stdinFrom: archive.stdout, onTimeout: () => this.docker(['rm', '-f', name]) });
    const ac = await archDone;
    if (ac !== 0) throw new Error(`git archive ${treeish} failed: ${archErr.slice(-300)}`);
    if (r.code !== 0) throw new EnvError(`sandbox code load (${phase}) failed: ${r.output.slice(-400)}`);
  }

  /** Run one step on a tree volume. Resolves { code, timedOut, output, seconds, sandboxError? }. */
  async exec(tree, argv, opts = {}) {
    if (opts.network === 'egress') return this.withEgressProxy((net) => this._exec(tree, argv, { ...opts, network: net, env: proxyEnv(opts.env || {}) }));
    return this._exec(tree, argv, opts);
  }

  /**
   * Egress steps: a fresh --internal network (the step joins only this one) + a dedicated outbound network;
   * a squid proxy joins both. fn(internalNetwork) runs, then proxy and networks are destroyed.
   */
  async withEgressProxy(fn) {
    const intNet = uniqueName('egress-int');
    const outNet = uniqueName('egress-out');
    const name = uniqueName('egress-proxy');
    const made = [];
    try {
      for (const [n, internal] of [[intNet, true], [outNet, false]]) {
        const mk = this.docker(['network', 'create', ...(internal ? ['--internal'] : []), '--label', RUN_LABEL, n]);
        if (mk.code !== 0) throw new EnvError(`egress network create failed: ${mk.stderr.trim().slice(0, 200)}`);
        made.push(n);
      }
      const conf = squidConf(this.cfg.egress_proxy.allow_domains, { allowFakeIp: this.cfg.egress_proxy.allow_fake_ip_dns === true });
      const st = this.docker(buildProxyRunArgs({ name, network: outNet, image: this.cfg.egress_proxy.image, conf }, this.cfg), { timeoutSec: 300 });
      if (st.code !== 0) throw new EnvError(`proxy container failed to start: ${st.stderr.trim().slice(0, 200)}`);
      const cn = this.docker(['network', 'connect', '--alias', PROXY_ALIAS, intNet, name]);
      if (cn.code !== 0) throw new EnvError(`proxy failed to join the internal network: ${cn.stderr.trim().slice(0, 200)}`);
      let ready = false;
      for (let i = 0; i < 30 && !ready; i++) {
        const lg = this.docker(['logs', name], { timeoutSec: 15 });
        ready = /Accepting HTTP Socket connections|listening port: 3128/.test(lg.stdout + lg.stderr);
        if (!ready) await new Promise((r) => setTimeout(r, 1000));
      }
      if (!ready) throw new EnvError('proxy container not ready within 30s');
      this.log(`    [sandbox] egress via proxy ${name} (internal network ${intNet}, ${this.cfg.egress_proxy.allow_domains.length} allowed domains)`);
      return await fn(intNet, name);
    } finally {
      this.docker(['rm', '-f', name], { timeoutSec: 60 });
      for (const n of made) this.docker(['network', 'rm', n], { timeoutSec: 60 });
    }
  }

  async _exec(tree, argv, { cwd = '.', network = 'none', env = {}, caches = [], timeoutSec = 600 } = {}) {
    const name = uniqueName('step');
    const workdir = path.posix.join('/work/src', String(cwd).replace(/\\/g, '/'));
    if (!workdir.startsWith('/work/src')) throw new Error(`cwd escapes the checkout: ${cwd}`);
    const args = buildRunArgs({ name, image: tree.image, volume: tree.volume, workdir, network, env, caches, argv, tmpfs: tree.tmpfs || [] }, this.cfg);
    this.log(`    [sandbox] ${name} image=${tree.image} network=${network} user=${this.cfg.user} cwd=${workdir} $ ${argv.join(' ').slice(0, 200)}`);
    const r = await run([this.cfg.docker, ...args], { env: this.env, timeoutSec, onTimeout: () => this.docker(['rm', '-f', name], { timeoutSec: 60 }) });
    if (r.timedOut) this.docker(['rm', '-f', name], { timeoutSec: 60 });
    // docker CLI failures (daemon gone, image missing) are environment problems, not the PR's
    if (r.code === 125 || /Cannot connect to the Docker daemon|error during connect|docker daemon is not running/i.test(r.output.slice(-2000))) r.sandboxError = true;
    return r;
  }

  /** Read a file from the volume (e.g. a junit XML); null when missing. */
  readFile(tree, relPath) {
    const p = path.posix.join('/work', relPath);
    if (!p.startsWith('/work/')) throw new Error('readFile escapes /work');
    const args = buildRunArgs({ name: uniqueName('read'), image: tree.image, volume: tree.volume, workdir: '/work', argv: ['cat', p] }, this.cfg);
    const r = this.docker(args, { timeoutSec: 120 });
    return r.code === 0 ? r.stdout : null;
  }

  destroy(tree) {
    if (tree?.volume) this.docker(['volume', 'rm', '-f', tree.volume], { timeoutSec: 120 });
  }

  /**
   * Start a Postgres reachable only on an --internal network; fn(network, host, { user, database }) then cleanup.
   * Once ready, via the in-container local socket (superuser):
   *   1) create configured NOLOGIN roles (sandbox.pg.pre_roles) that migrations may GRANT to;
   *   2) create the test role `gate` (LOGIN NOSUPERUSER CREATEDB NOCREATEROLE) and its database `gate_test`;
   *      not a superuser and not in pg_execute_server_program, so `COPY ... PROGRAM` is refused.
   *      No CREATEROLE: on old versions it can grant itself pg_execute_server_program;
   *   3) give `gate` ownership of schema public in the test db and templates (tests that recreate databases);
   *   4) rewrite pg_hba: reject the postgres superuser over the network, trust the rest.
   */
  async withPg(prefix, fn) {
    const net = uniqueName(`${prefix}-pgnet`);
    const pg = uniqueName(`${prefix}-pg`);
    const mk = this.docker(['network', 'create', '--internal', '--label', RUN_LABEL, net]);
    if (mk.code !== 0) throw new EnvError(`internal network create failed: ${mk.stderr.trim().slice(0, 200)}`);
    try {
      const st = this.docker(buildPgRunArgs({ name: pg, network: net, image: this.cfg.pg.image }, this.cfg), { timeoutSec: 300 });
      if (st.code !== 0) throw new EnvError(`pg container failed to start: ${st.stderr.trim().slice(0, 200)}`);
      let ready = false;
      for (let i = 0; i < 60 && !ready; i++) {
        ready = this.docker(['exec', pg, 'pg_isready', '-U', 'postgres', '-h', 'localhost'], { timeoutSec: 15 }).code === 0;
        if (!ready) await new Promise((r) => setTimeout(r, 1000));
      }
      if (!ready) throw new EnvError('pg container not ready within 60s');
      const setup = this.docker(['exec', '-i', pg, 'psql', '-v', 'ON_ERROR_STOP=1', '-q', '-U', 'postgres', '-d', 'postgres'], { input: pgSetupSql(this.cfg.pg.pre_roles), timeoutSec: 60 });
      if (setup.code !== 0) throw new EnvError(`pg role setup failed: ${(setup.stderr || setup.stdout).trim().slice(0, 200)}`);
      const psql = (db, sql) => this.docker(['exec', pg, 'psql', '-v', 'ON_ERROR_STOP=1', '-q', '-U', 'postgres', '-d', db, '-c', sql], { timeoutSec: 60 });
      const steps = [
        ['postgres', "UPDATE pg_database SET datallowconn = true WHERE datname = 'template0'"],
        ...[PG_TEST_DB, 'template1', 'template0'].map((db) => [db, `ALTER SCHEMA public OWNER TO ${PG_TEST_USER}`]),
        ['postgres', "UPDATE pg_database SET datallowconn = false WHERE datname = 'template0'"],
      ];
      for (const [db, sql] of steps) {
        const r = psql(db, sql);
        if (r.code !== 0) throw new EnvError(`pg public schema ownership failed (${db}): ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
      }
      const hba = this.docker(['exec', pg, 'sh', '-c', `printf '${PG_HBA.replace(/\n/g, '\\n')}' > "$PGDATA/pg_hba.conf" && psql -q -U postgres -d postgres -Atc 'select pg_reload_conf()'`], { timeoutSec: 60 });
      if (hba.code !== 0) throw new EnvError(`pg_hba rewrite failed: ${(hba.stderr || hba.stdout).trim().slice(0, 200)}`);
      return await fn(net, 'pg', { user: PG_TEST_USER, database: PG_TEST_DB });
    } finally {
      this.docker(['rm', '-f', pg], { timeoutSec: 60 });
      this.docker(['network', 'rm', net], { timeoutSec: 60 });
    }
  }
}
