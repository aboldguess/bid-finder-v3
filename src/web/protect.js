// Keeps a small machine standing when a launch post sends a crowd (or a
// scraper): a per-visitor request limit, turning strangers away before
// signed-in customers when the machine is flat out, and a ready-made copy of
// the home page so most visits cost almost nothing.
import net from 'node:net';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DEMO_PAGES } from '../demo.js';
import { inc } from '../metrics.js';
import { log } from '../log.js';
import { createLimiter } from './security.js';

// One visitor's key for rate limits. An IPv6 customer is given at least a /64
// (billions of addresses), so the whole block counts as one visitor.
export function ipKey(ip) {
  const addr = String(ip || '').replace(/^::ffff:(?=\d+\.)/i, '');
  if (net.isIP(addr) !== 6) return addr;
  const [head, tail] = addr.split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const full = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${full.slice(0, 4).map((h) => parseInt(h || '0', 16).toString(16)).join(':')}::/64`;
}

const page = (title, text) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{font:17px/1.6 system-ui,sans-serif;background:#0f2a43;color:#e8eff7;display:grid;place-items:center;min-height:90vh;margin:0;padding:24px}main{max-width:30rem}h1{line-height:1.2}a{color:#9cc6ff}</style></head>
<body><main><h1>${title}</h1><p>${text}</p><p><a href="">Try again</a></p></main></body></html>`;

function refuse(req, res, status, seconds, title, text) {
  res.set({ 'Retry-After': String(seconds), 'Cache-Control': 'no-store' }).status(status);
  if (req.path.startsWith('/api/') || req.path === '/try/results' || req.is('json')) return res.json({ error: `${title}. ${text}` });
  res.type('html').send(page(title, text));
}

// At most `perMinute` pages a minute from one address. Far more than a person needs, even several sharing an office.
export function trafficLimit({ perMinute }) {
  const limiter = createLimiter({ max: perMinute, windowMs: 60e3 });
  return (req, res, next) => {
    const key = ipKey(req.ip);
    const wait = limiter.retryAfter(key);
    if (wait) {
      inc('bidfinder_requests_refused_total', { reason: 'rate' });
      return refuse(req, res, 429, wait, 'That was a lot of pages', 'Your network has asked for more pages than we allow in a minute. Wait a moment and carry on.');
    }
    limiter.hit(key);
    next();
  };
}

// Watches how far behind the process is running. When it stays badly behind,
// visitors who are not signed in get a short "busy" page; customers carry on.
// Goes after the session middleware: a cookie alone proves nothing, since the
// demo and every form set one. The sign-in page stays open for customers.
export function loadShedder({ maxDelayMs = 400, sampleMs = 1000, readDelay } = {}) {
  let bad = 0;
  if (!readDelay) {
    const lag = monitorEventLoopDelay({ resolution: 20 });
    lag.enable();
    readDelay = () => { const ms = lag.percentile(50) / 1e6; lag.reset(); return ms; };
  }
  const sample = () => {
    const was = bad >= 3;
    bad = readDelay() > maxDelayMs ? Math.min(6, bad + 1) : Math.max(0, bad - 1);
    if (!was && bad >= 3) log.warn('Overloaded: asking new visitors to wait so that customers can carry on.');
  };
  const timer = setInterval(sample, sampleMs);
  timer.unref();
  const middleware = (req, res, next) => {
    if (bad < 3 || req.session?.userId || req.path === '/login') return next();
    inc('bidfinder_requests_refused_total', { reason: 'busy' });
    refuse(req, res, 503, 10, 'Busier than usual', 'A lot of people are looking right now. Give it a few seconds and try again.');
  };
  return Object.assign(middleware, { sample, stop: () => clearInterval(timer) });
}

// Keeps one rendered copy of a page that is the same for every visitor, plain and compressed.
export function pageCache({ ttlMs = 60e3, now = Date.now } = {}) {
  let copy = null;
  return {
    clear: () => { copy = null; },
    send(req, res, render) {
      const reply = () => {
        res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-cache', ETag: copy.etag, Vary: 'Accept-Encoding, Cookie' });
        if (req.fresh) return res.status(304).end();
        if (/\bgzip\b/.test(req.get('accept-encoding') || '')) return res.set('Content-Encoding', 'gzip').send(copy.gzip);
        res.send(copy.html);
      };
      if (copy && now() - copy.at < ttlMs) return reply();
      render((html) => {
        const plain = Buffer.from(html);
        copy = { at: now(), html: plain, gzip: zlib.gzipSync(plain), etag: `W/"${crypto.createHash('sha1').update(plain).digest('base64url')}"` };
        reply();
      });
    },
  };
}

// The demo account's pages are the same for every visitor apart from the form
// token, so each is made once every few minutes and shared. Making one means
// scoring every notice, so visitors asking for many different ones are slowed.
const TOKEN = '@@form-token@@';
export function demoPages({ limiter, ttlMs = 5 * 60e3, max = 200, now = Date.now }) {
  const pages = new Map();
  return (req, res, next) => {
    if (!req.demo || req.method !== 'GET' || res.locals.flash || !DEMO_PAGES.test(req.path) || req.originalUrl.length > 300) return next();
    const token = String(res.locals.csrfToken);
    const reply = (html) => res.type('html').set('Cache-Control', 'private, no-cache').end(html.replaceAll(TOKEN, token));
    const known = pages.get(req.originalUrl);
    if (known && now() - known.at < ttlMs) return reply(known.html);
    const key = `demo|${ipKey(req.ip)}`;
    const wait = limiter.retryAfter(key);
    if (wait) return refuse(req, res, 429, wait, 'That was a lot of pages', 'Wait a moment and carry on looking round.');
    limiter.hit(key);
    res.locals.csrfToken = TOKEN;
    const send = res.send.bind(res);
    res.send = (body) => {
      if (typeof body !== 'string' || !body.includes(TOKEN)) return send(body);
      if (res.statusCode !== 200) return send(body.replaceAll(TOKEN, token));
      if (pages.size >= max) pages.delete(pages.keys().next().value);
      pages.set(req.originalUrl, { at: now(), html: body });
      return reply(body);
    };
    next();
  };
}
