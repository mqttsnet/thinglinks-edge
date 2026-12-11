import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../../db.ts';
import { ValueHistory, limitsFromEnv } from '../../edge/history.ts';
import { Spool } from '../../spool/spool.ts';
import { SpoolDrainer } from '../../spool/drainer.ts';
import { DataPolicyRepo } from './repo.ts';
import { DataPolicyService } from './service.ts';

test('数据库与缓存关闭再打开：已存策略优先于部署参数，待补传数据保留', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tle-policy-restart-'));
  const path = join(dir, 'state.db');
  const start = async () => {
    const db = openDb(path);
    const saved = new DataPolicyRepo(db).read();
    const history = new ValueHistory(db, saved ? { maxRows: saved.config.historyMaxRows,
      minGapSec: saved.config.historyMinGapSec } : limitsFromEnv({ EDGE_HISTORY_MAX_ROWS: '4321' }));
    const spool = await Spool.open({ dir: join(dir, 'spool'),
      maxBytes: saved?.config.spoolMaxBytes ?? 16 * 1024 * 1024,
      fullPolicy: saved?.config.spoolFullPolicy ?? 'stop-accepting' });
    const drainer = new SpoolDrainer({ spool, ready: () => false, send: async () => {},
      ratePerSec: saved?.config.replayRatePerSec ?? 32 });
    return { db, spool, service: new DataPolicyService({ db, history, spool, drainer }),
      close: async () => { await spool.close(); db.close(); } };
  };
  let current: Awaited<ReturnType<typeof start>> | undefined;
  try {
    current = await start();
    const initial = await current.service.get();
    assert.equal(initial.config.historyMaxRows, 4321);
    await current.spool.enqueue({ keep: 'offline data' });
    const config = { ...initial.config, historyMaxRows: 9000, historyMinGapSec: 12,
      spoolMaxBytes: 32 * 1024 * 1024, replayRatePerSec: 99 };
    await current.service.save({ expectedRevision: 0, config }, 'admin');
    await current.close(); current = undefined;
    current = await start();
    const reopened = await current.service.get();
    assert.deepEqual(reopened.config, config);
    assert.equal(reopened.revision, 1);
    assert.equal(reopened.usage.spoolPending, 1);
    assert.deepEqual(reopened.effective, { ...config, replayRunning: false });
    const received: unknown[] = [];
    await current.spool.replay(async (p) => { received.push(p); });
    assert.deepEqual(received, [{ keep: 'offline data' }]);
  } finally { await current?.close(); await rm(dir, { recursive: true, force: true }); }
});
