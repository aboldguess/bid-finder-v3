#!/usr/bin/env node
/* global document */
// Makes the pictures the public site uses: the demo account on the home page
// (demo.jpg), the card shown when a link is shared (share.png) and the phone
// home-screen icon (touch-icon.png). Run it again after changing the design.
//
//   npm run images                               made-up notices, made-up buyers
//   npm run images -- --url https://your.domain  today's real notices
//   npm run images -- --out some/folder --all    also every public page, light, dark and phone
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const { values } = parseArgs({ options: { url: { type: 'string' }, out: { type: 'string' }, all: { type: 'boolean', default: false } } });
const publicDir = path.resolve(import.meta.dirname, '..', 'src/web/public');
const out = path.resolve(values.out || publicDir);
fs.mkdirSync(out, { recursive: true });

let base = values.url?.replace(/\/$/, '');
let close = () => {};
if (!base) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bidfinder-images-'));
  Object.assign(process.env, { DATA_DIR: dir, HOSTED: 'true', NODE_ENV: 'production', LOG_LEVEL: 'error', BASE_URL: 'http://localhost', SIGNUP_MIN_SECONDS: '0' });
  const { getDb } = await import('../src/db/index.js');
  const { ensureSources, saveOpportunities } = await import('../src/ingest/run.js');
  const { serve } = await import('../src/server.js');
  const db = getDb();
  ensureSources(db);
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString();
  const jobs = [
    ['Hydraulic test rig for rail bogie components', '71333000 42000000', 1850000], ['Mechanical and electrical engineering design framework', '71334000 71321000', 4200000],
    ['Pumping station control system and PLC upgrade', '71700000 31000000', 640000], ['Precision machining of remote handling tooling', '42000000', 2300000],
    ['Structural inspection of forty highway bridges', '71312000 71631000', 475000], ['Calibration and repair of laboratory test equipment', '50530000 71632000', 85000],
    ['Welding and fabrication of flood gates', '42000000 45350000', 720000], ['Prototype battery cooling system: design and test', '73100000 71333000', 240000],
    ['Robotic welding cell with safety systems', '42000000', 350000], ['Condition monitoring sensors for swing bridges', '38500000 71630000', 190000],
    ['Hospital air handling plant replacement', '42500000 45331000', 960000], ['Non-destructive testing of pressure vessels', '71632000', 130000],
    ['Switchgear replacement at three substations', '31200000 45315000', 1400000], ['Mechanical maintenance of leisure centre plant', '50530000', 210000],
    ['Tooling and manufacturing engineering support', '42600000', 310000], ['Environmental test chamber supply and installation', '38500000 42000000', 520000],
    ['Refurbishment of a hydraulic lift bridge', '45350000 45221000', 3100000], ['School boiler plant renewal programme', '45331000', 880000],
    ['Instrumentation for a wind tunnel', '38500000 71333000', 405000], ['Fabrication of accessible play equipment', '37535200', 95000],
    ['Catering equipment and kitchen fit-out', '39310000 45000000', 150000], ['Software development for a parking service', '72000000', 260000],
    ['Community learning and skills programme', '80000000', 330000], ['Office cleaning for council buildings', '90910000', 540000],
  ];
  const buyers = ['A county council', 'A regional water company', 'A rail operator', 'An NHS trust', 'A university', 'A city council', 'A port authority', 'A national laboratory'];
  const places = ['East Midlands', 'North West', 'Yorkshire', 'Scotland', 'Wales', 'South East'];
  const towns = ['Leeds', 'Hull', 'Derby', 'Swansea', 'Preston', 'Dundee', 'Exeter', 'Lincoln', 'Crewe', 'Barrow', 'Luton'];
  const make = (i, extra) => { const [title, cpv, value] = jobs[i % jobs.length]; return { external_id: `s${i}`, title: `${title}${i >= jobs.length ? `, ${towns[(i * 7) % towns.length]}` : ''}`, cpv_codes: cpv, award_max: Math.round(value * (1 + ((i * 7) % 5) / 10)), currency: 'GBP', country: 'GB', funder: buyers[(i * 5) % buyers.length], location: places[(i * 3) % places.length], url: 'https://example.com/notice',
    summary: `Design, supply, testing and support. ${i % 3 ? 'Includes installation, commissioning and training.' : 'Prototype and manufacturing experience is essential.'}`, closes_at: day(3 + ((i * 13) % 75)), published_at: day(-3), ...extra }; };
  saveOpportunities(db, { key: 'find-a-tender', type: 'tender' }, Array.from({ length: 58 }, (_, i) => make(i)));
  saveOpportunities(db, { key: 'contracts-finder', type: 'tender' }, Array.from({ length: 16 }, (_, i) => make(i + 72, { title: jobs[(i * 5) % 20][0].replace(/^./, (c) => `Planned: ${c.toLowerCase()}`), cpv_codes: jobs[(i * 5) % 20][1], phase: 'planned', notice_type: 'planning', closes_at: null, expected_at: day(20 + i * 21) })));
  saveOpportunities(db, { key: 'innovate-uk', type: 'grant' }, ['Net zero manufacturing: collaborative research', 'Smart machining and tooling: feasibility studies', 'Prototype funding for mechanical engineering firms', 'Fabrication and welding innovation vouchers'].map((title, i) => ({ external_id: `g${i}`, title, summary: 'UK registered businesses can apply for a share of the fund. Prototype, manufacturing and precision engineering projects welcome.', funder: 'A national innovation agency', award_max: 100000 * (i + 1), currency: 'GBP', country: 'GB', url: 'https://example.com/grant', closes_at: day(12 + i * 17) })));
  db.prepare(`UPDATE sources SET last_status = 'ok', last_run_at = datetime('now') WHERE enabled = 1`).run();
  const { server, port } = await serve({ port: 4350, host: '127.0.0.1', scheduler: false });
  base = `http://localhost:${port}`;
  close = () => { server.close(); server.closeAllConnections(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); };
}

const browser = await chromium.launch();
try {
  const open = async (url, opts, go) => {
    const context = await browser.newContext(opts);
    const page = await context.newPage();
    await page.goto(base + url);
    await page.evaluate(() => document.fonts.ready);
    await go(page);
    await context.close();
  };
  const shot = (file, extra = {}) => (page) => page.screenshot({ path: path.join(out, file), ...(file.endsWith('.jpg') ? { type: 'jpeg', quality: 82 } : {}), ...extra });

  await open('/demo?to=/feed', { viewport: { width: 1200, height: 820 } }, async (page) => {
    await page.addStyleTag({ content: '.demo-bar, .filters { display: none }' });
    await shot('demo.jpg')(page);
  });
  await open('/try?presets=mechanical,electrical,test&countries=GB', { viewport: { width: 1200, height: 630 } }, async (page) => {
    await page.addStyleTag({ content: '.topbar .mainnav, .finder .lead, .finder-form, .found-line, .key, .found-area, .horizon-y { display: none !important } .topbar { position: static } .topbar-inner, .wrap { max-width: none !important; padding-left: 56px !important; padding-right: 56px !important } .brand { font-size: 1.7rem } .brand svg { width: 34px; height: 34px } .topbar-inner { padding-top: 26px } .finder h1 { font-size: 72px; margin: 0 } .finder-top { padding-top: 26px } .plot { height: 214px } .plot .mark { width: 20px; height: 20px; margin: 0 0 -10px -10px } .plot .mark.planned { border-width: 5px } .axis { font-size: 20px } .horizon-band { min-height: 400px }' });
    await shot('share.png')(page);
  });
  await open('/pricing', { viewport: { width: 180, height: 180 } }, async (page) => {
    const icon = fs.readFileSync(path.join(publicDir, 'favicon.svg'), 'utf8');
    await page.setContent(`<style>body{margin:0;background:#0f2a43;display:grid;place-items:center;height:180px}svg{width:180px;height:180px}</style>${icon}`);
    await shot('touch-icon.png')(page);
  });

  if (values.all) {
    const pages = { home: '/', finder: '/try?keywords=welding%2C+test+rigs&countries=GB', 'nothing-found': '/try?keywords=llama+shearing&countries=GB', pricing: '/pricing', register: '/register?presets=mechanical&countries=GB', feedback: '/feedback', missing: '/no-such-page', 'demo-dashboard': '/demo', 'demo-coming-up': '/demo?to=/coming-up' };
    const looks = { desktop: { viewport: { width: 1280, height: 900 } }, dark: { viewport: { width: 1280, height: 900 }, colorScheme: 'dark' }, phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } };
    await Promise.all(Object.entries(looks).map(async ([look, opts]) => {
      for (const [name, url] of Object.entries(pages)) {
        await open(url, opts, async (page) => {
          const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          if (wide > 0) console.log(`${name} (${look}) scrolls sideways by ${wide}px`);
          await shot(`${name}-${look}.jpg`, { fullPage: true })(page);
        });
      }
    }));
  }
  console.log(`Pictures saved in ${out}`);
} finally {
  await browser.close();
  close();
}
