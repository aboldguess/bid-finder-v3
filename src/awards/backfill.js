// Fills in past award notices, newest day first, so recent history is useful
// within minutes while three years arrive over the following hours. It works
// a page at a time between ordinary fetches, sharing their rate limit, and
// remembers its place after every page: a restart or power cut costs nothing.
import { connectors } from '../connectors/index.js';
import { config } from '../config.js';
import { log } from '../log.js';
import { context, saveOpportunities } from '../ingest/run.js';
import { saveAwards } from './store.js';

const DAY = 864e5;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const MAX_FAILURES = 8; // then the day is noted as missing and left behind

export const historySources = () => connectors.filter((c) => typeof c.history === 'function');

// Starts a backfill for each enabled source, or extends one when the history
// setting has grown.
export function planBackfills(db, { now = Date.now(), days = config.awardHistoryDays, sources = historySources() } = {}) {
  if (!(days > 0)) return;
  const until = isoDay(now - days * DAY);
  for (const c of sources) {
    const source = db.prepare('SELECT enabled FROM sources WHERE key = ?').get(c.key);
    if (!source?.enabled) continue;
    const row = db.prepare('SELECT * FROM award_backfills WHERE source_key = ?').get(c.key);
    if (!row) db.prepare('INSERT INTO award_backfills (source_key, next_day, until_day) VALUES (?, ?, ?)').run(c.key, isoDay(now), until);
    // Only a longer setting moves the end back; the passing of time must not.
    else if (Date.parse(until) < Date.parse(row.until_day) - 0.5 * DAY) db.prepare('UPDATE award_backfills SET until_day = ?, finished_at = NULL WHERE source_key = ?').run(until, c.key);
  }
}

// Reads one page for one source. Returns false when there is nothing to do.
export async function backfillPage(db, connector, { now = Date.now(), get } = {}) {
  const row = db.prepare('SELECT b.*, s.enabled FROM award_backfills b JOIN sources s ON s.key = b.source_key WHERE b.source_key = ?').get(connector.key);
  if (!row || row.finished_at || !row.enabled || (row.retry_at && Date.parse(row.retry_at) > now)) return false;
  if (row.next_day < row.until_day) {
    db.prepare(`UPDATE award_backfills SET finished_at = datetime('now') WHERE source_key = ?`).run(connector.key);
    log.info(`${connector.name}: award history is complete back to ${row.until_day}`);
    return false;
  }
  const dayBefore = isoDay(Date.parse(row.next_day) - DAY);
  try {
    const source = db.prepare('SELECT * FROM sources WHERE key = ?').get(connector.key);
    const http = context(db, connector, source, get ? { get } : {});
    const { releases, next, items } = await connector.history({ get: http.get, day: row.next_day, cursor: row.cursor });
    // A tender published weeks ago can still be open, so those are kept too.
    const open = items.filter((i) => i.closes_at && Date.parse(i.closes_at) > now
      && !db.prepare('SELECT 1 FROM opportunities WHERE source_key = ? AND external_id = ?').get(connector.key, i.external_id)
      && !db.prepare('SELECT 1 FROM awards WHERE ocid = ?').get(i.external_id)
      && !db.prepare(`SELECT 1 FROM award_hints WHERE ocid = ? AND status = 'cancelled'`).get(i.external_id));
    db.transaction(() => {
      const awards = saveAwards(db, connector.key, releases);
      if (open.length) saveOpportunities(db, connector, open);
      db.prepare(`UPDATE award_backfills SET next_day = ?, cursor = ?, notices = notices + ?, awards = awards + ?, failures = 0, retry_at = NULL, last_error = NULL WHERE source_key = ?`)
        .run(next ? row.next_day : dayBefore, next || null, releases.length, awards, connector.key);
    })();
  } catch (err) {
    const failures = row.failures + 1;
    const message = String(err.message || err).slice(0, 500);
    if (failures >= MAX_FAILURES) {
      db.prepare(`UPDATE award_backfills SET next_day = ?, cursor = NULL, failures = 0, retry_at = NULL, last_error = ?, skipped = trim(skipped || ' ' || next_day) WHERE source_key = ?`).run(dayBefore, message, connector.key);
      log.error(`${connector.name}: gave up on award notices for ${row.next_day}: ${message}`);
    } else {
      // A saved page address can expire, so start the day again on the second try.
      db.prepare('UPDATE award_backfills SET failures = ?, cursor = CASE WHEN ? > 1 THEN NULL ELSE cursor END, retry_at = ?, last_error = ? WHERE source_key = ?')
        .run(failures, failures, new Date(now + Math.min(120, 2 ** failures) * 60e3).toISOString(), message, connector.key);
      log.warn(`${connector.name}: award history page failed (${message}); will retry`);
    }
  }
  return true;
}

let running = false;

// Works for up to `budgetMs`, both portals side by side (each has its own rate limit).
export async function runBackfill(db, { budgetMs = 50e3, onPage, ...opts } = {}) {
  if (running || !((opts.days ?? config.awardHistoryDays) > 0)) return; // 0 also stops one already under way
  running = true;
  try {
    planBackfills(db, opts);
    const stopAt = Date.now() + budgetMs;
    await Promise.all((opts.sources || historySources()).map(async (c) => {
      while (Date.now() < stopAt && await backfillPage(db, c, opts)) onPage?.(c);
    }));
  } finally {
    running = false;
  }
}

// Progress for the admin page and the command line.
export function backfillStatus(db, { now = Date.now(), days = config.awardHistoryDays } = {}) {
  return db.prepare('SELECT b.*, s.name, s.enabled FROM award_backfills b JOIN sources s ON s.key = b.source_key ORDER BY s.name').all().map((b) => {
    const total = Math.max(1, (Date.parse(`${b.started_at.replace(' ', 'T')}Z`) - Date.parse(b.until_day)) / DAY);
    const left = Math.max(0, (Date.parse(b.next_day) - Date.parse(b.until_day)) / DAY + 1);
    const percent = b.finished_at ? 100 : Math.min(99, Math.max(0, Math.round((1 - left / total) * 100)));
    return { ...b, enabled: b.enabled && days > 0 ? 1 : 0, percent, skipped: b.skipped.split(' ').filter(Boolean), waiting: Boolean(b.retry_at && Date.parse(b.retry_at) > now) };
  });
}
