// Reads award notices (OCDS releases from Find a Tender and Contracts Finder)
// into plain award records, and picks out facts about a contract that arrive
// in other notices: how long the tender said it would run, and later changes
// or an early end.
import { clean, cpvCode, isoOrNull, ukRegion, uniq } from '../connectors/util.js';

const amountOf = (v) => {
  const n = v?.amount ?? v?.amountGross;
  return Number.isFinite(n) && n > 1 ? n : null; // £0, £0.01 and £1 mean "not stated"
};
const hasTag = (r, re) => (r.tag || []).some((t) => re.test(t));
export const isAwardRelease = (r) => hasTag(r, /^award/i) && Array.isArray(r.awards);

const noticeDocs = (x) => (x?.documents || []).filter((d) => d.noticeType);
const noticeTypeOf = (r) => [...(r.contracts || []), ...(r.awards || [])].flatMap(noticeDocs)[0]?.noticeType || '';

// How the contract was let. "direct" is without competition; "calloff" is
// bought from a framework, where only its suppliers could compete.
export function routeOf(t = {}) {
  const how = `${t.procurementMethodDetails || ''}`.toLowerCase();
  if (/(under|from|call.?off).*(framework|dynamic)|call.?off|reopening of competition/.test(how)) return 'calloff';
  if (t.procurementMethod === 'direct' || /direct award|without (prior )?(publication|competition|a call)|single tender/.test(how)) return 'direct';
  if (/limited competition/.test(how)) return 'limited';
  if (/open|competitive|restricted|negotiated|dialogue/.test(how) || t.procurementMethod === 'open' || t.procurementMethod === 'selective') return 'open';
  return '';
}

// A framework also shows itself in its description, or in who let it: the
// central buying bodies set up agreements for others to buy from.
const FRAMEWORK_TEXT = /\bframework agreement\b|\bopen framework\b|frameworks? (has|have|will) be(en)? (put in place|established|set up)|put in place an? (\S+ ){0,3}(framework|agreement)|for use by (eligible )?(central government|public sector|the wider public)|\bcall.?offs? (contracts )?(can|may|will) be/i;
const CENTRAL_BUYER = /^(crown commercial service|government commercial agency)\b/i;

function isFramework(t, title, route, buyer, { suppliers, value }) {
  if (route === 'calloff') return false;
  if (t.techniques?.hasFrameworkAgreement || t.techniques?.hasDynamicPurchasingSystem) return true;
  if (CENTRAL_BUYER.test(buyer) && t.procurementMethod !== 'direct' && route !== 'direct') return true;
  if (FRAMEWORK_TEXT.test(clean(t.description).slice(0, 700)) && !/call.?off (contract )?(from|under)|under (the |a )?[\w ]{0,40}framework/i.test(clean(t.description).slice(0, 700))) return true;
  // One supplier and a modest sum is work bought through a framework, not the framework.
  if (suppliers === 1 && value != null && value < 5e6) return false;
  return /\bframework\b|dynamic (purchasing|market)|\bDPS\b/i.test(title) && !/call.?off|under (the )?\w* ?framework/i.test(title);
}

const cpvsOf = (...holders) => uniq(holders.flatMap((h) => (h ? [h.classification, ...(h.additionalClassifications || [])] : []))
  .filter((c) => c && /cpv/i.test(c.scheme || 'CPV')).map((c) => cpvCode(c.id)));

const placesOf = (items) => uniq(items.flatMap((i) => i.deliveryAddresses || (i.deliveryAddress ? [i.deliveryAddress] : []))
  .map((a) => ukRegion(a.region) || clean(a.locality || '')));

function bidsFor(r, lots) {
  const stats = (r.bids?.statistics || []).filter((s) => s.measure === 'bids' && Number.isFinite(s.value));
  const own = stats.find((s) => lots.includes(String(s.relatedLot)));
  const n = (own || (stats.length === 1 ? stats[0] : null))?.value;
  return n > 0 && n < 5000 ? n : null;
}

const DAY = 864e5;
export const SHORT_DAYS = 180;
// Ongoing goods or services that ran for six months or more are usually bought
// again when they end. Building works and one-off jobs are not.
export const isRecurring = (a) => (a.category !== 'works' && a.ends_at
  && Date.parse(a.ends_at) - Date.parse(a.starts_at || a.awarded_at) >= SHORT_DAYS * DAY ? 1 : 0);

// Dates typed wrongly ("2205", "0026") would put a renewal in the wrong century.
const saneDate = (v) => {
  const iso = isoOrNull(v);
  const y = iso ? Number(iso.slice(0, 4)) : 0;
  return y >= 2000 && y <= 2075 ? iso : null;
};

export function extractAwards(r, { sourceKey }) {
  if (!isAwardRelease(r)) return [];
  const t = r.tender || {};
  const type = noticeTypeOf(r);
  // UK5 only announces an intention to award directly; the award notice follows.
  // UK14 and UK15 are not awards of a contract.
  if (type && !['UK6', 'UK7'].includes(type)) return [];
  const parties = new Map((r.parties || []).map((p) => [p.id, p]));
  const buyer = clean(r.buyer?.name || (r.parties || []).find((p) => (p.roles || []).includes('buyer'))?.name);
  if (!buyer) return [];
  const published = saneDate(r.date);
  if (!published) return [];
  const contracts = r.contracts || [];
  const route = routeOf(t);
  const cf = sourceKey === 'contracts-finder';
  const guid = String(r.id || '').slice(0, 36);
  const seen = new Map();
  const out = [];
  for (const a of r.awards) {
    if (['unsuccessful', 'cancelled'].includes(a.status)) continue;
    const suppliers = (a.suppliers || []).map((s) => {
      const p = parties.get(s.id) || {};
      const ids = [p.identifier, ...(p.additionalIdentifiers || [])].filter(Boolean);
      const number = ids.find((i) => i.scheme === 'GB-COH')?.id;
      const scale = p.details?.scale;
      return { name: clean(s.name || p.name), number: number ? String(number).toUpperCase().replace(/\s/g, '').padStart(8, '0') : null, sme: scale === 'sme' ? 1 : scale === 'large' ? 0 : null };
    }).filter((s) => s.name && !/^(n\/?a|none|not applicable|various|multiple( suppliers)?|see (notice|attached).*|redacted|tbc|\W*)$/i.test(s.name));
    if (!suppliers.length) continue;
    // Most awards have one contract; a UK7 may list several under one award.
    const own = contracts.filter((c) => c.awardID === a.id);
    for (const c of own.length ? own : [null]) {
      const lots = (a.relatedLots || []).map(String);
      const tLots = (t.lots || []).filter((l) => lots.includes(String(l.id)));
      const period = c?.period || a.contractPeriod || (cf ? t.contractPeriod : null) || {};
      const items = [...(a.items || []), ...(c?.items || []), ...(a.items?.length ? [] : (t.items || []).filter((i) => !i.relatedLot || !lots.length || lots.includes(String(i.relatedLot))))];
      const base = clean(t.title || r.title);
      const extra = clean(c?.title || a.title || (r.awards.length > 1 ? tLots[0]?.title : ''));
      const title = !extra || base.toLowerCase().includes(extra.toLowerCase()) ? base : extra.toLowerCase().includes(base.toLowerCase()) ? extra : `${base}: ${extra}`;
      if (!title) continue;
      const refText = String(a.id || '').startsWith(`${r.id}-`) ? String(a.id).slice(r.id.length + 1) : String(a.id || '');
      const who = suppliers.map((s) => s.name.toLowerCase()).sort().slice(0, 5).join('+');
      // The same lot won by the same firm is one contract, whichever notice reports it.
      let key = cf ? guid : `${r.ocid}|${lots.length ? lots.sort().join(',') : refText}|${who}`.slice(0, 400);
      const n = (seen.get(key) || 0) + 1;
      seen.set(key, n);
      if (n > 1) key += `#${n}`;
      const signed = saneDate(c?.dateSigned || a.date || period.startDate) || published;
      let awarded = Date.parse(signed) > Date.parse(published) + 31 * DAY ? published : signed;
      const starts = saneDate(period.startDate);
      const ends = saneDate(period.endDate);
      const max = saneDate(period.maxExtentDate);
      const url = [...noticeDocs(c), ...noticeDocs(a), ...(a.documents || [])].find((d) => /^https:\/\/www\.(find-tender|contractsfinder)\.service\.gov\.uk\/Notice\//i.test(d.url || ''))?.url
        || (cf ? `https://www.contractsfinder.service.gov.uk/Notice/${guid}` : `https://www.find-tender.service.gov.uk/Notice/${r.id}`);
      if (Date.parse(awarded) < Date.parse('2000-01-01')) awarded = published;
      const award = {
        external_id: key,
        ocid: String(r.ocid || r.id),
        ref: refText.slice(0, 100),
        title: title.slice(0, 300),
        summary: clean(t.description || a.description || '').slice(0, 500),
        url,
        buyer,
        suppliers,
        value: amountOf(c?.value) ?? amountOf(a.value) ?? (r.awards.length === 1 ? amountOf(t.value) : null),
        currency: c?.value?.currency || a.value?.currency || t.value?.currency || 'GBP',
        category: ['goods', 'services', 'works'].includes(a.mainProcurementCategory || t.mainProcurementCategory) ? a.mainProcurementCategory || t.mainProcurementCategory : '',
        route,
        framework: 0,
        bids: bidsFor(r, lots),
        cpv_codes: (cpvsOf(...(a.items || []), t).length ? cpvsOf(...(a.items || []), t) : cpvsOf(...items)).slice(0, 12).join(' '),
        location: placesOf(items).slice(0, 4).join(', '),
        awarded_at: awarded,
        starts_at: starts,
        ends_at: ends && (!starts || ends >= starts) ? ends : null,
        max_ends_at: max && ends && max > ends ? max : null,
        status: 'active',
        published_at: published,
      };
      award.framework = isFramework(t, title, route, buyer, { suppliers: suppliers.length, value: award.value }) ? 1 : 0;
      award.recurring = isRecurring(award);
      out.push(award);
    }
  }
  return out;
}

// Facts that belong to a contract but come in another notice.
export function extractHints(r) {
  const noted = saneDate(r.date);
  if (!noted || !r.ocid) return [];
  const t = r.tender || {};
  const hints = [];
  if (hasTag(r, /^tender(Update|Amendment)?$/)) {
    const days = (t.lots || []).map((l) => l.contractPeriod?.durationInDays).filter((d) => Number.isFinite(d) && d > 0 && d < 40 * 365);
    // Lots of different lengths cannot be matched to an award safely.
    if (days.length && new Set(days).size === 1) hints.push({ ocid: r.ocid, ref: '', days: days[0], ends_at: null, max_ends_at: null, status: null, noted_at: noted });
  }
  if (hasTag(r, /^tenderCancellation$/)) hints.push({ ocid: r.ocid, ref: '', days: null, ends_at: null, max_ends_at: null, status: 'cancelled', noted_at: noted });
  if (hasTag(r, /^contract(Amendment|Termination)$/)) {
    for (const c of r.contracts || []) {
      const ended = c.status === 'terminated';
      const hint = {
        ocid: r.ocid, ref: String(c.awardID ?? c.id ?? '').slice(0, 100), days: null,
        ends_at: saneDate(ended ? c.implementation?.endDate || r.date : c.period?.endDate),
        max_ends_at: ended ? null : saneDate(c.period?.maxExtentDate),
        status: ended ? 'ended' : null, noted_at: noted,
      };
      if (hint.ref && hint.ends_at) hints.push(hint);
    }
  }
  return hints;
}
