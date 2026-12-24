// Express application: wiring for security middleware, the JSON API, the
// web pages and the operational endpoints (health, readiness, metrics).
import crypto from 'node:crypto';
import path from 'node:path';
import net from 'node:net';
import express from 'express';
import compression from 'compression';
import session from 'express-session';
import helmet from 'helmet';
import { config } from '../config.js';
import { ensureSources } from '../ingest/run.js';
import { log } from '../log.js';
import { inc, renderMetrics } from '../metrics.js';
import { isPrivateAddress } from '../http/ssrf.js';
import { schedulerHealthy } from '../scheduler.js';
import { SqliteStore, csrf } from './security.js';
import { createContext } from './context.js';
import { assetUrls } from './assets.js';
import { demoPages, loadShedder, pageCache, trafficLimit } from './protect.js';
import { DEMO_USER, demoOrg } from '../demo.js';
import { createFinder } from '../match/finder.js';
import { createVisits } from '../visits.js';
import { refFrom, tryRoutes } from './routes/try.js';
import { banner, entitlement } from '../billing/plans.js';
import { billingRoutes, stripeWebhook } from './routes/billing.js';
import { welcomeRoutes } from './routes/welcome.js';
import { dataRoutes } from './routes/data.js';
import { createStripe } from '../billing/stripe.js';
import { VISIBLE, visibleSources } from '../match/visibility.js';
import { fmt } from './format.js';
import { apiRouter } from './api.js';
import { openapi } from './openapi.js';
import { accountRoutes } from './routes/account.js';
import { emailRoutes } from './routes/email.js';
import { opportunityRoutes } from './routes/opportunities.js';
import { marketRoutes } from './routes/market.js';
import { searchRoutes } from './routes/searches.js';
import { adminRoutes } from './routes/admin.js';

export function createApp(db, { mail, stripe } = {}) {
  ensureSources(db);
  const ctx = createContext(db, { mail });
  ctx.stripe = stripe || createStripe();
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(import.meta.dirname, 'views'));
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');
  app.locals.fmt = fmt;
  app.locals.asset = assetUrls(path.join(import.meta.dirname, 'public'));
  ctx.finder = createFinder(db);
  ctx.visits = createVisits(db);

  // Behind a Cloudflare Tunnel every request arrives from cloudflared on this
  // machine; the visitor's address is in CF-Connecting-IP. Trust that header
  // only from a trusted proxy, so nobody can pick their own address to dodge
  // rate limits.
  const trustedProxy = app.get('trust proxy fn');
  app.use((req, res, next) => {
    const header = config.clientIpHeader && req.get(config.clientIpHeader);
    const ip = header && header.trim();
    if (ip && net.isIP(ip) && trustedProxy(req.socket.remoteAddress, 0)) {
      Object.defineProperty(req, 'ip', { value: ip, configurable: true, enumerable: true });
    }
    next();
  });

  // Request id, access log and request metrics.
  app.use((req, res, next) => {
    // Enough for an error page, whatever goes wrong before the visitor is known.
    Object.assign(res.locals, { user: null, org: null, access: null, promo: null, flash: null, demo: false, path: req.path, sourceNames: {}, version: config.version, hosted: config.hosted, supportEmail: config.supportEmail, canRegister: false, csrfToken: '', shareBase: config.hosted ? config.baseUrl : '', statusCode: () => res.statusCode });
    const started = process.hrtime.bigint();
    req.id = (req.get('x-request-id') || '').replace(/[^\w-]/g, '').slice(0, 64) || crypto.randomUUID();
    res.set('X-Request-Id', req.id);
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      inc('bidfinder_http_requests_total', { status: `${Math.floor(res.statusCode / 100)}xx` });
      inc('bidfinder_http_request_duration_seconds_sum', {}, ms / 1000);
      if (!['/healthz', '/readyz', '/metrics'].includes(req.path) && !req.path.startsWith('/static/')) {
        log.info(`${req.method} ${req.path} ${res.statusCode}`, { id: req.id, ms: Math.round(ms), ip: req.ip });
      }
    });
    next();
  });

  // --- Operational endpoints: no session, no cookies -----------------------

  app.get('/healthz', (req, res) => res.json({ ok: true }));

  app.get('/readyz', (req, res) => {
    try {
      db.prepare('SELECT 1').get();
      if (!schedulerHealthy(db)) return res.status(503).json({ ok: false, reason: 'scheduler stalled' });
      res.json({ ok: true, version: config.version });
    } catch (err) {
      res.status(503).json({ ok: false, reason: 'database unavailable' });
    }
  });

  // Prometheus metrics. With METRICS_TOKEN set, a bearer token is needed;
  // without it, only callers on this machine or a private network get in.
  app.get('/metrics', (req, res) => {
    const allowed = config.metricsToken
      ? req.get('authorization') === `Bearer ${config.metricsToken}`
      : isPrivateAddress(String(req.ip || '').replace(/^::ffff:/, ''));
    if (!allowed) return res.status(404).end();
    res.type('text/plain; version=0.0.4').send(renderMetrics(db));
  });

  app.use(helmet({
    contentSecurityPolicy: { directives: { 'upgrade-insecure-requests': null, 'form-action': ["'self'", ...(config.hosted ? config.stripe.origins : [])] } },
    hsts: config.secureCookies,
    referrerPolicy: { policy: 'same-origin' },
  }));
  // Page and static compression: the upload link of a home server is the narrowest part of the road.
  app.use(compression());
  app.use('/static', express.static(path.join(import.meta.dirname, 'public'), {
    maxAge: '1h',
    // Addresses with a fingerprint change when the file does, so browsers and Cloudflare can keep them.
    setHeaders: (res) => { if (res.req.query.v) res.set('Cache-Control', 'public, max-age=31536000, immutable'); },
  }));
  if (config.hosted) {
    const limit = trafficLimit({ perMinute: config.requestsPerMinute });
    app.use((req, res, next) => (req.path === '/stripe/webhook' ? next() : limit(req, res, next)));
  }
  app.use('/api/v1', apiRouter(ctx));
  if (config.hosted) app.post('/stripe/webhook', express.raw({ type: '*/*', limit: '1mb' }), stripeWebhook(db, ctx.stripe));

  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use(express.json({ limit: '100kb' }));
  app.use(session({
    store: new SqliteStore(db),
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    name: 'bf.sid',
    cookie: { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, maxAge: 30 * 864e5 },
  }));
  if (config.hosted) app.use(loadShedder());
  app.use(csrf);

  // Load the signed-in user and their organisation for every request.
  app.use((req, res, next) => {
    const userId = req.session.userId;
    if (userId) {
      req.user = db.prepare('SELECT id, email, name, is_platform_admin, email_verified_at FROM users WHERE id = ?').get(userId);
      req.org = req.user && db.prepare(`
        SELECT o.*, m.role FROM orgs o JOIN memberships m ON m.org_id = o.id
        WHERE m.user_id = ? ORDER BY m.role = 'owner' DESC, o.id LIMIT 1
      `).get(userId);
      if (!req.user || !req.org || req.org.plan === 'suspended') {
        delete req.session.userId;
        req.user = req.org = undefined;
      }
    }
    if (!req.user && req.session.demo && config.hosted) {
      req.demo = true;
      req.user = DEMO_USER;
      req.org = { ...demoOrg(db), role: 'member', share_token: null };
    }
    // Only the sources this organisation may see, so private portal names never leak.
    const sourceNames = Object.fromEntries(visibleSources(db, req.org?.id).map((s) => [s.key, s.name]));
    req.access = entitlement(db, req.org);
    Object.assign(res.locals, { access: req.access, promo: config.hosted ? banner(db) : null, user: req.user, org: req.org, path: req.path, sourceNames, flash: req.session.flash, version: config.version, hosted: config.hosted, supportEmail: config.supportEmail, demo: Boolean(req.demo), canRegister: (!req.user || Boolean(req.demo)) && ctx.registrationOpen(config) });
    if (req.session.flash) delete req.session.flash;
    next();
  });

  if (config.hosted) app.use(demoPages({ limiter: ctx.limits.finder }));

  // When a hosted trial ends or a subscription is cancelled, the organisation
  // can still sign in and look, but changes are paused until it pays. Paying,
  // the account itself and signing out keep working, and so does the admin
  // area for platform administrators.
  const ALWAYS = /^\/(logout|billing|account|verify|admin)(\/|$)/;
  app.use((req, res, next) => {
    if (!req.access?.readOnly || ['GET', 'HEAD', 'OPTIONS'].includes(req.method) || ALWAYS.test(req.path)) return next();
    if (req.is('json') || req.xhr) return res.status(402).json({ error: 'Your trial has ended. Choose a plan to make changes.' });
    ctx.flash(req, 'Your trial has ended, so changes are paused. Choose a plan to carry on where you left off.');
    res.redirect(303, '/billing');
  });

  const homeCache = pageCache();
  app.get('/', (req, res) => {
    if (req.user && !req.demo) return res.redirect('/dashboard');
    // After deleting, the session is gone, so the confirmation rides on the address.
    if (req.query.deleted === 'org') res.locals.flash = 'Your organisation and its data have been deleted.';
    if (req.query.deleted === 'account') res.locals.flash = 'Your account has been deleted.';
    if (config.hosted) {
      ctx.visits.count('visit', refFrom(req), req.get('user-agent'));
      // The same page for everyone without a session or a message to show, so it is made once a minute.
      if (req.demo || res.locals.flash) return ctx.homePage(req, res);
      return homeCache.send(req, res, (done) => ctx.homePage(req, res, {}, done));
    }
    // Public figures only: private sources are not counted.
    const stats = db.prepare(`SELECT COUNT(*) AS open FROM opportunities o WHERE (o.closes_at IS NULL OR o.closes_at > ?) AND ${VISIBLE}`).get(new Date().toISOString(), -1);
    const sources = db.prepare('SELECT COUNT(*) AS n FROM sources WHERE enabled = 1 AND org_id IS NULL').get().n;
    res.render('landing', { stats, sources, canRegister: ctx.registrationOpen(config) });
  });

  // Search engines: index the public pages of a hosted service, nothing else.
  app.get('/robots.txt', (req, res) => {
    res.type('text/plain').send(config.hosted
      ? `User-agent: *\nAllow: /$\nAllow: /?ref=\nAllow: /static/\nAllow: /try$\nAllow: /pricing\nAllow: /terms\nAllow: /privacy\nDisallow: /\nSitemap: ${config.baseUrl}/sitemap.xml\n`
      : 'User-agent: *\nDisallow: /\n');
  });
  app.get('/sitemap.xml', (req, res) => {
    if (!config.hosted) return res.status(404).end();
    const urls = ['/', '/pricing', '/terms', '/privacy'].map((p) => `<url><loc>${config.baseUrl}${p}</loc></url>`).join('');
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`);
  });

  app.get('/api', ctx.requireUser, (req, res) => res.render('api-docs', { spec: openapi(), baseUrl: config.baseUrl }));

  emailRoutes(app, ctx);
  accountRoutes(app, ctx);
  marketRoutes(app, ctx);
  opportunityRoutes(app, ctx);
  tryRoutes(app, ctx);
  welcomeRoutes(app, ctx);
  dataRoutes(app, ctx);
  searchRoutes(app, ctx);
  adminRoutes(app, ctx);
  billingRoutes(app, ctx);

  app.use((req, res) => res.status(404).render('error', { message: 'There is nothing at this address. It may have moved, or the link may be missing a piece.' }));

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    // A badly formed request is the sender's mistake, not a fault here.
    const status = err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) log.error(`Unhandled error on ${req.method} ${req.path}`, err, { id: req.id });
    const message = err.stale ? 'This page was open for a while and has gone out of date, so nothing was changed. Go back, refresh the page and try again.'
      : status === 413 ? 'That was too much to send in one go.'
      : status < 500 ? 'The address or form could not be read. Check it and try again.'
      : `Something went wrong on our side and it has been logged. If it keeps happening, quote this reference: ${req.id.slice(0, 8)}`;
    res.status(status);
    if (req.path.startsWith('/api/') || req.is('json')) return res.json({ error: message });
    res.render('error', { message });
  });
  return app;
}
