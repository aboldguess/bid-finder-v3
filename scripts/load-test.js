#!/usr/bin/env node
// How many visitors can this machine take? Starts a throwaway hosted copy with
// made-up notices (never your real database), sends it a burst of visitors and
// prints how fast each page answered.
//
//   npm run loadtest                          20,000 notices, 50 people at once
//   npm run loadtest -- --people 100 --seconds 10
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  notices: { type: 'string', default: '20000' }, people: { type: 'string', default: '50' }, seconds: { type: 'string', default: '6' },
} });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bidfinder-load-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
Object.assign(process.env, { DATA_DIR: dir, HOSTED: 'true', NODE_ENV: 'production', LOG_LEVEL: 'error', TRUST_PROXY: 'loopback', CLIENT_IP_HEADER: 'CF-Connecting-IP', BASE_URL: 'http://localhost' });

const { getDb } = await import('../src/db/index.js');
const { ensureSources, saveOpportunities } = await import('../src/ingest/run.js');
const { serve } = await import('../src/server.js');
const { presets } = await import('../src/match/presets.js');

const db = getDb();
ensureSources(db);
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const words = presets.flatMap((p) => p.keywords);
const codes = presets.flatMap((p) => p.cpv).map((c) => c.padEnd(8, '0'));
const filler = 'The authority requires a suitably qualified supplier to deliver the works described in the tender documents, including mobilisation, reporting, handover and aftercare for the whole term. ';
const make = (i) => ({
  external_id: `load-${i}`, title: `${pick(words)} and ${pick(words)} for ${pick(['a county council', 'an NHS trust', 'a water company', 'a rail operator'])}, lot ${i}`,
  summary: `${filler}${pick(words)}. ${filler}${pick(words)}.`, url: 'https://example.com/notice', funder: `Buyer ${i % 900}`, country: pick(['GB', 'GB', 'GB', 'IE', 'FR', 'US']),
  cpv_codes: `${pick(codes)} ${pick(codes)}`, award_max: Math.round(Math.random() * 5e6), closes_at: new Date(Date.now() + (1 + Math.random() * 80) * 864e5).toISOString(), currency: 'GBP',
});
saveOpportunities(db, { key: 'find-a-tender', type: 'tender' }, Array.from({ length: Number(values.notices) }, (_, i) => make(i)));

const { server, port } = await serve({ port: 4300, host: '127.0.0.1', scheduler: false });
const agent = new http.Agent({ keepAlive: true, maxSockets: Number(values.people) });
let cookie = '';
const get = (url, ip) => new Promise((resolve) => {
  const started = performance.now();
  http.get({ port, path: url, agent, headers: { 'CF-Connecting-IP': ip, 'Accept-Encoding': 'gzip', ...(url === '/feed' ? { Cookie: cookie } : {}) } }, (res) => {
    res.resume();
    res.on('end', () => resolve({ ms: performance.now() - started, status: res.statusCode, cookie: res.headers['set-cookie']?.[0].split(';')[0] }));
  }).on('error', () => resolve({ ms: performance.now() - started, status: 0 }));
});

const pages = {
  'Home page': () => '/',
  'Pricing': () => '/pricing',
  'Sign-up form': () => '/register',
  'Finder, popular choices': () => `/try/results?presets=${presets[Math.floor(Math.random() * 6)].id}&countries=GB`,
  'Finder, all different': () => `/try/results?keywords=${encodeURIComponent(`${pick(words)}, ${pick(words)}`)}&countries=GB`,
  'Demo account feed': () => '/feed',
  'Page that does not exist': () => '/wp-login.php',
};
console.log(`${values.notices} notices, ${values.people} people at once, ${os.cpus()[0]?.model?.trim() || 'this machine'}\n`);
console.log('Page                        per second   typical   slowest 5%   failed');
cookie = (await get('/demo', '10.9.9.9')).cookie;
let failed = 0;
for (const [name, url] of Object.entries(pages)) {
  const until = Date.now() + Number(values.seconds) * 1000;
  const results = [];
  let n = 0;
  await Promise.all(Array.from({ length: Number(values.people) }, async () => {
    // Every request comes from a different address, as a crowd from a launch post would.
    while (Date.now() < until) { n++; results.push(await get(url(), `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`)); }
  }));
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  const bad = results.filter((r) => r.status === 0 || r.status >= 500).length;
  failed += bad;
  const at = (p) => `${Math.round(ms[Math.min(ms.length - 1, Math.floor(ms.length * p))])} ms`;
  console.log(`${name.padEnd(28)}${String(Math.round(results.length / Number(values.seconds))).padStart(10)}${at(0.5).padStart(10)}${at(0.95).padStart(13)}${String(bad).padStart(9)}`);
}
console.log(`\nSessions left in the database: ${db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n}. Memory: ${Math.round(process.memoryUsage().rss / 1e6)} MB.`);
agent.destroy();
server.close();
server.closeAllConnections();
process.exit(failed ? 1 : 0);
