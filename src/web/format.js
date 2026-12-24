// Formatting helpers available to every view as `fmt`.
import { headStartDays } from '../match/phase.js';

const SYMBOLS = { GBP: '£', EUR: '€', USD: '$' };
const tz = 'Europe/London';

function compact(n) {
  if (n >= 1e9) return `${+(n / 1e9).toFixed(1)}bn`;
  if (n >= 1e6) return `${+(n / 1e6).toFixed(1)}m`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}k`;
  return Number(n).toLocaleString('en-GB');
}

export const fmt = {
  money: (n, currency = 'GBP') => `${SYMBOLS[currency] ?? `${currency} `}${Number(n).toLocaleString('en-GB', { maximumFractionDigits: 0 })}`,
  // Short value for a card: "£1.2m", "up to £250k", or the source's own wording.
  value(o) {
    if (o.award_text) return o.award_text;
    if (o.award_max == null) return '';
    const s = SYMBOLS[o.currency] ?? `${o.currency} `;
    return o.type === 'grant' ? `up to ${s}${compact(o.award_max)}` : `${s}${compact(o.award_max)}`;
  },
  // Notices often shout company names: "SKANSKA CONSTRUCTION UK LIMITED" reads better in title case.
  company(name) {
    const s = String(name || '');
    if (s !== s.toUpperCase() || !/[A-Z]{5}/.test(s) || /^\S{1,6}$/.test(s)) return s; // a lone short word is initials, such as DESNZ
    return s.toLowerCase().replace(/[a-z0-9]+(?:['’][a-z]+)?/g, (w, i) => {
      if (/^(uk|nhs|llp|plc|it|bt|uk's|gb|usa|ict|cic|bbc|mod|hm|cbre|kpmg|wsp|bam|ey|ibm)$/.test(w) || (i > 0 && s[i - 1] === '(' && w.length <= 3)) return w.toUpperCase();
      if (i > 0 && /^(and|of|the|for|in|on|t|a)$/.test(w)) return w;
      return w[0].toUpperCase() + w.slice(1);
    });
  },
  pounds: (n) => (n ? `£${compact(Math.round(n))}` : '–'),
  percent: (x) => (x == null ? '–' : `${Math.round(x * 100)}%`),
  // How a contract was let, in words.
  route: (r) => ({ open: 'Open competition', limited: 'Limited competition', calloff: 'Bought through a framework', direct: 'Awarded directly, no competition' }[r] || ''),
  // "in 5 months", "in 3 weeks", "ended 2 weeks ago": how far off the end of a contract is.
  gap(iso, now = Date.now()) {
    const d = Math.round((Date.parse(iso) - now) / 864e5);
    const n = Math.abs(d);
    const words = n < 14 ? `${n} day${n === 1 ? '' : 's'}` : n < 60 ? `${Math.round(n / 7)} weeks` : n < 700 ? `${Math.round(n / 30.4)} months` : `${+(n / 365).toFixed(1)} years`;
    return d < 0 ? `ended ${words} ago` : d === 0 ? 'ends today' : `in ${words}`;
  },
  date: (iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: tz }),
  dateTime: (iso) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: tz }),
  // SQLite's "YYYY-MM-DD HH:MM:SS" (UTC) or an ISO string, as local date and time.
  stamp: (s) => (s ? fmt.dateTime(/T/.test(s) ? s : `${s.replace(' ', 'T')}Z`) : ''),
  daysLeft(iso, now = Date.now()) {
    const d = Math.ceil((Date.parse(iso) - now) / 864e5);
    return d <= 0 ? 'today' : d === 1 ? '1 day left' : `${d} days left`;
  },
  soon: (iso, now = Date.now()) => Date.parse(iso) - now < 7 * 864e5,
  month: (iso) => new Date(iso).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: tz }),
  // "in 3 weeks", "next month", "overdue": how far off an expected date is.
  until(iso, now = Date.now()) {
    const d = Math.round((Date.parse(iso) - now) / 864e5);
    if (d < -3) return 'overdue';
    if (d <= 3) return 'any day now';
    if (d < 14) return `in ${d} days`;
    if (d < 60) return `in ${Math.round(d / 7)} weeks`;
    return `in ${Math.round(d / 30.4)} months`;
  },
  headStart: (o) => headStartDays(o),
  // OCDS release tags read as words; other sources' notice types as they are.
  noticeType: (t) => ({ planning: 'Planning notice', planningUpdate: 'Planning notice (updated)', tender: 'Tender notice', tenderUpdate: 'Tender notice (updated)', tenderAmendment: 'Tender notice (amended)' }[String(t).split(', ')[0]] || t),
  band: (score) => (score >= 60 ? 'high' : score >= 30 ? 'mid' : 'low'),
  every(minutes) {
    if (minutes % 1440 === 0) return minutes === 1440 ? 'Daily' : `Every ${minutes / 1440} days`;
    if (minutes % 60 === 0) return minutes === 60 ? 'Hourly' : `Every ${minutes / 60} hours`;
    return `Every ${minutes} min`;
  },
};
