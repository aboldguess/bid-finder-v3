// Made-up award notices for the demo. The suppliers are invented; do not add real companies here.
import { saveAwards } from '../src/awards/store.js';

const DAY = 864e5;
const F = { hal: 'Halvorsen Test & Measurement Ltd', brack: 'Brackenridge Controls Ltd', orrin: 'Orrin Mechanical Design LLP', kest: 'Kestwell Robotics Ltd', pell: 'Pellworth Group PLC', dun: 'Dunmarrow Engineering Ltd', fen: 'Fenwright Simulation Ltd' };
const LARGE = new Set([F.pell, F.dun]);
const NR = 'Network Rail Infrastructure Ltd'; const ST = 'Severn Trent Water'; const NPL = 'National Physical Laboratory'; const SEL = 'Sellafield Ltd'; const AW = 'Anglian Water Services'; const NH = 'National Highways'; const DES = 'Defence Equipment and Support';

// [title, buyer, winners, value, starts (days from now), ends, cpv, extras]
const AWARDS = [
  ['Calibration and maintenance of laboratory test equipment', NPL, [F.hal], 78000, -1070, 45, '50410000', { bids: 3, summary: 'Three-year contract for calibration, repair and maintenance of mechanical test equipment.' }],
  ['Hydraulic test rig for rail bogie components: design and build', NR, [F.hal], 1620000, -1400, -20, '71333000', { bids: 4 }],
  ['SCADA and PLC control system support, pumping stations', ST, [F.brack], 585000, -1010, 85, '71700000', { bids: 5, max: 450 }],
  ['Mechanical design and test rig support framework call-off', DES, [F.orrin], 940000, -620, 110, '71333000', { bids: 6 }],
  ['Remote handling tooling design and maintenance', SEL, [F.kest], 2150000, -900, 195, '42000000', { bids: 3, max: 925 }],
  ['Network simulation and digital twin support', AW, [F.fen], 460000, -500, 230, '71320000', { bids: 7 }],
  ['Control system maintenance for tidal barriers', 'Environment Agency', [F.brack], 1250000, -730, 290, '71700000', { bids: 2, max: 655 }],
  ['Test engineering and data acquisition services', NR, [F.dun], 2900000, -480, 330, '71333000', { bids: 5 }],
  ['Prototype development and rig testing for heavy-duty batteries', 'Advanced Propulsion Centre UK', [F.hal], 310000, -260, 370, '73100000', { bids: 8 }],
  ['Robotic inspection system development', 'Offshore Renewable Energy Catapult', [F.kest], 720000, -300, 430, '73300000', { bids: 4 }],
  ['Structural monitoring and mechanical inspection of tunnels', NH, [F.dun], 1850000, -350, 460, '71333000', { bids: 5 }],
  ['PLC programming and panel design, water treatment works', 'Yorkshire Water Services Ltd', [F.brack], 830000, -200, 530, '71700000', { bids: 6 }],
  ['Mechanical engineering consultancy services', 'United Utilities Water Limited', [F.pell], 3400000, -160, 600, '71333000', { bids: 9 }],
  ['Brake test bench servicing and calibration', NR, [F.hal], 540000, -120, 640, '71333000', { bids: 3 }],
  ['Wind tunnel control system upgrade', 'Cranfield University', [F.brack], 270000, -90, 280, '71700000', { bids: 4 }],
  ['Rolling stock simulation and engineering design', NR, [F.fen], 1150000, -60, 670, '71320000', { bids: 5 }],
  ['Remote handling robotics: prototype arm', SEL, [F.kest], 890000, -30, 335, '73300000', { bids: 2, direct: true }],
  ['Test instrumentation for composites', 'National Composites Centre', [F.hal], 195000, -14, 716, '71333000', { bids: 4 }],
  ['Engineering design and test services framework', DES, [F.orrin, F.pell, F.dun, F.hal, F.fen], 60000000, -400, 1060, '71320000', { bids: 23, framework: true }],
];

export function saveDemoAwards(db, now = Date.now()) {
  const iso = (n) => new Date(now + n * DAY).toISOString();
  saveAwards(db, 'find-a-tender', AWARDS.map(([title, buyer, firms, amount, start, end, cpv, x], i) => ({
    ocid: `ocds-demo-${i}`, id: `demo-${i}`, date: iso(start - 5), tag: ['award', 'contract'], buyer: { name: buyer },
    parties: firms.map((name, k) => ({ id: `S${k}`, name, roles: ['supplier'], details: { scale: LARGE.has(name) ? 'large' : 'sme' } })),
    tender: { title, description: x.summary || `${title}. Sample award notice for the demo.`, mainProcurementCategory: 'services', procurementMethod: x.direct ? 'direct' : 'open', classification: { scheme: 'CPV', id: cpv }, techniques: { hasFrameworkAgreement: Boolean(x.framework) } },
    bids: { statistics: [{ measure: 'bids', value: x.bids }] },
    awards: [{ id: 'A1', status: 'active', date: iso(start - 10), value: { amount, currency: 'GBP' }, suppliers: firms.map((name, k) => ({ id: `S${k}`, name })),
      contractPeriod: { startDate: iso(start), endDate: iso(end), ...(x.max ? { maxExtentDate: iso(x.max) } : {}) }, documents: [] }],
  })));
}
