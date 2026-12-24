// What strangers from a launch post meet: the public finder, the demo
// account, feedback, and the protections that keep a small machine up.
import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { config } from '../src/config.js';
import { openDb } from '../src/db/index.js';
import { saveOpportunities, ensureSources } from '../src/ingest/run.js';
import { createFinder, finderProfile, finderQuery, phrases } from '../src/match/finder.js';
import { getFeed } from '../src/match/feed.js';
import { scoreOpportunity } from '../src/match/score.js';
import { DEMO_PAGES } from '../src/demo.js';
import { createUser } from '../src/users.js';
import { createVisits, refOf } from '../src/visits.js';
import { createApp } from '../src/web/app.js';
import { ipKey, loadShedder, pageCache } from '../src/web/protect.js';

const soon = (n) => new Date(Date.now() + n * 864e5).toISOString();
const notice = (id, title, extra = {}) => ({ external_id: id, title, url: `https://notices.example/${id}`, closes_at: soon(20), country: 'GB', ...extra });

function setup() {
  const db = openDb(':memory:');
  ensureSources(db);
  db.prepare(`INSERT INTO orgs (id, name) VALUES (50, 'Rival Ltd')`).run();
  db.prepare(`INSERT INTO sources (key, name, kind, type, org_id) VALUES ('custom-secret', 'Secret Supplier Portal', 'portal', 'tender', 50)`).run();
  saveOpportunities(db, { key: 'find-a-tender', type: 'tender' }, [
    notice('t1', 'Hydraulic test rig for bogie components', { award_max: 1850000, cpv_codes: '71333000', funder: '<b>Rail</b> buyer' }),
    notice('t2', 'Welding of flood gates', { cpv_codes: '42000000' }),
    notice('t3', 'Hospital catering'),
    notice('t4', 'Test rig for Lyon', { country: 'FR' }),
    notice('t5', 'Test rig closed yesterday', { closes_at: soon(-1) }),
    notice('t6', 'Test rig with a bad link', { url: 'javascript:alert(1)' }),
    notice('t7', 'Test rig announced early', { phase: 'planned', closes_at: null, expected_at: soon(100) }),
  ]);
  saveOpportunities(db, { key: 'custom-secret', type: 'tender' }, [notice('p1', 'Private test rig nobody else may see')]);
  return db;
}

const hosted = (name, fn) => test(name, async () => {
  config.hosted = true;
  const mail = [];
  try {
    const db = setup();
    // The first account on a server is the operator's.
    await createUser(db, { email: 'ops@example.com', name: 'Ops', password: 'operator password', orgName: 'Operator', admin: true });
    await fn({ db, mail, app: createApp(db, { mail: async (m) => mail.push(m) }) });
  } finally { config.hosted = false; config.supportEmail = ''; }
});
const token = (html) => html.match(/name="_csrf" value="([0-9a-f]+)"/)[1];

test('phrases: lists are kept, sentences are cut to the words that matter, plurals find the singular', () => {
  assert.deepEqual(phrases('test rigs, Welding,  welding, glass'), ['test rig', 'Welding', 'glass']);
  assert.deepEqual(phrases('We design and build hydraulic test rigs for the rail industry'), ['design', 'hydraulic test', 'test rig', 'rail industry']);
  assert.deepEqual(phrases('we do the'), []);
  assert.ok(phrases('a1 b2 c3 d4 '.repeat(200)).length <= 12);
});

test('finder: the same scores an account would give, public open notices only', () => {
  const db = setup();
  const finder = createFinder(db);
  const found = finder.search(finderQuery({ keywords: 'test rigs' }));
  assert.deepEqual(found.items.map((o) => o.title).sort(), ['Hydraulic test rig for bogie components', 'Test rig announced early', 'Test rig with a bad link']);
  assert.equal(found.planned, 1);
  const abroad = finder.search(finderQuery({ keywords: 'test rigs', countries: '' }));
  assert.ok(abroad.items.some((o) => o.title === 'Test rig for Lyon'));
  assert.ok(!abroad.items.some((o) => /Private/.test(o.title)), 'never a private portal');
  // Its word index is a short cut, not a different answer: compare with the real feed for every kind of work.
  for (const presets of ['mechanical', 'test', 'civil,energy', 'facilities']) {
    const q = finderQuery({ presets, countries: 'GB' });
    const mine = finder.search(q).items.map((o) => [o.id, o.match.score]);
    db.prepare(`INSERT INTO orgs (id, name) VALUES (60, 'Same') ON CONFLICT DO NOTHING`).run();
    const feed = getFeed(db, 60, { profile: finderProfile(q) }).items.map((o) => [o.id, o.match.score]);
    assert.deepEqual(mine.sort(), feed.sort());
  }
});

test('scoring: with only a few words given, a title hit is a strong match', () => {
  const opp = { type: 'tender', title: 'Welding of flood gates', summary: '', eligibility: '', funder: '', cpv_codes: '', country: 'GB', closes_at: soon(20) };
  const profile = (keywords) => ({ types: 'tender', keywords, cpv_codes: '', countries: 'GB' });
  assert.equal(scoreOpportunity(opp, profile('welding')).score, 65);
  assert.equal(scoreOpportunity(opp, profile('welding\na1\nb2\nc3\nd4')).score, 30, 'a long list scores as before');
});

hosted('home page: opens on real matches with no cookie and no session', async ({ db, app }) => {
  const res = await request(app).get('/?ref=reddit');
  assert.equal(res.status, 200);
  assert.match(res.text, /Welding of flood gates/);
  assert.ok(!res.text.includes('Private test rig') && !res.text.includes('Secret Supplier'));
  assert.equal(res.headers['set-cookie'], undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
  assert.match(res.text, /og:image" content="[^"]+share\.png\?v=[0-9a-f]{8}"/);
  const again = await request(app).get('/').set('If-None-Match', res.headers.etag);
  assert.equal(again.status, 304);
});

hosted('finder: results are escaped, safe and shareable', async ({ app }) => {
  const res = await request(app).get('/try/results?keywords=test+rigs&countries=GB');
  assert.equal(res.status, 200);
  assert.match(res.text, /Hydraulic test rig/);
  assert.match(res.text, /&lt;b&gt;Rail&lt;\/b&gt; buyer/);
  assert.ok(!res.text.includes('javascript:'), 'only web links');
  assert.match(res.text, /data-mark="/);
  const page = await request(app).get('/try').query({ keywords: '"><script>alert(1)</script>', presets: ['mechanical', 'nope'], countries: 'ZZ' });
  assert.equal(page.status, 200);
  assert.ok(!page.text.includes('<script>alert'));
  assert.match(page.text, /value="mechanical" checked/);
  assert.match(page.text, /name="robots" content="noindex"/);
  const none = await request(app).get('/try?keywords=llama+shearing');
  assert.match(none.text, /Nothing open for “llama shearing” in the UK today/);
});

hosted('finder: one visitor cannot hog it', async ({ app }) => {
  let last;
  for (let i = 0; i < 61; i++) last = await request(app).get('/try/results?keywords=welding');
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers['retry-after']) > 0);
  assert.match(last.body.error, /Wait a moment/);
});

hosted('sign-up carries the finder choices, so the feed is ready straight away', async ({ db, app }) => {
  const agent = request.agent(app);
  const form = await agent.get('/register?keywords=test+rigs&countries=GB&ref=reddit');
  assert.match(form.text, /Your 3 matches/);
  const setupField = form.text.match(/name="setup" value="([^"]+)"/)[1].replaceAll('&amp;', '&');
  const res = await agent.post('/register').type('form').send({ _csrf: token(form.text), name: 'Pat', email: 'pat@example.com', password: 'correct horse battery', orgName: 'Pat Ltd', terms: '1', setup: setupField, ref: 'reddit' });
  assert.equal(res.headers.location, '/feed');
  const feed = await agent.get('/feed');
  assert.match(feed.text, /Your feed is ready: 3 matches/);
  assert.match(feed.text, /Hydraulic test rig/);
  const profile = db.prepare(`SELECT p.* FROM profiles p JOIN orgs o ON o.id = p.org_id WHERE o.name = 'Pat Ltd'`).get();
  assert.equal(profile.keywords, 'test rig');
  assert.equal(profile.countries, 'GB');
  assert.equal(profile.digest_emails, 'pat@example.com');

  const admin = request.agent(app);
  const login = await admin.get('/login');
  await admin.post('/login').type('form').send({ _csrf: token(login.text), email: 'ops@example.com', password: 'operator password' });
  assert.match((await admin.get('/admin')).text, /<td>reddit<\/td>/);
});

hosted('demo account: anyone can look, nobody can change anything', async ({ db, app }) => {
  const agent = request.agent(app);
  assert.equal((await agent.get('/demo')).headers.location, '/dashboard');
  for (const page of ['/dashboard', '/feed', '/coming-up', '/pipeline', '/searches', '/profile']) {
    const res = await agent.get(page);
    assert.equal(res.status, 200, page);
    assert.match(res.text, /demo account/, page);
    assert.ok(!res.text.includes('Private test rig'), page);
  }
  const feed = await agent.get('/feed');
  const csrf = token(feed.text);
  const id = feed.text.match(/data-id="(\d+)"/)[1];
  assert.equal((await agent.get(`/o/${id}`)).status, 200);
  const before = JSON.stringify([db.prepare('SELECT * FROM org_opportunity_state').all(), db.prepare('SELECT * FROM profiles').all()]);
  const star = await agent.post(`/o/${id}/state`).set('X-CSRF-Token', csrf).send({ starred: false });
  assert.equal(star.status, 403);
  assert.match(star.body.error, /Nothing is saved in the demo/);
  for (const [path, body] of [['/profile', { keywords: 'hacked' }], ['/share', { enable: '1' }], ['/account/tokens', { name: 'x' }], ['/team/invites', { email: 'x@example.com' }], ['/searches', { name: 'x' }], ['/account/delete', {}], ['/digests/now', {}], ['/billing/checkout', { plan: 'pro' }]]) {
    assert.equal((await agent.post(path).type('form').send({ _csrf: csrf, ...body })).status, 303, path);
  }
  assert.equal(JSON.stringify([db.prepare('SELECT * FROM org_opportunity_state').all(), db.prepare('SELECT * FROM profiles').all()]), before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM api_tokens').get().n + db.prepare('SELECT COUNT(*) AS n FROM invites').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orgs WHERE share_token IS NOT NULL').get().n, 0);
  for (const page of ['/account', '/account/export', '/team', '/billing', '/api', '/digests', '/searches/new']) assert.equal((await agent.get(page)).status, 303, page);
  assert.equal((await agent.get('/admin')).status, 303);

  // Pages are shared between visitors, but each has their own form token.
  const other = request.agent(app);
  await other.get('/demo');
  const theirs = await other.get('/feed');
  assert.notEqual(token(theirs.text), csrf);
  assert.ok(!theirs.text.includes(csrf) && !theirs.text.includes('@@form-token@@'));

  // Leaving ends it, and signing up from inside it works.
  assert.equal((await agent.get('/register')).status, 200);
  await agent.post('/logout').type('form').send({ _csrf: csrf });
  assert.match((await agent.get('/dashboard')).headers.location, /^\/login/);
});

test('demo pages: the award pages are open to look at, downloads and changes are not', () => {
  for (const page of ['/renewals', '/market', '/market/search', '/market/following', '/market/suppliers/3', '/market/buyers/1', '/market/contracts/7']) assert.ok(DEMO_PAGES.test(page), page);
  for (const page of ['/renewals.csv', '/market/follow', '/market/contracts/7/edit', '/account', '/admin']) assert.ok(!DEMO_PAGES.test(page), page);
});

hosted('feedback: stored, emailed, limited, and shown to the administrator only', async ({ db, mail, app }) => {
  config.supportEmail = 'help@bids.example';
  const agent = request.agent(app);
  const send = async (body) => {
    const _csrf = token((await agent.get('/feedback?from=/pricing')).text);
    return agent.post('/feedback').type('form').send({ _csrf, page: '/pricing', ...body });
  };
  assert.equal((await send({ message: ' ' })).status, 400);
  assert.match((await send({ message: 'Add <b>Delta</b>', email: 'a@b.example' })).text, /Thank you/);
  assert.equal(db.prepare('SELECT message FROM feedback').get().message, 'Add <b>Delta</b>');
  assert.deepEqual(mail[0].to, ['help@bids.example']);
  assert.ok(!mail[0].html.includes('<b>'));
  assert.match((await send({ message: 'spam', website: 'x' })).text, /Thank you/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM feedback').get().n, 1, 'a bot is thanked and ignored');
  for (let i = 0; i < 3; i++) await send({ message: 'again' });
  assert.equal((await send({ message: 'again' })).status, 429);
  assert.equal((await agent.post('/admin/feedback/1/delete').type('form').send({ _csrf: token((await agent.get('/feedback')).text) })).status, 403);
});

test('self-hosted: none of the public pages exist', async () => {
  const app = createApp(setup());
  for (const page of ['/try', '/try/results', '/demo', '/feedback']) assert.equal((await request(app).get(page)).status, 404, page);
});

hosted('errors: a clear page and the right status, whatever arrives', async ({ app }) => {
  const missing = await request(app).get('/wp-login.php');
  assert.equal(missing.status, 404);
  assert.match(missing.text, /We can(&#39;|')t find that page/);
  assert.equal((await request(app).get('/s/%E0%A4%A')).status, 400);
  const badJson = await request(app).post('/login').set('Content-Type', 'application/json').send('{"a":');
  assert.equal(badJson.status, 400);
  assert.match(badJson.body.error, /could not be read/);
  const big = await request(app).post('/login').type('form').send(`a=${'x'.repeat(200000)}`);
  assert.equal(big.status, 413);
  assert.match(big.text, /too big/);
  const stale = await request(app).post('/login').type('form').send({ email: 'x' });
  assert.equal(stale.status, 403);
  assert.match(stale.text, /gone out of date/);
});

hosted('sessions: form-only visitors are forgotten after a day, customers stay signed in', async ({ db, app }) => {
  const agent = request.agent(app);
  const form = await agent.get('/login');
  const left = () => (db.prepare('SELECT MAX(expires) AS e FROM sessions').get().e - Date.now()) / 864e5;
  assert.ok(left() <= 1);
  await agent.post('/login').type('form').send({ _csrf: token(form.text), email: 'ops@example.com', password: 'operator password' });
  assert.ok(left() > 29);
});

test('rate limits treat an IPv6 household as one visitor', () => {
  assert.equal(ipKey('::ffff:81.2.3.4'), '81.2.3.4');
  assert.equal(ipKey('2a00:23c5:1:2:aaaa::1'), ipKey('2a00:23c5:1:2:bbbb:1:2:3'));
  assert.notEqual(ipKey('2a00:23c5:1:2::1'), ipKey('2a00:23c5:1:3::1'));
});

test('overload: strangers wait, customers carry on, and it recovers by itself', () => {
  let delay = 900;
  const shed = loadShedder({ readDelay: () => delay, sampleMs: 1e6 });
  const visit = (session, path = '/') => {
    let status = 'served';
    const res = { set: () => res, status: (s) => { status = s; return res; }, type: () => res, send: () => res, json: () => res };
    shed({ session, get: () => 'bf.sid=s%3Aabc', path, is: () => false }, res, () => {});
    return status;
  };
  assert.equal(visit({}), 'served');
  for (let i = 0; i < 3; i++) shed.sample();
  assert.equal(visit({}), 503);
  assert.equal(visit({ demo: true }), 503, 'a demo or form cookie is not a customer');
  assert.equal(visit({ userId: 1 }), 'served');
  assert.equal(visit({}, '/login'), 'served', 'customers can still sign in');
  delay = 5;
  for (let i = 0; i < 4; i++) shed.sample();
  assert.equal(visit({}), 'served');
  shed.stop();
});

test('page cache: renders once per interval', () => {
  let t = 0;
  let renders = 0;
  const cache = pageCache({ ttlMs: 100, now: () => t });
  const res = { set: () => res, status: () => res, end: () => res, send: () => res };
  const visit = () => cache.send({ get: () => '' }, res, (done) => { renders++; done('<p>hi</p>'); });
  visit(); visit();
  assert.equal(renders, 1);
  t = 101; visit();
  assert.equal(renders, 2);
});

test('visits: counted by source, bots ignored, junk sources cannot fill the table', () => {
  const db = openDb(':memory:');
  const visits = createVisits(db);
  assert.equal(refOf('www.Reddit.com'), 'reddit.com');
  visits.count('visit', 'hn', 'Mozilla/5.0');
  visits.count('visit', 'hn', 'Googlebot/2.1');
  visits.count('nonsense', 'hn');
  for (let i = 0; i < 500; i++) visits.count('visit', `junk${i}`, 'Mozilla/5.0');
  visits.flush();
  assert.equal(db.prepare(`SELECT n FROM visit_counts WHERE ref = 'hn'`).get().n, 1);
  assert.ok(db.prepare('SELECT COUNT(DISTINCT ref) AS n FROM visit_counts').get().n <= 201);
});
