// Award data pages: contracts up for renewal, who wins in a firm's field,
// each buyer's and supplier's record, and following them.
import { backfillStatus } from '../../awards/backfill.js';
import { awardFit, buyerLive, fieldOverview, following, isFollowing, loadAward, loadParty, partyAwards, partyOverview, renewals, returning, searchMarket, setFollow, totals, withDetails } from '../../awards/market.js';
import { getProfile } from '../../match/feed.js';
import { localPath } from '../context.js';

const PAGE = 40;
const SIZE = 25;
const pageOf = (req) => Math.min(5000, Math.max(1, Math.floor(Number(req.query.page)) || 1));

export function renewalFilters(query) {
  const min = Number(query.min_value);
  return {
    view: ['all', 'following'].includes(query.view) ? query.view : 'matches',
    q: String(query.q || '').slice(0, 200).trim(),
    min_value: query.min_value && Number.isFinite(min) && min > 0 ? min : null,
    oneoff: query.oneoff === '1',
    sort: query.sort === 'soonest' ? 'soonest' : 'fit',
  };
}

// A cell starting with = + - or @ would run as a formula in a spreadsheet.
const csvCell = (v) => {
  const s = String(v ?? '');
  const safe = /^[=+\-@\t\r]/.test(s) && typeof v !== 'number' ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function marketRoutes(app, ctx) {
  const { db, flash, requireUser } = ctx;
  // Sources still reading history, for the "figures grow" notice.
  const filling = () => { const b = backfillStatus(db).filter((x) => x.enabled && !x.finished_at); return b.length ? b : null; };
  const missing = (res, what) => res.status(404).render('error', { message: `${what} not found.` });

  app.get('/renewals', requireUser, (req, res) => {
    const filters = renewalFilters(req.query);
    const look = renewals(db, req.org.id, filters);
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') && look.months.some((m) => m.key === req.query.month) ? req.query.month : '';
    const list = month ? look.items.filter((a) => a.ends_at.startsWith(month)) : look.items.filter((a) => Date.parse(a.ends_at) > Date.now() + (filters.sort === 'fit' ? 60 * 864e5 : 0));
    // Best fit first leaves out contracts about to end: their replacements are already being bought.
    if (filters.sort === 'fit') list.sort((a, b) => b.match.score - a.match.score || a.ends_at.localeCompare(b.ends_at));
    const pages = Math.max(1, Math.ceil(list.length / PAGE));
    const page = Math.min(pages, pageOf(req));
    const items = withDetails(db, list.slice((page - 1) * PAGE, page * PAGE));
    const query = new URLSearchParams(Object.entries({ ...filters, oneoff: filters.oneoff ? '1' : '', sort: filters.sort === 'fit' ? '' : filters.sort }).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)])).toString();
    res.render('renewals', { look, ...filters, month, page, shown: { items, total: list.length, pages }, query, filling: filling() });
  });

  app.get('/renewals.csv', requireUser, (req, res) => {
    const look = renewals(db, req.org.id, renewalFilters(req.query));
    const rows = withDetails(db, look.items.slice(0, 5000));
    const head = ['Contract', 'Buyer', 'Held by', 'Value', 'Currency', 'Framework ceiling', 'Awarded', 'Ends', 'End estimated', 'Could extend to', 'Bids last time', 'Fit score', 'Notice'];
    const day = (d) => (d ? d.slice(0, 10) : '');
    const body = rows.map((a) => [a.title, a.buyer, a.holders.map((s) => s.name).join('; '), a.value ?? '', a.currency, a.framework ? 'yes' : '', day(a.awarded_at), day(a.ends_at), a.ends_estimated ? 'yes' : '', day(a.max_ends_at), a.bids ?? '', a.match.score, a.url]);
    // The byte-order mark makes Excel read the file as UTF-8.
    res.attachment(`renewals-${new Date().toISOString().slice(0, 10)}.csv`).type('text/csv').send(`\uFEFF${[head, ...body].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`);
  });

  app.get('/market', requireUser, (req, res) => {
    const view = req.query.view === 'all' ? 'all' : 'matches';
    res.render('market', { f: fieldOverview(db, req.org.id, { view }), view, since: totals(db).since, filling: filling() });
  });

  app.get('/market/search', requireUser, (req, res) => {
    const q = String(req.query.q || '').slice(0, 200).trim();
    res.render('market-search', { q, r: searchMarket(db, q), filling: null });
  });

  app.get('/market/following', requireUser, (req, res) => res.render('following', { f: following(db, req.org.id), filling: null }));

  const partyPage = (kind, what) => (req, res) => {
    const party = loadParty(db, kind, req.params.id);
    if (!party) return missing(res, what);
    const o = partyOverview(db, party);
    const year = Date.now() + 365 * 864e5;
    const page = pageOf(req);
    res.render('party', {
      party, o, page, size: SIZE, rows: partyAwards(db, party, { page, size: SIZE }), since: totals(db).since,
      ending: o.running.filter((a) => a.recurring && Date.parse(a.ends_at) < year).length,
      live: kind === 'buyer' ? buyerLive(db, party, req.org.id) : [],
      following: isFollowing(db, req.org.id, kind, party.id), filling: filling(),
    });
  };
  app.get('/market/suppliers/:id', requireUser, partyPage('supplier', 'Company'));
  app.get('/market/buyers/:id', requireUser, partyPage('buyer', 'Buyer'));

  app.get('/market/contracts/:id', requireUser, (req, res) => {
    const a = loadAward(db, req.params.id);
    if (!a) return missing(res, 'Contract');
    res.render('contract', {
      a, match: awardFit(a, getProfile(db, req.org.id)), back: returning(db, a, req.org.id), following: isFollowing(db, req.org.id, 'award', a.id),
      approach: a.ends_at ? new Date(Date.parse(a.ends_at) - 365 * 864e5).toISOString() : null,
    });
  });

  app.post('/market/follow', requireUser, (req, res) => {
    const { kind, id, on } = req.body;
    const found = kind === 'award' ? loadAward(db, id) : ['buyer', 'supplier'].includes(kind) ? loadParty(db, kind, id) : null;
    if (!found) return missing(res, 'What you tried to follow was');
    setFollow(db, req.org.id, kind, found.id, on === '1');
    flash(req, on === '1' ? 'Following. We will email your team when there is news.' : 'No longer following.');
    res.redirect(localPath(req.body.back, '/market/following'));
  });
}
