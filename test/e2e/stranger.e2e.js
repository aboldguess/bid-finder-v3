/* global document */
// A stranger arrives from a launch post on a phone: types what they do, sees
// real matches, looks round the demo, then signs up and finds it all waiting.
import '../helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium, devices } from 'playwright';
import { config } from '../../src/config.js';
import { openDb } from '../../src/db/index.js';
import { saveOpportunities } from '../../src/ingest/run.js';
import { createUser } from '../../src/users.js';
import { createApp } from '../../src/web/app.js';

test('a stranger on a phone goes from a launch link to a ready-made feed', { timeout: 60000 }, async (t) => {
  config.hosted = true;
  t.after(() => { config.hosted = false; });
  const db = openDb(':memory:');
  const server = http.createServer(createApp(db, { mail: async () => {} }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  await createUser(db, { email: 'ops@example.com', name: 'Ops', password: 'operator password', orgName: 'Operator', admin: true });
  const closes = new Date(Date.now() + 20 * 864e5).toISOString();
  saveOpportunities(db, { key: 'find-a-tender', type: 'tender' }, ['Fabrication of flood gates', 'Bridge inspection programme', 'Inspection of swing bridges', 'Hospital catering'].map((title, i) => ({ external_id: `n${i}`, title, url: `https://notices.example/${i}`, closes_at: closes, country: 'GB' })));

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ ...devices['iPhone 13'], baseURL: `http://127.0.0.1:${server.address().port}` });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  const fits = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `${page.url()} fits the screen`);

  await page.goto('/?ref=launch');
  await page.waitForSelector('text=Fabrication of flood gates');
  assert.equal((await context.cookies()).length, 0, 'no cookies just for looking');
  await fits();

  // Typing replaces the example with their own matches, without pressing anything.
  await page.fill('#finder [name=keywords]', 'inspection');
  await page.waitForSelector('.found >> text=Bridge inspection programme');
  assert.equal(await page.isVisible('.found >> text=Fabrication of flood gates'), false);
  assert.match(page.url(), /\/try\?keywords=inspection/);
  assert.equal(await page.locator('.plot [data-mark]').count(), 2);
  await page.goto(page.url());
  await page.waitForSelector('.found >> text=Inspection of swing bridges');

  await page.goto('/demo');
  await page.waitForSelector('text=You are looking round a demo account');
  await fits();
  await page.goto('/feed?view=all');
  await page.locator('.star').first().click();
  await page.waitForSelector('.toast.show >> text=Nothing is saved in the demo');
  await page.click('text=Leave the demo');

  await page.goto('/try?keywords=inspection&countries=GB&ref=launch');
  await page.click('text=Keep these matches');
  await page.waitForSelector('text=Your 2 matches');
  await page.fill('input[name=name]', 'Sam');
  await page.fill('input[name=email]', 'sam@example.com');
  await page.fill('input[name=password]', 'correct horse battery');
  await page.fill('input[name=orgName]', 'Sam Inspects');
  await page.check('input[name=terms]');
  await page.click('form.stack .button');
  await page.waitForURL('**/feed');
  await page.waitForSelector('text=Your feed is ready: 2 matches');
  await fits();

  const { report } = (await import('../../src/visits.js')).createVisits(db);
  await new Promise((resolve) => { setTimeout(resolve, 5200); }); // counts are written every five seconds
  assert.equal(report().find((r) => r.ref === 'launch')?.signup, 1);
  assert.deepEqual(errors.filter((e) => !/403/.test(e)), []);
});
