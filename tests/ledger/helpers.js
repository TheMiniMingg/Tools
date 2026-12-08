// Shared setup for the ledger tests. Made-up instruments and prices only.
import { ChainedStore, createMemoryBackend, makeTradingCalendar } from '../../core/shared/index.js';
import { createLedger } from '../../core/ledger/index.js';

export const CAL = makeTradingCalendar({
  name: 'test-us',
  timezone: 'America/New_York',
  closeTime: '16:00',
  earlyCloseTime: '13:00',
  holidays: ['2026-11-02', '2026-11-26', '2026-12-25'],
  earlyCloses: ['2026-11-27', '2026-12-24'],
  coverage: ['2026-01-01', '2027-12-31'],
});

export const CONFIG = {
  instruments: ['SYM-A', 'SYM-B', 'SYM-C'],
  arms: { A: { label: 'Arm A', forbidden_tools: [] }, B: { label: 'Arm B', forbidden_tools: ['*mingstreet*'] } },
};

/** A ledger on a memory store with a settable clock. */
export function setup({ now = '2026-12-07T15:16:00Z', config = CONFIG, calendar = CAL, writer = { kind: 'run', id: 'runner' }, captures = null, backend } = {}) {
  const clk = { t: now };
  const clock = () => new Date(clk.t);
  const store = new ChainedStore(backend ?? createMemoryBackend(), { clock });
  const ledger = createLedger({ store, calendar, config, clock, writer, captures });
  return { store, ledger, clk, set: (t) => (clk.t = t), clock };
}

export const REF = '2026-12-07T15:15:00Z';
export const mk = (subject, p, call, extra = {}) => ({ subject, p, reference_time: REF, market: { call, predicted_move_pct: extra.move ?? 0.5, reference_price: extra.price ?? 100 }, data_used: [], ...(extra.input || {}) });

export async function runs(ledger, { aTools = [{ name: 'mingstreet__get_stock', source: 'mingstreet' }], bTools = [{ name: 'web_search', source: 'anthropic' }], suffix = '' } = {}) {
  await ledger.startRun({ runId: `ra${suffix}`, arm: 'A', model: 'model-x', instructions: 'made-up instructions', tools: aTools, capUsd: 2 });
  await ledger.startRun({ runId: `rb${suffix}`, arm: 'B', model: 'model-x', instructions: 'made-up instructions', tools: bTools, capUsd: 2 });
}

export const closes = (map) => ({ name: 'test closes', async getClose(subject, date) {
  const v = map[`${subject}@${date}`];
  if (v === undefined) return { status: 'missing', code: 'NO_BAR_YET', reason: `no bar for ${subject} on ${date}` };
  return typeof v === 'object' ? { status: 'ok', as_of: `${date}T21:30:00.000Z`, ...v } : { status: 'ok', value: v, as_of: `${date}T21:30:00.000Z`, evidence: { source: 'test', subject, date } };
} });
