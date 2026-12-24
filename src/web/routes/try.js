// What a stranger can do before signing up (hosted mode): use the finder on
// the home page, look round a demo account with today's real notices, and
// send feedback.
import { config } from '../../config.js';
import { getPlan, getSetting, listPlans, pounds } from '../../billing/plans.js';
import { HORIZON_TICKS, MAX_ITEMS, countryLabel, finderQuery, horizonDays, horizonX, isEmptyQuery, phrases, queryString } from '../../match/finder.js';
import { presets } from '../../match/presets.js';
import { demoOrg } from '../../demo.js';
import { refOf } from '../../visits.js';
import { HONEYPOT, tooMany } from '../security.js';
import { ipKey } from '../protect.js';
import { validEmail } from '../context.js';
import { fmt } from '../format.js';
import { log } from '../../log.js';

// What the home page shows before anyone has chosen: one kind of firm, so the page opens on real matches.
const OPENING = { presets: 'mechanical', countries: 'GB' };

// The made-up match shown until the first notices have been fetched.
const EXAMPLE_MATCH = {
  id: 0, title: 'Design and build of a hydraulic test rig for rail bogie components', type: 'tender', funder: 'A national rail infrastructure owner',
  source_key: 'find-a-tender', award_min: 1500000, award_max: 1850000, currency: 'GBP', url: '/register',
  summary: 'Design, manufacture, installation and commissioning of a servo-hydraulic fatigue test rig, including control system, instrumentation and data acquisition.',
  match: { score: 91, reasons: ['Title mentions "test rig", "hydraulic"', 'CPV 71333000 is in your category 7133', 'Value is inside your range', 'East Midlands is one of your regions'] },
};

// Where a visitor came from: the tag on the link we posted, or the site they followed it from.
export function refFrom(req) {
  const tag = req.query?.ref || req.query?.utm_source || req.body?.ref;
  if (tag) return refOf([].concat(tag)[0]);
  try {
    const host = new URL(req.get('referer') || '').hostname;
    return host === new URL(config.baseUrl).hostname || host === req.hostname ? 'direct' : refOf(host);
  } catch { return 'direct'; }
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const kindOf = (o) => (o.phase === 'planned' ? 'planned' : o.type);
const list = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);

// Everything the results area needs, ready to print.
function finderView(finder, input, { opening = false } = {}) {
  const q = finderQuery(input);
  const empty = isEmptyQuery(q);
  const found = empty ? { total: 0, planned: 0, grants: 0, closingSoon: 0, items: [] } : finder.search(q);
  const now = Date.now();
  const items = found.items.map((o) => {
    const days = horizonDays(o, now);
    const kind = kindOf(o);
    const when = kind !== 'planned' ? (o.closes_at ? `Closes ${fmt.date(o.closes_at)}, ${fmt.daysLeft(o.closes_at, now)}` : 'No closing date given')
      : o.expected_at ? `Tender expected ${fmt.month(o.expected_at)}` : 'Tender date not given yet';
    return {
      ...o, kind, when, soon: kind !== 'planned' && Boolean(o.closes_at) && fmt.soon(o.closes_at, now), worth: fmt.value(o),
      url: /^https?:\/\//i.test(o.url) ? o.url : '', x: days == null ? null : +(horizonX(days) * 100).toFixed(2), y: +(((o.match.score - 30) / 70) * 100).toFixed(2),
    };
  });
  const chosen = presets.filter((p) => q.presets.includes(p.id)).map((p) => p.label.toLowerCase());
  return {
    q, empty, opening, items, total: found.total, planned: found.planned, open: found.total - found.planned, closingSoon: found.closingSoon, max: MAX_ITEMS,
    about: list([...phrases(q.keywords).slice(0, 4).map((w) => `“${w}”`), ...chosen]), where: countryLabel(q), query: queryString(q),
    ticks: HORIZON_TICKS.map(([days, label]) => ({ x: +(horizonX(days) * 100).toFixed(2), label })), undated: items.filter((o) => o.x == null).length,
    watching: finder.size(),
  };
}

export function tryRoutes(app, ctx) {
  const { db, finder, visits, limits, flash, audit } = ctx;
  const hostedOnly = (req, res, next) => (config.hosted ? next() : next('route'));
  ctx.finderView = (input) => finderView(finder, input);

  // The public home page, opening on `input` if someone has already chosen.
  ctx.homePage = (req, res, input = {}, done = null) => {
    const own = !isEmptyQuery(finderQuery(input));
    // Only public sources are named: a customer's private portal never is.
    const sources = db.prepare('SELECT name FROM sources WHERE enabled = 1 AND org_id IS NULL ORDER BY rowid').all().map((s) => s.name);
    const trialPlan = getPlan(db, getSetting(db, 'trial_plan', 'team'));
    const data = {
      sources, presets, finder: finderView(finder, own ? input : OPENING, { opening: !own }), canRegister: ctx.registrationOpen(config), plans: listPlans(db, { publicOnly: true }), pounds,
      trialDays: Number(getSetting(db, 'trial_days', '14')), trialPlan: trialPlan?.name || '', example: { ...EXAMPLE_MATCH, closes_at: new Date(Date.now() + 23 * 864e5).toISOString() },
      noindex: own,
    };
    if (!done) return res.render('home', data);
    res.render('home', data, (err, html) => (err ? req.next(err) : done(html)));
  };

  const limited = (req) => {
    const key = ipKey(req.ip);
    const wait = limits.finder.retryAfter(key);
    if (!wait) limits.finder.hit(key);
    return wait;
  };

  // The finder as a page of its own: works without scripts, and its address can be shared.
  app.get('/try', hostedOnly, (req, res) => {
    const wait = limited(req);
    if (wait) return tooMany(res, wait).render('error', { message: 'You have run a lot of searches in the last minute. Wait a moment and try again.' });
    visits.count('try', refFrom(req), req.get('user-agent'));
    ctx.homePage(req, res, req.query);
  });

  // Just the results, fetched as someone types.
  app.get('/try/results', hostedOnly, (req, res) => {
    const wait = limited(req);
    if (wait) return tooMany(res, wait).json({ error: 'You have run a lot of searches in the last minute. Wait a moment and try again.' });
    if (req.query.first) visits.count('try', refFrom(req), req.get('user-agent'));
    res.set('Cache-Control', 'private, max-age=60');
    // Popular choices are drawn once and shared for as long as the answer behind them is remembered.
    const q = finderQuery(req.query);
    const found = isEmptyQuery(q) ? {} : finder.search(q);
    const key = queryString(q);
    if (found.html?.key === key) return res.type('html').send(found.html.text);
    res.render('partials/finder-results', { finder: finderView(finder, req.query), canRegister: ctx.registrationOpen(config) }, (err, text) => {
      if (err) return req.next(err);
      found.html = { key, text };
      res.send(text);
    });
  });

  app.get('/demo', hostedOnly, (req, res) => {
    const to = /^\/(dashboard|feed|coming-up|pipeline)$/.test(req.query.to || '') ? req.query.to : '/dashboard';
    if (!req.user) {
      demoOrg(db);
      req.session.demo = true;
      visits.count('demo', refFrom(req), req.get('user-agent'));
    }
    res.redirect(303, to);
  });

  // --- Feedback --------------------------------------------------------------

  const feedbackPage = (req, res, extra = {}) => res.status(extra.status || 200).render('feedback', { error: null, sent: false, form: { email: req.demo ? '' : req.user?.email || '', page: String(req.query.from || '').slice(0, 200) }, honeypot: HONEYPOT, ...extra });
  app.get('/feedback', hostedOnly, (req, res) => feedbackPage(req, res));

  app.post('/feedback', hostedOnly, (req, res) => {
    const form = { message: String(req.body.message || '').trim().slice(0, 4000), email: String(req.body.email || '').trim().slice(0, 320), page: String(req.body.page || '').slice(0, 200) };
    if (!form.message) return feedbackPage(req, res, { status: 400, error: 'Write a few words first.', form });
    if (form.email && !validEmail(form.email)) return feedbackPage(req, res, { status: 400, error: 'That email address does not look right. Correct it, or leave it empty.', form });
    const wait = limits.feedback.retryAfter(ipKey(req.ip));
    if (wait) return feedbackPage(tooMany(res, wait) && req, res, { status: 429, error: 'You have sent several messages in the last hour. Try again later.', form });
    limits.feedback.hit(ipKey(req.ip));
    if (!String(req.body[HONEYPOT] || '').trim()) {
      db.prepare('INSERT INTO feedback (message, email, page) VALUES (?, ?, ?)').run(form.message, form.email, form.page);
      if (config.supportEmail && ctx.mailReady()) {
        // Not waited for: the message is already saved, and shown on the Admin page.
        Promise.resolve(ctx.mail({ to: [config.supportEmail], subject: 'Bid Finder feedback', html: `<p style="white-space:pre-wrap">${esc(form.message)}</p><p>From: ${esc(form.email || 'no address given')}<br>Page: ${esc(form.page || 'not given')}</p>` }))
          .catch((err) => log.error(`Feedback email failed: ${err.message}`));
      }
    }
    feedbackPage(req, res, { sent: true, form: {} });
  });

  app.post('/admin/feedback/:id/delete', ctx.requireAdmin, (req, res) => {
    db.prepare('DELETE FROM feedback WHERE id = ?').run(Number(req.params.id));
    audit(req, 'feedback.deleted', req.params.id);
    flash(req, 'Message deleted.');
    res.redirect('/admin#feedback');
  });
}
