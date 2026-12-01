// Early warnings: telling a planned procurement (a pipeline, prior
// information, preliminary market engagement or forecast notice) from a
// tender that is open for bids, and following a planned notice through to the
// tender it becomes.

// Notice types that announce a procurement before it opens, as each source
// words them: OCDS release tags ("planning", "planningUpdate"), Contracts
// Finder's early engagement and future opportunity notices, SAM.gov's
// presolicitations and sources sought, Grants.gov forecasts and TED's prior
// information notices ("pin-only", but not "pin-cfc-*", which is a PIN used
// as the call for competition itself and so already open).
const PLANNED = /forecast|pre-?solicitation|sources sought|prior information|^pin-(?!cfc)|\bpipeline\b|\bplanning|planned procurement|market engagement|early engagement|future opportunit|request for information|\brfi\b/i;

export const isPlannedNoticeType = (noticeType) => PLANNED.test(String(noticeType || '').trim());

// The phase of an item from a connector: its own say-so first, then its notice type.
export function phaseOf(item) {
  if (item.phase === 'planned' || item.phase === 'open') return item.phase;
  return isPlannedNoticeType(item.notice_type) ? 'planned' : 'open';
}

const STOP = new Set(['the', 'and', 'for', 'of', 'to', 'in', 'a', 'an', 'on', 'at', 'by', 'with', 'or', 'lot', 'lots',
  'contract', 'contracts', 'tender', 'procurement', 'services', 'service', 'provision', 'supply', 'framework', 'notice', 'planned', 'pipeline',
  'market', 'engagement', 'early', 'prior', 'information', 'future', 'opportunity', 'pme', 'rfi', 'request']);
const words = (s) => new Set(String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 1 && !STOP.has(w)));

// How alike two notice titles are, 0 to 1: shared words over the shorter
// title's words. Fewer than three shared words is never enough: "Test rig,
// undated" and "Test rig, open now" are different jobs.
export function titleSimilarity(a, b) {
  const x = words(a);
  const y = words(b);
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared < 3 ? 0 : shared / Math.min(x.size, y.size);
}

export const buyerKey = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ')
  .replace(/\b(ltd|limited|plc|the|of|and|council|county|borough|city|district)\b/g, ' ').replace(/\s+/g, ' ').trim();

// Days between two timestamps (SQLite "YYYY-MM-DD HH:MM:SS" in UTC, or ISO).
const ms = (s) => Date.parse(/T/.test(s) ? s : `${String(s).replace(' ', 'T')}Z`);
export const headStartDays = (o) => (o.early_seen_at && o.opened_at ? Math.max(0, Math.round((ms(o.opened_at) - ms(o.early_seen_at)) / 864e5)) : null);
