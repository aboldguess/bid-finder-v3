# Bid Finder

Finds tenders and grants that fit your firm, so you stop trawling portals.

Bid Finder watches public procurement portals and your private supplier portals, folds copies of the same notice together, scores every opportunity against your firm's profile, explains the score, and tells you by email, Slack or webhook when something worth bidding for appears. It is self-hosted: one small container and a SQLite file, with no external services.

It was built for a small engineering company, and the defaults reflect that: profile presets for engineering disciplines, CPV code matching and UK sources switched on from the start.

## What you get

- **Sources.** 26 built in. UK: Find a Tender, Contracts Finder, Public Contracts Scotland, Find a Grant, UKRI and Innovate UK (Sell2Wales ready for when its API recovers). EU: TED, the EU Funding & Tenders portal (grants and tenders), France, Germany, the Netherlands and Spain. North America: SAM.gov (no key needed), Grants.gov and CanadaBuys. Asia-Pacific and beyond: Japan (JETRO), New Zealand, Singapore, South Africa, ESA and the World Bank. Plus watches that follow Network Rail, NASA and the US Department of Transportation across the portals they publish on. Official APIs are used wherever one exists, and every source is checked against the live service weekly. See [docs/CONNECTORS.md](docs/CONNECTORS.md).
- **Your own portals.** Add any RSS or Atom feed, or any listing page, from the Admin screen with no code. Portals behind a login work too; their passwords and API keys are encrypted at rest.
- **One notice, shown once.** The same tender on three portals appears as one entry that links to the others.
- **Renewals.** Contracts other firms hold today that end in the next two years, scored against your profile, with the holder, price and number of bids last time. Download as CSV. Follow one and your team is emailed 12, 6 and 3 months before it ends, and when it comes back as a tender.
- **Who wins.** Your competitors and customers ranked by value, and a page for every buyer and supplier: contracts running now on a timeline, who they work with, yearly totals. Live tenders show who probably holds the contract today. Built from three years of UK award notices.
- **Early warnings.** See tenders before they open. Pipeline, market engagement and planned procurement notices from Find a Tender and Contracts Finder, US presolicitations, sources sought and grant forecasts, and EU prior information notices are shown as "Coming up", with the month the tender is expected and any reply-by date. The Coming up page lays out the next twelve months. Shortlist one and your team is emailed the day its tender is published; saved searches send "now open" alerts too. Every tender that was announced early shows how many days' warning you had.
- **Fit scoring.** Keywords, CPV codes, countries, regions, contract value and deadline. Every score lists its reasons.
- **Saved searches and alerts.** Instant, daily or weekly, to email, Slack or any webhook.
- **Pipeline.** Shortlist, hide, add notes and move bids through qualifying, bidding, submitted, won, lost and no bid.
- **Team.** Invite colleagues by link. Sign-up is closed after the first account unless you open it.
- **API.** A read and triage API with bearer tokens, described at `/api/docs`.
- **Operations.** Health and readiness checks, Prometheus metrics, structured logs, an audit trail, nightly backups.

## Try it in two minutes

Needs Node.js 22 or later.

```bash
git clone https://github.com/aboldguess/bid-finder-v3.git
cd bid-finder-v3
npm install
npm run demo
```

The demo loads sample tenders into a separate `data-demo` folder and prints the address and a sign-in. It fetches nothing from the internet.

## Run it for real

```bash
npm install
npm link            # optional: makes the `bidfinder` command available everywhere
bidfinder serve     # or: npm start
```

Open the address it prints and choose **Set up this server** (or **Create account** at the top right). That first account is the administrator, and the first fetch from every enabled source starts within a minute. Then fill in your profile, which is what the scoring works from.

Sign-up closes once an account exists, so if you only see **Sign in**, an account has already been made in this data folder. Create one from the command line instead:

```bash
bidfinder create-user you@example.co.uk --name "Sam Jones" --org "Acme Ltd"
```

It prints a password to sign in with. The demo keeps its own `data-demo` folder, so running it never closes sign-up on your real server.

### Accounts and administrators

Colleagues normally join through invite links from the Team page. Whoever runs the server can also manage accounts directly:

```bash
bidfinder users                                   # every account, its organisations, and who is an admin
bidfinder users --orgs                            # organisations and their ids
bidfinder create-user sam@example.co.uk           # join the only organisation as a member
bidfinder create-user sam@example.co.uk --org-id 2 --owner   # join organisation 2 as an owner
bidfinder create-user sam@example.co.uk --org "Other Ltd"    # start a new organisation
bidfinder create-user sam@example.co.uk --admin   # also make them a platform administrator
bidfinder promote sam@example.co.uk               # make an existing account an administrator
bidfinder demote sam@example.co.uk                # take that away again
```

`create-user` generates a password and prints it; pipe one in with `--password-stdin` to choose it yourself. The last administrator cannot be demoted, so the Admin page always has someone who can reach it. In Docker, put `docker compose exec app` in front of each command.

### Choosing the port and who can connect

```bash
bidfinder serve --port 8080     # listen on port 8080 (default 3000, or PORT in .env)
bidfinder serve --lan           # reachable from other devices on your network (the default)
bidfinder serve --local         # this machine only
bidfinder serve --host 192.168.1.20   # one specific network address
bidfinder serve --strict-port   # fail if the port is busy
```

If the port is already in use, Bid Finder moves to the next free one (3000, then 3001, and so on, up to 20 tries) and prints the address it ended up on. Pass `--strict-port` if you would rather it stopped with an error, which is what you want behind a reverse proxy.

On start it prints every address you can use:

```
Bid Finder 4.0.0 is running at http://localhost:3000
On your network: http://192.168.1.20:3000
```

Other devices on your network use the second address. If they cannot connect, allow the port through the machine's firewall. Without `npm link`, use `npm start -- --port 8080 --local`, or `node src/cli.js serve --port 8080`.

### The command line

| Command | What it does |
| --- | --- |
| `bidfinder serve` | Start the web app and the background scheduler |
| `bidfinder ingest [source]` | Fetch every enabled source now, or just one, for example `bidfinder ingest find-a-tender` |
| `bidfinder alerts` | Send saved-search alerts that are due |
| `bidfinder digest` | Build and send the digests that are due |
| `bidfinder sources` | List sources with the result of their last run |
| `bidfinder backup` | Back up the database into the data folder |
| `bidfinder users [--orgs]` | List accounts, their organisations and who is an administrator, or list organisations |
| `bidfinder create-user <email>` | Create an account and print its password. Options: `--name`, `--org <new name>` or `--org-id <id>`, `--owner`, `--admin`, `--password-stdin` |
| `bidfinder promote <email>` | Make an account a platform administrator |
| `bidfinder demote <email>` | Stop an account being a platform administrator (never the last one) |
| `bidfinder reset-password <email>` | Set a new random password for a user and print it |
| `bidfinder version` | Print the version |
| `bidfinder help` | Show all commands and options |

Settings are read from the environment or a `.env` file in the current folder. Every one is optional; [.env.example](.env.example) lists them. The ones you are most likely to want are `SMTP_URL` and `MAIL_FROM` for email, and `BASE_URL` for the links in emails.

## Put it on your own domain

On any server with Docker:

```bash
git clone https://github.com/aboldguess/bid-finder-v3.git
cd bid-finder-v3
./scripts/setup.sh --domain bids.example.co.uk
```

That generates the secrets, builds the image and starts Bid Finder behind Caddy, which obtains and renews the HTTPS certificate by itself. [docs/DEPLOY.md](docs/DEPLOY.md) walks through it from buying the domain onwards.

For a Raspberry Pi or other small Linux box without Docker, `./scripts/install-pi.sh [--port 3001]` installs Node.js and runs Bid Finder as a systemd service on your network.

To run the hosted, paid service from a Pi at home behind a Cloudflare Tunnel (sign-up, billing, email through Resend, nightly offsite backups), use `sudo ./deploy/pi/install.sh --domain bids.example.co.uk` and follow [deploy/pi/README.md](deploy/pi/README.md). On a Mac mini, use `./deploy/mac/install.sh --domain bids.example.co.uk` and follow [deploy/mac/README.md](deploy/mac/README.md). Either installer creates the Cloudflare Tunnel, its DNS record and a Cloudflare Access lock on `/admin` from one API token ([deploy/cloudflare/tunnel.js](deploy/cloudflare/tunnel.js), which also works on its own, on Windows too).

## Documentation

- [docs/DEPLOY.md](docs/DEPLOY.md): domain, DNS, HTTPS, email, updating.
- [docs/CONNECTORS.md](docs/CONNECTORS.md): every source, how politely each is fetched, private portals, writing a connector.
- [docs/OPERATIONS.md](docs/OPERATIONS.md): backups and restore, monitoring, security, troubleshooting.
- `/api/docs` in the running app: the API.

## How it fits together

```
src/
  cli.js        the bidfinder command
  server.js     starts the web app and scheduler; listen.js picks the port
  connectors/   one file per source, plus the generic feed and portal connectors
  http/         the one outbound HTTP client: throttling, retries, robots.txt, private-network guard
  ingest/       runs connectors, normalises, de-duplicates across sources
  match/        fit scoring, engineering presets, the ranked feed
  notify/       alerts, digests, email, Slack and webhook channels
  secrets/      the encrypted credential vault
  web/          Express app, EJS views, API
  db/           SQLite schema and migrations
```

## Development

```bash
npm test        # node:test; connectors are tested against recorded fixtures
npm run lint
```

CI runs the linter, the tests, a dependency audit and a Docker build on every pull request. A separate workflow checks every source against the live portals each week (`npm run check:sources` runs it locally).
