// The public demo account: a made-up engineering firm, matched against
// today's real notices, that anyone can look round without signing up. It
// belongs to nobody, never sends email, and nothing a visitor does is saved.
import { getSetting, setSetting } from './billing/plans.js';
import { getFeed, setState } from './match/feed.js';
import { mergePresets } from './match/presets.js';

export const DEMO_USER = Object.freeze({ id: 0, name: 'Guest', email: 'Demo account', is_platform_admin: 0, email_verified_at: '2020-01-01T00:00:00Z' });
// The pages a demo visitor may open. Anything else asks them to start their own account.
export const DEMO_PAGES = /^\/(dashboard|feed|coming-up|pipeline|searches|profile|renewals|market|market\/(search|following))$|^\/(o|searches|market\/(suppliers|buyers|contracts))\/\d+$/;
const REFRESH_MS = 24 * 3600e3;

export function demoOrg(db, { now = Date.now() } = {}) {
  let org = db.prepare('SELECT * FROM orgs WHERE id = ?').get(Number(getSetting(db, 'demo_org_id', '0')));
  if (org && now - Number(getSetting(db, 'demo_refreshed_at', '0')) < REFRESH_MS) return org;
  db.transaction(() => {
    if (!org) {
      const id = Number(db.prepare(`INSERT INTO orgs (name, billing_status) VALUES ('Northfield Engineering (demo)', 'comped')`).run().lastInsertRowid);
      const { keywords, cpv_codes } = mergePresets(['mechanical', 'electrical', 'test'], { keywords: 'test rig\nmechanical design\nhydraulic' });
      db.prepare(`INSERT INTO profiles (org_id, keywords, cpv_codes, exclude_keywords, countries, types, min_score, digest_frequency) VALUES (?, ?, ?, 'catering', 'GB', 'tender\ngrant', 30, 'off')`).run(id, keywords, cpv_codes);
      const search = db.prepare(`INSERT INTO saved_searches (org_id, name, filters, frequency) VALUES (?, ?, ?, 'off')`);
      search.run(id, 'Control systems over £100k', JSON.stringify({ q: 'control', min_value: 100000, type: 'tender' }));
      search.run(id, 'Inspection and testing', JSON.stringify({ cpv: '716' }));
      setSetting(db, 'demo_org_id', id);
      org = db.prepare('SELECT * FROM orgs WHERE id = ?').get(id);
    }
    // A fresh shortlist and pipeline from today's best matches, so the demo never fills up with closed notices.
    db.prepare('DELETE FROM org_opportunity_state WHERE org_id = ?').run(org.id);
    const open = getFeed(db, org.id, { phase: 'open', limit: 12, now }).items;
    const planned = getFeed(db, org.id, { phase: 'planned', limit: 3, now }).items;
    const plan = [
      { starred: 1, stage: 'bidding', note: 'Strong fit. Ask our hydraulics partner about the power pack.' },
      { starred: 1, stage: 'qualifying', note: 'Check the insurance levels before we commit.' },
      { stage: 'qualifying' }, { starred: 1 }, { stage: 'submitted' }, { starred: 1 }, { stage: 'no-bid', note: 'Site visit clashes with the Leeds job.' },
    ];
    open.slice(0, plan.length).forEach((o, i) => setState(db, org.id, o.id, plan[i]));
    planned.slice(0, 2).forEach((o) => setState(db, org.id, o.id, { starred: 1 }));
    setSetting(db, 'demo_refreshed_at', now);
  })();
  return org;
}
