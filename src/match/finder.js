// The finder on the public home page: anyone can type what their firm does
// and see the open notices that fit, before signing up. It gives the same
// scores a real account would, but it has to answer a crowd from one small
// machine, so it works from a copy of the public notices held in memory and
// remembers which of them mention each word it has been asked about.
import { VISIBLE } from './visibility.js';
import { mergePresets, presets } from './presets.js';
import { cpvPrefix, scoreOpportunity, splitList } from './score.js';

const SNAPSHOT_MS = 5 * 60e3;
const MAX_WORDS = 1500;
const MAX_ANSWERS = 300;
const MIN_SCORE = 30;
export const MAX_ITEMS = 40;

const COUNTRIES = { GB: 'the UK', 'GB,IE': 'the UK and Ireland', '': 'any country' };
const STOP = new Set(('a an the and or of for to in on at by with from into as is are be we our us i my you your it its they their that this these those who which what '
  + 'do does make makes making made provide provides providing supply supplies supplying offer offers offering sell sells selling deliver delivers delivering build builds '
  + 'company firm business ltd limited small team based work works working specialise specialize specialising specialist specialists services service solutions uk mainly mostly also all any other etc').split(' '));

// A plural finds the singular too: matching is by the start of a word, so
// "test rig" finds "test rigs" but not the other way round.
const singular = (w) => (w.length > 3 && /[^s]s$/i.test(w) && !/(ics|us|is)$/i.test(w) ? w.slice(0, -1) : w);

// Turns what someone types into keywords. Short comma-separated phrases are
// kept as they are; a sentence is cut down to the pairs of words that matter.
export function phrases(text) {
  const out = [];
  const add = (p) => { if (p.length > 1 && !out.some((x) => x.toLowerCase() === p.toLowerCase())) out.push(p); };
  for (const part of String(text || '').slice(0, 300).split(/[,;\n.]+/)) {
    const words = part.match(/[\p{L}\p{N}][\p{L}\p{N}&+#/'-]*/gu) || [];
    if (!words.length) continue;
    if (words.length <= 3 && !STOP.has(words[0].toLowerCase()) && !STOP.has(words.at(-1).toLowerCase())) {
      add([...words.slice(0, -1), singular(words.at(-1))].join(' '));
      continue;
    }
    // Runs of meaningful words between the filler: "we design hydraulic test rigs for rail" gives design hydraulic test rigs, rail.
    let run = [];
    const flush = () => {
      if (run.length === 1) add(singular(run[0]));
      for (let i = 0; i + 1 < run.length; i++) add(`${run[i]} ${singular(run[i + 1])}`);
      run = [];
    };
    for (const w of words) { if (STOP.has(w.toLowerCase())) flush(); else run.push(w); }
    flush();
  }
  return out.slice(0, 12);
}

// Cleans the visitor's choices into one shape. Also what the sign-up form carries, so nothing is typed twice.
export function finderQuery(input = {}) {
  const one = (v) => String([].concat(v ?? '').join(',')).slice(0, 400);
  const ids = one(input.presets).split(',').map((s) => s.trim());
  const countries = one(input.countries ?? 'GB').toUpperCase().replace(/\s/g, '');
  return {
    presets: presets.filter((p) => ids.includes(p.id)).map((p) => p.id),
    keywords: one(input.keywords).slice(0, 300).trim(),
    countries: Object.hasOwn(COUNTRIES, countries) ? countries : 'GB',
  };
}
export const isEmptyQuery = (q) => !q.presets.length && !phrases(q.keywords).length;
export const queryString = (q) => new URLSearchParams([
  ...(q.presets.length ? [['presets', q.presets.join(',')]] : []), ...(q.keywords ? [['keywords', q.keywords]] : []), ['countries', q.countries],
]).toString();
export const countryLabel = (q) => COUNTRIES[q.countries];

export function finderProfile(q) {
  const merged = mergePresets(q.presets, { keywords: phrases(q.keywords).join('\n') });
  return {
    keywords: merged.keywords, cpv_codes: merged.cpv_codes, countries: q.countries.replace(',', '\n'), types: 'tender\ngrant',
    exclude_keywords: '', regions: '', applicant_types: '', min_award: null, max_award: null, min_score: MIN_SCORE,
  };
}

const remember = (map, key, value, max) => {
  if (map.size >= max) map.delete(map.keys().next().value);
  map.set(key, value);
  return value;
};

export function createFinder(db, { now = Date.now } = {}) {
  let snap = null;

  function snapshot() {
    if (snap && now() - snap.at < SNAPSHOT_MS) return snap;
    const rows = db.prepare(`
      SELECT o.id, o.source_key, o.type, o.title, o.summary, o.url, o.funder, o.location, o.eligibility, o.award_min, o.award_max, o.award_text,
        o.currency, o.country, o.cpv_codes, o.closes_at, o.phase, o.expected_at, o.engagement_ends_at
      FROM opportunities o
      WHERE (o.closes_at IS NULL OR o.closes_at > ?) AND o.duplicate_of IS NULL AND o.superseded_by IS NULL AND ${VISIBLE}
    `).all(new Date(now()).toISOString(), -1);
    const texts = rows.map((o) => `${o.title} ${o.summary} ${o.eligibility} ${o.funder}`.toLowerCase());
    snap = { at: now(), rows, texts, words: new Map(), codes: new Map(), answers: new Map() };
    return snap;
  }

  // Which rows could possibly match, found once per word and then remembered.
  const mentions = (s, word) => s.words.get(word) || remember(s.words, word, s.texts.reduce((hits, t, i) => { if (t.includes(word)) hits.push(i); return hits; }, []), MAX_WORDS);
  const coded = (s, prefix) => s.codes.get(prefix) || remember(s.codes, prefix, s.rows.reduce((hits, o, i) => { if (` ${o.cpv_codes}`.includes(` ${prefix}`)) hits.push(i); return hits; }, []), MAX_WORDS);

  function search(q) {
    const s = snapshot();
    const key = JSON.stringify([q.presets, q.countries, phrases(q.keywords).map((k) => k.toLowerCase())]);
    const known = s.answers.get(key);
    if (known) return known;
    const profile = finderProfile(q);
    const candidates = new Set();
    for (const kw of splitList(profile.keywords)) for (const i of mentions(s, kw.toLowerCase())) candidates.add(i);
    for (const code of splitList(profile.cpv_codes)) for (const i of coded(s, cpvPrefix(code))) candidates.add(i);
    const t = now();
    const hits = [];
    for (const i of candidates) {
      const match = scoreOpportunity(s.rows[i], profile, t);
      if (!match.excluded && match.score >= MIN_SCORE) hits.push({ o: s.rows[i], match });
    }
    hits.sort((a, b) => b.match.score - a.match.score || (a.o.closes_at || '9999').localeCompare(b.o.closes_at || '9999') || a.o.id - b.o.id);
    const week = new Date(t + 7 * 864e5).toISOString();
    return remember(s.answers, key, {
      total: hits.length,
      planned: hits.filter((h) => h.o.phase === 'planned').length,
      grants: hits.filter((h) => h.o.type === 'grant' && h.o.phase !== 'planned').length,
      closingSoon: hits.filter((h) => h.o.closes_at && h.o.closes_at <= week).length,
      items: hits.slice(0, MAX_ITEMS).map((h) => ({ ...h.o, match: h.match })),
    }, MAX_ANSWERS);
  }

  return {
    search,
    // Everything a visitor could be matched with, for the headline count.
    size: () => snapshot().rows.length,
    clear: () => { snap = null; },
  };
}

// Where a notice sits on the horizon, 0 (today) to 1 (a year away). Square-root spacing gives the next few weeks, where the deadlines are, the most room.
const YEAR = 365;
export const horizonX = (days) => Math.sqrt(Math.min(YEAR, Math.max(0, days)) / YEAR);
export const HORIZON_TICKS = [[0, 'Today'], [7, '1 week'], [30, '1 month'], [90, '3 months'], [180, '6 months'], [365, '1 year']];
export function horizonDays(o, now = Date.now()) {
  const when = o.phase === 'planned' ? o.expected_at : o.closes_at;
  if (!when) return null;
  const days = (Date.parse(when) - now) / 864e5;
  return days < 0 ? null : days;
}
