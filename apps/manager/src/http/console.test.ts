import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerConsole } from './console.ts';
import type { EdgeConfig } from '../core/config.ts';

test('the console page cannot be framed by another page and declares its content type strictly', async () => {
  const webRoot = mkdtempSync(join(tmpdir(), 'tle-console-'));
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><html><head></head><body></body></html>');
  const app = Fastify();
  registerConsole(app, { basePath: '' } as EdgeConfig, webRoot);
  try {
    for (const url of ['/', '/instances']) {
      const res = await app.inject({ url });
      assert.equal(res.statusCode, 200, url);
      assert.equal(res.headers['x-frame-options'], 'DENY', url);
      assert.equal(res.headers['content-security-policy'], "frame-ancestors 'none'", url);
      assert.equal(res.headers['x-content-type-options'], 'nosniff', url);
      assert.equal(res.headers['referrer-policy'], 'same-origin', url);
    }
  } finally {
    await app.close();
    rmSync(webRoot, { recursive: true, force: true });
  }
});
