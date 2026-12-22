// Gives each file in public/ an address that changes when its contents do
// ("/static/style.css?v=1a2b3c4d"), so browsers can keep it for good and
// still pick up a new version the moment the app is updated.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function assetUrls(dir) {
  const known = new Map();
  return (file) => {
    if (!known.has(file)) {
      let v = '';
      try { v = `?v=${crypto.createHash('sha1').update(fs.readFileSync(path.join(dir, file))).digest('hex').slice(0, 8)}`; } catch { /* a missing file is a 404 either way */ }
      known.set(file, `/static/${file}${v}`);
    }
    return known.get(file);
  };
}
