// News about what an organisation follows: a rival wins, a buyer awards, a
// contract nears its end or comes back as a tender. One email a day at most,
// each item once (market_notices remembers).
import path from 'node:path';
import ejs from 'ejs';
import { buyerTenders, loadAward, returning, withSuppliers } from '../awards/market.js';
import { entitlement } from '../billing/plans.js';
import { config } from '../config.js';
import { log } from '../log.js';
import { splitList } from '../match/score.js';
import { fmt } from '../web/format.js';
import { emailConfigured, sendEmail } from './channels.js';

const DAY = 864e5;
const template = path.join(config.root, 'src/web/views/market-email.ejs');
const stamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const holders = (a) => `${a.holders.slice(0, 3).map((s) => fmt.company(s.name)).join(', ')}${a.holders.length > 3 ? ` and ${a.holders.length - 3} more` : ''}`;
const worth = (a) => (a.value ? `${fmt.money(a.value, a.currency)}${a.framework ? ' ceiling' : ''}` : '');
const facts = (...parts) => parts.filter(Boolean).join(' · ');

export function marketNews(db, orgId, { now = Date.now() } = {}) {
  const told = db.prepare('SELECT 1 FROM market_notices WHERE org_id = ? AND key = ?');
  const fresh = (i) => !told.get(orgId, i.key);
  const follows = db.prepare(`SELECT * FROM market_follows WHERE org_id = ? AND kind = 'award'`).all(orgId);
  const back = [];
  const ending = [];
  const tenders = follows.length ? buyerTenders(db, orgId, { now }) : [];
  for (const f of follows) {
    const a = loadAward(db, f.ref_id);
    if (!a) continue;
    for (const o of returning(db, a, orgId, { now, tenders })) {
      back.push({ key: `back:${a.id}:${o.id}:${o.phase}`, label: o.phase === 'planned' ? 'Coming up' : 'Open for bids', title: o.title, path: `/o/${o.id}`, detail: facts(fmt.company(a.buyer), `held by ${holders(a)}`, o.closes_at && `closes ${fmt.date(o.closes_at)}`) });
    }
    const days = a.ends_at && a.status === 'active' ? (Date.parse(a.ends_at) - now) / DAY : -1;
    // The nearest milestone passed; the earlier ones are then out of date.
    const mark = days < 0 ? null : days <= 92 ? 3 : days <= 184 ? 6 : days <= 366 ? 12 : null;
    // Someone who starts following a contract that ends soon already knows that, so tell them only at the next milestone.
    const since = Date.parse(`${f.created_at.replace(' ', 'T')}Z`);
    const crossed = mark && Date.parse(a.ends_at) - { 3: 92, 6: 184, 12: 366 }[mark] * DAY > since;
    if (crossed) ending.push({ key: `ends:${a.id}:${mark}:${a.ends_at.slice(0, 7)}`, label: `Ends ${fmt.gap(a.ends_at, now)}`, title: a.title, path: `/market/contracts/${a.id}`, detail: facts(fmt.company(a.buyer), `held by ${holders(a)}`, worth(a), a.max_ends_at && `could extend to ${fmt.month(a.max_ends_at)}`) });
  }
  // Only recent notices: history arriving in the background is not news.
  const recent = new Date(now - 45 * DAY).toISOString();
  const rows = withSuppliers(db, db.prepare(`
    SELECT a.*, b.name AS buyer, f.kind AS via, f.ref_id AS via_id FROM market_follows f JOIN awards a ON (f.kind = 'buyer' AND a.buyer_id = f.ref_id)
      OR (f.kind = 'supplier' AND a.id IN (SELECT award_id FROM award_suppliers WHERE party_id = f.ref_id))
    JOIN parties b ON b.id = a.buyer_id
    WHERE f.org_id = ? AND f.kind != 'award' AND a.duplicate_of IS NULL AND a.published_at > ? AND a.first_seen_at > f.created_at ORDER BY f.kind DESC, a.published_at DESC`).all(orgId, recent));
  const seen = new Set();
  const wins = { supplier: [], buyer: [] };
  for (const a of rows) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    const who = a.via === 'supplier' ? a.holders.find((s) => s.id === a.via_id)?.name : a.buyer;
    wins[a.via].push({ key: `award:${a.id}`, label: fmt.company(who), title: a.title, path: `/market/contracts/${a.id}`, detail: facts(a.via === 'supplier' ? `from ${fmt.company(a.buyer)}` : `won by ${holders(a)}`, worth(a), a.ends_at && `runs to ${fmt.month(a.ends_at)}`) });
  }
  return [
    { title: 'Back on the market', intro: 'These tenders look like contracts you follow being bought again.', items: back.filter(fresh) },
    { title: 'Ending soon', intro: 'A good time to talk to the buyer, before the next tender is written.', items: ending.filter(fresh) },
    { title: 'Wins by companies you follow', intro: 'New awards since the last email.', items: wins.supplier.filter(fresh) },
    { title: 'Awards by buyers you follow', intro: 'New awards since the last email.', items: wins.buyer.filter(fresh) },
  ].filter((s) => s.items.length);
}

export async function runMarketNotices(db, { now = Date.now(), channels = {} } = {}) {
  const send = channels.sendEmail || (emailConfigured() ? sendEmail : null);
  if (!send) return []; // nothing is marked as told until it can be
  const orgs = db.prepare(`
    SELECT o.*, p.digest_emails FROM orgs o LEFT JOIN profiles p ON p.org_id = o.id
    WHERE o.plan != 'suspended' AND o.id IN (SELECT org_id FROM market_follows)
      AND EXISTS (SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = o.id AND u.email_verified_at IS NOT NULL)`).all();
  const lastSent = db.prepare('SELECT MAX(sent_at) AS at FROM market_notices WHERE org_id = ?');
  const record = db.prepare('INSERT OR IGNORE INTO market_notices (org_id, key, sent_at) VALUES (?, ?, ?)');
  const out = [];
  for (const org of orgs) {
    if (entitlement(db, org, now).readOnly) continue;
    const last = lastSent.get(org.id).at;
    if (last && now - Date.parse(`${last.replace(' ', 'T')}Z`) < 0.8 * DAY) continue;
    try {
      const sections = marketNews(db, org.id, { now });
      if (!sections.length) continue;
      let to = splitList(org.digest_emails);
      if (!to.length) to = db.prepare('SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND u.email_verified_at IS NOT NULL').all(org.id).map((u) => u.email);
      const items = sections.flatMap((s) => s.items);
      const first = sections[0];
      const heading = first.title === 'Back on the market' ? `Back on the market: ${first.items[0].title}` : items.length === 1 ? `${first.title}: ${items[0].title}` : `${items.length} updates on what you follow`;
      await send({ to, subject: heading.slice(0, 200), html: await ejs.renderFile(template, { baseUrl: config.baseUrl, org, heading, sections }) });
      db.transaction(() => { for (const i of items) record.run(org.id, i.key, stamp(now)); })();
      out.push({ org: org.id, count: items.length });
    } catch (err) {
      log.error(`Market news for org ${org.id} failed: ${err.message}`); // tried again next time
    }
  }
  if (out.length) log.info(`Market news: ${out.length} organisations emailed`);
  return out;
}
