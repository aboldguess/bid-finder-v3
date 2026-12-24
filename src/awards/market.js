// Questions about award data: who wins in a firm's field, what each buyer and
// supplier has done, which contracts are coming up for renewal, and who holds
// the contract a live tender is about to replace.
//
// Money: a framework's value is a ceiling, not money won, so frameworks are
// counted but never added up. An award shared by several suppliers is split
// evenly between them, because notices rarely say who got what.
import { cpvPrefix, scoreOpportunity, splitList } from '../match/score.js';
import { VISIBLE } from '../match/visibility.js';
import { ftsQuery, getProfile } from '../match/feed.js';
import { awardsVersion, partyKey } from './store.js';

const DAY = 864e5;
const iso = (ms) => new Date(ms).toISOString();
const LIVE = `a.duplicate_of IS NULL AND a.status = 'active'`;
// Single awards of £1bn and up are left out of totals: most are typing errors
// ("£1,926,458,500" for two bin lorries) or whole-market ceilings, and one
// would drown everything else.
const MONEY = `CASE WHEN a.framework = 0 AND a.currency = 'GBP' AND a.value < 1e9 THEN a.value / a.suppliers END`;
const MONEY_WHOLE = `CASE WHEN a.framework = 0 AND a.currency = 'GBP' AND a.value < 1e9 THEN a.value END`;
const HISTORY_DAYS = 3 * 365;

const quote = (w) => `"${w.replace(/"/g, '""')}"*`;

// A full-text query for the awards in a firm's field: its keywords or its CPV
// categories. Null when the profile is empty, meaning everything.
export function fieldQuery(profile, { titleOnly = false } = {}) {
  const words = splitList(profile.keywords).filter((k) => /[\p{L}\p{N}]/u.test(k)).map(quote);
  const cpv = splitList(profile.cpv_codes).map(cpvPrefix).filter((p) => /^\d{2,8}$/.test(p)).map(quote);
  const parts = [
    words.length && `({title${titleOnly ? '' : ' summary'}} : (${words.join(' OR ')}))`,
    cpv.length && `(cpv : (${cpv.join(' OR ')}))`,
  ].filter(Boolean);
  return parts.length ? parts.join(' OR ') : null;
}

// Results that take a moment to work out are kept for ten minutes, or until
// new awards arrive or the firm changes its profile.
const caches = new WeakMap();
function cached(db, key, now, build) {
  if (!hasAwards(db)) return build(); // so the first awards show at once
  if (!caches.has(db)) caches.set(db, new Map());
  const store = caches.get(db);
  const hit = store.get(key);
  // While history is arriving every few seconds, a result is still good for a
  // minute, or longer if it was slow to work out.
  if (hit && now >= hit.at && now - hit.at < Math.min(600e3, hit.version === awardsVersion(db) ? 600e3 : Math.max(60e3, hit.took * 200))) return hit.value;
  const began = performance.now();
  const value = build();
  store.delete(key);
  store.set(key, { at: now, took: performance.now() - began, version: awardsVersion(db), value, size: value.items?.length || 1 + 3 * (value.running?.length || 0) });
  // Long lists are what use memory, so the oldest go once they add up.
  let held = 0;
  for (const e of store.values()) held += e.size;
  for (const [k, e] of store) {
    if (store.size <= 1 || (held <= 100000 && store.size <= 200)) break;
    store.delete(k);
    held -= e.size;
  }
  return value;
}
const profileKey = (orgId, p) => [orgId, p.updated_at, p.keywords, p.cpv_codes, p.exclude_keywords, p.regions, p.min_award, p.max_award, p.min_score, p.countries, p.types].join('\u0001');

// Supplier names for a list of awards, in one query.
export function withSuppliers(db, awards) {
  if (!awards.length) return awards;
  const rows = db.prepare(`SELECT s.award_id, p.id, p.name, p.sme FROM award_suppliers s JOIN parties p ON p.id = s.party_id
    WHERE s.award_id IN (SELECT value FROM json_each(?)) ORDER BY p.name`).all(JSON.stringify(awards.map((a) => a.id)));
  const by = new Map();
  for (const r of rows) { if (!by.has(r.award_id)) by.set(r.award_id, []); by.get(r.award_id).push(r); }
  return awards.map((a) => ({ ...a, holders: by.get(a.id) || [] }));
}

// The full record for a page of a cached list, which holds only what is needed to sort and count.
export function withDetails(db, items) {
  const rows = new Map(db.prepare(`${SELECT} WHERE a.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(items.map((i) => i.id))).map((a) => [a.id, a]));
  return withSuppliers(db, items.filter((i) => rows.has(i.id)).map((i) => ({ ...rows.get(i.id), match: i.match })));
}

const SELECT = 'SELECT a.*, b.name AS buyer FROM awards a JOIN parties b ON b.id = a.buyer_id';

export const hasAwards = (db) => Boolean(db.prepare('SELECT 1 FROM awards LIMIT 1').get());

export function totals(db, now = Date.now()) {
  return cached(db, 'totals', now, () => ({
    awards: db.prepare('SELECT COUNT(*) AS n FROM awards WHERE duplicate_of IS NULL').get().n,
    suppliers: db.prepare(`SELECT COUNT(*) AS n FROM parties WHERE kind = 'supplier'`).get().n,
    buyers: db.prepare(`SELECT COUNT(*) AS n FROM parties WHERE kind = 'buyer'`).get().n,
    since: db.prepare('SELECT MIN(published_at) AS d FROM awards').get().d,
  }));
}

// Scores an award against a profile the way an open tender is scored, less
// the parts that only make sense for a live notice.
export function awardFit(award, profile, now = Date.now()) {
  const m = scoreOpportunity({
    type: 'tender', title: award.title, summary: award.summary, eligibility: '', funder: award.buyer, cpv_codes: award.cpv_codes,
    location: award.location, country: 'GB', award_max: award.framework ? null : award.value, award_min: null, closes_at: null,
  }, { ...profile, types: 'tender', applicant_types: '' }, now);
  return m;
}

// --- Renewals ---------------------------------------------------------------

const HORIZON_MONTHS = 24;

// Contracts ending from last month to two years ahead, by the month they end.
export function renewals(db, orgId, { view = 'matches', q = '', min_value = null, oneoff = false, now = Date.now() } = {}) {
  const profile = getProfile(db, orgId);
  const key = `renewals|${view}|${q}|${min_value}|${oneoff}|${iso(now).slice(0, 10)}|${view === 'following' ? JSON.stringify(follows(db, orgId)) : ''}|${profileKey(orgId, profile)}`;
  return cached(db, key, now, () => {
    const from = iso(now - 31 * DAY);
    const start = new Date(now);
    const to = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + HORIZON_MONTHS, 1)).toISOString();
    const where = [LIVE, 'a.ends_at >= ?', 'a.ends_at < ?'];
    const params = [from, to];
    if (!oneoff) where.push('a.recurring = 1');
    if (min_value != null) { where.push('a.value >= ?'); params.push(min_value); }
    const field = view === 'matches' ? fieldQuery(profile) : null;
    if (field) { where.push('a.id IN (SELECT rowid FROM awards_fts WHERE awards_fts MATCH ?)'); params.push(field); }
    if (view === 'following') {
      where.push(`(a.id IN (SELECT ref_id FROM market_follows WHERE org_id = ? AND kind = 'award')
        OR a.buyer_id IN (SELECT ref_id FROM market_follows WHERE org_id = ? AND kind = 'buyer')
        OR a.id IN (SELECT award_id FROM award_suppliers WHERE party_id IN (SELECT ref_id FROM market_follows WHERE org_id = ? AND kind = 'supplier')))`);
      params.push(orgId, orgId, orgId);
    }
    const words = ftsQuery(q);
    if (words) {
      where.push(`(a.id IN (SELECT rowid FROM awards_fts WHERE awards_fts MATCH ?)
        OR a.buyer_id IN (SELECT rowid FROM parties_fts WHERE parties_fts MATCH ?)
        OR a.id IN (SELECT award_id FROM award_suppliers WHERE party_id IN (SELECT rowid FROM parties_fts WHERE parties_fts MATCH ?)))`);
      params.push(words, words, words);
    }
    const rows = db.prepare(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY a.ends_at LIMIT 60000`).all(...params);
    let items = rows.map((a) => ({ id: a.id, title: a.title, ends_at: a.ends_at, value: a.value, currency: a.currency, framework: a.framework, match: awardFit(a, profile, now) }));
    if (view === 'matches') items = items.filter((a) => !a.match.excluded && a.match.score >= profile.min_score);
    const months = Array.from({ length: HORIZON_MONTHS }, (_, i) => {
      const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1));
      return { key: d.toISOString().slice(0, 7), date: d.toISOString(), count: 0, value: 0 };
    });
    const byKey = new Map(months.map((m) => [m.key, m]));
    let value = 0;
    let soon = 0;
    let act = 0;
    for (const a of items) {
      const v = !a.framework && a.currency === 'GBP' && a.value < 1e9 ? a.value || 0 : 0;
      value += v;
      const m = byKey.get(a.ends_at.slice(0, 7));
      if (m) { m.count++; m.value += v; }
      const days = (Date.parse(a.ends_at) - now) / DAY;
      if (days >= 0 && days <= 183) soon++;
      if (days > 90 && days <= 365) act++;
    }
    return { items, months, total: items.length, value, soon, act, peak: Math.max(1, ...months.map((m) => m.count)) };
  });
}

// --- A firm's field ---------------------------------------------------------

export function fieldOverview(db, orgId, { view = 'matches', now = Date.now() } = {}) {
  const profile = getProfile(db, orgId);
  return cached(db, `field|${view}|${iso(now).slice(0, 10)}|${profileKey(orgId, profile)}`, now, () => {
    const field = view === 'all' ? null : fieldQuery(profile, { titleOnly: true });
    const excluded = view === 'all' ? [] : splitList(profile.exclude_keywords).filter((k) => /[\p{L}\p{N}]/u.test(k)).map(quote);
    const since = iso(now - HISTORY_DAYS * DAY);
    // Work out the slice once, then count it several ways.
    db.exec('CREATE TEMP TABLE IF NOT EXISTS market_slice (id INTEGER PRIMARY KEY, buyer_id, value, currency, framework, suppliers, bids, awarded_at)');
    db.exec('DELETE FROM market_slice');
    // Leave out contracts well beyond the size this firm bids for.
    const cap = view === 'all' ? null : profile.max_award;
    db.prepare(`INSERT INTO market_slice SELECT a.id, a.buyer_id, a.value, a.currency, a.framework, a.suppliers, a.bids, a.awarded_at FROM awards a WHERE a.duplicate_of IS NULL AND a.awarded_at >= ? ${cap ? 'AND (a.value IS NULL OR a.framework = 1 OR a.value <= ?)' : ''}
      ${field ? 'AND a.id IN (SELECT rowid FROM awards_fts WHERE awards_fts MATCH ?)' : ''}
      ${excluded.length ? 'AND a.id NOT IN (SELECT rowid FROM awards_fts WHERE awards_fts MATCH ?)' : ''}`)
      .run(...[since, cap, field, excluded.length ? `{title summary} : (${excluded.join(' OR ')})` : null].filter(Boolean));
    const from = 'FROM market_slice a';
    const year = iso(now - 365 * DAY);
    const twoYears = iso(now - 730 * DAY);
    const sum = db.prepare(`SELECT COUNT(*) AS awards, SUM(${MONEY_WHOLE}) AS value, COUNT(DISTINCT a.buyer_id) AS buyers,
      SUM(CASE WHEN a.awarded_at >= ? THEN ${MONEY_WHOLE} END) AS value_year, SUM(CASE WHEN a.awarded_at >= ? AND a.awarded_at < ? THEN ${MONEY_WHOLE} END) AS value_before,
      AVG(CASE WHEN a.framework = 0 THEN a.bids END) AS bids, COUNT(CASE WHEN a.framework = 0 THEN a.bids END) AS bids_known ${from}`).get(year, twoYears, year);
    const topSuppliers = db.prepare(`SELECT p.id, p.name, p.sme, COUNT(*) AS wins, SUM(${MONEY}) AS value, COUNT(DISTINCT a.buyer_id) AS buyers, SUM(a.framework) AS frameworks, MAX(a.awarded_at) AS last_win
      ${from} JOIN award_suppliers s ON s.award_id = a.id JOIN parties p ON p.id = s.party_id GROUP BY p.id ORDER BY value DESC NULLS LAST, wins DESC LIMIT 25`).all();
    const topBuyers = db.prepare(`SELECT p.id, p.name, COUNT(*) AS awards, SUM(${MONEY_WHOLE}) AS value, MAX(a.awarded_at) AS last_award
      ${from} JOIN parties p ON p.id = a.buyer_id GROUP BY p.id ORDER BY value DESC NULLS LAST, awards DESC LIMIT 25`).all();
    const sme = db.prepare(`SELECT COUNT(CASE WHEN p.sme = 1 THEN 1 END) AS small, COUNT(p.sme) AS known ${from} JOIN award_suppliers s ON s.award_id = a.id JOIN parties p ON p.id = s.party_id`).get();
    const latest = withSuppliers(db, db.prepare(`${SELECT} WHERE a.id IN (SELECT id FROM market_slice ORDER BY awarded_at DESC LIMIT 8) ORDER BY a.awarded_at DESC`).all());
    return { ...sum, topSuppliers, topBuyers, latest, smeShare: sme.known >= 10 ? sme.small / sme.known : null, personal: Boolean(field), cap };
  });
}

// --- One buyer or supplier --------------------------------------------------

export const loadParty = (db, kind, id) => (/^\d{1,15}$/.test(String(id)) ? db.prepare('SELECT * FROM parties WHERE kind = ? AND id = ?').get(kind, Number(id)) : undefined);

// The awards of one party, as a WHERE clause with one parameter.
const OF = {
  supplier: 'a.id IN (SELECT award_id FROM award_suppliers WHERE party_id = ?)',
  buyer: 'a.buyer_id = ?',
};

export function partyOverview(db, party, { now = Date.now() } = {}) {
  return cached(db, `party|${party.id}|${iso(now).slice(0, 10)}`, now, () => {
    const mine = OF[party.kind];
    const money = party.kind === 'supplier' ? MONEY : MONEY_WHOLE;
    const seen = `a.duplicate_of IS NULL AND ${mine}`;
    const sum = db.prepare(`SELECT COUNT(*) AS awards, SUM(${money}) AS value, SUM(a.framework) AS frameworks, MIN(a.awarded_at) AS first, MAX(a.awarded_at) AS last, COUNT(DISTINCT a.buyer_id) AS buyers,
      AVG(CASE WHEN a.framework = 0 THEN a.bids END) AS bids, COUNT(CASE WHEN a.framework = 0 THEN a.bids END) AS bids_known,
      SUM(a.route = 'direct') AS direct, SUM(a.route != '') AS route_known FROM awards a WHERE ${seen}`).get(party.id);
    const thisYear = new Date(now).getUTCFullYear();
    const perYear = new Map(db.prepare(`SELECT substr(a.awarded_at, 1, 4) AS year, COUNT(*) AS awards, SUM(${money}) AS value FROM awards a WHERE ${seen} GROUP BY 1`).all(party.id).map((r) => [Number(r.year), { awards: r.awards, value: r.value || 0 }]));
    const years = Array.from({ length: 5 }, (_, i) => thisYear - 4 + i).map((year) => ({ year, awards: 0, value: 0, ...perYear.get(year) }));
    while (years.length > 2 && !years[0].awards) years.shift();
    const others = party.kind === 'supplier'
      ? db.prepare(`SELECT p.id, p.name, COUNT(*) AS n, SUM(${money}) AS value FROM awards a JOIN parties p ON p.id = a.buyer_id WHERE ${seen} GROUP BY p.id ORDER BY value DESC NULLS LAST, n DESC LIMIT 10`).all(party.id)
      : db.prepare(`SELECT p.id, p.name, p.sme, COUNT(*) AS n, SUM(${MONEY}) AS value FROM awards a JOIN award_suppliers s ON s.award_id = a.id JOIN parties p ON p.id = s.party_id WHERE ${seen} GROUP BY p.id ORDER BY value DESC NULLS LAST, n DESC LIMIT 10`).all(party.id);
    // Contracts running now, soonest to end first: what the timeline draws.
    const running = withSuppliers(db, db.prepare(`${SELECT} WHERE ${LIVE} AND ${mine} AND a.ends_at > ? AND COALESCE(a.starts_at, a.awarded_at) < ? ORDER BY a.recurring DESC, a.ends_at LIMIT 2000`).all(party.id, iso(now), iso(now + 365 * DAY)));
    const recent = withSuppliers(db, db.prepare(`${SELECT} WHERE ${seen} ORDER BY a.awarded_at DESC LIMIT 15`).all(party.id));
    const sme = party.kind === 'buyer' ? db.prepare(`SELECT COUNT(CASE WHEN p.sme = 1 THEN 1 END) AS small, COUNT(p.sme) AS known FROM awards a JOIN award_suppliers s ON s.award_id = a.id JOIN parties p ON p.id = s.party_id WHERE ${seen}`).get(party.id) : null;
    return {
      ...sum, years, others, running, recent, rivals: party.kind === 'supplier' ? rivals(db, party.id) : [],
      directShare: sum.route_known >= 5 ? sum.direct / sum.route_known : null, smeShare: sme?.known >= 5 ? sme.small / sme.known : null,
    };
  });
}

// Who else the same buyers use for the same kind of work (first four CPV
// digits): the firms this supplier meets most often.
function rivals(db, id) {
  return db.prepare(`
    WITH mine AS (SELECT DISTINCT a.buyer_id AS b, substr(a.cpv_codes, 1, 4) AS c FROM award_suppliers s JOIN awards a ON a.id = s.award_id
      WHERE s.party_id = ? AND a.duplicate_of IS NULL AND a.cpv_codes != '' LIMIT 400)
    SELECT p.id, p.name, COUNT(DISTINCT a.buyer_id) AS shared_buyers, COUNT(DISTINCT a.id) AS wins, SUM(${MONEY}) AS value
    FROM mine CROSS JOIN awards a ON a.buyer_id = mine.b AND substr(a.cpv_codes, 1, 4) = mine.c AND a.duplicate_of IS NULL
    JOIN award_suppliers s ON s.award_id = a.id JOIN parties p ON p.id = s.party_id
    WHERE p.id != ? GROUP BY p.id ORDER BY shared_buyers DESC, wins DESC LIMIT 8`).all(id, id);
}

export function partyAwards(db, party, { page = 1, size = 50 } = {}) {
  const seen = `a.duplicate_of IS NULL AND ${OF[party.kind]}`;
  return withSuppliers(db, db.prepare(`${SELECT} WHERE ${seen} ORDER BY a.awarded_at DESC, a.id DESC LIMIT ? OFFSET ?`).all(party.id, size, (page - 1) * size));
}

// --- One contract, and the tenders around it --------------------------------

export function loadAward(db, id) {
  if (!/^\d{1,15}$/.test(String(id))) return undefined;
  const a = db.prepare(`${SELECT} WHERE a.id = ?`).get(Number(id));
  return a && withSuppliers(db, [a])[0];
}

const cpvStems = (s) => new Set(String(s || '').split(' ').filter(Boolean).map((c) => c.slice(0, 5)));
const sharesCpv = (a, b) => { const x = cpvStems(a); return [...cpvStems(b)].some((c) => x.has(c)); };

// Compares contract titles from one buyer. Words that buyer uses all the time
// (its own name, "Post Office branch") count for little; words that single a
// contract out count for a lot. Returns a function giving 0 to 1.
const FILLER = new Set('the and for of to in a an on at by with or lot lots contract contracts tender procurement provision supply notice award awarded agreement service services new phase re ref'.split(' '));
const significant = (s) => new Set(String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 1 && !FILLER.has(w) && !/^\d+$/.test(w) && !/^20\d\d/.test(w)));
export function titleMatcher(buyer, titles) {
  const own = significant(buyer);
  const seen = new Map();
  for (const t of titles) for (const w of significant(t)) seen.set(w, (seen.get(w) || 0) + 1);
  const total = titles.length + 10;
  const weight = (w) => (own.has(w) ? 0 : Math.log(total / ((seen.get(w) || 0) + 1)));
  return (a, b) => {
    const x = significant(a);
    const y = significant(b);
    let shared = 0;
    let count = 0;
    let all = 0;
    for (const w of x) { all += weight(w); if (y.has(w) && !own.has(w)) { shared += weight(w); count++; } }
    for (const w of y) all += weight(w);
    return count < 2 || !all ? 0 : (2 * shared) / all;
  };
}
const LIKELY = 0.6;

// Who holds the contract a tender is likely to replace. The same buyer's
// earlier awards, closest title first; "likely" when the titles share most of
// their significant words, otherwise shown as similar past work.
export function incumbents(db, opp, { now = Date.now(), limit = 5 } = {}) {
  if (opp.type !== 'tender' || !opp.funder) return { likely: [], similar: [] };
  const buyer = db.prepare(`SELECT id, name FROM parties WHERE kind = 'buyer' AND key = ?`).get(partyKey(opp.funder));
  if (!buyer) return { likely: [], similar: [] };
  const before = opp.published_at || iso(now);
  const rows = db.prepare(`${SELECT} WHERE a.buyer_id = ? AND a.duplicate_of IS NULL AND a.awarded_at < ? AND a.ocid != ? ORDER BY a.awarded_at DESC LIMIT 5000`).all(buyer.id, before, opp.external_id || '');
  const alike = titleMatcher(buyer.name, rows.map((a) => a.title));
  const ranked = rows.map((a) => ({ ...a, similarity: alike(a.title, opp.title), cpv: sharesCpv(a.cpv_codes, opp.cpv_codes) }))
    // A contract that ended years ago has probably been replaced since.
    .filter((a) => !a.ends_at || Date.parse(a.max_ends_at || a.ends_at) > now - 2 * 365 * DAY);
  const likely = ranked.filter((a) => a.similarity >= LIKELY).sort((a, b) => b.similarity - a.similarity || Number(b.cpv) - Number(a.cpv) || b.awarded_at.localeCompare(a.awarded_at)).slice(0, limit);
  const chosen = new Set(likely.map((a) => a.id));
  const similar = ranked.filter((a) => a.cpv && !chosen.has(a.id)).slice(0, limit);
  return { buyer, likely: withSuppliers(db, likely), similar: withSuppliers(db, similar) };
}

// Live and coming-up notices from the same buyer that look like this contract
// being bought again. Only those the organisation may see.
export function returning(db, award, orgId, { now = Date.now(), since = null, tenders = null } = {}) {
  const key = partyKey(award.buyer);
  const rows = (tenders || buyerTenders(db, orgId, { now, since })).filter((o) => partyKey(o.funder) === key && o.external_id !== award.ocid && (o.published_at || o.first_seen_at) > award.awarded_at.slice(0, 10));
  if (!rows.length) return [];
  const alike = titleMatcher(award.buyer, db.prepare('SELECT title FROM awards WHERE buyer_id = ? ORDER BY awarded_at DESC LIMIT 5000').all(award.buyer_id).map((a) => a.title));
  return rows.map((o) => ({ ...o, similarity: alike(o.title, award.title) })).filter((o) => o.similarity >= LIKELY).sort((a, b) => b.similarity - a.similarity).slice(0, 5);
}
export const buyerTenders = (db, orgId, { now = Date.now(), since = null } = {}) => db.prepare(`
  SELECT o.id, o.external_id, o.title, o.funder, o.phase, o.closes_at, o.expected_at, o.published_at, o.first_seen_at, o.award_max, o.currency FROM opportunities o
  WHERE o.type = 'tender' AND o.duplicate_of IS NULL AND o.superseded_by IS NULL AND (o.closes_at IS NULL OR o.closes_at > ?) ${since ? 'AND o.first_seen_at > ?' : ''} AND ${VISIBLE}
`).all(...[iso(now), since, orgId].filter((v) => v !== null));

export const buyerLive = (db, party, orgId, { now = Date.now() } = {}) => buyerTenders(db, orgId, { now }).filter((o) => partyKey(o.funder) === party.key)
  .sort((a, b) => (a.closes_at || '9999').localeCompare(b.closes_at || '9999')).slice(0, 8);

// --- Search -----------------------------------------------------------------

export function searchMarket(db, q, { limit = 20 } = {}) {
  const match = ftsQuery(q);
  if (!match) return { suppliers: [], buyers: [], awards: [] };
  const find = (kind) => db.prepare(`SELECT p.id, p.name, p.kind, (SELECT COUNT(*) FROM ${kind === 'buyer' ? 'awards WHERE buyer_id = p.id AND duplicate_of IS NULL' : 'award_suppliers WHERE party_id = p.id'}) AS n
    FROM parties_fts f JOIN parties p ON p.id = f.rowid WHERE parties_fts MATCH ? AND p.kind = ? ORDER BY n DESC LIMIT ?`).all(match, kind, limit);
  const awards = withSuppliers(db, db.prepare(`${SELECT} WHERE a.id IN (SELECT rowid FROM awards_fts WHERE awards_fts MATCH ?) AND a.duplicate_of IS NULL ORDER BY a.awarded_at DESC LIMIT ?`).all(match, limit));
  return { suppliers: find('supplier'), buyers: find('buyer'), awards };
}

// --- Following --------------------------------------------------------------

export const follows = (db, orgId) => db.prepare('SELECT kind, ref_id FROM market_follows WHERE org_id = ?').all(orgId);
export const isFollowing = (db, orgId, kind, id) => Boolean(db.prepare('SELECT 1 FROM market_follows WHERE org_id = ? AND kind = ? AND ref_id = ?').get(orgId, kind, id));
export function setFollow(db, orgId, kind, id, on) {
  if (on) db.prepare('INSERT OR IGNORE INTO market_follows (org_id, kind, ref_id) VALUES (?, ?, ?)').run(orgId, kind, id);
  else db.prepare('DELETE FROM market_follows WHERE org_id = ? AND kind = ? AND ref_id = ?').run(orgId, kind, id);
}
export function following(db, orgId) {
  const parties = (kind) => db.prepare(`SELECT p.*, f.created_at FROM market_follows f JOIN parties p ON p.id = f.ref_id AND p.kind = f.kind WHERE f.org_id = ? AND f.kind = ? ORDER BY p.name`).all(orgId, kind);
  const awards = withSuppliers(db, db.prepare(`${SELECT} JOIN market_follows f ON f.ref_id = a.id AND f.kind = 'award' WHERE f.org_id = ? ORDER BY COALESCE(a.ends_at, '9999')`).all(orgId));
  return { suppliers: parties('supplier'), buyers: parties('buyer'), awards };
}
