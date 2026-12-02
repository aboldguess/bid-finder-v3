// Saved-search alerts. After each ingest, every saved search is checked for
// matches it has not alerted on before; new ones go to its channels (email,
// Slack, webhook). "Instant" searches fire straight after ingest, daily and
// weekly ones when their period has passed.
import { config } from '../config.js';
import { entitlement } from '../billing/plans.js';
import { log } from '../log.js';
import { getFeed, getProfile } from '../match/feed.js';
import { scoreOpportunity, splitList } from '../match/score.js';
import { VISIBLE } from '../match/visibility.js';
import { decryptOrNull } from '../secrets/vault.js';
import { emailConfigured, renderEmail, sendEmail, sendSlack, sendWebhook } from './channels.js';

export const parseFilters = (search) => { try { return JSON.parse(search.filters || '{}'); } catch { return {}; } };

export function searchResults(db, search, opts = {}) {
  return getFeed(db, search.org_id, { ...parseFilters(search), view: 'matches', sort: 'score', limit: 500, ...opts });
}

// A new search starts from now: what already matches is not alerted on.
export function baseline(db, search) {
  const mark = db.prepare('INSERT OR IGNORE INTO alert_deliveries (saved_search_id, opportunity_id) VALUES (?, ?)');
  const markOpen = db.prepare('INSERT OR IGNORE INTO alert_openings (saved_search_id, opportunity_id) VALUES (?, ?)');
  db.transaction(() => {
    for (const o of searchResults(db, search, { limit: Infinity }).items) {
      mark.run(search.id, o.id);
      if (o.phase === 'open' && o.opened_at) markOpen.run(search.id, o.id);
    }
    db.prepare(`UPDATE saved_searches SET checked_at = datetime('now') WHERE id = ?`).run(search.id);
  })();
}

// What a search matches has changed (its filters, or the organisation's
// profile), so its next check looks at every open opportunity again, not only
// new arrivals. alert_deliveries still stops anything being sent twice.
export function recheckSearches(db, { orgId, searchId }) {
  if (searchId) db.prepare('UPDATE saved_searches SET checked_at = NULL WHERE id = ?').run(searchId);
  else db.prepare('UPDATE saved_searches SET checked_at = NULL WHERE org_id = ?').run(orgId);
}

export function isAlertDue(search, now = Date.now()) {
  if (search.frequency === 'off') return false;
  if (search.frequency === 'instant' || !search.last_alert_at) return true;
  const ageDays = (now - Date.parse(`${search.last_alert_at.replace(' ', 'T')}Z`)) / 864e5;
  return search.frequency === 'weekly' ? ageDays >= 6.5 : ageDays >= 0.9;
}

// "3 new matches for X", "1 now open for X", or "2 new matches and 1 now open for X".
export function alertTitle(search, items) {
  const opened = items.filter((o) => o.now_open).length;
  const fresh = items.length - opened;
  const parts = [fresh && `${fresh} new ${fresh === 1 ? 'match' : 'matches'}`, opened && `${opened} now open`].filter(Boolean);
  return `${parts.join(' and ')} for "${search.name}"`;
}

export async function deliver(db, search, items, { channels = {} } = {}) {
  const title = alertTitle(search, items);
  const link = `${config.baseUrl}/searches/${search.id}`;
  const record = db.prepare('INSERT INTO alert_log (saved_search_id, channel, item_count, ok, error) VALUES (?, ?, ?, ?, ?)');
  const attempt = async (channel, fn) => {
    try {
      await fn();
      record.run(search.id, channel, items.length, 1, null);
      return true;
    } catch (err) {
      record.run(search.id, channel, items.length, 0, String(err.message).slice(0, 500));
      log.error(`Alert "${search.name}" via ${channel} failed: ${err.message}`);
      return false;
    }
  };
  const results = {};
  const emails = splitList(search.emails);
  if (emails.length && (channels.sendEmail || emailConfigured())) {
    results.email = await attempt('email', async () => (channels.sendEmail || sendEmail)({
      to: emails, subject: title,
      html: await renderEmail({ org: { name: search.name }, items: items.slice(0, 25), heading: title, intro: items.some((o) => o.now_open) ? 'Best matches first. "Now open" means a tender we told you was coming up has been published.' : 'Best matches first.', manageUrl: link }),
    }));
  }
  const slack = decryptOrNull(search.slack_webhook);
  if (slack) results.slack = await attempt('slack', () => (channels.sendSlack || sendSlack)(slack, { title, items, link }));
  const hook = decryptOrNull(search.webhook_url);
  if (hook) results.webhook = await attempt('webhook', () => (channels.sendWebhook || sendWebhook)(hook, { title, items, search }));
  return results;
}

// Lapsed organisations get no alerts, and a plan without instant alerts gets them at most daily.
function canAlert(db, search, now) {
  const access = entitlement(db, db.prepare('SELECT * FROM orgs WHERE id = ?').get(search.org_id), now);
  if (access.readOnly) return false;
  if (search.frequency === 'instant' && !access.limits.instant_alerts) return isAlertDue({ ...search, frequency: 'daily' }, now);
  return true;
}

export async function runAlerts(db, { now = Date.now(), channels, only } = {}) {
  const searches = db.prepare(`
    SELECT s.* FROM saved_searches s JOIN orgs o ON o.id = s.org_id WHERE o.plan != 'suspended' AND s.frequency != 'off'
      AND EXISTS (SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = o.id AND u.email_verified_at IS NOT NULL)
  `).all().filter((s) => (!only || s.id === only) && isAlertDue(s, now) && canAlert(db, s, now));
  const out = [];
  // SQLite's own timestamp format, which first_seen_at uses.
  const stamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
  const wasSent = db.prepare('SELECT 1 FROM alert_deliveries WHERE saved_search_id = ? AND opportunity_id = ?');
  const openingSent = db.prepare('SELECT 1 FROM alert_openings WHERE saved_search_id = ? AND opportunity_id = ?');
  // What to tell a search about one result, or null for nothing. A tender it
  // was told about while it was coming up (under this id, or the planned
  // notice it grew from) is news again when it opens, once, as "now open".
  const recently = stamp(now - 7 * 864e5);
  const verdict = (search, o) => {
    // A full recheck (after a profile change) looks at everything, so only a recent opening counts there.
    const toldPlanned = o.opened_at > recently && o.phase === 'open' && (wasSent.get(search.id, o.id) || (o.forerunner_id && wasSent.get(search.id, o.forerunner_id)));
    if (toldPlanned) return openingSent.get(search.id, o.id) ? null : { ...o, now_open: true };
    return wasSent.get(search.id, o.id) ? null : { ...o, now_open: false };
  };
  for (const search of searches) {
    // Only score what arrived since this search last looked (with a few
    // minutes' overlap for slow transactions), not every open opportunity.
    // alert_deliveries stops anything being sent twice.
    const startedAt = stamp(Date.now());
    const since = search.checked_at ? stamp(Date.parse(`${search.checked_at.replace(' ', 'T')}Z`) - 5 * 60e3) : null;
    // No top-500 cap here: a busy day of high scorers must not hide a new, lower-scoring match.
    const fresh = searchResults(db, search, { now, since, limit: Infinity }).items.map((o) => verdict(search, o)).filter(Boolean);
    const checked = () => db.prepare('UPDATE saved_searches SET checked_at = ? WHERE id = ?').run(startedAt, search.id);
    if (!fresh.length) { checked(); continue; }
    const results = await deliver(db, search, fresh, { channels });
    // Mark as delivered once any channel took them (or there is nowhere to send), so a dead webhook cannot cause repeats.
    const anyOk = Object.values(results).some(Boolean) || !Object.keys(results).length;
    if (anyOk) {
      const mark = db.prepare('INSERT OR IGNORE INTO alert_deliveries (saved_search_id, opportunity_id) VALUES (?, ?)');
      const markOpen = db.prepare('INSERT OR IGNORE INTO alert_openings (saved_search_id, opportunity_id) VALUES (?, ?)');
      db.transaction(() => {
        for (const o of fresh) {
          mark.run(search.id, o.id);
          if (o.phase === 'open' && o.opened_at) markOpen.run(search.id, o.id);
        }
      })();
      db.prepare(`UPDATE saved_searches SET last_alert_at = datetime('now') WHERE id = ?`).run(search.id);
      checked();
    }
    out.push({ search: search.id, count: fresh.length, ...results });
  }
  if (out.length) log.info(`Alerts: ${out.length} saved searches had new matches`);
  await runOpeningNotices(db, { now, channels });
  return out;
}

// Watching: a team that shortlisted, or put in its pipeline, a tender that
// was coming up hears the day it opens, whether or not a saved search covers
// it. Told once per organisation, to its digest addresses (or, if it has
// none, every member who has confirmed their email).
export async function runOpeningNotices(db, { now = Date.now(), channels = {} } = {}) {
  const rows = db.prepare(`
    SELECT s.org_id, o.* FROM org_opportunity_state s
    JOIN opportunities o ON o.id = s.opportunity_id
    JOIN orgs g ON g.id = s.org_id
    WHERE (s.starred = 1 OR s.stage != '') AND s.hidden = 0 AND o.phase = 'open'
      AND o.opened_at IS NOT NULL AND o.opened_at > datetime(?, 'unixepoch', '-7 days') AND g.plan != 'suspended'
      AND EXISTS (SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = g.id AND u.email_verified_at IS NOT NULL)
      AND ${VISIBLE.replace('?', 's.org_id')}
      AND NOT EXISTS (SELECT 1 FROM opening_notices n WHERE n.org_id = s.org_id AND n.opportunity_id = o.id)
  `).all(Math.floor(now / 1000));
  const byOrg = new Map();
  for (const r of rows) byOrg.set(r.org_id, [...(byOrg.get(r.org_id) || []), r]);
  const record = db.prepare('INSERT OR IGNORE INTO opening_notices (org_id, opportunity_id) VALUES (?, ?)');
  const out = [];
  for (const [orgId, opened] of byOrg) {
    const org = db.prepare('SELECT * FROM orgs WHERE id = ?').get(orgId);
    if (entitlement(db, org, now).readOnly) continue;
    const profile = getProfile(db, orgId);
    const items = opened.map((o) => ({ ...o, now_open: true, match: scoreOpportunity(o, profile, now) }));
    let to = splitList(profile.digest_emails);
    if (!to.length) {
      to = db.prepare(`SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? AND u.email_verified_at IS NOT NULL`).all(orgId).map((u) => u.email);
    }
    const heading = items.length === 1 ? `Now open: ${items[0].title}` : `${items.length} tenders you were watching are now open`;
    let sent = false;
    if (to.length && (channels.sendEmail || emailConfigured())) {
      try {
        await (channels.sendEmail || sendEmail)({
          to, subject: heading.slice(0, 200),
          html: await renderEmail({ org, items, heading, intro: 'You shortlisted these while they were coming up. The tender notices are now published, so the clock has started.', manageUrl: `${config.baseUrl}/coming-up` }),
        });
        sent = true;
      } catch (err) {
        log.error(`Opening notice for org ${orgId} failed: ${err.message}`);
        continue; // try again next time
      }
    }
    db.transaction(() => { for (const o of items) record.run(orgId, o.id); })();
    out.push({ org: orgId, count: items.length, emailed: sent });
  }
  if (out.length) log.info(`Openings: ${out.length} organisations told a watched tender is now open`);
  return out;
}
