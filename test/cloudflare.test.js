// Cloudflare Zero Trust set-up (deploy/cloudflare/tunnel.js) against a fake Cloudflare API.
import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CloudflareError, TOKEN_URL, findCloudflared, serviceCommands, installService, setupTunnel, withRoute } from '../deploy/cloudflare/tunnel.js';

function fakeCloudflare({ tunnels = [], ingress = null, dns = [], zeroTrust = true, idps = [], policies = [], apps = [], configReadFails = false } = {}) {
  const state = { tunnels: [...tunnels], ingress, dns: [...dns], idps: [...idps], policies: [...policies], apps: [...apps], calls: [] };
  let n = 0;
  const ok = (result) => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true, result }) });
  const bad = (status, message) => ({ ok: false, status, text: async () => JSON.stringify({ success: false, errors: [{ code: 1000, message }] }) });
  const fetchFn = async (url, { method, body }) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace('/client/v4', '');
    const data = body ? JSON.parse(body) : null;
    state.calls.push(`${method} ${path}`);
    if (path === '/zones') return ok(searchParams.get('name') === 'example.co.uk' ? [{ id: 'zone1', name: 'example.co.uk', account: { id: 'acc1' } }] : []);
    if (path === '/accounts/acc1/cfd_tunnel' && method === 'GET') return ok(state.tunnels.filter((t) => t.name === searchParams.get('name')));
    if (path === '/accounts/acc1/cfd_tunnel' && method === 'POST') { const t = { id: `tun${++n}`, name: data.name, token: `token-${n}` }; state.tunnels.push(t); return ok(t); }
    let m = path.match(/^\/accounts\/acc1\/cfd_tunnel\/(\w+)\/token$/);
    if (m) return ok(`token-for-${m[1]}`);
    m = path.match(/^\/accounts\/acc1\/cfd_tunnel\/(\w+)\/configurations$/);
    if (m && method === 'GET' && configReadFails) return bad(500, 'Internal error');
    if (m && method === 'GET') return ok({ config: state.ingress ? { ingress: state.ingress } : null });
    if (m && method === 'PUT') { state.ingress = data.config.ingress; return ok({}); }
    if (path === '/zones/zone1/dns_records' && method === 'GET') return ok(state.dns.filter((r) => r.name === searchParams.get('name')));
    if (path === '/zones/zone1/dns_records' && method === 'POST') { state.dns.push({ id: `dns${++n}`, ...data }); return ok({}); }
    m = path.match(/^\/zones\/zone1\/dns_records\/(\w+)$/);
    if (m && method === 'PATCH') { Object.assign(state.dns.find((r) => r.id === m[1]), data); return ok({}); }
    if (m && method === 'DELETE') { state.dns = state.dns.filter((r) => r.id !== m[1]); return ok({}); }
    if (path === '/accounts/acc1/access/organizations') return zeroTrust ? ok({ name: 'team' }) : bad(404, 'access.api.error.not_found');
    if (path === '/accounts/acc1/access/identity_providers' && method === 'GET') return ok(state.idps);
    if (path === '/accounts/acc1/access/identity_providers' && method === 'POST') { state.idps.push(data); return ok(data); }
    if (path === '/accounts/acc1/access/policies' && method === 'GET') return ok(state.policies);
    if (path === '/accounts/acc1/access/policies' && method === 'POST') { const p = { id: `pol${++n}`, ...data }; state.policies.push(p); return ok(p); }
    m = path.match(/^\/accounts\/acc1\/access\/policies\/(\w+)$/);
    if (m && method === 'PUT') { const p = state.policies.find((x) => x.id === m[1]); Object.assign(p, data); return ok(p); }
    if (path === '/accounts/acc1/access/apps' && method === 'GET') return ok(state.apps);
    if (path === '/accounts/acc1/access/apps' && method === 'POST') { state.apps.push({ id: `app${++n}`, ...data }); return ok({}); }
    m = path.match(/^\/accounts\/acc1\/access\/apps\/(\w+)$/);
    if (m && method === 'PUT') { Object.assign(state.apps.find((a) => a.id === m[1]), data); return ok({}); }
    return bad(404, `unexpected ${method} ${path}`);
  };
  return { fetchFn, state };
}

const quiet = { log: () => {} };

test('tunnel set-up: creates the tunnel, routes the address to the port, adds DNS and locks /admin', async () => {
  const cf = fakeCloudflare();
  const { tunnel, access } = await setupTunnel({ ...quiet, fetchFn: cf.fetchFn, token: 't', domain: 'https://bids.example.co.uk/', port: 3005, adminEmails: ['phil@example.co.uk'] });
  assert.equal(tunnel.token, 'token-1');
  assert.deepEqual(cf.state.ingress, [
    { hostname: 'bids.example.co.uk', service: 'http://127.0.0.1:3005', originRequest: {} },
    { service: 'http_status:404' },
  ]);
  assert.deepEqual(cf.state.dns.map(({ type, name, content, proxied }) => ({ type, name, content, proxied })), [{ type: 'CNAME', name: 'bids.example.co.uk', content: 'tun1.cfargotunnel.com', proxied: true }]);
  assert.equal(access, 'added');
  assert.equal(cf.state.idps[0].type, 'onetimepin', 'one-time codes by email are switched on');
  assert.deepEqual(cf.state.policies[0].include, [{ email: { email: 'phil@example.co.uk' } }]);
  assert.equal(cf.state.apps[0].domain, 'bids.example.co.uk/admin');
  assert.deepEqual(cf.state.apps[0].policies, [{ id: cf.state.policies[0].id, precedence: 1 }]);

  // Running it again changes nothing, and a new admin email updates the same policy.
  const before = cf.state.calls.length;
  await setupTunnel({ ...quiet, fetchFn: cf.fetchFn, token: 't', domain: 'bids.example.co.uk', port: 3005, adminEmails: ['phil@example.co.uk', 'sam@example.co.uk'] });
  const writes = cf.state.calls.slice(before).filter((c) => !c.startsWith('GET'));
  assert.deepEqual(writes, [`PUT /accounts/acc1/access/policies/${cf.state.policies[0].id}`, `PUT /accounts/acc1/access/apps/${cf.state.apps[0].id}`]);
  assert.equal(cf.state.tunnels.length, 1);
  assert.equal(cf.state.dns.length, 1);
  assert.equal(cf.state.policies[0].include.length, 2);
});

test('tunnel set-up: a tunnel shared with another app keeps its other addresses', async () => {
  const cf = fakeCloudflare({
    tunnels: [{ id: 'tunA', name: 'bidfinder' }],
    ingress: [{ hostname: 'hexfront.example.co.uk', service: 'http://127.0.0.1:8080' }, { hostname: 'bids.example.co.uk', service: 'http://127.0.0.1:3000' }, { service: 'http_status:404' }],
  });
  const { tunnel } = await setupTunnel({ ...quiet, fetchFn: cf.fetchFn, token: 't', domain: 'bids.example.co.uk', port: 3001 });
  assert.equal(tunnel.token, 'token-for-tunA', 'the existing tunnel is reused');
  assert.deepEqual(cf.state.ingress.map((r) => r.hostname || r.service), ['hexfront.example.co.uk', 'bids.example.co.uk', 'http_status:404']);
  assert.equal(cf.state.ingress[1].service, 'http://127.0.0.1:3001');
  assert.ok(!cf.state.calls.some((c) => c.includes('/access/')), 'no Access changes without an admin email');
});

test('tunnel set-up: an address already used elsewhere is only taken over when asked', async () => {
  const site = { id: 'old', type: 'A', name: 'bids.example.co.uk', content: '203.0.113.9', proxied: true };
  const cf = fakeCloudflare({ dns: [site] });
  await assert.rejects(setupTunnel({ ...quiet, fetchFn: cf.fetchFn, token: 't', domain: 'bids.example.co.uk' }), /already points somewhere else.*--replace-dns/);
  assert.deepEqual(cf.state.dns, [site]);
  await setupTunnel({ ...quiet, fetchFn: cf.fetchFn, token: 't', domain: 'bids.example.co.uk', replaceDns: true });
  assert.deepEqual(cf.state.dns.map((r) => `${r.type} ${r.content}`), ['CNAME tun1.cfargotunnel.com']);

  // Moving to a new tunnel updates the old tunnel's record without asking.
  const moved = fakeCloudflare({ dns: [{ id: 'c1', type: 'CNAME', name: 'bids.example.co.uk', content: 'oldtunnel.cfargotunnel.com', proxied: true }] });
  await setupTunnel({ ...quiet, fetchFn: moved.fetchFn, token: 't', domain: 'bids.example.co.uk' });
  assert.deepEqual(moved.state.dns.map((r) => r.content), ['tun1.cfargotunnel.com']);
});

test('tunnel set-up: clear messages for a missing token, unknown domain or Zero Trust not switched on', async () => {
  const cf = fakeCloudflare({ zeroTrust: false });
  await assert.rejects(setupTunnel({ ...quiet, fetchFn: cf.fetchFn, token: '', domain: 'bids.example.co.uk' }), (e) => e instanceof CloudflareError && e.message.includes(TOKEN_URL));
  await assert.rejects(setupTunnel({ ...quiet, fetchFn: cf.fetchFn, token: 't', domain: 'bids.other.org' }), /No Cloudflare zone/);
  await assert.rejects(setupTunnel({ ...quiet, fetchFn: cf.fetchFn, token: 't', domain: 'bids.example.co.uk', adminEmails: ['a@b.co'] }), /one\.dash\.cloudflare\.com.*team name/);
  assert.match(decodeURIComponent(TOKEN_URL), /"key":"dns","type":"edit"/);
});

test('tunnel set-up helpers: routing rules and the boot service', () => {
  assert.deepEqual(withRoute(undefined, 'a.com', 'http://127.0.0.1:1'), [{ hostname: 'a.com', service: 'http://127.0.0.1:1', originRequest: {} }, { service: 'http_status:404' }]);
  assert.deepEqual(serviceCommands('TOK', 'darwin', false, '/opt/homebrew/bin/cloudflared')[1], ['sudo', '/opt/homebrew/bin/cloudflared', 'service', 'install', 'TOK']);
  assert.deepEqual(serviceCommands('TOK', 'linux', true, 'cloudflared')[1], ['cloudflared', 'service', 'install', 'TOK']);
  assert.deepEqual(serviceCommands('TOK', 'win32', false, 'cloudflared.exe')[1], ['cloudflared.exe', 'service', 'install', 'TOK']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-cfd-'));
  fs.writeFileSync(path.join(dir, 'cloudflared'), '');
  assert.equal(findCloudflared({ PATH: dir }, 'darwin'), path.join(dir, 'cloudflared'), 'found by full path, so sudo can run it');
  const ran = [];
  installService('TOK', { platform: 'linux', isRoot: true, bin: 'cloudflared', run: (cmd) => { ran.push(cmd.join(' ')); if (cmd.includes('uninstall')) throw new Error('not installed'); } });
  assert.deepEqual(ran, ['cloudflared service uninstall', 'cloudflared service install TOK'], 'a first install does not fail on the clean-up step');
});

test('tunnel set-up: a failed read of the routes stops before anything is overwritten', async () => {
  const ingress = [{ hostname: 'hexfront.example.co.uk', service: 'http://127.0.0.1:8080' }, { service: 'http_status:404' }];
  const cf = fakeCloudflare({ tunnels: [{ id: 'tunA', name: 'bidfinder' }], ingress, configReadFails: true });
  await assert.rejects(setupTunnel({ ...quiet, fetchFn: cf.fetchFn, token: 't', domain: 'bids.example.co.uk', port: 3000 }), CloudflareError);
  assert.ok(!cf.state.calls.some((c) => c.startsWith('PUT') && c.endsWith('/configurations')), 'no PUT that would replace the other routes');
  assert.deepEqual(cf.state.ingress, ingress);
});
