// Runs a command with the settings file loaded the way the services see it:
//   node --env-file=/etc/bidfinder.env deploy/mac/with-env.js bash deploy/pi/backup.sh
// launchd has no EnvironmentFile like systemd, so the nightly backup uses this.
import { spawnSync } from 'node:child_process';

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  console.error('Usage: node --env-file=<file> deploy/mac/with-env.js <command> [args...]');
  process.exit(2);
}
const run = spawnSync(cmd, args, { stdio: 'inherit' });
if (run.error) console.error(run.error.message);
process.exit(run.status ?? 1);
