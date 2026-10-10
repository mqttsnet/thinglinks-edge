import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { openDb } from '../../core/db.ts';
import { AlertsService } from '../../core/system/alerts/service.ts';
import { ALERTS_SCHEMA } from '../../core/system/alerts/schema.ts';
import { registerSystemAlerts } from './alerts.ts';
import type { HttpContext } from '../context.ts';

test('system alert endpoints require global management authorization and mutation CSRF; reject invalid pagination/config', async () => {
  const db = openDb(':memory:');
  if (!db.prepare("SELECT name FROM sqlite_master WHERE name='system_alert_config'").get()) db.exec(ALERTS_SCHEMA);
  const service = new AlertsService(db, { sample: async () => ({ cloud: null, diskPercent: null, spool: null, instances: null, certificates: null }) });
  const app = Fastify();
  const guarded: unknown[] = [];
  registerSystemAlerts(app, { config: { basePath: '' }, guard: (req: any, reply: any, options: any) => {
    guarded.push(options);
    if (req.headers['x-user'] !== 'admin') { reply.code(403).send({ error: 'forbidden' }); return undefined; }
    if (options.csrf && req.headers['x-csrf'] !== 'ok') { reply.code(403).send({ error: 'csrf' }); return undefined; }
    return { username: 'admin' };
  } } as HttpContext, service);
  try {
    assert.equal((await app.inject('/api/system/alerts/config')).statusCode, 403);
    const headers = { 'x-user': 'admin', 'x-csrf': 'ok' };
    const config = await app.inject({ url: '/api/system/alerts/config', headers });
    assert.equal(config.statusCode, 200);
    assert.equal((await app.inject({ method: 'PUT', url: '/api/system/alerts/config', headers: { 'x-user': 'admin' }, payload: config.json() })).statusCode, 403);
    assert.equal((await app.inject({ method: 'PUT', url: '/api/system/alerts/config', headers, payload: { ...config.json<Record<string, unknown>>(), diskPercent: 95 } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'PUT', url: '/api/system/alerts/config', headers, payload: config.json() })).statusCode, 409);
    for (const query of ['limit=0', 'limit=201', 'limit=abc', 'before=-1', 'extra=true']) assert.equal((await app.inject({ url: `/api/system/alerts/events?${query}`, headers })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/api/system/alerts/test', headers, payload: { device: 'other' } })).statusCode, 400);
    const event = await app.inject({ method: 'POST', url: '/api/system/alerts/test', headers, payload: {} });
    assert.equal(event.statusCode, 202); assert.equal(event.json().delivery, 'local');
    assert.ok(guarded.every((value: any) => value.need === 'system:manage'));
  } finally { await app.close(); db.close(); }
});
