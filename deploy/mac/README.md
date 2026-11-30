# Running hosted Bid Finder on a Mac mini

This puts the paid, hosted Bid Finder on a Mac mini at home, at your own web address, with HTTPS and without opening any ports on your router. Any Apple Silicon Mac mini (M1 or later) on macOS 13 or newer works, and Intel ones do too. It takes about 30 minutes, most of it waiting for installs.

You end up with the same setup as [the Raspberry Pi guide](../pi/README.md):

- **Three services** that start when the Mac switches on, before anyone signs in, and restart if they stop:
  - the website;
  - the worker, which fetches the portals and sends alerts;
  - the nightly backup.
- **Your address** reaches the Mac through a **Cloudflare Tunnel**. The installer creates the tunnel and its DNS record for you.
- **`/admin` behind Cloudflare Access**, so only your email address can open it. The installer sets this up too.
- **Email that reaches inboxes**, through Resend.
- **Power settings for a server:** the Mac never sleeps, and starts up again on its own after a power cut.

You need a Cloudflare account (free), a domain (about £10 a year) and a free Resend account. UptimeRobot, Healthchecks.io and Google Drive are optional, as on the Pi.

Type the commands below into **Terminal** on the Mac mini, or over SSH (**System Settings → General → Sharing → Remote Login**).

## 1. Prepare the Mac (5 min)

1. Sign in with the account Bid Finder will run as, and install updates (**System Settings → General → Software Update**).
2. Install Apple's command line tools, which include `git`:

   ```bash
   xcode-select --install
   ```

3. Decide on **FileVault** (disk encryption, **System Settings → Privacy & Security**). With it on, after a power cut the Mac stops at the unlock screen until someone types the password, so Bid Finder stays down until then. With it off, the Mac comes back by itself. If the Mac is somewhere safe and the site matters more, turn it off. The installer reminds you if it's on.

## 2. Buy a domain and add it to Cloudflare (10 min)

Same as [step 2 for the Pi](../pi/README.md#2-buy-a-domain-and-add-it-to-cloudflare-10-min).

## 3. Get two keys (5 min)

Same as [step 3 for the Pi](../pi/README.md#3-get-two-keys-5-min): a Resend API key, and one Cloudflare API token. Remember to switch on Zero Trust (team name and Free plan) first, and to add **Account → Cloudflare Tunnel → Edit** to the token.

## 4. Install Bid Finder (15 min)

```bash
cd ~
git clone https://github.com/aboldguess/bid-finder-v3.git
cd bid-finder-v3
./deploy/mac/install.sh --domain bids.example.co.uk --admin-email you@example.co.uk
```

Run it **without** `sudo`. It asks for your Mac password when it needs it, and Homebrew refuses to run as root.

The installer:

- installs [Homebrew](https://brew.sh) if it isn't there, then Node.js 22 and `cloudflared`;
- creates `/etc/bidfinder.env` with your domain, hosted mode switched on, and new random secrets. **Keep a copy of this file in your password manager**, separate from the backups. View it with `sudo cat /etc/bidfinder.env`;
- picks the port: 3000, or the next free one if something else already uses 3000. To choose it yourself, add `--port 3005`;
- asks for the two keys (typing doesn't show), then sets up email as on the Pi;
- installs the web app, worker and backup as launchd services in `/Library/LaunchDaemons`, then checks that Bid Finder answers;
- sets the Mac to never sleep and to start again after a power cut (leave this out with `--no-power`);
- creates the Cloudflare Tunnel, points your address at it, locks `/admin` to the `--admin-email` addresses, and installs `cloudflared` as a service that starts at boot.

### Who can reach it

| Option | Who can open Bid Finder |
| --- | --- |
| `--public` (the default) | Anyone on the internet, through the Cloudflare Tunnel. Bid Finder itself only listens on the Mac (`HOST=127.0.0.1`). Without a Cloudflare token, it listens on every network interface instead, so you can forward the port on your router yourself. |
| `--lan` | Only devices on your home network, at `http://<the Mac's address>:3000`. No tunnel. |
| `--localhost` | Only the Mac itself. No tunnel. |

With `--lan` or a public install without the tunnel, macOS may ask once whether `node` may accept incoming connections. Click **Allow**.

## 5. Check it from outside (2 min)

Open `https://bids.example.co.uk` on your phone, off Wi-Fi. It can take a minute to answer the first time. Then check that `https://bids.example.co.uk/admin` asks for a code in a private window, and that the home page doesn't.

To run the Cloudflare step again, for example after changing the port or adding an admin:

```bash
cd ~/bid-finder-v3
CLOUDFLARE_API_TOKEN=... "$(brew --prefix node@22)/bin/node" deploy/cloudflare/tunnel.js \
  --domain bids.example.co.uk --admin-email you@example.co.uk --install-service
```

## 6. Create your administrator account, payments, uptime alert

These are the same as on the Pi, using the same `bidfinder` command:

```bash
~/bid-finder-v3/deploy/pi/bidfinder create-user you@example.co.uk --org "Your Company" --admin
```

- Card payments: [step 8 for the Pi](../pi/README.md#8-card-payments-10-min). Restart afterwards with the command in the table below.
- Uptime alert: [step 9 for the Pi](../pi/README.md#9-uptime-alert-5-min).

## 7. Backups

The backup runs every night at 04:15, or when the Mac next wakes if it was asleep then. It is the same script as on the Pi: a consistent snapshot, checked for damage, with 14 days kept in `/usr/local/var/bidfinder/backups`, and optionally a copy in Google Drive and a missed-backup alert.

```bash
sudo launchctl kickstart system/com.bidfinder.backup   # run one now
tail -n 20 /usr/local/var/log/bidfinder/backup.log     # what happened
```

For the offsite copy, run `brew install rclone`, then follow the [Pi's offsite steps](../pi/README.md#10-backups) from `rclone config` on.

**Restoring:**

```bash
sudo launchctl bootout system/com.bidfinder.web; sudo launchctl bootout system/com.bidfinder.worker
cd /usr/local/var/bidfinder
mv bidfinder.db bidfinder.db.broken && rm -f bidfinder.db-wal bidfinder.db-shm
cp backups/bidfinder-2026-11-25.db bidfinder.db
sudo launchctl bootstrap system /Library/LaunchDaemons/com.bidfinder.worker.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/com.bidfinder.web.plist
```

---

## Day to day

| What | Command |
| --- | --- |
| Is it running? | `sudo launchctl print system/com.bidfinder.web \| grep state` (and `.worker`) |
| Live logs | `tail -f /usr/local/var/log/bidfinder/web.log /usr/local/var/log/bidfinder/worker.log` |
| Restart | `sudo launchctl kickstart -k system/com.bidfinder.web; sudo launchctl kickstart -k system/com.bidfinder.worker` |
| Change settings | `sudo nano /etc/bidfinder.env`, then restart |
| Update to the latest code | `cd ~/bid-finder-v3 && ./deploy/mac/update.sh` (backs up first) |
| Any `bidfinder` command | `~/bid-finder-v3/deploy/pi/bidfinder users --orgs` |
| Set up email later or again | `sudo RESEND_API_KEY=re_... CLOUDFLARE_API_TOKEN=... "$(brew --prefix node@22)/bin/node" deploy/pi/setup-mail.js --domain bids.example.co.uk` |
| Is the tunnel connected? | `sudo launchctl print system/com.cloudflare.cloudflared \| grep state` |

## Things worth knowing

- **Power cuts.** With FileVault off, the Mac starts by itself, then the services and the tunnel. At most the last few seconds of writes are lost.
- **macOS updates** can restart the Mac overnight. Everything comes back by itself, as after a power cut.
- **Capacity.** A Mac mini comfortably serves several hundred customers, more than a Pi 5.
- **Files this sets up:**
  - `/etc/bidfinder.env` holds the settings and secrets, and is not in git;
  - `/Library/LaunchDaemons/com.bidfinder.*.plist` are the services;
  - `/usr/local/var/bidfinder/` holds the database and backups;
  - `/usr/local/var/log/bidfinder/` holds the logs.
- **Removing it:** run `sudo launchctl bootout system/com.bidfinder.web` (and `.worker`, `.backup`), delete those files, and run `sudo cloudflared service uninstall`.
