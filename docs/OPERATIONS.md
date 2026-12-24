# Operations

## Where the data is

Everything lives in one folder: `./data` when run directly, the `data` volume (`/data` in the container) under Docker, or wherever `DATA_DIR` points.

- `bidfinder.db`: the SQLite database.
- `backups/`: nightly backups.
- `session-secret`, `secret-key`: generated on first run only if `SESSION_SECRET` and `BIDFINDER_SECRET_KEY` are not set. `scripts/setup.sh` sets both in `.env`, which keeps the encryption key out of the data folder and so out of its backups.

## Backups and restore

A consistent backup is taken every night (03:15 by default, `MAINTENANCE_CRON`) into `backups/bidfinder-YYYY-MM-DD.db`, and the newest seven are kept (`BACKUPS_TO_KEEP`). Take one at any time with `bidfinder backup`.

Those backups sit on the same disk, so copy them elsewhere. For example, from the host each night:

```bash
docker compose cp app:/data/backups ./bidfinder-backups
```

To restore, stop the app, put the backup in place of the database, and start again:

```bash
docker compose stop app
docker compose run --rm --no-deps app sh -c 'cp /data/backups/bidfinder-2026-11-14.db /data/bidfinder.db && rm -f /data/bidfinder.db-wal /data/bidfinder.db-shm'
docker compose start app
```

Stored portal logins can only be read with the `BIDFINDER_SECRET_KEY` that encrypted them, so keep `.env` with your backups' owner, not in the same place as the backups.

## Housekeeping

### How much space award history needs

Measured in December 2026 on 41,000 real notices, one contract takes about 1.3 KB with its indexes. Three years come to roughly 300,000 contracts, so expect the database to settle at **about 400 MB**. The seven nightly backups are full copies: allow **3.5 GB** for `DATA_DIR` in all (about 6 GB with the Raspberry Pi installer, which keeps fourteen), or lower `BACKUPS_TO_KEEP`. The Admin page shows the current size.

The first read of three years runs in the background and takes roughly half a day, because Find a Tender allows about one page every 11 seconds; Contracts Finder finishes within a couple of hours. The newest months arrive first. `AWARD_HISTORY_DAYS=365` cuts time and space to about a third, and `0` turns award data off. Contracts awarded more than six years ago and finished for a year are removed.

The nightly job also removes opportunities that closed more than `RETENTION_DAYS` (180) ago, unless someone shortlisted them, wrote a note or put them in the pipeline. Run history is kept for 60 days, alert history for 180 and the audit trail for a year.

## Monitoring

| Endpoint | Use |
| --- | --- |
| `/healthz` | The process is up. For liveness checks. |
| `/readyz` | The database answers and the scheduler is ticking. Returns 503 otherwise. Docker's health check uses this. |
| `/metrics` | Prometheus text format: requests by status, open opportunities per source, whether each source is on, when it last ran and whether that run succeeded, run and alert counts by outcome, users, uptime and version. |

`/metrics` answers only requests carrying `Authorization: Bearer <METRICS_TOKEN>`, or, when no token is set, requests from this machine or a private network address. The bundled Caddy configuration does not serve it to the internet at all; scrape the app container directly from your monitoring network.

Worth alerting on: `/readyz` failing, and `bidfinder_source_last_run_success` at 0 for an enabled source.

Logs go to standard output, one JSON object per line in production (`LOG_FORMAT=json`), each request with an id that is also returned in the `X-Request-Id` header. Set `LOG_LEVEL=debug` to see retries.

## Security

- **Accounts.** Passwords are hashed with bcrypt. Sessions are server-side, in HttpOnly, SameSite cookies that are marked Secure whenever `BASE_URL` is https. Repeated failed sign-ins are blocked for 15 minutes. Changing a password signs out every other session.
- **Sign-up.** Open for the first account only, which becomes the administrator. Others join by single-use invite link that expires, or are created on the server with `bidfinder create-user`. Set `ALLOW_REGISTRATION=true` to let anyone create their own organisation. Hosted mode (`HOSTED=true` or `bidfinder serve --hosted`) is for running one server for many customers: sign-up is always open, each new person must tick that they accept the terms (`/terms`) and privacy notice (`/privacy`), and when they did is stored on their account.
- **Private sources.** A custom RSS feed or portal can be made private to one organisation ("Who sees its results" on its settings page). Only that organisation sees its name, its results, alerts and digests about them, in the web app and the API; to everyone else they look like they do not exist. Credentials can belong to one organisation too, and can then only be attached to that organisation's private sources. Built-in sources are always shared. An organisation that still owns a private source cannot be deleted until the source is.
- **Plans, trials and promotions (hosted mode).** New organisations start a free trial (14 days on the Team plan's limits by default). Platform administrators edit plans, prices, sale prices with a label and end date, badges, colours and selling points at Admin → Plans, prices and promotions, plus the trial length and a site-wide banner. Limits enforced: team members (counting open invitations), saved searches, instant alerts (otherwise daily at most) and private portals. When a trial ends or a subscription is cancelled the organisation becomes read-only: it can sign in and look, but changes, alerts and digests pause until it pays. Administrators can set any organisation's status, plan and trial end by hand in the Organisations table. Existing organisations become complimentary on upgrade, and self-hosted installs have no limits at all.
- **Onboarding (hosted mode).** New sign-ups land on `/welcome`: pick the kinds of work they do from 17 sector presets (10 engineering, 7 general), optionally add their own words, and choose UK, UK and Ireland or anywhere. A live count shows how many open opportunities match and the best five. Saving fills in the profile (keywords and CPV categories) and a daily digest to their address, and opens the ranked feed. Self-hosted sign-ups still go to the full profile page; both can reach `/welcome` from the "not personalised yet" notice.
- **Public pages (hosted mode).** `/` is a marketing page for visitors who are not signed in: the public sources being watched, how it works, an example match, the live plans from Admin → Plans, and an FAQ. The footer links to pricing, terms, privacy and (with `SUPPORT_EMAIL`) a contact address. `/robots.txt` lets search engines index only the home, pricing and legal pages, listed in `/sitemap.xml`. Self-hosted servers keep their simple landing page and ask search engines to stay away.
- **Legal pages (hosted mode).** `/terms` and `/privacy` show the wording platform administrators paste in at Admin → Legal pages (plain text: blank lines between paragraphs, `#` for headings, `-` for bullets), with the date it last changed. Until then they say the wording is being finalised. Self-hosted servers have no legal pages.
- **Export and deletion.** Any member can download their organisation's data as JSON from the Account page (secrets left out). An owner can delete the whole organisation: it cancels any Stripe subscription first (and stops if that fails), then removes the organisation, its private portals and the notices found on them, stored logins, searches, notes, pipeline and every member account that belongs to no other organisation. Members can delete just their own account; a sole owner with a team cannot, and neither can the last platform administrator. Deleted people's names and emails are replaced in the audit log. Invoices stay in Stripe, which keeps them for your tax records.
- **Card payments with Stripe (hosted mode).** Prices come from the plans table and are sent with each checkout, so there is nothing to create in Stripe's product catalogue. To switch it on:
  1. In the Stripe dashboard, copy the secret key into `STRIPE_SECRET_KEY` (start with test mode, `sk_test_...`).
  2. Under Developers → Webhooks, add an endpoint `https://<your domain>/stripe/webhook` for the events `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted` and `invoice.payment_failed`, and put its signing secret in `STRIPE_WEBHOOK_SECRET`.
  3. Under Settings → Billing → Customer portal, turn on updating payment methods, invoice history and cancellation.
  4. For VAT, set up Stripe Tax with your VAT registration, then set `STRIPE_TAX=true`. Prices are shown and charged excluding VAT.

  A customer who chooses a plan during a trial keeps the rest of the trial; the first charge comes when it ends. Changing plan later updates the same subscription with proration. A customer pays the price shown when they subscribe, including a sale price, until they change plan. Webhooks are signature-checked and each event is applied once.
- **Email links.** Forgotten passwords are reset from the sign-in page by a link that works once, for one hour, and signs out every other device; without `SMTP_URL` the page tells people to ask the administrator (`bidfinder reset-password`). In hosted mode new accounts must also confirm their email (a 48-hour link, which can be re-sent from a banner); until someone in an organisation has, it gets no digests or alerts. Self-hosted accounts, and every account that existed before this upgrade, count as confirmed.
- **Abuse limits on the account forms.** Per address: 30 failed sign-ins in 15 minutes (on top of 10 per email and address), 10 sign-up attempts an hour and 5 new accounts a day. Over a limit the page answers 429 with a Retry-After header. Sign-up also has a hidden honeypot field and rejects forms sent less than `SIGNUP_MIN_SECONDS` (3) after they were shown. Blocked attempts are written to the audit log as `signup.limited` and `signup.bot`. The counters live in memory, so a restart clears them. Behind a proxy, set `TRUST_PROXY` correctly or every visitor shares the proxy's address. Behind a Cloudflare Tunnel, also set `CLIENT_IP_HEADER=CF-Connecting-IP` (the Pi installer does); the header is believed only on requests from a trusted proxy. `bidfinder promote` and `bidfinder demote` change who is an administrator; the last one cannot be demoted.
- **Forms** carry anti-forgery tokens, and pages are served with a strict Content-Security-Policy and HSTS.
- **API tokens** are shown once and stored only as a hash. Each is limited to 120 requests a minute and can be revoked on the Account page.
- **Stored secrets** (portal logins, API keys, Slack and webhook addresses) are encrypted with AES-256-GCM.
- **Outbound requests** to sources and webhooks you add are refused if they resolve to a private or local address.
- **Audit trail.** Failed sign-ins, password changes, source and credential changes, saved searches, invites and API tokens are recorded and shown on the Admin page.
- **Container.** Runs as a non-root user with a read-only root filesystem and no privilege escalation.

To rotate `SESSION_SECRET`, change it and restart; everyone is signed out. `BIDFINDER_SECRET_KEY` cannot be rotated in place: after changing it, enter stored credentials and alert webhooks again.

If you are locked out, `bidfinder reset-password you@example.co.uk` prints a new password.

## Launching to strangers

Hosted mode has a public side that needs no account:

- **The finder** on the home page (`/`, or `/try?keywords=...` for a link that opens on a search) scores live public notices against what someone types. It works from a copy held in memory for five minutes. Signing up from it carries the choices over, so the new account opens on a ready feed.
- **The demo account** (`/demo`) is a made-up firm matched against today's real notices. It is made the first time someone opens it, refreshed daily, read-only, belongs to nobody and never sends email. Pages it may show are listed in `src/demo.js` (`DEMO_PAGES`); any other page asks for an account.
- **Feedback** (`/feedback`) appears on the Admin page and is emailed to `SUPPORT_EMAIL`.
- **Where people come from.** Add `?ref=name` to each link you post (`https://your.domain/?ref=reddit`). Admin shows visits, finder searches, demo openings and sign-ups for each. Only daily totals are kept: no cookies and no addresses.

What protects a small machine: 300 pages a minute per address (`REQUESTS_PER_MINUTE`; an IPv6 /64 counts as one address), 60 searches a minute per address, one shared copy of the home page, and a "busy" page for new visitors when the process falls behind, so signed-in customers carry on. `bidfinder_requests_refused_total` in the metrics counts who was turned away and why.

Before you post a link, run `npm run loadtest` on the machine itself. It uses a throwaway copy, not your data. To retake the home page and link-preview pictures with your own live notices: `npm run images -- --url https://your.domain`.

Before launch, check: the wording in Admin → Legal pages is in place (until then the terms and privacy pages say it is still being written), `SMTP_URL` and `SUPPORT_EMAIL` are set, and a real card payment has gone through.

## Acceptance test

`npm run test:e2e` drives a real browser through the whole hosted journey: home page, trial sign-up, email confirmation, the welcome page, a saved-search alert, paying through a stand-in for Stripe Checkout, another customer's isolation, the subscription ending (read-only), export and deleting the organisation, plus a phone-width check of the public pages and a check that no page logs a script error. It needs Playwright's Chromium (`npx playwright install chromium`) and runs in CI on every pull request.

## Troubleshooting

**A source shows an error.** The Admin page shows the message and the last 25 runs. Run it by hand to see more: `LOG_LEVEL=debug bidfinder ingest <key>`.

- `HTTP 429` or `503`: the portal is asking for fewer requests. It is retried automatically; if it persists, lengthen the source's interval.
- `robots.txt at ... disallows ...`: the site does not permit automated reading of that page. Use a feed or API if the portal has one.
- `... points at a private network address`: the address resolves inside your own network, which custom sources may not reach.
- A listing-page source that finds nothing after a site redesign needs its selectors updating; "Test" shows what they match.

**No emails arrive.** Check `SMTP_URL` and `MAIL_FROM`, then the alert history on the saved search, which records each attempt and its error.

**The port changed.** When the requested port is busy, `bidfinder serve` takes the next free one and says so in its first log lines. Use `--strict-port` to make that an error instead.

**Nothing matches.** A new profile has no keywords. Fill in the profile, or lower the minimum score on it; the "All" view shows everything regardless of score.

## Scale

SQLite in WAL mode on one server comfortably handles hundreds of thousands of opportunities and a team of users, which is far more than one firm needs. Run a single app container: the scheduler lives inside it, and two would fetch every source twice.
