import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Spool } from './spool.ts';

test('startup ownership checks can read durable pending count without capacity scans', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tle-tenant-pending-'));
  let spool = await Spool.open({ dir, fullPolicy: 'stop-accepting' });
  try {
    assert.equal(spool.pendingCount, 0);
    await spool.enqueue({ devices: [] });
    assert.equal(spool.pendingCount, 1);
    await spool.close();
    spool = await Spool.open({ dir, fullPolicy: 'stop-accepting' });
    assert.equal(spool.pendingCount, 1);
    await spool.replay(async () => {});
    assert.equal(spool.pendingCount, 0);
  } finally { await spool.close(); await rm(dir, { recursive: true, force: true }); }
});
