// Early warnings: tenders seen while they are still coming up, followed
// through to the day they open.
import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import request from 'supertest';
import { openDb } from '../src/db/index.js';
import { mapReleases } from '../src/connectors/findATender.js';
import { parsePage as parseGrants } from '../src/connectors/grantsGov.js';
import { ensureSources, prune, saveOpportunities } from '../src/ingest/run.js';
import { forwardLook, getFeed, getSummary, headStart, setState } from '../src/match/feed.js';
import { headStartDays, isPlannedNoticeType, phaseOf, titleSimilarity } from '../src/match/phase.js';
import { baseline, runAlerts } from '../src/notify/alerts.js';
import { webhookPayload } from '../src/notify/channels.js';
import { createApp } from '../src/web/app.js';
import { createUser } from '../src/users.js';

const FTS = { key: 'find-a-tender', type: 'tender' };
const CF = { key: 'contracts-finder', type: 'tender' };
const token = (html) => html.match(/name="_csrf" value="([^"]+)"/)[1];
const future = (days) => new Date(Date.now() + days * 864e5).toISOString();
const row = (db, sourceKey, externalId) => db.prepare('SELECT * FROM opportunities WHERE source_key = ? AND external_id = ?').get(sourceKey, externalId);
const backdate = (db, id, col, days) => db.prepare(`UPDATE opportunities SET ${col} = datetime('now', ?) WHERE id = ?`).run(`-${days} days`, id);

async function setup() {
  const db = openDb(':memory:');
  const app = createApp(db, { mail: async () => {} });
  const ann = await createUser(db, { email: 'ann@acme.example', name: 'Ann', password: 'a long password', orgName: 'Acme' });
  db.prepare(`UPDATE profiles SET keywords = 'test rig', types = 'tender', min_score = 0 WHERE org_id = ?`).run(ann.orgId);
  return { db, app, ann };
}

const planned = (o) => ({ funder: 'Network Rail Infrastructure Ltd', url: 'https://e.example/p', notice_type: 'planning', phase: 'planned', ...o });
const tender = (o) => ({ funder: 'Network Rail Infrastructure Ltd', url: 'https://e.example/t', notice_type: 'tender', closes_at: future(30), ...o });

test('phase: each source\'s way of saying "coming up" is recognised, and nothing else', () => {
  for (const t of ['planning', 'planningUpdate', 'Forecast', 'Presolicitation', 'Sources Sought', 'Prior information notice', 'pin-only', 'Preliminary market engagement', 'Early engagement', 'Future opportunity', 'Request for Information']) {
    assert.ok(isPlannedNoticeType(t), t);
  }
  for (const t of ['tender', 'Combined Synopsis/Solicitation', 'Contract notice', 'pin-cfc-standard', 'Grant opportunity', 'Invitation for Bids', '']) {
    assert.ok(!isPlannedNoticeType(t), t);
  }
  assert.equal(phaseOf({ notice_type: 'tender', phase: 'planned' }), 'planned', 'a connector\'s own say-so wins');
  assert.ok(titleSimilarity('Rolling stock depot test equipment: planned procurement', 'Rolling stock depot test equipment') >= 0.9);
  assert.ok(titleSimilarity('Rolling stock depot test equipment', 'Catering services for depots') < 0.6);
  assert.equal(titleSimilarity('Test rig, undated', 'Test rig, open now'), 0, 'two shared words are not enough');
  assert.equal(headStartDays({ early_seen_at: '2026-01-01 00:00:00', opened_at: '2026-02-15 00:00:00' }), 45);
});

test('Find a Tender: planning notices are "coming up", with the expected tender date and reply-by date', () => {
  const release = (o) => ({ ocid: 'ocds-h6vhtk-0aaaaa', id: '012345-2026', date: '2026-11-20T10:00:00Z', buyer: { name: 'Network Rail' }, ...o });
  const [plan] = mapReleases([release({
    tag: ['planning'],
    tender: {
      title: 'Depot test equipment', status: 'planned', value: { amount: 3200000, currency: 'GBP' },
      tenderPeriod: { startDate: '2027-01-10T00:00:00Z', endDate: '2027-02-20T12:00:00Z' },
      communication: { futureNoticeDate: '2027-01-08T00:00:00Z' },
      milestones: [{ type: 'engagement', title: 'Market engagement', dueDate: '2026-12-12T17:00:00Z' }],
    },
  })]);
  assert.equal(plan.phase, 'planned');
  assert.equal(plan.expected_at, '2027-01-08T00:00:00.000Z', 'the future notice date beats the estimated tender period');
  assert.equal(plan.engagement_ends_at, '2026-12-12T17:00:00.000Z');
  assert.equal(plan.closes_at, null, 'an estimated deadline is not a deadline');

  const [live] = mapReleases([release({ tag: ['tender'], tender: { title: 'Depot test equipment', status: 'active', tenderPeriod: { endDate: '2027-02-20T12:00:00Z' } } })]);
  assert.equal(live.phase, 'open');
  assert.equal(live.closes_at, '2027-02-20T12:00:00.000Z');
});

test('Grants.gov: a forecast is coming up, with no deadline yet', () => {
  const { items } = parseGrants({ data: { hitCount: 1, oppHits: [{ id: 9, title: 'Forecast grant', agency: 'NASA', docType: 'forecast', openDate: '08/01/2024', closeDate: '10/01/2024' }] } });
  const db = openDb(':memory:');
  ensureSources(db);
  saveOpportunities(db, { key: 'grants-gov', type: 'grant' }, items);
  const o = row(db, 'grants-gov', '9');
  assert.equal(o.phase, 'planned');
  assert.equal(o.closes_at, null);
  assert.equal(o.engagement_ends_at, null, 'an estimated close date is not a reply-by date');
});

test('ingest: a planned notice that goes live under the same id keeps when it was first seen', () => {
  const db = openDb(':memory:');
  ensureSources(db);
  saveOpportunities(db, FTS, [planned({ external_id: 'ocid-1', title: 'Depot test rig', closes_at: future(5), expected_at: future(40) })]);
  let o = row(db, 'find-a-tender', 'ocid-1');
  assert.equal(o.phase, 'planned');
  assert.ok(o.early_seen_at);
  assert.equal(o.closes_at, null);
  assert.equal(o.engagement_ends_at, future(5).slice(0, 10) + o.engagement_ends_at.slice(10), 'a planned notice\'s reply-by date is kept as that');
  backdate(db, o.id, 'early_seen_at', 40);

  assert.equal(saveOpportunities(db, FTS, [tender({ external_id: 'ocid-1', title: 'Depot test rig' })]), 0, 'not counted as new');
  o = row(db, 'find-a-tender', 'ocid-1');
  assert.equal(o.phase, 'open');
  assert.ok(o.opened_at);
  assert.equal(headStartDays(o), 40);

  saveOpportunities(db, FTS, [planned({ external_id: 'ocid-1', title: 'Depot test rig (planning)', url: 'https://e.example/planning' })]);
  o = row(db, 'find-a-tender', 'ocid-1');
  assert.equal(o.phase, 'open', 'a late planning update never takes a live tender back to coming up');
  assert.ok(o.closes_at);
  assert.equal(o.url, 'https://e.example/t', 'and it keeps linking to the tender, not the planning notice');
  assert.equal(o.title, 'Depot test rig');
});

test('ingest: an early engagement notice is linked to the tender it becomes, and the team\'s notes move with it', async () => {
  const { db, ann } = await setup();
  saveOpportunities(db, CF, [planned({ external_id: 'ee-1', title: 'Early engagement: depot wheel lathe test rig', funder: 'Network Rail Infrastructure Limited' })]);
  const plan = row(db, 'contracts-finder', 'ee-1');
  setState(db, ann.orgId, plan.id, { starred: 1, note: 'Supplier day booked' });
  saveOpportunities(db, CF, [tender({ external_id: 't-1', title: 'Depot wheel lathe test rig', funder: 'Network Rail Infrastructure Ltd' }), tender({ external_id: 't-2', title: 'Catering services', funder: 'Network Rail Infrastructure Ltd' })]);
  const live = row(db, 'contracts-finder', 't-1');
  assert.equal(live.forerunner_id, plan.id);
  assert.equal(row(db, 'contracts-finder', 'ee-1').superseded_by, live.id);
  assert.equal(row(db, 'contracts-finder', 't-2').forerunner_id, null, 'a different tender from the same buyer is not linked');
  assert.ok(live.opened_at && live.early_seen_at);
  const state = db.prepare('SELECT * FROM org_opportunity_state WHERE org_id = ? AND opportunity_id = ?').get(ann.orgId, live.id);
  assert.equal(state.starred, 1);
  assert.equal(state.note, 'Supplier day booked');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM org_opportunity_state WHERE opportunity_id = ?').get(plan.id).n, 0, 'not on the shortlist twice');

  const titles = getFeed(db, ann.orgId, { view: 'all' }).items.map((o) => o.title);
  assert.ok(titles.includes('Depot wheel lathe test rig'));
  assert.ok(!titles.includes('Early engagement: depot wheel lathe test rig'), 'the planned notice steps aside for its tender');
});

test('ingest: when the tender is a copy of one already on another portal, the watched state goes to the copy people see', async () => {
  const { db, ann } = await setup();
  const closes = future(30);
  saveOpportunities(db, FTS, [tender({ external_id: 'fts-1', title: 'Depot wheel lathe test rig', closes_at: closes })]);
  saveOpportunities(db, CF, [planned({ external_id: 'ee-2', title: 'Early engagement: depot wheel lathe test rig' })]);
  const plan = row(db, 'contracts-finder', 'ee-2');
  setState(db, ann.orgId, plan.id, { starred: 1, note: 'Watching this' });
  const before = row(db, 'find-a-tender', 'fts-1');
  setState(db, ann.orgId, before.id, { starred: 1 });
  setState(db, ann.orgId, before.id, { starred: 0 }); // looked at it once: a default row is left behind
  saveOpportunities(db, CF, [tender({ external_id: 'cf-1', title: 'Depot wheel lathe test rig', closes_at: closes })]);
  const original = row(db, 'find-a-tender', 'fts-1');
  const copy = row(db, 'contracts-finder', 'cf-1');
  assert.equal(copy.duplicate_of, original.id);
  assert.equal(row(db, 'contracts-finder', 'ee-2').superseded_by, original.id);
  assert.equal(original.forerunner_id, plan.id);
  assert.ok(original.opened_at);
  const state = db.prepare('SELECT * FROM org_opportunity_state WHERE org_id = ? AND opportunity_id = ?').get(ann.orgId, original.id);
  assert.equal(state?.note, 'Watching this');
  assert.equal(state?.starred, 1, 'merged into the state the team already had on the original');
  assert.ok(getFeed(db, ann.orgId, { view: 'starred' }).items.some((o) => o.id === original.id));
});

test('ingest: a planned notice that a tender on another portal took over, then opens itself, does not hide that tender', async () => {
  const { db, ann } = await setup();
  const closes = future(30);
  saveOpportunities(db, FTS, [planned({ external_id: 'fts-p', title: 'Depot wheel lathe test rig' })]);
  saveOpportunities(db, CF, [tender({ external_id: 'cf-t', title: 'Depot wheel lathe test rig', closes_at: closes })]);
  const cf = row(db, 'contracts-finder', 'cf-t');
  assert.equal(row(db, 'find-a-tender', 'fts-p').superseded_by, cf.id);
  saveOpportunities(db, FTS, [tender({ external_id: 'fts-p', title: 'Depot wheel lathe test rig', closes_at: closes })]);
  assert.equal(row(db, 'contracts-finder', 'cf-t').duplicate_of, null);
  const ids = getFeed(db, ann.orgId, { view: 'all' }).items.filter((o) => o.title === 'Depot wheel lathe test rig').map((o) => o.id);
  assert.deepEqual(ids, [cf.id], 'one live tender, the one that took over');
});

test('isolation: a private tender never takes over a public planned notice', async () => {
  const { db, ann } = await setup();
  db.prepare(`INSERT INTO sources (key, name, kind, type, org_id) VALUES ('custom-acme', 'Acme portal', 'portal', 'tender', ?)`).run(ann.orgId);
  saveOpportunities(db, CF, [planned({ external_id: 'pub-1', title: 'Depot wheel lathe test rig' })]);
  saveOpportunities(db, { key: 'custom-acme', type: 'tender' }, [tender({ external_id: 'priv-1', title: 'Depot wheel lathe test rig' })]);
  assert.equal(row(db, 'contracts-finder', 'pub-1').superseded_by, null);
  assert.equal(row(db, 'custom-acme', 'priv-1').forerunner_id, null);
});

test('feed: open now, coming up, and the forward look by month', async () => {
  const { db, ann } = await setup();
  saveOpportunities(db, FTS, [
    planned({ external_id: 'p1', title: 'Test rig for bogies', expected_at: future(45), award_max: 1000000, currency: 'GBP' }),
    planned({ external_id: 'p2', title: 'Test rig, undated' }),
    planned({ external_id: 'p3', title: 'Test rig overdue', expected_at: future(-40) }),
    tender({ external_id: 't1', title: 'Test rig, open now' }),
  ]);
  const titles = (f) => getFeed(db, ann.orgId, f).items.map((o) => o.title).sort();
  assert.deepEqual(titles({ phase: 'open' }), ['Test rig, open now']);
  assert.equal(titles({ phase: 'planned' }).length, 3, 'a short title that shares two words with a new tender is not taken to be it');
  assert.equal(getFeed(db, ann.orgId, { phase: 'planned', sort: 'expected' }).items[0].title, 'Test rig overdue');

  const look = forwardLook(db, ann.orgId);
  assert.equal(look.total, 3);
  assert.equal(look.months.length, 12);
  assert.deepEqual(look.months.flatMap((m) => m.items).map((o) => o.title), ['Test rig for bogies']);
  assert.deepEqual(look.undated.map((o) => o.title), ['Test rig, undated']);
  assert.deepEqual(look.overdue.map((o) => o.title), ['Test rig overdue']);
  assert.equal(look.value, 1000000);

  const summary = getSummary(db, ann.orgId);
  assert.equal(summary.matches, 1, 'open matches count only what can be bid for now');
  assert.equal(summary.comingUp, 3);
  assert.equal(summary.comingUp90, 2);
});

test('head start: how many days\' warning this organisation got, over the last year', async () => {
  const { db, ann } = await setup();
  saveOpportunities(db, FTS, [10, 30, 50].map((d, i) => planned({ external_id: `h${i}`, title: `Test rig ${i}` })));
  [10, 30, 50].forEach((d, i) => backdate(db, row(db, 'find-a-tender', `h${i}`).id, 'early_seen_at', d));
  saveOpportunities(db, FTS, [0, 1, 2].map((i) => tender({ external_id: `h${i}`, title: `Test rig ${i}` })));
  assert.deepEqual(headStart(db, ann.orgId), { count: 3, medianDays: 30, maxDays: 50 });
});

test('alerts: a saved search hears about a tender when it is announced, and again, once, when it opens', async () => {
  const { db, ann } = await setup();
  const id = db.prepare(`INSERT INTO saved_searches (org_id, name, filters, frequency, emails) VALUES (?, 'Rigs', '{"q":"rig"}', 'instant', 'a@example.com')`).run(ann.orgId).lastInsertRowid;
  const search = () => db.prepare('SELECT * FROM saved_searches WHERE id = ?').get(id);
  baseline(db, search());
  const sent = [];
  const channels = { sendEmail: async (m) => sent.push(m) };

  saveOpportunities(db, FTS, [planned({ external_id: 'ocid-9', title: 'Bogie test rig', expected_at: future(30) })]);
  await runAlerts(db, { channels });
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /^1 new match for "Rigs"/);
  assert.match(sent[0].html, /Coming up/);

  saveOpportunities(db, FTS, [tender({ external_id: 'ocid-9', title: 'Bogie test rig' })]);
  await runAlerts(db, { channels });
  const alert = sent.find((m) => /now open/.test(m.subject));
  assert.ok(alert, 'told it has opened');
  assert.match(alert.subject, /^1 now open for "Rigs"/);
  assert.match(alert.html, /Now open/);

  const before = sent.length;
  await runAlerts(db, { channels });
  assert.equal(sent.length, before, 'only once');

  // A tender that opens without the search ever having been told it was coming is plain news.
  saveOpportunities(db, FTS, [tender({ external_id: 'fresh', title: 'Brand new test rig' })]);
  await runAlerts(db, { channels });
  assert.match(sent.at(-1).subject, /^1 new match for "Rigs"/);
});

test('watching: a team that shortlisted a coming-up tender is emailed the day it opens, once', async () => {
  const { db, ann } = await setup();
  saveOpportunities(db, FTS, [planned({ external_id: 'w1', title: 'Hydraulic test rig' }), planned({ external_id: 'w2', title: 'Unwatched test rig' })]);
  setState(db, ann.orgId, row(db, 'find-a-tender', 'w1').id, { starred: 1 });
  const sent = [];
  const channels = { sendEmail: async (m) => sent.push(m) };
  await runAlerts(db, { channels });
  assert.equal(sent.length, 0);

  saveOpportunities(db, FTS, [tender({ external_id: 'w1', title: 'Hydraulic test rig' }), tender({ external_id: 'w2', title: 'Unwatched test rig' })]);
  await runAlerts(db, { channels });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, 'Now open: Hydraulic test rig');
  assert.deepEqual(sent[0].to, ['ann@acme.example'], 'to the team when it has no digest list');
  await runAlerts(db, { channels });
  assert.equal(sent.length, 1, 'only once');
});

test('watching: an organisation with no confirmed email address is not sent opening notices', async () => {
  const { db, ann } = await setup();
  db.prepare('UPDATE users SET email_verified_at = NULL WHERE id = ?').run(ann.id);
  saveOpportunities(db, FTS, [planned({ external_id: 'u1', title: 'Hydraulic test rig' })]);
  setState(db, ann.orgId, row(db, 'find-a-tender', 'u1').id, { starred: 1 });
  saveOpportunities(db, FTS, [tender({ external_id: 'u1', title: 'Hydraulic test rig' })]);
  const sent = [];
  await runAlerts(db, { channels: { sendEmail: async (m) => sent.push(m) } });
  assert.equal(sent.length, 0);
});

test('webhooks say which matches are coming up and which have just opened', () => {
  const payload = webhookPayload({ title: 't', items: [{ id: 1, title: 'x', phase: 'planned', expected_at: '2027-01-01', match: { score: 50, reasons: [] } }] });
  assert.equal(payload.opportunities[0].phase, 'planned');
  assert.equal(payload.opportunities[0].expected_at, '2027-01-01');
  assert.equal(payload.opportunities[0].now_open, false);
});

test('housekeeping: a planned notice whose tender never came is dropped half a year on, unless someone is watching it', async () => {
  const { db, ann } = await setup();
  saveOpportunities(db, FTS, [planned({ external_id: 's1', title: 'Stale', expected_at: future(-200) }), planned({ external_id: 's2', title: 'Watched', expected_at: future(-200) }), planned({ external_id: 's3', title: 'Soon', expected_at: future(20) })]);
  db.prepare(`UPDATE opportunities SET updated_at = datetime('now', '-200 days'), last_seen_at = datetime('now', '-200 days')`).run();
  setState(db, ann.orgId, row(db, 'find-a-tender', 's2').id, { starred: 1 });
  prune(db);
  assert.equal(row(db, 'find-a-tender', 's1'), undefined);
  assert.ok(row(db, 'find-a-tender', 's2'));
  assert.ok(row(db, 'find-a-tender', 's3'));
});

test('housekeeping: a planned notice a portal still lists, unchanged, is kept', async () => {
  const { db } = await setup();
  const stale = planned({ external_id: 'k1', title: 'Still listed', expected_at: future(-200) });
  saveOpportunities(db, FTS, [stale]);
  db.prepare(`UPDATE opportunities SET updated_at = datetime('now', '-200 days'), last_seen_at = datetime('now', '-200 days')`).run();
  saveOpportunities(db, FTS, [stale]);
  assert.equal(db.prepare(`SELECT updated_at < datetime('now', '-100 days') AS old FROM opportunities WHERE external_id = 'k1'`).get().old, 1, 'unchanged, so not updated');
  prune(db);
  assert.ok(row(db, 'find-a-tender', 'k1'), 'listed today, so not dropped');
});

test('web and API: the Coming up page, badges, the opportunity timeline and the phase filter', async () => {
  const { db, app, ann } = await setup();
  saveOpportunities(db, FTS, [
    planned({ external_id: 'c1', title: 'Bogie test rig: planned procurement', expected_at: future(40), engagement_ends_at: future(10) }),
    tender({ external_id: 'c2', title: 'Live test rig' }),
  ]);
  const agent = request.agent(app);
  const page = await agent.get('/login');
  await agent.post('/login').type('form').send({ _csrf: token(page.text), email: 'ann@acme.example', password: 'a long password' });

  const coming = await agent.get('/coming-up').expect(200);
  assert.match(coming.text, /Bogie test rig: planned procurement/);
  assert.doesNotMatch(coming.text, /Live test rig/);
  assert.match(coming.text, /The next 12 months/);
  assert.match(coming.text, /Tender expected/);

  const feed = await agent.get('/feed?phase=planned').expect(200);
  assert.match(feed.text, /Coming up/);
  assert.doesNotMatch(feed.text, /Live test rig/);

  const id = row(db, 'find-a-tender', 'c1').id;
  const detail = await agent.get(`/o/${id}`).expect(200);
  assert.match(detail.text, /class="timeline"/);
  assert.match(detail.text, /Watch for the tender/);
  assert.match(detail.text, /Market engagement/);

  const dash = await agent.get('/dashboard').expect(200);
  assert.match(dash.text, /Coming up that fit you/);

  const t = `bf_${crypto.randomBytes(16).toString('hex')}`;
  db.prepare('INSERT INTO api_tokens (org_id, user_id, name, prefix, token_hash) VALUES (?, ?, ?, ?, ?)').run(ann.orgId, ann.id, 'test', t.slice(0, 9), crypto.createHash('sha256').update(t).digest('hex'));
  const api = await request(app).get('/api/v1/opportunities?phase=planned').set('Authorization', `Bearer ${t}`).expect(200);
  const list = api.body.items || api.body.data || api.body.opportunities;
  assert.deepEqual(list.map((o) => o.phase), ['planned']);
  assert.ok(list[0].expected_at);
});

test('upgrading: notices already stored that announce a tender become coming up', async () => {
  const Database = (await import('better-sqlite3')).default;
  const { migrations } = await import('../src/db/migrations.js');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const db = new Database(':memory:');
  db.exec(fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'db', 'schema.sql'), 'utf8'));
  for (const m of migrations.slice(0, 8)) db.exec(m);
  db.prepare(`INSERT INTO sources (key, name) VALUES ('grants-gov', 'G'), ('sam-gov', 'S'), ('find-a-tender', 'F')`).run();
  const add = db.prepare(`INSERT INTO opportunities (source_key, external_id, type, title, url, notice_type, closes_at, opens_at) VALUES (?, ?, 'tender', ?, 'https://e.example', ?, '2027-03-01T00:00:00Z', '2027-01-01T00:00:00Z')`);
  add.run('grants-gov', 'g1', 'A forecast', 'Forecast');
  add.run('sam-gov', 's1', 'A sources sought', 'Sources Sought');
  add.run('find-a-tender', 'f1', 'A tender', 'tender');
  add.run('find-a-tender', 'f2', 'A planning notice', 'planning');
  db.exec(migrations[8]);
  const by = (id) => db.prepare('SELECT phase, closes_at, engagement_ends_at, expected_at, early_seen_at FROM opportunities WHERE external_id = ?').get(id);
  assert.deepEqual({ ...by('g1'), early_seen_at: undefined }, { phase: 'planned', closes_at: null, engagement_ends_at: null, expected_at: null, early_seen_at: undefined });
  assert.equal(by('s1').phase, 'planned');
  assert.equal(by('s1').engagement_ends_at, '2027-03-01T00:00:00Z', 'the response date becomes the reply-by date');
  assert.equal(by('f2').phase, 'planned');
  assert.ok(by('f2').early_seen_at);
  assert.equal(by('f1').phase, 'open');
  assert.equal(by('f1').closes_at, '2027-03-01T00:00:00Z');
});
