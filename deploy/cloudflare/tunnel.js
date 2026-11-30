#!/usr/bin/env node
// Puts a Bid Finder server on the internet through Cloudflare Zero Trust, in
// one go, with nothing opened on your router:
//
//   1. creates a Cloudflare Tunnel (or reuses the one with the same name);
//   2. routes your address to this machine's port, keeping any other
//      addresses the tunnel already serves (a tunnel shared with another app is fine);
//   3. points the address at the tunnel in DNS;
//   4. optionally locks /admin with Cloudflare Access, so only the email
//      addresses you name can open it (a one-time code is emailed to them);
//   5. optionally installs cloudflared as a service that starts at boot.
//
//   CLOUDFLARE_API_TOKEN=... node deploy/cloudflare/tunnel.js --domain bids.example.co.uk \
//        [--port 3000] [--admin-email you@example.co.uk] [--install-service]
//
// Works the same on Linux (Raspberry Pi), macOS (Mac mini) and Windows. Safe to
// run again: everything is looked up first and only changed if it differs.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const API = 'https://api.cloudflare.com/client/v4';

// The token needs: Account > Cloudflare Tunnel > Edit, Zone > DNS > Edit, and for
// the /admin lock Account > Access: Apps and Policies > Edit and Access:
// Organizations, Identity Providers, and Groups > Edit. This link fills in all but
// the tunnel permission, which Cloudflare's links cannot pre-select.
const KEYS = [{ key: 'dns', type: 'edit' }, { key: 'access', type: 'edit' }, { key: 'access_acct', type: 'edit' }];
export const TOKEN_URL = `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(JSON.stringify(KEYS))}&accountId=*&zoneId=all&name=${encodeURIComponent('Bid Finder setup')}`;

export class CloudflareError extends Error {}

export function client({ fetchFn = fetch, token }) {
  return async (method, path, body) => {
    const res = await fetchFn(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': 'bidfinder-setup-tunnel' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { errors: [{ message: text.slice(0, 200) }] }; }
    if (!res.ok || data.success === false) {
      const why = data.errors?.map((e) => `${e.message}${e.code ? ` (${e.code})` : ''}`).join('; ') || `HTTP ${res.status}`;
      const hint = res.status === 403 || /auth/i.test(why) ? ` The token may be missing a permission; see ${TOKEN_URL}` : '';
      throw new CloudflareError(`Cloudflare ${method} ${path.split('?')[0]} failed: ${why}.${hint}`);
    }
    return data.result;
  };
}

// The zone holding a name: bids.example.co.uk may live in example.co.uk.
export async function findZone(cf, domain) {
  const parts = domain.split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    const zones = await cf('GET', `/zones?name=${encodeURIComponent(parts.slice(i).join('.'))}`);
    if (zones?.length) return zones[0];
  }
  throw new CloudflareError(`No Cloudflare zone found for ${domain}. Add the domain to Cloudflare first, and check the token can see it.`);
}

export async function ensureTunnel(cf, accountId, name) {
  const found = await cf('GET', `/accounts/${accountId}/cfd_tunnel?is_deleted=false&name=${encodeURIComponent(name)}`);
  const tunnel = found?.find((t) => t.name === name) || await cf('POST', `/accounts/${accountId}/cfd_tunnel`, { name, config_src: 'cloudflare' });
  const token = tunnel.token || await cf('GET', `/accounts/${accountId}/cfd_tunnel/${tunnel.id}/token`);
  return { id: tunnel.id, name, token, created: !found?.some((t) => t.name === name) };
}

// The tunnel's routing rules with this hostname pointed at the port. Rules for
// other hostnames are kept; the catch-all 404 always comes last.
export function withRoute(ingress = [], hostname, service) {
  const others = ingress.filter((r) => r.hostname && r.hostname !== hostname);
  return [...others, { hostname, service, originRequest: {} }, { service: 'http_status:404' }];
}

export async function routeTunnel(cf, accountId, tunnelId, hostname, port) {
  // 127.0.0.1, not localhost: on macOS "localhost" can resolve to ::1 first, where Bid Finder is not listening.
  const service = `http://127.0.0.1:${port}`;
  // A failed read stops here: treating it as "no routes yet" would make the PUT
  // below wipe every other hostname this tunnel serves. Only a successful read
  // with no config (a brand-new tunnel) counts as empty.
  const current = await cf('GET', `/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`);
  const ingress = current?.config?.ingress || [];
  const existing = ingress.find((r) => r.hostname === hostname);
  if (existing?.service === service && ingress.at(-1)?.service?.startsWith('http_status:')) return 'kept';
  await cf('PUT', `/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`, { config: { ...current?.config, ingress: withRoute(ingress, hostname, service) } });
  return existing ? 'updated' : 'added';
}

// A proxied CNAME to <tunnel>.cfargotunnel.com. A record pointing somewhere
// else is only replaced when asked, so an existing site is never cut off by accident.
export async function routeDns(cf, zoneId, hostname, tunnelId, { replace = false } = {}) {
  const target = `${tunnelId}.cfargotunnel.com`;
  const records = (await cf('GET', `/zones/${zoneId}/dns_records?name=${encodeURIComponent(hostname)}`)) || [];
  const body = { type: 'CNAME', name: hostname, content: target, proxied: true, ttl: 1, comment: 'Bid Finder (Cloudflare Tunnel)' };
  const same = records.find((r) => r.type === 'CNAME' && r.content === target);
  if (same) {
    if (same.proxied) return 'kept';
    await cf('PATCH', `/zones/${zoneId}/dns_records/${same.id}`, { proxied: true });
    return 'updated';
  }
  const tunnelCname = records.find((r) => r.type === 'CNAME' && r.content.endsWith('.cfargotunnel.com'));
  const blocking = records.filter((r) => ['A', 'AAAA', 'CNAME'].includes(r.type) && r !== tunnelCname);
  if (blocking.length && !replace) {
    throw new CloudflareError(`${hostname} already points somewhere else in DNS (${blocking.map((r) => `${r.type} ${r.content}`).join(', ')}). Run again with --replace-dns to point it at this server instead.`);
  }
  for (const r of blocking) await cf('DELETE', `/zones/${zoneId}/dns_records/${r.id}`);
  if (tunnelCname) {
    await cf('PATCH', `/zones/${zoneId}/dns_records/${tunnelCname.id}`, body);
    return 'updated';
  }
  await cf('POST', `/zones/${zoneId}/dns_records`, body);
  return blocking.length ? 'replaced' : 'added';
}

// Cloudflare Access in front of /admin: only these emails get in, after typing a
// code emailed to them. Bid Finder's own admin sign-in still applies behind it.
export async function lockAdmin(cf, accountId, hostname, emails, { sessionHours = 720 } = {}) {
  try {
    await cf('GET', `/accounts/${accountId}/access/organizations`);
  } catch (err) {
    throw new CloudflareError(`Cloudflare Zero Trust is not switched on for this account yet. Open https://one.dash.cloudflare.com/ once, pick a team name and the Free plan, then run this again. (${err.message})`);
  }
  const idps = (await cf('GET', `/accounts/${accountId}/access/identity_providers`)) || [];
  if (!idps.some((p) => p.type === 'onetimepin')) {
    await cf('POST', `/accounts/${accountId}/access/identity_providers`, { name: 'One-time PIN', type: 'onetimepin', config: {} });
  }
  const policyName = `Bid Finder admins (${hostname})`;
  const policyBody = { name: policyName, decision: 'allow', include: emails.map((email) => ({ email: { email } })), session_duration: `${sessionHours}h` };
  const policies = (await cf('GET', `/accounts/${accountId}/access/policies`)) || [];
  const oldPolicy = policies.find((p) => p.name === policyName);
  const policy = oldPolicy
    ? await cf('PUT', `/accounts/${accountId}/access/policies/${oldPolicy.id}`, policyBody)
    : await cf('POST', `/accounts/${accountId}/access/policies`, policyBody);
  const domain = `${hostname}/admin`;
  const appBody = {
    name: `Bid Finder admin (${hostname})`, type: 'self_hosted', domain, session_duration: `${sessionHours}h`,
    app_launcher_visible: false, policies: [{ id: policy.id, precedence: 1 }],
  };
  const apps = (await cf('GET', `/accounts/${accountId}/access/apps`)) || [];
  const oldApp = apps.find((a) => a.domain === domain);
  if (oldApp) await cf('PUT', `/accounts/${accountId}/access/apps/${oldApp.id}`, appBody);
  else await cf('POST', `/accounts/${accountId}/access/apps`, appBody);
  return oldApp ? 'updated' : 'added';
}

// Installs cloudflared as a service that starts at boot, running this tunnel.
// An older install (another token) is replaced.
// The full path, because sudo resets PATH and would not find a Homebrew install.
export function findCloudflared(env = process.env, platform = process.platform) {
  const name = platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const dirs = (env.PATH || '').split(path.delimiter).concat(platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']);
  return dirs.map((d) => path.join(d, name)).find((f) => fs.existsSync(f)) || name;
}

export function serviceCommands(token, platform = process.platform, isRoot = process.getuid?.() === 0, bin = findCloudflared(process.env, platform)) {
  const sudo = platform !== 'win32' && !isRoot ? ['sudo'] : [];
  return [[...sudo, bin, 'service', 'uninstall'], [...sudo, bin, 'service', 'install', token]];
}

export function installService(token, { run = (cmd) => execFileSync(cmd[0], cmd.slice(1), { stdio: 'inherit' }), platform, isRoot, bin } = {}) {
  const [uninstall, install] = serviceCommands(token, platform, isRoot, bin);
  try { run(uninstall); } catch { /* nothing installed yet */ }
  run(install);
}

export const portFromEnv = (file) => {
  try { return Number(fs.readFileSync(file, 'utf8').match(/^PORT=(\d+)/m)?.[1]) || null; } catch { return null; }
};

export async function setupTunnel({ fetchFn = fetch, token, domain, port = 3000, name = 'bidfinder', adminEmails = [], replaceDns = false, log = console.log }) {
  domain = String(domain || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw new CloudflareError(`That does not look like a domain name: ${domain}`);
  if (!token) throw new CloudflareError(`CLOUDFLARE_API_TOKEN is needed. Create one at ${TOKEN_URL} and add Account > Cloudflare Tunnel > Edit to it.`);
  const cf = client({ fetchFn, token });
  const zone = await findZone(cf, domain);
  const accountId = zone.account.id;
  const tunnel = await ensureTunnel(cf, accountId, name);
  log(`    ${tunnel.created ? 'created' : 'kept   '} tunnel ${name}`);
  log(`    ${(await routeTunnel(cf, accountId, tunnel.id, domain, port)).padEnd(7)} route  https://${domain} -> 127.0.0.1:${port}`);
  log(`    ${(await routeDns(cf, zone.id, domain, tunnel.id, { replace: replaceDns })).padEnd(7)} DNS    ${domain} -> tunnel`);
  let access = null;
  if (adminEmails.length) {
    access = await lockAdmin(cf, accountId, domain, adminEmails);
    log(`    ${access.padEnd(7)} Access https://${domain}/admin for ${adminEmails.join(', ')}`);
  }
  return { zone, tunnel, access };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      domain: { type: 'string' }, port: { type: 'string', short: 'p' }, env: { type: 'string', default: '/etc/bidfinder.env' },
      name: { type: 'string', default: 'bidfinder' }, 'admin-email': { type: 'string', multiple: true, default: [] },
      'install-service': { type: 'boolean', default: false }, 'replace-dns': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 18).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    process.exit(0);
  }
  const port = Number(values.port) || portFromEnv(values.env) || 3000;
  const adminEmails = values['admin-email'].flatMap((e) => e.split(',')).map((e) => e.trim()).filter(Boolean);
  console.log(`==> Cloudflare Tunnel for ${values.domain}`);
  setupTunnel({ token: process.env.CLOUDFLARE_API_TOKEN, domain: values.domain, port, name: values.name, adminEmails, replaceDns: values['replace-dns'] })
    .then(({ tunnel }) => {
      if (values['install-service']) {
        console.log('==> Installing cloudflared as a service that starts at boot');
        installService(tunnel.token);
      } else {
        console.log('    To run it on this machine at boot: run again with --install-service');
      }
      console.log(`Done. Your address may take a minute to answer: https://${values.domain}`);
    })
    .catch((err) => { console.error(err.message); process.exit(1); });
}
