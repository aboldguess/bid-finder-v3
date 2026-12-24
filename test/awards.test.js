// Award data: who won what, renewals, follows and the history backfill.
import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import request from 'supertest';
import { openDb } from '../src/db/index.js';
import { extractAwards } from '../src/awards/extract.js';
import { awardsVersion, partyKey, pruneAwards, saveAwards } from '../src/awards/store.js';
import { backfillPage, backfillStatus, planBackfills, runBackfill } from '../src/awards/backfill.js';
import { fieldOverview, incumbents, loadParty, partyOverview, renewals, returning, searchMarket, setFollow, titleMatcher, loadAward } from '../src/awards/market.js';
import { ensureSources, saveOpportunities } from '../src/ingest/run.js';
import { marketNews, runMarketNotices } from '../src/notify/market.js';
import { createApp } from '../src/web/app.js';
import { fmt } from '../src/web/format.js';
import { createUser } from '../src/users.js';

const DAY = 864e5;
const at = (days) => new Date(Date.now() + days * DAY).toISOString();
const token = (html) => html.match(/name="_csrf" value="([^"]+)"/)[1];
const all = (db, sql, ...args) => db.prepare(sql).all(...args);
let serial = 0;

// A Procurement Act award notice, as Find a Tender's API sends it.
function notice(o = {}) {
  const n = ++serial;
  const firms = o.firms || [{ name: 'Halvorsen Ltd' }];
  return {
    ocid: o.ocid || `ocds-h6vhtk-${n}`, id: o.id || `0000${n}-2026`, date: o.date || at(-10), tag: o.tag || ['award', 'contract'],
    buyer: { name: o.buyer || 'Network Rail Infrastructure Ltd' },
    parties: firms.map((f, i) => ({ id: `S${i}`, name: f.name, roles: ['supplier'], ...(f.number ? { identifier: { scheme: 'GB-COH', id: f.number } } : {}), details: f.scale ? { scale: f.scale } : {} })),
    tender: { title: o.title || 'Test rig maintenance', description: o.description || '', mainProcurementCategory: o.category || 'services', procurementMethod: o.method || 'open', procurementMethodDetails: o.how || '',
      classification: { scheme: 'CPV', id: o.cpv || '71333000' }, ...(o.tender || {}) },
    bids: o.bids ? { statistics: [{ measure: 'bids', value: o.bids }] } : undefined,
    awards: [{ id: '1', status: o.status || 'active', date: o.awarded || at(-12), value: o.value === null ? undefined : { amount: o.value ?? 400000, currency: 'GBP' }, suppliers: firms.map((f, i) => ({ id: `S${i}`, name: f.name })),
      ...(o.ends === null ? {} : { contractPeriod: { startDate: o.starts || at(-700), endDate: o.ends || at(200), ...(o.max ? { maxExtentDate: o.max } : {}) } }),
      documents: [{ noticeType: o.type || 'UK6', url: 'https://www.find-tender.service.gov.uk/Notice/000001-2026' }] }],
  };
}
const fts = (db, ...releases) => saveAwards(db, 'find-a-tender', releases);
const only = (r) => extractAwards(r, { sourceKey: 'find-a-tender' })[0];

function freshDb() {
  const db = openDb(':memory:');
  ensureSources(db);
  return db;
}
async function setup() {
  const db = freshDb();
  const app = createApp(db, { mail: async () => {} });
  const ann = await createUser(db, { email: 'ann@acme.example', name: 'Ann', password: 'a long password', orgName: 'Acme' });
  db.prepare(`UPDATE users SET email_verified_at = datetime('now')`).run();
  db.prepare(`UPDATE profiles SET keywords = 'test rig', cpv_codes = '713', types = 'tender', min_score = 30 WHERE org_id = ?`).run(ann.orgId);
  const agent = request.agent(app);
  const csrf = token((await agent.get('/login')).text);
  await agent.post('/login').type('form').send({ _csrf: csrf, email: 'ann@acme.example', password: 'a long password' }).expect(302);
  return { db, app, ann, agent };
}

test('extract: an award notice becomes one record per contract, with what it says and nothing it does not', () => {
  const a = only(notice({ value: 400000, bids: 4, max: at(560), how: 'Open procedure', tender: { items: [] } }));
  assert.equal(a.value, 400000);
  assert.equal(a.bids, 4);
  assert.equal(a.route, 'open');
  assert.equal(a.recurring, 1);
  assert.equal(a.framework, 0);
  assert.ok(a.max_ends_at > a.ends_at);
  assert.equal(only(notice({ value: 0.01 })).value, null, 'a penny means not stated');
  assert.equal(only(notice({ type: 'UK5' })), undefined, 'an intention to award is not an award');
  assert.equal(only(notice({ status: 'unsuccessful' })), undefined);
  assert.equal(only(notice({ firms: [{ name: 'N/A' }] })), undefined);
  assert.equal(only(notice({ ends: '2205-01-01T00:00:00Z' })).ends_at, null, 'a mistyped century is dropped');
  assert.equal(only(notice({ category: 'works' })).recurring, 0, 'building works are not bought again');
  assert.equal(only(notice({ starts: at(-20), ends: at(20) })).recurring, 0, 'nor are short one-off jobs');
});

test('extract: frameworks are told apart from work bought through them', () => {
  assert.equal(only(notice({ title: 'Engineering services framework', value: 60e6 })).framework, 1);
  assert.equal(only(notice({ title: 'Engineering Framework: impact evaluation', value: 113990 })).framework, 0, 'one firm and a modest sum is a call-off');
  assert.equal(only(notice({ title: 'Engineering framework', value: 113990, firms: [{ name: 'A Ltd' }, { name: 'B Ltd' }] })).framework, 1);
  const calloff = only(notice({ title: 'Engineering framework lot 2', how: 'Call-off from a framework agreement', value: 9e6 }));
  assert.deepEqual([calloff.framework, calloff.route], [0, 'calloff']);
  assert.equal(only(notice({ method: 'direct' })).route, 'direct');
});

test('store: repeats change nothing, newer notices update, older ones are ignored', () => {
  const db = freshDb();
  const first = notice({ ocid: 'ocds-x-1', value: 100000, date: at(-30) });
  assert.equal(fts(db, first), 1);
  assert.equal(fts(db, first), 0);
  fts(db, { ...notice({ ocid: 'ocds-x-1', value: 150000, date: at(-5) }) });
  fts(db, { ...notice({ ocid: 'ocds-x-1', value: 90000, date: at(-60) }) });
  const rows = all(db, 'SELECT * FROM awards');
  assert.deepEqual(rows.map((r) => r.value), [150000]);
  assert.equal(all(db, `SELECT rowid FROM awards_fts WHERE awards_fts MATCH 'maintenance'`).length, 1, 'the search index holds one copy');
});

test('store: one company under many spellings, but two companies sharing a name stay apart', () => {
  assert.equal(partyKey('ACME (UK) LIMITED'), partyKey('Acme UK Ltd.'));
  const db = freshDb();
  fts(db,
    notice({ firms: [{ name: 'BRACKENRIDGE CONTROLS LIMITED', number: '1234567' }] }),
    notice({ firms: [{ name: 'Brackenridge Controls Ltd' }] }),
    notice({ firms: [{ name: 'Brackenridge Group', number: '01234567' }] }),
    notice({ firms: [{ name: 'Brackenridge Controls', number: '99999999' }] }));
  const firms = all(db, `SELECT * FROM parties WHERE kind = 'supplier' ORDER BY id`);
  assert.deepEqual(firms.map((f) => [f.name, f.number]), [['Brackenridge Controls Ltd', '01234567'], ['Brackenridge Controls', '99999999']]);
});

test('store: the same contract on both portals counts once and keeps the best of each', () => {
  const db = freshDb();
  fts(db, notice({ title: 'Test rig maintenance, depots', bids: 4, ends: null }));
  const copy = notice({ title: 'Test Rig Maintenance Depots', ends: at(300) });
  saveAwards(db, 'contracts-finder', [{ ...copy, id: crypto.randomUUID() }]);
  const [a, b] = all(db, 'SELECT * FROM awards ORDER BY id');
  assert.equal(b.duplicate_of, a.id);
  assert.ok(a.ends_at, 'the end date only the copy had');
  assert.equal(a.bids, 4);
});

test('store: length from the tender, then changes and early ends, whichever order they arrive in', () => {
  const tender = { ocid: 'ocds-x-9', id: 't', date: at(-100), tag: ['tender'], tender: { lots: [{ id: '1', contractPeriod: { durationInDays: 365 } }] } };
  const award = () => notice({ ocid: 'ocds-x-9', ends: null, awarded: at(-12), date: at(-10) });
  const change = { ocid: 'ocds-x-9', id: 'c', date: at(-2), tag: ['contractTermination'], contracts: [{ id: '1', awardID: '1', status: 'terminated', implementation: { endDate: at(-3) } }] };
  for (const order of [[tender, award(), change], [change, award(), tender]]) {
    const db = freshDb();
    fts(db, ...order.slice(0, 2));
    fts(db, order[2]);
    const [row] = all(db, 'SELECT * FROM awards');
    assert.equal(row.status, 'ended');
    assert.equal(row.ends_at.slice(0, 10), at(-3).slice(0, 10));
  }
  const db = freshDb();
  fts(db, tender, award());
  const [row] = all(db, 'SELECT * FROM awards');
  assert.equal(row.ends_estimated, 1);
  assert.ok(Math.abs(Date.parse(row.ends_at) - Date.parse(at(353))) < 2 * DAY);
});

test('store: a cancelled tender stops being shown as open', () => {
  const db = freshDb();
  saveOpportunities(db, { key: 'find-a-tender', type: 'tender' }, [{ external_id: 'ocds-x-c', title: 'Test rig', funder: 'Network Rail', url: 'https://e.example', closes_at: at(20) }]);
  fts(db, { ocid: 'ocds-x-c', id: 'x', date: at(-1), tag: ['tenderCancellation'], tender: {} });
  assert.ok(Date.parse(all(db, 'SELECT closes_at FROM opportunities')[0].closes_at) < Date.now());
});

test('store: old finished contracts are forgotten, followed ones are kept', async () => {
  const { db, ann } = await setup();
  const old = (o) => notice({ date: at(-2600), awarded: at(-2600), starts: at(-2600), ends: at(-2000), ...o });
  fts(db, old({ title: 'Forgotten' }), old({ title: 'Followed', firms: [{ name: 'Kept Ltd' }] }), notice({ title: 'Recent' }));
  setFollow(db, ann.orgId, 'award', all(db, `SELECT id FROM awards WHERE title = 'Followed'`)[0].id, true);
  assert.equal(pruneAwards(db), 1);
  assert.deepEqual(all(db, 'SELECT title FROM awards ORDER BY title').map((r) => r.title), ['Followed', 'Recent']);
});

test('backfill: newest day first, page by page, and carries on where it stopped', async () => {
  const db = freshDb();
  const asked = [];
  const source = { key: 'find-a-tender', name: 'Find a Tender', type: 'tender', history: async ({ day, cursor }) => {
    asked.push(`${day}${cursor || ''}`);
    return { releases: [notice({ title: `Work ${day}${cursor || ''}` })], items: [], next: !cursor && asked.length === 1 ? '+2' : null };
  } };
  const now = Date.now();
  const day = (n) => at(n).slice(0, 10);
  planBackfills(db, { now, days: 2, sources: [source] });
  await backfillPage(db, source, { now });
  assert.equal(all(db, 'SELECT cursor FROM award_backfills')[0].cursor, '+2', 'its place is saved after each page');
  await runBackfill(db, { now, days: 2, sources: [source] });
  assert.deepEqual(asked, [day(0), `${day(0)}+2`, day(-1), day(-2)]);
  assert.equal(backfillStatus(db)[0].percent, 100);
  await runBackfill(db, { now: now + 5 * DAY, days: 2, sources: [source] });
  assert.equal(asked.length, 4, 'a finished history stays finished');
  await runBackfill(db, { now, days: 3, sources: [source] });
  assert.equal(asked.at(-1), day(-3), 'a longer setting reads only the older days');

  planBackfills(db, { now, days: 5, sources: [source] });
  const before = asked.length;
  await runBackfill(db, { now, days: 0, sources: [source] });
  assert.equal(asked.length, before, 'setting it to 0 stops a history already under way');
  assert.equal(backfillStatus(db, { days: 0 })[0].enabled, 0);
});

test('backfill: a failing day is retried later and later, then left behind and listed', async () => {
  const db = freshDb();
  const source = { key: 'find-a-tender', name: 'Find a Tender', type: 'tender', history: async () => { throw new Error('HTTP 503'); } };
  let now = Date.now();
  planBackfills(db, { now, days: 2, sources: [source] });
  await backfillPage(db, source, { now });
  assert.equal(await backfillPage(db, source, { now }), false, 'waits before trying again');
  assert.equal(backfillStatus(db, { now })[0].waiting, true);
  for (let i = 0; i < 7; i++) { now += 121 * 60e3; await backfillPage(db, source, { now }); }
  const [s] = backfillStatus(db, { now });
  assert.equal(s.skipped.length, 1);
  assert.ok(s.next_day < s.skipped[0]);
});

test('renewals: contracts that fit and end within two years; one-offs and other fields only when asked', async () => {
  const { db, ann } = await setup();
  fts(db,
    notice({ title: 'Test rig support', ends: at(200) }),
    notice({ title: 'School meals', cpv: '55500000', ends: at(100) }),
    notice({ title: 'Test rig building', category: 'works', ends: at(150) }),
    notice({ title: 'Test rig far away', ends: at(1500) }));
  const titles = (o) => renewals(db, ann.orgId, o).items.map((a) => a.title).sort();
  assert.deepEqual(titles(), ['Test rig support']);
  assert.deepEqual(titles({ oneoff: true }), ['Test rig building', 'Test rig support']);
  assert.deepEqual(titles({ view: 'all' }), ['School meals', 'Test rig support']);
  assert.deepEqual(titles({ view: 'all', q: 'halvorsen meals' }).length <= 1, true);
  assert.equal(renewals(db, ann.orgId).act, 1);
});

test('totals leave out framework ceilings and implausible sums, and split shared awards', async () => {
  const { db, ann } = await setup();
  const before = awardsVersion(db);
  fts(db,
    notice({ title: 'Test rig A', value: 100000 }),
    notice({ title: 'Test rig framework', value: 90e6, tender: { techniques: { hasFrameworkAgreement: true } } }),
    notice({ title: 'Test rig typo', value: 5e12 }),
    notice({ title: 'Test rig shared', value: 300000, firms: [{ name: 'Halvorsen Ltd' }, { name: 'Pellworth Ltd' }, { name: 'Orrin Ltd' }] }));
  assert.ok(awardsVersion(db) > before);
  const f = fieldOverview(db, ann.orgId, {});
  assert.deepEqual(f.topSuppliers.map((s) => [s.name, Math.round(s.value)])[0], ['Halvorsen Ltd', 200000]);
  const p = loadParty(db, 'supplier', f.topSuppliers[0].id);
  const o = partyOverview(db, p);
  assert.equal(Math.round(o.value), 200000);
  assert.equal(o.frameworks, 1);
  assert.equal(searchMarket(db, 'halvor').suppliers[0].id, p.id, 'part of a name is enough');
  assert.doesNotThrow(() => searchMarket(db, '"*( AND'), 'search text is never read as a query');
});

test('incumbents: a live tender shows who holds the contract, and does not guess from the buyer alone', async () => {
  const { db, ann } = await setup();
  fts(db, notice({ title: 'Calibration of laboratory pressure equipment', bids: 3, ends: at(60) }), notice({ title: 'Depot lighting survey', firms: [{ name: 'Other Ltd' }] }));
  const [held] = all(db, 'SELECT * FROM awards ORDER BY id');
  saveOpportunities(db, { key: 'find-a-tender', type: 'tender' }, [
    { external_id: 'n1', title: 'Calibration of laboratory pressure equipment 2027', funder: 'NETWORK RAIL INFRASTRUCTURE LIMITED', url: 'https://e.example/1', closes_at: at(30), cpv_codes: '71333000', published_at: at(-1) },
    { external_id: 'n2', title: 'Signalling cable supply', funder: 'Network Rail Infrastructure Ltd', url: 'https://e.example/2', closes_at: at(30), cpv_codes: '31000000', published_at: at(-1) },
  ]);
  const [same, other] = all(db, 'SELECT * FROM opportunities ORDER BY id');
  assert.equal(incumbents(db, same).likely[0].holders[0].name, 'Halvorsen Ltd');
  assert.equal(incumbents(db, other).likely.length, 0);
  assert.deepEqual(returning(db, loadAward(db, held.id), ann.orgId).map((o) => o.id), [same.id]);
  assert.ok(titleMatcher);
});

test('following: news once, only what is new, and history arriving late is not news', async () => {
  const { db, ann } = await setup();
  fts(db, notice({ title: 'Held contract for test rigs', ends: at(91.5) }), notice({ title: 'Earlier win' }));
  const [held] = all(db, 'SELECT * FROM awards ORDER BY id');
  const firm = all(db, `SELECT id FROM parties WHERE kind = 'supplier'`)[0].id;
  setFollow(db, ann.orgId, 'award', held.id, true);
  setFollow(db, ann.orgId, 'supplier', firm, true);
  db.prepare(`UPDATE awards SET first_seen_at = datetime('now', '-40 days')`).run();
  assert.deepEqual(marketNews(db, ann.orgId).map((s) => s.title), [], 'nothing about what was already there when they followed');
  db.prepare(`UPDATE market_follows SET created_at = datetime('now', '-30 days')`).run();
  fts(db, notice({ title: 'Brand new win' }), notice({ title: 'Old win from the backfill', date: at(-400), awarded: at(-410) }));
  const news = marketNews(db, ann.orgId);
  assert.deepEqual(news.map((s) => [s.title, s.items.map((i) => i.title)]), [['Ending soon', ['Held contract for test rigs']], ['Wins by companies you follow', ['Brand new win']]]);

  const sent = [];
  const channels = { sendEmail: async (m) => { sent.push(m); } };
  await assert.doesNotReject(runMarketNotices(db, { channels: { sendEmail: async () => { throw new Error('mail is down'); } } }));
  await runMarketNotices(db, { channels });
  assert.equal(sent.length, 1, 'a failed send is tried again');
  assert.deepEqual(sent[0].to, ['ann@acme.example']);
  assert.match(sent[0].html, /Brand new win/);
  await runMarketNotices(db, { channels, now: Date.now() + 2 * DAY });
  assert.equal(sent.length, 1, 'and never told twice');

  saveOpportunities(db, { key: 'find-a-tender', type: 'tender' }, [{ external_id: 'back', title: 'Held contract for test rigs', funder: 'Network Rail Infrastructure Ltd', url: 'https://e.example', closes_at: at(30), published_at: at(0), cpv_codes: '71333000' }]);
  await runMarketNotices(db, { channels, now: Date.now() + 2 * DAY });
  assert.match(sent[1].subject, /^Back on the market: Held contract/);
});

test('pages: renewals, market, buyer, supplier and contract all work, and need a sign-in', async () => {
  const { db, app, agent } = await setup();
  await agent.get('/renewals').expect(200, /No contracts match/);
  await agent.get('/market').expect(200);
  fts(db, notice({ title: '<b>Test rig</b> support', bids: 3, max: at(900), firms: [{ name: 'HALVORSEN TEST LIMITED', number: '1234567', scale: 'sme' }] }));
  const [a] = all(db, 'SELECT * FROM awards');
  const firm = all(db, `SELECT id FROM parties WHERE kind = 'supplier'`)[0].id;
  const list = await agent.get('/renewals').expect(200);
  assert.match(list.text, /Halvorsen Test Limited/);
  assert.ok(!list.text.includes('<b>Test rig'), 'notice text is escaped');
  for (const [url, re] of [['/market', /Your competition/], ['/market?view=all', /Top suppliers/], [`/market/suppliers/${firm}`, /Business they must win again/], [`/market/buyers/${a.buyer_id}`, /Who they buy from/], [`/market/contracts/${a.id}`, /Bids received/], ['/market/search?q=halvorsen', /1 win/], ['/market/following', /None yet/], ['/dashboard', /Up for renewal/], ['/admin', /Award history/]]) {
    const res = await agent.get(url);
    assert.equal(res.status, 200, url);
    assert.match(res.text, re, url);
  }
  await agent.get(`/market/suppliers/${a.buyer_id}`).expect(404);
  await agent.get('/market/contracts/nope').expect(404);
  await agent.get('/renewals?page=-3&month=9999-99&min_value=x').expect(200);
  for (const url of ['/renewals', '/renewals.csv', '/market', `/market/contracts/${a.id}`]) assert.equal((await request(app).get(url)).status, 302, url);
});

test('CSV: opens safely in a spreadsheet', async () => {
  const { db, agent } = await setup();
  fts(db, notice({ title: '=HYPERLINK("http://evil.example") test rig, "quoted"' }));
  const res = await agent.get('/renewals.csv').expect(200).expect('content-type', /text\/csv/);
  assert.match(res.text, /"'=HYPERLINK\(""http/);
});

test('follows belong to one organisation, and the API shows renewals', async () => {
  const { db, app, ann, agent } = await setup();
  const bob = await createUser(db, { email: 'bob@rival.example', name: 'Bob', password: 'a long password', orgName: 'Rival' });
  fts(db, notice({ title: 'Test rig support' }));
  const [a] = all(db, 'SELECT * FROM awards');
  const csrf = token((await agent.get(`/market/contracts/${a.id}`)).text);
  await agent.post('/market/follow').type('form').send({ kind: 'award', id: a.id, on: 1 }).expect(403);
  await agent.post('/market/follow').type('form').send({ _csrf: csrf, kind: 'award', id: a.id, on: 1, back: 'https://evil.example/' }).expect('location', '/market/following');
  assert.equal(renewals(db, ann.orgId, { view: 'following' }).total, 1);
  assert.equal(renewals(db, bob.orgId, { view: 'following' }).total, 0);
  await agent.post('/market/follow').type('form').send({ _csrf: csrf, kind: 'org', id: 1, on: 1 }).expect(404);

  const key = `bf_${crypto.randomBytes(24).toString('hex')}`;
  db.prepare('INSERT INTO api_tokens (org_id, user_id, name, token_hash, prefix) VALUES (?, ?, ?, ?, ?)').run(ann.orgId, ann.userId ?? 1, 't', crypto.createHash('sha256').update(key).digest('hex'), key.slice(0, 8));
  const res = await request(app).get('/api/v1/renewals').set('authorization', `Bearer ${key}`).expect(200);
  assert.equal(res.body.items[0].suppliers[0].name, 'Halvorsen Ltd');
  await request(app).get(`/api/v1/contracts/${a.id}`).set('authorization', `Bearer ${key}`).expect(200);
  await request(app).get('/api/v1/renewals').expect(401);
});

test('format: shouted names are calmed, initials kept', () => {
  assert.equal(fmt.company('SKANSKA CONSTRUCTION UK LIMITED'), 'Skanska Construction UK Limited');
  assert.equal(fmt.company('DESNZ'), 'DESNZ');
  assert.equal(fmt.company('Ove Arup and Partners'), 'Ove Arup and Partners');
});
