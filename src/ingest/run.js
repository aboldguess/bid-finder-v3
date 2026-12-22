// Pulls opportunities from connectors into the database. Sources run one
// after another so a small server is never hammering several sites at once.
import { connectors, connectorForSource } from '../connectors/index.js';
import { createHttp } from '../http/client.js';
import { loadCredential } from '../secrets/vault.js';
import { config } from '../config.js';
import { log } from '../log.js';
import { saveAwards } from '../awards/store.js';
import { buyerKey, phaseOf, titleSimilarity } from '../match/phase.js';

const TEXT = ['title', 'summary', 'url', 'funder', 'location', 'eligibility', 'status', 'award_text', 'cpv_codes', 'country', 'notice_type'];
const NULLABLE = ['award_min', 'award_max', 'total_fund', 'opens_at', 'closes_at', 'published_at', 'expected_at', 'engagement_ends_at'];
const FIELDS = [...TEXT, ...NULLABLE, 'currency', 'dedupe_key', 'phase'];

export function ensureSources(db) {
  const insert = db.prepare(`
    INSERT INTO sources (key, name, kind, type, enabled, interval_minutes) VALUES (?, ?, 'builtin', ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET name = excluded.name, type = excluded.type
  `);
  for (const c of connectors) insert.run(c.key, c.name, c.type, c.enabledByDefault === false ? 0 : 1, c.intervalMinutes || 360);
}

const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();

// The same notice often appears on several portals (a Scottish tender on
// PCS, Find a Tender and TED). Title, buyer and closing day identify it.
export function dedupeKey(item) {
  const title = norm(item.title).replace(/\band\b/g, ' ').replace(/\s+/g, ' ').trim();
  const buyer = norm(item.funder).replace(/\b(ltd|limited|plc|the|council|of)\b/g, '').replace(/\s+/g, ' ').trim();
  if (title.length < 12 || !buyer || !item.closes_at) return null;
  return `${title}|${buyer}|${item.closes_at.slice(0, 10)}`;
}

// Marks later copies of a notice as duplicates of the first one seen on a
// different source. Feeds and alerts only show the original.
export function linkDuplicates(db) {
  db.prepare(`
    UPDATE opportunities SET duplicate_of = (
      SELECT c.id FROM opportunities c
      WHERE c.dedupe_key = opportunities.dedupe_key AND c.id < opportunities.id AND c.source_key != opportunities.source_key
        -- A planned notice that already stepped aside for its tender, and later
        -- opened under its own id, is the copy: the tender that took it over
        -- stays the one people see.
        AND c.superseded_by IS NULL
        -- The original must be visible to everyone who can see the copy: a
        -- public notice is never folded into a private source's copy.
        AND (SELECT org_id FROM sources WHERE key = c.source_key) IS NULL
      ORDER BY c.id LIMIT 1)
    WHERE dedupe_key IS NOT NULL
  `).run();
}

// A new open tender that matches an earlier planned notice from the same
// buyer, under a different notice id, is the tender that notice promised.
// The planned notice steps aside for it, the tender keeps the date it was
// first seen, and each organisation's shortlist, notes and pipeline stage move
// across. Both must come from sources with the same owner, so a private
// tender never hides a public notice, nor a public one a private notice.
export function linkForerunners(db, ids) {
  if (!ids.length) return 0;
  const owner = db.prepare('SELECT org_id FROM sources WHERE key = ?');
  const planned = db.prepare(`
    SELECT o.id, o.title, o.funder, o.source_key, o.early_seen_at FROM opportunities o
    WHERE o.phase = 'planned' AND o.superseded_by IS NULL AND o.early_seen_at IS NOT NULL AND o.early_seen_at > datetime('now', '-2 years')
  `).all();
  if (!planned.length) return 0;
  const byBuyer = new Map();
  for (const p of planned) {
    const key = buyerKey(p.funder);
    if (key) byBuyer.set(key, [...(byBuyer.get(key) || []), p]);
  }
  const load = db.prepare('SELECT id, title, funder, source_key, phase, forerunner_id, duplicate_of FROM opportunities WHERE id = ?');
  const supersede = db.prepare('UPDATE opportunities SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL');
  const inherit = db.prepare(`UPDATE opportunities SET forerunner_id = ?, early_seen_at = ?, opened_at = COALESCE(opened_at, datetime('now')) WHERE id = ?`);
  const carry = db.prepare(`
    INSERT INTO org_opportunity_state (org_id, opportunity_id, starred, hidden, note, stage, updated_at)
    SELECT org_id, ?, starred, hidden, note, stage, updated_at FROM org_opportunity_state WHERE opportunity_id = ?
    -- The tender may already have this team's state (an original from another
    -- portal they looked at before): merge, so nothing from either is lost.
    ON CONFLICT (org_id, opportunity_id) DO UPDATE SET
      starred = max(starred, excluded.starred),
      hidden = min(hidden, excluded.hidden),
      note = CASE WHEN excluded.note = '' OR note = excluded.note THEN note WHEN note = '' THEN excluded.note ELSE note || char(10) || excluded.note END,
      stage = CASE WHEN stage = '' THEN excluded.stage ELSE stage END,
      updated_at = max(updated_at, excluded.updated_at)
  `);
  const release = db.prepare('DELETE FROM org_opportunity_state WHERE opportunity_id = ?');
  let linked = 0;
  for (const id of ids) {
    const o = load.get(id);
    if (!o || o.phase !== 'open') continue;
    // A tender that duplicates one already on another portal is hidden from
    // feeds and alerts, so the watched state goes to the copy people see.
    const target = o.duplicate_of ? load.get(o.duplicate_of) : o;
    if (!target || target.phase !== 'open' || target.forerunner_id) continue;
    const orgOf = owner.get(target.source_key)?.org_id ?? null;
    const best = (byBuyer.get(buyerKey(o.funder)) || [])
      .filter((p) => !p.taken && (owner.get(p.source_key)?.org_id ?? null) === orgOf)
      .map((p) => ({ p, sim: titleSimilarity(p.title, o.title) }))
      .filter((c) => c.sim >= 0.6)
      .sort((a, b) => b.sim - a.sim)[0];
    if (!best) continue;
    best.p.taken = true;
    supersede.run(target.id, best.p.id);
    inherit.run(best.p.id, best.p.early_seen_at, target.id);
    carry.run(target.id, best.p.id);
    release.run(best.p.id);
    linked++;
  }
  return linked;
}

export function saveOpportunities(db, connector, items) {
  const existing = db.prepare('SELECT id, phase FROM opportunities WHERE source_key = ? AND external_id = ?');
  const upsert = db.prepare(`
    INSERT INTO opportunities (source_key, external_id, type, ${FIELDS.join(', ')}, last_seen_at)
    VALUES (@source_key, @external_id, @type, ${FIELDS.map((f) => `@${f}`).join(', ')}, datetime('now'))
    ON CONFLICT(source_key, external_id) DO UPDATE SET
      ${FIELDS.map((f) => `${f} = excluded.${f}`).join(', ')},
      last_seen_at = datetime('now'),
      -- Only a real change counts as an update, so alerts can look at what changed
      -- without re-scoring every notice each portal sends again unchanged.
      updated_at = CASE WHEN ${FIELDS.map((f) => `opportunities.${f} IS NOT excluded.${f}`).join(' OR ')}
        THEN datetime('now') ELSE opportunities.updated_at END
  `);
  const sawEarly = db.prepare(`UPDATE opportunities SET early_seen_at = datetime('now') WHERE id = ?`);
  const wentLive = db.prepare(`UPDATE opportunities SET opened_at = datetime('now') WHERE id = ?`);
  let added = 0;
  const fresh = [];
  db.transaction(() => {
    for (const item of items) {
      const row = { source_key: connector.key, type: item.type === 'grant' || item.type === 'tender' ? item.type : connector.type, external_id: String(item.external_id).slice(0, 500) };
      for (const f of TEXT) row[f] = String(item[f] ?? '').slice(0, f === 'summary' ? 20000 : 2000);
      for (const f of NULLABLE) row[f] = item[f] ?? null;
      row.currency = item.currency || 'GBP';
      row.phase = phaseOf(item);
      if (row.phase === 'planned') {
        // A planned notice has no deadline to bid yet. A reply-by date it does
        // have (sources sought, market engagement) is kept as that instead.
        if (item.engagement_ends_at === undefined) row.engagement_ends_at = row.closes_at;
        row.closes_at = null;
        if (item.expected_at === undefined) row.expected_at = row.opens_at;
      }
      const prev = existing.get(connector.key, row.external_id);
      // A notice never goes back from open to planned: a late planning update
      // for a live tender is ignored, so its link, title and dates stay the tender's.
      if (prev?.phase === 'open' && row.phase === 'planned') continue;
      row.dedupe_key = dedupeKey(row);
      upsert.run(row);
      if (!prev) {
        added++;
        const id = existing.get(connector.key, row.external_id).id;
        if (row.phase === 'planned') sawEarly.run(id);
        else fresh.push(id);
      } else if (prev.phase === 'planned' && row.phase === 'open') {
        wentLive.run(prev.id);
      }
    }
    linkDuplicates(db);
    linkForerunners(db, fresh);
  })();
  return added;
}

function sourceRow(db, key) {
  return db.prepare('SELECT * FROM sources WHERE key = ?').get(key);
}

export function context(db, connector, source, opts) {
  const http = createHttp({ minDelayMs: connector.minDelayMs ?? 1000, respectRobots: Boolean(connector.respectRobots), robotsOffsiteError: connector.robotsOffsiteError, guard: Boolean(connector.guard) });
  let sourceConfig = {};
  try { sourceConfig = JSON.parse(source?.config || '{}'); } catch { /* treat as empty */ }
  return {
    maxPages: Math.max(config.maxPagesPerSource, connector.maxPages || 0),
    get: http.get,
    request: http.request,
    since: source?.last_ok_at || null,
    config: sourceConfig,
    credential: source?.credential_id ? loadCredential(db, source.credential_id) : null,
    ...opts,
  };
}

// Runs one connector and records the outcome. Never throws: a failing
// portal must not stop the others.
export async function runSource(db, connector, opts = {}) {
  const started = Date.now();
  const source = sourceRow(db, connector.key);
  const run = db.prepare('INSERT INTO source_runs (source_key) VALUES (?)').run(connector.key).lastInsertRowid;
  const finish = db.prepare('UPDATE source_runs SET status = ?, duration_ms = ?, found = ?, added = ?, error = ? WHERE id = ?');
  try {
    // Award notices go straight to the award history as each page arrives.
    const onReleases = connector.history && config.awardHistoryDays > 0 ? (releases) => saveAwards(db, connector.key, releases) : undefined;
    const items = await connector.fetch(context(db, connector, source, { onReleases, ...opts }));
    const added = saveOpportunities(db, connector, items);
    db.prepare(`UPDATE sources SET last_run_at = datetime('now'), last_status = 'ok', last_error = NULL, last_found = ?, last_new = ?, last_ok_at = ? WHERE key = ?`)
      .run(items.length, added, new Date(started).toISOString(), connector.key);
    finish.run('ok', Date.now() - started, items.length, added, null, run);
    log.info(`${connector.name}: ${items.length} found, ${added} new`, { source: connector.key, found: items.length, added, ms: Date.now() - started });
    return { key: connector.key, found: items.length, added };
  } catch (err) {
    const message = String(err.message || err).slice(0, 1000);
    // A source that partly worked (a watch with one portal down) keeps what it
    // found, but the checkpoint stays put so the next run covers the gap.
    if (Array.isArray(err.partialItems)) saveOpportunities(db, connector, err.partialItems);
    db.prepare(`UPDATE sources SET last_run_at = datetime('now'), last_status = 'error', last_error = ? WHERE key = ?`).run(message, connector.key);
    finish.run('error', Date.now() - started, null, null, message, run);
    log.error(`${connector.name} failed: ${message}`, { source: connector.key });
    return { key: connector.key, error: message };
  }
}

// Fetches without saving, so an administrator can check a source's settings.
export async function testSource(db, source, opts = {}) {
  const connector = connectorForSource(source);
  if (!connector) throw new Error('Unknown source type');
  const items = await connector.fetch(context(db, connector, { ...source, last_ok_at: null }, { maxPages: 1, ...opts }));
  return items.slice(0, 8);
}

let running = false;
export const isIngestRunning = () => running;

// Runs enabled sources. `only` picks one by key; `dueOnly` runs just those
// whose schedule has come round. Returns [] if a run is already under way.
export async function runAll(db, { only, dueOnly = false, now = Date.now() } = {}) {
  if (running) return [];
  running = true;
  try {
    ensureSources(db);
    const sources = db.prepare('SELECT * FROM sources WHERE enabled = 1 ORDER BY kind, key').all()
      .filter((s) => (!only || only === s.key) && (!dueOnly || !s.next_run_at || Date.parse(s.next_run_at) <= now));
    const results = [];
    for (const source of sources) {
      const connector = connectorForSource(source);
      if (!connector) continue;
      // Schedule the next run first, so a crash mid-run cannot cause a tight loop.
      db.prepare('UPDATE sources SET next_run_at = ? WHERE key = ?')
        .run(new Date(Date.now() + Math.max(15, source.interval_minutes) * 60e3).toISOString(), source.key);
      results.push(await runSource(db, connector));
    }
    return results;
  } finally {
    running = false;
  }
}

// Housekeeping: drop long-closed opportunities nobody has triaged, and old run history.
export function prune(db, { now = Date.now(), retentionDays = config.retentionDays } = {}) {
  const cutoff = new Date(now - retentionDays * 864e5).toISOString();
  const removed = db.prepare(`
    DELETE FROM opportunities WHERE closes_at IS NOT NULL AND closes_at < ?
      AND id NOT IN (SELECT opportunity_id FROM org_opportunity_state WHERE starred = 1 OR note != '' OR stage != '')
  `).run(cutoff).changes;
  // Planned notices have no closing date: drop those whose tender never
  // came, half a year after it was due (or after a portal last listed them).
  const stale = new Date(now - 180 * 864e5).toISOString();
  const staleStamp = stale.replace('T', ' ').slice(0, 19);
  const removedPlanned = db.prepare(`
    DELETE FROM opportunities WHERE phase = 'planned' AND (expected_at IS NULL OR expected_at < ?) AND COALESCE(last_seen_at, updated_at) < ?
      AND id NOT IN (SELECT opportunity_id FROM org_opportunity_state WHERE starred = 1 OR note != '' OR stage != '')
  `).run(stale, staleStamp).changes;
  db.prepare(`DELETE FROM source_runs WHERE started_at < datetime('now', '-60 days')`).run();
  db.prepare(`DELETE FROM alert_log WHERE created_at < datetime('now', '-180 days')`).run();
  db.prepare(`DELETE FROM audit_log WHERE at < datetime('now', '-365 days')`).run();
  return removed + removedPlanned;
}
