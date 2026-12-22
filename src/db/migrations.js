// Schema migrations, applied in order after the baseline schema.sql.
// SQLite's user_version records how many have run. Never edit a migration
// that has shipped: add a new one.
export const migrations = [
  // 1: tender platform. CPV codes, cross-source dedupe, custom and
  // authenticated sources, run history, saved searches, alerts, API tokens,
  // invites and an audit trail.
  `
  CREATE TABLE credentials (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('login', 'api-key', 'header')),
    secret TEXT NOT NULL,                 -- AES-256-GCM ciphertext, see secrets/vault.js
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  ALTER TABLE sources ADD COLUMN kind TEXT NOT NULL DEFAULT 'builtin';
  ALTER TABLE sources ADD COLUMN type TEXT NOT NULL DEFAULT 'tender';
  ALTER TABLE sources ADD COLUMN config TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE sources ADD COLUMN credential_id INTEGER REFERENCES credentials(id) ON DELETE SET NULL;
  ALTER TABLE sources ADD COLUMN interval_minutes INTEGER NOT NULL DEFAULT 360;
  ALTER TABLE sources ADD COLUMN next_run_at TEXT;
  ALTER TABLE sources ADD COLUMN last_ok_at TEXT;

  CREATE TABLE source_runs (
    id INTEGER PRIMARY KEY,
    source_key TEXT NOT NULL REFERENCES sources(key) ON DELETE CASCADE,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    duration_ms INTEGER,
    status TEXT NOT NULL DEFAULT 'running',
    found INTEGER,
    added INTEGER,
    error TEXT
  );
  CREATE INDEX idx_runs_source ON source_runs(source_key, id);

  ALTER TABLE opportunities ADD COLUMN cpv_codes TEXT NOT NULL DEFAULT '';
  ALTER TABLE opportunities ADD COLUMN country TEXT NOT NULL DEFAULT '';
  ALTER TABLE opportunities ADD COLUMN currency TEXT NOT NULL DEFAULT 'GBP';
  ALTER TABLE opportunities ADD COLUMN notice_type TEXT NOT NULL DEFAULT '';
  ALTER TABLE opportunities ADD COLUMN dedupe_key TEXT;
  ALTER TABLE opportunities ADD COLUMN duplicate_of INTEGER REFERENCES opportunities(id) ON DELETE SET NULL;
  CREATE INDEX idx_opps_dedupe ON opportunities(dedupe_key);
  CREATE INDEX idx_opps_duplicate ON opportunities(duplicate_of);

  ALTER TABLE profiles ADD COLUMN cpv_codes TEXT NOT NULL DEFAULT '';
  ALTER TABLE profiles ADD COLUMN countries TEXT NOT NULL DEFAULT '';

  ALTER TABLE org_opportunity_state ADD COLUMN stage TEXT NOT NULL DEFAULT '';
  ALTER TABLE org_opportunity_state ADD COLUMN updated_at TEXT;

  CREATE TABLE saved_searches (
    id INTEGER PRIMARY KEY,
    org_id INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    filters TEXT NOT NULL DEFAULT '{}',   -- JSON: q, type, source, cpv, country, min_value, min_score
    frequency TEXT NOT NULL DEFAULT 'instant' CHECK (frequency IN ('instant', 'daily', 'weekly', 'off')),
    emails TEXT NOT NULL DEFAULT '',
    slack_webhook TEXT,                   -- encrypted
    webhook_url TEXT,                     -- encrypted
    last_alert_at TEXT,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Which opportunities a saved search has already alerted on.
  CREATE TABLE alert_deliveries (
    saved_search_id INTEGER NOT NULL REFERENCES saved_searches(id) ON DELETE CASCADE,
    opportunity_id INTEGER NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
    sent_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (saved_search_id, opportunity_id)
  );

  CREATE TABLE alert_log (
    id INTEGER PRIMARY KEY,
    saved_search_id INTEGER NOT NULL REFERENCES saved_searches(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    channel TEXT NOT NULL,
    item_count INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    error TEXT
  );

  CREATE TABLE api_tokens (
    id INTEGER PRIMARY KEY,
    org_id INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,      -- SHA-256 of the token; the token itself is shown once
    last_used_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE invites (
    token_hash TEXT PRIMARY KEY,
    org_id INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    email TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    used_at TEXT
  );

  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    user_id INTEGER,
    actor TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT ''
  );
  `,
  // 2: hosted mode. When each person accepted the terms and privacy notice at sign-up.
  `
  ALTER TABLE users ADD COLUMN terms_accepted_at TEXT;
  `,
  // 3: email verification and password reset. Accounts that already exist
  // count as verified, so upgrading changes nothing for them.
  `
  ALTER TABLE users ADD COLUMN email_verified_at TEXT;
  UPDATE users SET email_verified_at = created_at;

  -- Single-use links sent by email. Only a hash of the token is kept.
  CREATE TABLE email_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL CHECK (purpose IN ('verify', 'reset')),
    email TEXT NOT NULL,                  -- the address it was sent to; a later email change voids it
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    used_at TEXT
  );
  CREATE INDEX idx_email_tokens_user ON email_tokens(user_id, purpose);
  `,
  // 4: private sources. A source or credential with an org_id belongs to
  // that one organisation; NULL means shared with everyone, as before. There
  // is deliberately no ON DELETE action: an organisation that still owns a
  // source cannot be deleted by accident, which would otherwise risk its
  // private results becoming visible to all.
  `
  ALTER TABLE sources ADD COLUMN org_id INTEGER REFERENCES orgs(id);
  ALTER TABLE credentials ADD COLUMN org_id INTEGER REFERENCES orgs(id);
  CREATE INDEX idx_sources_org ON sources(org_id);
  `,
  // 5: plans and trials for hosted mode. Prices and limits are edited by
  // platform administrators; these rows are only the starting point.
  // Existing organisations are 'comped' (free, unlimited), so upgrading
  // changes nothing for them.
  `
  CREATE TABLE plans (
    key TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    tagline TEXT NOT NULL DEFAULT '',
    monthly_pence INTEGER NOT NULL,
    annual_pence INTEGER NOT NULL,
    sale_monthly_pence INTEGER,           -- a sale price replaces the normal one while the sale runs
    sale_annual_pence INTEGER,
    sale_label TEXT NOT NULL DEFAULT '',  -- e.g. "Black Friday"
    sale_ends_at TEXT,                    -- no end date: runs until removed
    badge TEXT NOT NULL DEFAULT '',       -- e.g. "Most popular"
    colour TEXT NOT NULL DEFAULT '#1565d8',
    seats INTEGER,                        -- NULL means unlimited
    saved_searches INTEGER,
    instant_alerts INTEGER NOT NULL DEFAULT 1,
    private_sources INTEGER NOT NULL DEFAULT 0,
    features TEXT NOT NULL DEFAULT '',    -- one selling point per line
    sort INTEGER NOT NULL DEFAULT 0,
    public INTEGER NOT NULL DEFAULT 1,    -- shown on the pricing page
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  INSERT INTO plans (key, name, tagline, monthly_pence, annual_pence, badge, colour, seats, saved_searches, instant_alerts, private_sources, features, sort) VALUES
    ('starter', 'Starter', 'For a sole trader or a small firm bidding now and then.', 2900, 29000, '', '#3b7d5a', 1, 3, 0, 0,
      'Every public UK and international source
Fit scores with the reasons
3 saved searches with daily or weekly alerts
Daily digest email', 1),
    ('team', 'Team', 'For a firm that bids every month and works as a team.', 7900, 79000, 'Most popular', '#1565d8', 5, 20, 1, 0,
      'Everything in Starter
5 team members
20 saved searches with instant alerts
Slack and webhook alerts
Bid pipeline and shared shortlists
API access', 2),
    ('pro', 'Pro', 'For bid teams that want everything, including private portals.', 19900, 199000, 'Best value', '#7a3fc2', 15, NULL, 1, 3,
      'Everything in Team
15 team members
Unlimited saved searches
Up to 3 private portals watched for you
Priority support', 3);

  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO settings (key, value) VALUES ('trial_days', '14'), ('trial_plan', 'team'),
    ('banner_text', ''), ('banner_colour', '#c62828'), ('banner_ends_at', '');

  ALTER TABLE orgs ADD COLUMN plan_key TEXT REFERENCES plans(key);
  ALTER TABLE orgs ADD COLUMN trial_ends_at TEXT;
  ALTER TABLE orgs ADD COLUMN billing_status TEXT NOT NULL DEFAULT 'trialing';
  UPDATE orgs SET billing_status = 'comped';
  `,
  // 6: Stripe. Which customer and subscription belong to each organisation,
  // and which webhook events have been handled (Stripe can send one twice).
  `
  ALTER TABLE orgs ADD COLUMN stripe_customer_id TEXT;
  ALTER TABLE orgs ADD COLUMN stripe_subscription_id TEXT;
  ALTER TABLE orgs ADD COLUMN billing_period TEXT;
  CREATE UNIQUE INDEX idx_orgs_stripe_customer ON orgs(stripe_customer_id);
  CREATE TABLE stripe_events (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    received_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  `,
  // 7: incremental alerts. When each saved search last looked for new
  // matches, so the next check only scores what has arrived since.
  `
  ALTER TABLE saved_searches ADD COLUMN checked_at TEXT;
  `,
  // 8: alerts also look at notices whose details changed since the last check.
  `
  CREATE INDEX idx_opps_updated ON opportunities(updated_at);
  `,
  // 9: early warnings. A 'planned' opportunity is a pipeline, prior
  // information, market engagement or forecast notice: the tender is coming
  // but not open yet. early_seen_at is when it was first seen in that state
  // and opened_at when it went live, so the head start is the gap between
  // them. A planned notice that comes back under a new notice id (Contracts
  // Finder's early engagement, then its tender) is linked to it both ways.
  `
  ALTER TABLE opportunities ADD COLUMN phase TEXT NOT NULL DEFAULT 'open';
  ALTER TABLE opportunities ADD COLUMN expected_at TEXT;           -- when the tender is expected to be published
  ALTER TABLE opportunities ADD COLUMN engagement_ends_at TEXT;    -- reply-by date for market engagement or sources sought
  ALTER TABLE opportunities ADD COLUMN early_seen_at TEXT;
  ALTER TABLE opportunities ADD COLUMN opened_at TEXT;
  ALTER TABLE opportunities ADD COLUMN forerunner_id INTEGER REFERENCES opportunities(id) ON DELETE SET NULL;
  ALTER TABLE opportunities ADD COLUMN superseded_by INTEGER REFERENCES opportunities(id) ON DELETE SET NULL;
  -- Notices already stored that announce a tender (the same notice types
  -- match/phase.js recognises) become planned now, as a fresh fetch would
  -- make them. Their closing date was only an estimate: for a forecast it is
  -- dropped, for the rest it is the reply-by date.
  UPDATE opportunities SET phase = 'planned' WHERE
    lower(notice_type) LIKE 'planning%' OR lower(notice_type) LIKE '%forecast%' OR lower(notice_type) LIKE '%presolicitation%'
    OR lower(notice_type) LIKE '%pre-solicitation%' OR lower(notice_type) LIKE '%sources sought%' OR lower(notice_type) LIKE '%prior information%'
    OR (lower(notice_type) LIKE 'pin-%' AND lower(notice_type) NOT LIKE 'pin-cfc%') OR lower(notice_type) LIKE '%pipeline%'
    OR lower(notice_type) LIKE '%planned procurement%' OR lower(notice_type) LIKE '%market engagement%' OR lower(notice_type) LIKE '%early engagement%'
    OR lower(notice_type) LIKE '%future opportunit%' OR lower(notice_type) LIKE '%request for information%';
  UPDATE opportunities SET
    engagement_ends_at = CASE WHEN lower(notice_type) LIKE '%forecast%' THEN NULL ELSE closes_at END,
    expected_at = CASE WHEN lower(notice_type) LIKE '%forecast%' THEN NULL ELSE opens_at END,
    closes_at = NULL, early_seen_at = first_seen_at, dedupe_key = NULL, duplicate_of = NULL
  WHERE phase = 'planned';
  UPDATE opportunities SET duplicate_of = NULL WHERE duplicate_of IN (SELECT id FROM opportunities WHERE phase = 'planned');
  CREATE INDEX idx_opps_phase ON opportunities(phase, expected_at);
  CREATE INDEX idx_opps_opened ON opportunities(opened_at);

  -- A watched (shortlisted or pipelined) planned notice that went live, told to its organisation once.
  CREATE TABLE opening_notices (
    org_id INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    opportunity_id INTEGER NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
    sent_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (org_id, opportunity_id)
  );
  -- A saved search's "now open" alert, separate from its first alert about the planned notice.
  CREATE TABLE alert_openings (
    saved_search_id INTEGER NOT NULL REFERENCES saved_searches(id) ON DELETE CASCADE,
    opportunity_id INTEGER NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
    PRIMARY KEY (saved_search_id, opportunity_id)
  );
  `,
  // 10: when a portal last listed each notice. updated_at now only moves when
  // a notice's details change, so housekeeping needs this to tell a planned
  // notice that is still listed from one that has gone quiet.
  `
  ALTER TABLE opportunities ADD COLUMN last_seen_at TEXT;
  UPDATE opportunities SET last_seen_at = updated_at;
  `,
  // 11: award data. Who won each public contract, for how much and until
  // when, from award notices. Buyers and suppliers are stored once each as
  // "parties". A cross-portal copy of an award points at the first one through
  // duplicate_of. award_hints holds facts about a contract that arrive in a
  // different notice from its award (its length, from the tender; an
  // extension or early end), in whichever order the two are read.
  `
  CREATE TABLE parties (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('buyer', 'supplier')),
    key TEXT NOT NULL,                    -- normalised name, so "ACME LIMITED" and "Acme Ltd" are one
    name TEXT NOT NULL,
    number TEXT,                          -- Companies House number, where a notice gives it
    sme INTEGER,                          -- 1 small or medium-sized, 0 large, NULL not stated
    UNIQUE (kind, key)
  );
  CREATE INDEX idx_parties_number ON parties(kind, number) WHERE number IS NOT NULL;
  CREATE VIRTUAL TABLE parties_fts USING fts5(name, content='parties', content_rowid='id');
  CREATE TRIGGER parties_ai AFTER INSERT ON parties BEGIN
    INSERT INTO parties_fts(rowid, name) VALUES (new.id, new.name);
  END;
  CREATE TRIGGER parties_ad AFTER DELETE ON parties BEGIN
    INSERT INTO parties_fts(parties_fts, rowid, name) VALUES ('delete', old.id, old.name);
  END;
  CREATE TRIGGER parties_au AFTER UPDATE OF name ON parties BEGIN
    INSERT INTO parties_fts(parties_fts, rowid, name) VALUES ('delete', old.id, old.name);
    INSERT INTO parties_fts(rowid, name) VALUES (new.id, new.name);
  END;

  CREATE TABLE awards (
    id INTEGER PRIMARY KEY,
    source_key TEXT NOT NULL REFERENCES sources(key),
    external_id TEXT NOT NULL,
    ocid TEXT NOT NULL,
    ref TEXT NOT NULL DEFAULT '',         -- the award's id within its procurement
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL,
    buyer_id INTEGER NOT NULL REFERENCES parties(id),
    value REAL,
    currency TEXT NOT NULL DEFAULT 'GBP',
    category TEXT NOT NULL DEFAULT '',    -- goods, services or works
    route TEXT NOT NULL DEFAULT '',       -- open, limited, calloff or direct
    framework INTEGER NOT NULL DEFAULT 0, -- a place on a framework: its value is a ceiling, not money won
    bids INTEGER,
    cpv_codes TEXT NOT NULL DEFAULT '',
    location TEXT NOT NULL DEFAULT '',
    awarded_at TEXT NOT NULL,
    starts_at TEXT,
    ends_at TEXT,
    max_ends_at TEXT,                     -- the latest it can run to if every extension is used
    ends_estimated INTEGER NOT NULL DEFAULT 0,
    recurring INTEGER NOT NULL DEFAULT 0, -- ongoing goods or services over six months: likely to be bought again
    status TEXT NOT NULL DEFAULT 'active',
    published_at TEXT NOT NULL,
    suppliers INTEGER NOT NULL DEFAULT 1,
    duplicate_of INTEGER REFERENCES awards(id) ON DELETE SET NULL,
    first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (source_key, external_id)
  );
  CREATE INDEX idx_awards_buyer ON awards(buyer_id, awarded_at);
  CREATE INDEX idx_awards_ends ON awards(ends_at) WHERE ends_at IS NOT NULL;
  CREATE INDEX idx_awards_ocid ON awards(ocid);
  -- Holds every column the market totals add up, so they need not read whole rows.
  CREATE INDEX idx_awards_awarded ON awards(awarded_at, duplicate_of, buyer_id, value, currency, framework, suppliers, bids);
  CREATE INDEX idx_awards_dup ON awards(duplicate_of) WHERE duplicate_of IS NOT NULL;
  CREATE TABLE award_suppliers (
    award_id INTEGER NOT NULL REFERENCES awards(id) ON DELETE CASCADE,
    party_id INTEGER NOT NULL REFERENCES parties(id),
    PRIMARY KEY (award_id, party_id)
  ) WITHOUT ROWID;
  CREATE INDEX idx_award_suppliers_party ON award_suppliers(party_id);
  -- Contentless: finds award ids by words or CPV digits without storing the text twice.
  CREATE VIRTUAL TABLE awards_fts USING fts5(title, summary, cpv, content='', contentless_delete=1);

  CREATE TABLE award_hints (
    ocid TEXT NOT NULL,
    ref TEXT NOT NULL DEFAULT '',         -- '' applies to every award of the procurement
    days INTEGER,
    ends_at TEXT,
    max_ends_at TEXT,
    status TEXT,
    noted_at TEXT NOT NULL,               -- the notice's date: a later notice wins
    PRIMARY KEY (ocid, ref)
  ) WITHOUT ROWID;

  -- How far back award history has been read, one row per source.
  CREATE TABLE award_backfills (
    source_key TEXT PRIMARY KEY REFERENCES sources(key) ON DELETE CASCADE,
    next_day TEXT NOT NULL,               -- the day being read; it works backwards
    until_day TEXT NOT NULL,
    cursor TEXT,                          -- the next page within that day
    notices INTEGER NOT NULL DEFAULT 0,
    awards INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,  -- in a row
    retry_at TEXT,
    last_error TEXT,
    skipped TEXT NOT NULL DEFAULT '',     -- days the portal would not serve
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT
  );

  -- Contracts, buyers and suppliers an organisation follows, and what it has been told.
  CREATE TABLE market_follows (
    org_id INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('award', 'buyer', 'supplier')),
    ref_id INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (org_id, kind, ref_id)
  ) WITHOUT ROWID;
  CREATE TABLE market_notices (
    org_id INTEGER NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    sent_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (org_id, key)
  ) WITHOUT ROWID;
  `,
];

export function migrate(db) {
  const current = db.pragma('user_version', { simple: true });
  for (let v = current; v < migrations.length; v++) {
    db.transaction(() => {
      db.exec(migrations[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}
