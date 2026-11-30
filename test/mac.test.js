// The Mac mini install files (deploy/mac). The full installer needs macOS and runs
// in CI's macOS job; these checks run everywhere.
import './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PLACEHOLDERS = { USER: 'phil', APP_DIR: '/Users/phil/bid-finder-v3', NODE: '/opt/homebrew/opt/node@22/bin/node', PATH: '/usr/bin:/bin', LOG_DIR: '/usr/local/var/log/bidfinder' };
const plists = fs.readdirSync('deploy/mac').filter((f) => f.endsWith('.plist'));

test('mac: each launchd file fills in completely and is valid', () => {
  assert.deepEqual(plists.sort(), ['com.bidfinder.backup.plist', 'com.bidfinder.web.plist', 'com.bidfinder.worker.plist']);
  const python = spawnSync('python3', ['--version']).status === 0;
  for (const file of plists) {
    const text = fs.readFileSync(path.join('deploy/mac', file), 'utf8').replace(/@([A-Z_]+)@/g, (m, k) => PLACEHOLDERS[k] ?? m);
    assert.doesNotMatch(text, /@[A-Z_]+@/, `${file} has no unknown placeholders`);
    for (const comment of text.match(/<!--[\s\S]*?-->/g) || []) assert.doesNotMatch(comment.slice(4, -3), /--/, `${file}: "--" is not allowed inside an XML comment`);
    assert.match(text, /<string>--env-file=\/etc\/bidfinder\.env<\/string>/, `${file} reads the settings file`);
    if (python) {
      const parsed = spawnSync('python3', ['-c', 'import plistlib,sys,json; d=plistlib.loads(sys.stdin.buffer.read()); print(json.dumps(d))'], { input: text, encoding: 'utf8' });
      assert.equal(parsed.status, 0, `${file}: ${parsed.stderr}`);
      const d = JSON.parse(parsed.stdout);
      assert.equal(d.Label, file.replace(/\.plist$/, ''));
      assert.equal(d.UserName, 'phil', 'runs as the owner, not root');
    }
  }
});

test('mac: with-env.js runs a command with the settings file loaded, as launchd needs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-env-'));
  const env = path.join(dir, 'bidfinder.env');
  fs.writeFileSync(env, 'MAIL_FROM=Bid Finder <alerts@bids.example.co.uk>\nBACKUPS_TO_KEEP=14\n');
  const ok = spawnSync(process.execPath, [`--env-file=${env}`, 'deploy/mac/with-env.js', 'bash', '-c', 'echo "$MAIL_FROM|$BACKUPS_TO_KEEP"'], { encoding: 'utf8' });
  assert.equal(ok.stdout.trim(), 'Bid Finder <alerts@bids.example.co.uk>|14');
  const failing = spawnSync(process.execPath, ['deploy/mac/with-env.js', 'bash', '-c', 'exit 3']);
  assert.equal(failing.status, 3, 'the exit code is passed on, so a failed backup shows as failed');
});

test('mac and pi installers: same options for port and who can reach it', () => {
  for (const file of ['deploy/mac/install.sh', 'deploy/pi/install.sh']) {
    const text = fs.readFileSync(file, 'utf8');
    for (const opt of ['--port', '--public', '--lan', '--localhost', '--admin-email', '--no-tunnel']) assert.ok(text.includes(opt), `${file} takes ${opt}`);
    assert.match(text, /while port_busy "\$PORT"; do PORT=\$\(\(PORT \+ 1\)\); done/, `${file} moves to the next free port`);
    assert.match(text, /deploy\/cloudflare\/tunnel\.js/, `${file} sets up the tunnel`);
    assert.equal(spawnSync('bash', ['-n', file]).status, 0, `${file} parses`);
  }
});
