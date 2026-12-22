// Saves award records: one row per contract won, with buyers and suppliers
// matched to a single entry each however a notice spells them.
import { titleSimilarity } from '../match/phase.js';
import { extractAwards, extractHints, isRecurring } from './extract.js';

const DAY = 864e5;

// "ACME (UK) LIMITED", "Acme UK Ltd." and "Acme UK Ltd" are one company.
export const partyKey = (name) => String(name || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/&/g, ' and ').replace(/['’.]/g, '').replace(/[^a-z0-9]+/g, ' ')
  .replace(/\b(t a|trading as)\b.*$/, '').replace(/^the /, '').replace(/\b(limited|ltd|plc|llp|inc|public limited company)\b/g, ' ')
  .replace(/\s+/g, ' ').trim();

const shouting = (s) => s === s.toUpperCase() && /[A-Z]{4}/.test(s);

function partyFinder(db) {
  const byKey = db.prepare('SELECT * FROM parties WHERE kind = ? AND key = ?');
  const byNumber = db.prepare('SELECT * FROM parties WHERE kind = ? AND number = ? ORDER BY id LIMIT 1');
  const insert = db.prepare('INSERT INTO parties (kind, key, name, number, sme) VALUES (?, ?, ?, ?, ?)');
  const learn = db.prepare('UPDATE parties SET name = ?, number = COALESCE(number, ?), sme = COALESCE(?, sme) WHERE id = ?');
  return (kind, { name, number = null, sme = null }) => {
    let key = partyKey(name);
    if (!key) return null;
    let row = number ? byNumber.get(kind, number) : null;
    if (!row) {
      row = byKey.get(kind, key);
      // Two different companies can share a name; their numbers tell them apart.
      if (row && number && row.number && row.number !== number) {
        key = `${key} #${number}`;
        row = byKey.get(kind, key);
      }
    }
    if (!row) return Number(insert.run(kind, key, name.slice(0, 200), number, sme).lastInsertRowid);
    const better = shouting(row.name) && !shouting(name) && partyKey(name) === partyKey(row.name) ? name.slice(0, 200) : row.name;
    if (better !== row.name || (number && !row.number) || (sme != null && sme !== row.sme)) learn.run(better, number, sme, row.id);
    return row.id;
  };
}

const plain = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const sameTitle = (a, b) => plain(a) === plain(b) || titleSimilarity(a, b) >= 0.75;
const near = (a, b) => a == null || b == null || Math.abs(a - b) <= 0.02 * Math.max(a, b);

const FIELDS = ['ocid', 'ref', 'title', 'summary', 'url', 'buyer_id', 'value', 'currency', 'category', 'route', 'framework', 'bids', 'cpv_codes', 'location',
  'awarded_at', 'starts_at', 'ends_at', 'max_ends_at', 'ends_estimated', 'recurring', 'status', 'published_at', 'suppliers'];

// Works out the end date from what is known: the award itself, then the
// contract length its tender gave, then any later change or early end.
function applyHints(award, hints) {
  const a = { ...award, ends_estimated: award.ends_estimated || 0 };
  const forAll = hints.find((h) => h.ref === '');
  const own = hints.find((h) => h.ref !== '' && h.ref === a.ref);
  if (!a.ends_at && forAll?.days) {
    a.ends_at = new Date(Date.parse(a.starts_at || a.awarded_at) + forAll.days * DAY).toISOString();
    a.ends_estimated = 1;
  }
  if (own?.ends_at && own.noted_at >= a.published_at) {
    a.ends_at = own.ends_at;
    a.ends_estimated = 0;
    if (own.status) { a.status = own.status; a.max_ends_at = null; } else if (own.max_ends_at || (a.max_ends_at && a.max_ends_at <= own.ends_at)) a.max_ends_at = own.max_ends_at;
  }
  a.recurring = isRecurring(a);
  return a;
}

// Reads a page of releases. Safe to repeat: the same notice changes nothing,
// a newer notice about the same contract updates it, an older one is ignored.
export function saveAwards(db, sourceKey, releases) {
  const party = partyFinder(db);
  const hintsFor = db.prepare('SELECT * FROM award_hints WHERE ocid = ?');
  const putHint = db.prepare(`
    INSERT INTO award_hints (ocid, ref, days, ends_at, max_ends_at, status, noted_at) VALUES (@ocid, @ref, @days, @ends_at, @max_ends_at, @status, @noted_at)
    ON CONFLICT(ocid, ref) DO UPDATE SET days = excluded.days, ends_at = excluded.ends_at, max_ends_at = excluded.max_ends_at, status = excluded.status, noted_at = excluded.noted_at
      WHERE excluded.noted_at >= award_hints.noted_at`);
  const existing = db.prepare('SELECT id, published_at FROM awards WHERE source_key = ? AND external_id = ?');
  const insert = db.prepare(`INSERT INTO awards (source_key, external_id, ${FIELDS.join(', ')}) VALUES (@source_key, @external_id, ${FIELDS.map((f) => `@${f}`).join(', ')})`);
  const update = db.prepare(`UPDATE awards SET ${FIELDS.map((f) => `${f} = @${f}`).join(', ')} WHERE id = @id`);
  const unlink = db.prepare('DELETE FROM award_suppliers WHERE award_id = ?');
  const link = db.prepare('INSERT OR IGNORE INTO award_suppliers (award_id, party_id) VALUES (?, ?)');
  const unindex = db.prepare('DELETE FROM awards_fts WHERE rowid = ?');
  const index = db.prepare('INSERT INTO awards_fts (rowid, title, summary, cpv) VALUES (?, ?, ?, ?)');
  const byOcid = db.prepare('SELECT * FROM awards WHERE ocid = ?');
  const setEnds = db.prepare('UPDATE awards SET ends_at = @ends_at, max_ends_at = @max_ends_at, ends_estimated = @ends_estimated, recurring = @recurring, status = @status WHERE id = @id');
  // A buyer that calls a tender off: stop showing it as open.
  const cancel = db.prepare(`UPDATE opportunities SET closes_at = @at, status = 'cancelled', updated_at = datetime('now')
    WHERE source_key = @source AND external_id = @ocid AND (closes_at IS NULL OR closes_at > @at)`);
  const twins = db.prepare(`
    SELECT a.* FROM awards a WHERE a.buyer_id = ? AND (a.source_key != ? OR a.ocid = ?) AND a.id != ? AND a.duplicate_of IS NULL AND a.awarded_at BETWEEN ? AND ?
      AND EXISTS (SELECT 1 FROM award_suppliers s WHERE s.award_id = a.id AND s.party_id IN (SELECT party_id FROM award_suppliers WHERE award_id = ?))`);
  const setDuplicate = db.prepare('UPDATE awards SET duplicate_of = ? WHERE id = ?');
  const enrich = db.prepare(`UPDATE awards SET ends_at = @ends_at, max_ends_at = @max_ends_at, ends_estimated = @ends_estimated, recurring = @recurring,
    value = COALESCE(value, @value), bids = COALESCE(bids, @bids), starts_at = COALESCE(starts_at, @starts_at) WHERE id = @id`);

  let added = 0;
  db.transaction(() => {
    for (const r of releases) {
      for (const h of extractHints(r)) {
        if (!putHint.run(h).changes) continue;
        if (h.status === 'cancelled') cancel.run({ at: h.noted_at, source: sourceKey, ocid: h.ocid });
        const all = hintsFor.all(h.ocid);
        for (const a of byOcid.all(h.ocid)) setEnds.run(applyHints(a, all));
      }
      const awards = extractAwards(r, { sourceKey });
      const hints = awards.length ? hintsFor.all(awards[0].ocid) : [];
      for (const found of awards) {
        const { buyer, suppliers, external_id, ...rest } = found;
        const buyer_id = party('buyer', { name: buyer });
        const ids = [...new Set(suppliers.map((s) => party('supplier', s)).filter(Boolean))];
        if (!buyer_id || !ids.length) continue;
        const prev = existing.get(sourceKey, external_id);
        if (prev && prev.published_at > found.published_at) continue;
        const a = { ...applyHints(rest, hints), buyer_id, suppliers: ids.length };
        let id = prev?.id;
        if (id) {
          update.run({ ...a, id });
          unlink.run(id);
          unindex.run(id);
        } else {
          id = Number(insert.run({ ...a, source_key: sourceKey, external_id }).lastInsertRowid);
          added++;
        }
        for (const s of ids) link.run(id, s);
        index.run(id, a.title, a.summary, a.cpv_codes);
        if (prev) continue;
        // The same contract reported on the other portal, or put up again on
        // Contracts Finder as a new notice: keep the first, and
        // give it any end date, value or bid count only the copy has.
        const at = Date.parse(a.awarded_at);
        const twin = twins.all(buyer_id, sourceKey, a.ocid, id, new Date(at - 120 * DAY).toISOString(), new Date(at + 120 * DAY).toISOString(), id)
          .find((t) => (t.source_key === sourceKey ? sourceKey === 'contracts-finder' && t.value === a.value && plain(t.title) === plain(a.title) : near(t.value, a.value) && sameTitle(t.title, a.title)));
        if (twin) {
          setDuplicate.run(twin.id, id);
          const known = twin.ends_at && !twin.ends_estimated ? twin : a.ends_at ? a : twin;
          enrich.run({ id: twin.id, value: a.value, bids: a.bids, starts_at: a.starts_at, ends_at: known.ends_at, max_ends_at: known.max_ends_at, ends_estimated: known.ends_estimated, recurring: known.recurring });
        }
      }
    }
  })();
  if (added) bumpVersion(db);
  return added;
}

// Lets cached market figures notice that new awards have arrived in this process.
const versions = new WeakMap();
export const awardsVersion = (db) => versions.get(db) || 0;
export const bumpVersion = (db) => versions.set(db, awardsVersion(db) + 1);

// Forgets awards made more than `years` ago whose contract is long over, then
// any buyer or supplier nothing refers to.
export function pruneAwards(db, { now = Date.now(), years = 6 } = {}) {
  const old = new Date(now - years * 365 * DAY).toISOString();
  const over = new Date(now - 365 * DAY).toISOString();
  const ids = db.prepare(`SELECT id FROM awards WHERE awarded_at < ? AND COALESCE(max_ends_at, ends_at, awarded_at) < ?
    AND id NOT IN (SELECT ref_id FROM market_follows WHERE kind = 'award')`).all(old, over).map((r) => r.id);
  db.transaction(() => {
    const row = db.prepare('DELETE FROM awards WHERE id = ?');
    const words = db.prepare('DELETE FROM awards_fts WHERE rowid = ?');
    for (const id of ids) { words.run(id); row.run(id); }
    if (ids.length) {
      db.prepare(`DELETE FROM parties WHERE id NOT IN (SELECT buyer_id FROM awards) AND id NOT IN (SELECT party_id FROM award_suppliers)
        AND id NOT IN (SELECT ref_id FROM market_follows WHERE kind != 'award')`).run();
    }
    db.prepare('DELETE FROM award_hints WHERE noted_at < ? AND ocid NOT IN (SELECT ocid FROM awards)').run(old);
  })();
  if (ids.length) bumpVersion(db);
  return ids.length;
}
