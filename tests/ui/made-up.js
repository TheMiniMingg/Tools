// Made-up records written through core's real ledger, for the tests that read a real data folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const hasLedger = fs.existsSync(new URL('../../core/ledger/index.js', import.meta.url));
export const NEEDS = hasLedger ? false : 'needs core’s Decision Ledger (core/ledger/index.js), not in this copy yet';
export const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'integrity-ui-'));

/** Five made-up trading days written through the real ledger, with the store's clock set back. */
export const madeUp = async () => {
  const { ChainedStore, createFileBackend, loadConfig } = await import('../../core/shared/index.js');
  const { createLedger } = await import('../../core/ledger/index.js');
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'integrity.config.json'), JSON.stringify({ config_version: 1, project: 'made-up', instruments: ['SYM-A', 'SYM-B', 'SYM-C'], timezone: 'America/New_York', arms: { A: { label: 'with the made-up tool', forbidden_tools: [] }, B: { label: 'web search only', forbidden_tools: ['*madeup*'] } } }));
  const clk = { t: '2026-11-25T15:00:00Z' }, clock = () => new Date(clk.t);
  const store = new ChainedStore(createFileBackend({ dir }), { clock });
  const ledger = createLedger({ store, config: await loadConfig(dir), clock, writer: { kind: 'run', id: 'runner' } });
  await ledger.savePlan({ start_date: '2026-11-30', pilot_days: 2, main_days: 3 }, { requestId: 'plan:1', author: { kind: 'owner', id: 'tester' } });
  const DAYS = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'], SYMS = ['SYM-A', 'SYM-B', 'SYM-C'], map = {};
  for (const [i, d] of DAYS.entries()) {
    clk.t = `${d}T15:14:00Z`;
    for (const arm of ['A', 'B']) {
      const runId = `r${arm}-${d}`;
      await ledger.startRun({ runId, arm, model: 'model-x', instructions: 'made-up', tools: arm === 'A' ? [{ name: 'madeup__get', source: 'madeup' }] : [{ name: 'web_search', source: 'anthropic' }], capUsd: 2 });
      for (const [k, s] of SYMS.entries()) await ledger.forRun(runId).commitForecast({ subject: s, p: arm === 'A' ? 0.6 - 0.1 * ((i + k) % 2) : 0.5, reference_time: `${d}T15:15:00Z`, market: { call: 'CALL', predicted_move_pct: 0.3, reference_price: 100 + i } }, { requestId: `f:${runId}:${s}` });
      await ledger.finishRun(runId, { status: 'ok', spendUsd: 1 });
    }
    if (i < DAYS.length - 1) for (const [k, s] of SYMS.entries()) map[`${s}@${DAYS[i + 1]}`] = 100 + i + ((i + k) % 2 ? 1 : -1);
  }
  clk.t = '2026-12-07T23:00:00Z';
  await ledger.settleAuto({ outcomeSource: { name: 'made-up closes', async getClose(subject, date) { const v = map[`${subject}@${date}`]; return v === undefined ? { status: 'missing', code: 'NO_BAR_YET', reason: 'no bar' } : { status: 'ok', value: v, as_of: new Date(Date.parse(`${date}T12:00:00Z`) + 86400000).toISOString() /* after the plain calendar's 23:59 close */, evidence: { source: 'made-up' } }; } } });
  return dir;
};

