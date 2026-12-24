// Find a Tender (GOV.UK): the UK's central service for higher-value public
// contracts under the Procurement Act 2023. Uses the official OCDS release
// package API, which is cursor-paginated and limited to roughly 12 requests
// in two minutes, so requests are spaced 11 seconds apart.
//
// The API can filter by stage, but its filter silently leaves out most
// notices published under the Procurement Act 2023 (checked December 2026: 2
// tenders returned where there were 22). So every notice is read, newest
// first, and sorted here: tenders and planning notices become opportunities,
// and award notices go to the award history.
import { fetchText } from './util.js';
import { documentUrl, isOpenRelease, latestByOcid, mapRelease, parseOcdsJson } from './ocds.js';

const BASE = 'https://www.find-tender.service.gov.uk';

const noticeUrl = (r) =>
  documentUrl(r, /find-tender\.service\.gov\.uk\/Notice\//i) || (/^\d{6}-\d{4}$/.test(r.id || '') ? `${BASE}/Notice/${r.id}` : `${BASE}/Search`);

export function parsePage(json) {
  const data = parseOcdsJson(json);
  return { releases: data.releases || [], next: data.links?.next || null };
}

// Tender and planning notices still running. The newest notice of each
// procurement decides: once it has been awarded, or cancelled, it is not open.
export const mapReleases = (releases, stages = ['tender', 'planning']) =>
  latestByOcid(releases).filter((r) => isOpenRelease(r) && (r.tag || []).some((t) => stages.some((s) => t.startsWith(s))))
    .map((r) => { const o = mapRelease(r, { noticeUrl }); return { ...o, country: o.country || 'GB' }; })
    .filter((i) => i.title && i.external_id);

export const stamp = (ms) => new Date(ms).toISOString().slice(0, 19);

const pageUrl = (from, to) => `${BASE}/api/1.0/ocdsReleasePackages?limit=100&updatedFrom=${stamp(from)}&updatedTo=${stamp(to)}`;

export default {
  key: 'find-a-tender',
  name: 'Find a Tender (GOV.UK)',
  type: 'tender',
  homepage: BASE,
  access: 'Official OCDS API',
  intervalMinutes: 180,
  minDelayMs: 11000,
  settings: [{ key: 'stages', label: 'Stages', placeholder: 'tender,planning', help: 'Comma-separated: tender, planning. Planning adds pipeline, market engagement and planned procurement notices, shown as "Coming up". Set to "tender" for open tenders only.' }],
  maxPages: 150, // about 650 notices are published each working day, 100 to a page
  async fetch({ maxPages = 40, get = fetchText, days = 14, since, now = Date.now(), config = {}, onReleases } = {}) {
    const stages = (/^[a-z,]+$/.test(config.stages || '') ? config.stages : 'tender,planning').split(',').filter(Boolean);
    const from = since ? Date.parse(since) - 3600e3 : now - days * 864e5;
    const releases = [];
    const done = () => mapReleases(releases, stages).filter((i) => !i.closes_at || Date.parse(i.closes_at) > now);
    let url = pageUrl(from, now);
    try {
      for (let page = 0; url && page < maxPages; page++) {
        const data = parsePage(await get(url, { accept: 'application/json', timeoutMs: 60000 }));
        onReleases?.(data.releases);
        // Descriptions of finished awards are bulky and not needed again: keep just enough to know they are closed.
        releases.push(...data.releases.map((r) => ((r.tag || []).some((t) => /^(tender|planning)/.test(t)) ? r : { ocid: r.ocid, date: r.date, tag: r.tag, tender: { status: 'complete' } })));
        url = data.next;
      }
    } catch (err) {
      // Keep what was found. The checkpoint stays put, so the next run covers the gap.
      if (releases.length) err.partialItems = done();
      throw err;
    }
    return done();
  },
  // One page of history for the award backfill (see awards/backfill.js).
  async history({ get = fetchText, day, cursor }) {
    const start = Date.parse(`${day}T00:00:00Z`);
    const { releases, next } = parsePage(await get(cursor || pageUrl(start, start + 864e5), { accept: 'application/json', timeoutMs: 60000 }));
    return { releases, next, items: mapReleases(releases) };
  },
};
