// Which launch post is working: counts of visits, finder searches, demo
// look-rounds and sign-ups by where people came from. Only daily totals are
// kept. No cookies, addresses or anything else about a person.
const STEPS = ['visit', 'try', 'demo', 'signup'];
const MAX_REFS_PER_DAY = 200;
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|embed|monitor|curl|wget|python|headless|scan/i;

// "?ref=reddit", or the site a link was followed from: "www.reddit.com" becomes "reddit.com".
export function refOf(value) {
  const ref = String(value || '').toLowerCase().replace(/^www\./, '').replace(/[^a-z0-9.-]/g, '').slice(0, 40);
  return ref || 'direct';
}

export function createVisits(db, { flushMs = 5000 } = {}) {
  const pending = new Map();
  const known = new Set(); // "day ref" already counted, so junk refs cannot fill the table
  const flush = () => {
    if (!pending.size) return;
    const add = db.prepare('INSERT INTO visit_counts (day, ref, step, n) VALUES (?, ?, ?, ?) ON CONFLICT(day, ref, step) DO UPDATE SET n = n + excluded.n');
    db.transaction(() => { for (const [key, n] of pending) add.run(...key.split(' '), n); })();
    pending.clear();
  };
  const timer = setInterval(() => { try { flush(); } catch { /* the database is closing or busy: try again next time */ } }, flushMs);
  timer.unref();
  return {
    flush,
    count(step, ref, userAgent = '') {
      if (!STEPS.includes(step) || BOT.test(userAgent)) return;
      const day = new Date().toISOString().slice(0, 10);
      let name = refOf(ref);
      if (!known.has(`${day} ${name}`)) {
        for (const k of known) if (!k.startsWith(day)) known.delete(k);
        if (known.size >= MAX_REFS_PER_DAY) name = 'other';
        else known.add(`${day} ${name}`);
      }
      const key = `${day} ${name} ${step}`;
      pending.set(key, (pending.get(key) || 0) + 1);
    },
    // The last `days` days by source, busiest first.
    report(days = 30) {
      flush();
      const rows = db.prepare('SELECT ref, step, SUM(n) AS n FROM visit_counts WHERE day > ? GROUP BY ref, step').all(new Date(Date.now() - days * 864e5).toISOString().slice(0, 10));
      const byRef = new Map();
      for (const r of rows) {
        if (!byRef.has(r.ref)) byRef.set(r.ref, { ref: r.ref, visit: 0, try: 0, demo: 0, signup: 0 });
        byRef.get(r.ref)[r.step] = r.n;
      }
      return [...byRef.values()].sort((a, b) => b.signup - a.signup || b.visit - a.visit).slice(0, 25);
    },
  };
}
