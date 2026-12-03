import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRunArgs, buildPgRunArgs, buildProxyRunArgs, assertSafeRunArgs, squidConf, proxyEnv, envNameAllowed, assertTmpfsPath, uniqueName, selectStale, parseCreatedRows,
  sandboxConfig, ip4, PREFIX, RUN_LABEL, SANDBOX_DEFAULTS, inFakeIpRange, fakeIpDnsVerdict, FAKE_IP_RANGE } from '../lib/sandbox.mjs';
import { checkFakeIpDns } from '../gate.mjs';

const step = (o = {}) => buildRunArgs({ name: `${PREFIX}-step-1`, image: 'img:1', volume: `${PREFIX}-vol-1`, argv: ['npm', 'test'], ...o });

test('step containers: non-root, no capabilities, read-only, no network, labelled, named volume only', () => {
  const a = step();
  const at = (flag) => a[a.indexOf(flag) + 1];
  assert.equal(at('--network'), 'none');
  assert.equal(at('--cap-drop'), 'ALL');
  assert.equal(at('--security-opt'), 'no-new-privileges');
  assert.equal(at('--user'), '1000:1000');
  assert.equal(at('--label'), RUN_LABEL);
  assert.ok(a.includes('--read-only'));
  assert.equal(at('-v'), `${PREFIX}-vol-1:/work`);
  assert.deepEqual(a.slice(-3), ['img:1', 'npm', 'test']);
});

test('step containers refuse host paths, bad names, bad env, bad caches and bad workdirs', () => {
  assert.throws(() => step({ volume: 'C:/host/dir' }), /named volumes only/);
  assert.throws(() => step({ name: 'other-step' }), /container name/);
  assert.throws(() => step({ env: { GITHUB_TOKEN: 'x' } }), /not allowed/);
  assert.throws(() => step({ env: { HTTPS_PROXY: 'http://evil:1' } }), /value not allowed/);
  assert.throws(() => step({ caches: ['nope'] }), /unknown cache/);
  assert.throws(() => step({ workdir: '/etc' }), /under \/work/);
  assert.throws(() => step({ network: 'host' }), /network/);
  const withCache = step({ caches: ['npm:ro'] });
  assert.ok(withCache.includes(`${PREFIX}-cache-npm:/cache/npm:ro`));
});

test('assertSafeRunArgs refuses dangerous docker flags', () => {
  const good = step();
  const img = good.indexOf('img:1');
  const inject = (extra) => [...good.slice(0, img), ...extra, ...good.slice(img)];
  for (const extra of [['--privileged'], ['--cap-add', 'SYS_ADMIN'], ['-v', '/var/run/docker.sock:/s'], ['--network', 'host'], ['--pid', 'host'], ['--env-file', 'x'], ['-e', 'PATH'], ['--mount', 'type=bind,src=/,dst=/h']]) {
    assert.throws(() => assertSafeRunArgs(inject(extra), img + extra.length + 1), Error, extra.join(' '));
  }
  assert.throws(() => assertSafeRunArgs(good.filter((x) => x !== '--read-only'), img), /read-only|missing/);
  assert.ok(assertSafeRunArgs(good, img + 1));
});

test('pg and proxy containers pass their own allow-lists', () => {
  const pg = buildPgRunArgs({ name: `${PREFIX}-pg-1`, network: `${PREFIX}-net-1`, image: SANDBOX_DEFAULTS.pg.image });
  assert.equal(pg[pg.indexOf('--user') + 1], '999:999');
  assert.ok(pg.includes('--network-alias'));
  assert.throws(() => buildPgRunArgs({ name: `${PREFIX}-pg-1`, network: 'bridge', image: 'postgres' }), /network/);
  const px = buildProxyRunArgs({ name: `${PREFIX}-proxy-1`, network: `${PREFIX}-out-1`, image: SANDBOX_DEFAULTS.egress_proxy.image, conf: squidConf(['registry.npmjs.org']) });
  assert.ok(px.includes('--cap-drop'));
});

test('service images are pinned by digest', () => {
  assert.match(SANDBOX_DEFAULTS.pg.image, /@sha256:[0-9a-f]{64}$/);
  assert.match(SANDBOX_DEFAULTS.egress_proxy.image, /@sha256:[0-9a-f]{64}$/);
});

test('squid config: CONNECT 443 to allow-listed domains only; private ranges and IP literals denied', () => {
  const c = squidConf(['registry.npmjs.org', 'pypi.org']);
  assert.match(c, /acl allowed dstdomain -n registry\.npmjs\.org pypi\.org/);
  assert.match(c, /http_access deny ip_literal/);
  assert.match(c, /http_access deny to_private/);
  assert.ok(c.includes(`${ip4(10, 0, 0, 0)}/8`) && c.includes(`${ip4(169, 254, 0, 0)}/16`));
  assert.ok(c.trim().endsWith('http_access deny all'));
  assert.throws(() => squidConf([]), /must not be empty/);
  assert.throws(() => squidConf(['evil.com all']), /invalid domain/);
  assert.throws(() => squidConf([ip4(1, 2, 3, 4)]), /invalid domain/);
});

test('proxy env is pinned to the proxy container; env allow-list', () => {
  const e = proxyEnv({ NODE_ENV: 'test' });
  assert.equal(e.HTTPS_PROXY, 'http://egress-proxy:3128');
  assert.equal(e.NODE_ENV, 'test');
  assert.ok(envNameAllowed('PYTEST_ADDOPTS'));
  assert.ok(!envNameAllowed('AWS_SECRET_ACCESS_KEY', ['AWS_SECRET_ACCESS_KEY']), 'sensitive names cannot be allow-listed');
  assert.ok(envNameAllowed('MY_FLAG', ['MY_FLAG']));
});

test('tmpfs paths, unique names, sweep selection, config merge', () => {
  assert.equal(assertTmpfsPath('/var/log/app'), '/var/log/app');
  for (const p of ['/work/x', '/etc/x', '/opt/gate/x', '/var/run/x', '/var/../etc']) assert.throws(() => assertTmpfsPath(p), /invalid sandbox tmpfs/, p);
  assert.match(uniqueName('My Check!'), new RegExp(`^${PREFIX}-my-check-[0-9a-f]{8}$`));
  const now = Date.parse('2026-01-01T12:00:00Z');
  const rows = parseCreatedRows('a "2026-01-01T08:00:00Z"\nb "2026-01-01T11:00:00Z"\nc "garbage"\n');
  assert.deepEqual(selectStale(rows, now), ['a']);
  const s = sandboxConfig({ images: { node: 'n:1' }, pg: { pre_roles: ['r'] } });
  assert.equal(s.images.default, SANDBOX_DEFAULTS.images.default);
  assert.equal(s.images.node, 'n:1');
  assert.equal(s.pg.image, SANDBOX_DEFAULTS.pg.image);
});

test('fake-ip DNS: the range predicate and the allow_fake_ip_dns verdict', async () => {
  assert.ok(inFakeIpRange(ip4(198, 18, 0, 7)));
  assert.ok(inFakeIpRange(ip4(198, 19, 255, 1)));
  assert.ok(!inFakeIpRange(ip4(198, 20, 0, 1)));
  assert.ok(!inFakeIpRange(ip4(10, 0, 0, 1)));
  assert.ok(!inFakeIpRange('::1'));
  const fake = [ip4(198, 18, 0, 21)];
  const real = [ip4(104, 16, 1, 34)];
  assert.equal(fakeIpDnsVerdict({ allowFakeIp: true, domain: 'pypi.org', addresses: fake }).ok, true);
  assert.equal(fakeIpDnsVerdict({ allowFakeIp: true, domain: 'pypi.org', addresses: real }).ok, false, 'on without fake-ip DNS -> error');
  assert.equal(fakeIpDnsVerdict({ allowFakeIp: true, domain: 'pypi.org', addresses: [...fake, ...real] }).ok, false, 'mixed answers -> error');
  assert.equal(fakeIpDnsVerdict({ allowFakeIp: true, domain: 'pypi.org', addresses: null }).ok, false, 'cannot confirm -> error');
  assert.match(fakeIpDnsVerdict({ allowFakeIp: false, domain: 'pypi.org', addresses: fake }).message, /allow_fake_ip_dns is true/);
  assert.equal(fakeIpDnsVerdict({ allowFakeIp: false, domain: 'pypi.org', addresses: real }).ok, true);
  // checkFakeIpDns (the self-check step) with an injected resolver.
  const logs = [];
  const lookup = (addrs) => async () => addrs.map((address) => ({ address, family: 4 }));
  assert.equal(await checkFakeIpDns({ allow_domains: ['pypi.org'], allow_fake_ip_dns: true }, (m) => logs.push(m), lookup(real)), false);
  assert.match(logs.at(-1), /FAIL: allow_fake_ip_dns is true but DNS does not answer pypi\.org/);
  assert.equal(await checkFakeIpDns({ allow_domains: ['pypi.org'], allow_fake_ip_dns: true }, (m) => logs.push(m), lookup(fake)), true);
  assert.equal(await checkFakeIpDns({ allow_domains: ['pypi.org'], allow_fake_ip_dns: true }, () => {}, async () => { throw new Error('ENOTFOUND'); }), false);
  // The exemption stays narrow: only the fake-ip range leaves the deny list, every other private range stays, and the
  // allow-list check runs before it (a non-allowed name never reaches a fake-ip address).
  const conf = squidConf(['pypi.org'], { allowFakeIp: true });
  const priv = conf.split('\n').find((l) => l.startsWith('acl to_private'));
  assert.ok(!priv.includes(FAKE_IP_RANGE));
  for (const r of [`/8`, `/16`, `/16`, `/8`]) assert.ok(priv.includes(r), r);
  const lines = conf.split('\n');
  assert.ok(lines.indexOf('http_access deny ip_literal') < lines.indexOf('http_access deny !allowed'));
  assert.ok(lines.indexOf('http_access deny !allowed') < lines.indexOf('http_access deny to_private'));
});

test('checkFakeIpDns: resolves every allow_domain; any fake-ip domain counts as fake-ip', async () => {
  const fake = [ip4(198, 18, 0, 21)];
  const real = [ip4(104, 16, 1, 34)];
  const byDomain = (map) => async (d) => {
    if (map[d] instanceof Error) throw map[d];
    return (map[d] || []).map((address) => ({ address, family: 4 }));
  };
  // First domain returns real IP (e.g. in proxy fake-ip-filter), second returns fake-ip -> treated as fake-ip environment.
  const logs1 = [];
  const ok1 = await checkFakeIpDns(
    { allow_domains: ['registry.npmjs.org', 'pypi.org'], allow_fake_ip_dns: true },
    (m) => logs1.push(m),
    byDomain({ 'registry.npmjs.org': real, 'pypi.org': fake }),
  );
  assert.equal(ok1, true, 'second domain fake-ip justifies allow_fake_ip_dns');
  assert.match(logs1.at(-1), /DNS answers pypi\.org with fake-ip addresses/);
  // Same setup with allow_fake_ip_dns=false -> still recognised as fake-ip (logs advice).
  const logs2 = [];
  const ok2 = await checkFakeIpDns(
    { allow_domains: ['registry.npmjs.org', 'pypi.org'], allow_fake_ip_dns: false },
    (m) => logs2.push(m),
    byDomain({ 'registry.npmjs.org': real, 'pypi.org': fake }),
  );
  assert.equal(ok2, true);
  assert.match(logs2.at(-1), /DNS answers pypi\.org with fake-ip addresses.*allow_fake_ip_dns is true/);
  // All domains return real IPs -> not fake-ip; allow_fake_ip_dns=true fails and names all checked domains.
  const logs3 = [];
  const ok3 = await checkFakeIpDns(
    { allow_domains: ['registry.npmjs.org', 'pypi.org'], allow_fake_ip_dns: true },
    (m) => logs3.push(m),
    byDomain({ 'registry.npmjs.org': real, 'pypi.org': real }),
  );
  assert.equal(ok3, false);
  assert.match(logs3.at(-1), /FAIL: allow_fake_ip_dns is true.*registry\.npmjs\.org, pypi\.org/);
  // First domain lookup fails, second returns fake-ip -> still recognised as fake-ip.
  const ok4 = await checkFakeIpDns(
    { allow_domains: ['registry.npmjs.org', 'pypi.org'], allow_fake_ip_dns: true },
    () => {},
    byDomain({ 'registry.npmjs.org': new Error('ENOTFOUND'), 'pypi.org': fake }),
  );
  assert.equal(ok4, true);
});