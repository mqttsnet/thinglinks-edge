import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeCodeCommand, clientConfig, expiryAt, issueProblem, tokenStatus } from './agent-tokens.ts';
import type { AgentTokenRecord } from '../../api/agents-api.ts';

const base: AgentTokenRecord = {
  id: '0123456789abcdef', name: 'assistant', scopes: ['field:read'], instanceIds: ['a'], ratePerMinute: 60,
  createdBy: 'admin', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null, lastUsedAt: null, revokedAt: null, revokedBy: null,
};
const now = Date.parse('2026-12-08T00:00:00Z');

test('status: revoked wins over expired, expiry is compared to now', () => {
  assert.equal(tokenStatus(base, now), 'active');
  assert.equal(tokenStatus({ ...base, expiresAt: '2026-12-07T23:59:59Z' }, now), 'expired');
  assert.equal(tokenStatus({ ...base, expiresAt: '2026-12-09T00:00:00Z' }, now), 'active');
  assert.equal(tokenStatus({ ...base, expiresAt: '2026-12-07T00:00:00Z', revokedAt: '2026-12-06T00:00:00Z' }, now), 'revoked');
});

test('expiry choices become absolute timestamps; never means null', () => {
  assert.equal(expiryAt('never', now), null);
  assert.equal(expiryAt('30d', now), '2027-01-07T00:00:00.000Z');
  assert.equal(expiryAt('365d', now), '2027-12-08T00:00:00.000Z');
});

test('issue form problems are reported before the request is sent', () => {
  const ok = { name: ' assistant ', scopes: ['field:read'], instanceIds: ['a'], ratePerMinute: 60 };
  assert.equal(issueProblem(ok), undefined);
  assert.equal(issueProblem({ ...ok, name: '  ' }), 'name');
  assert.equal(issueProblem({ ...ok, scopes: [] }), 'scopes');
  assert.equal(issueProblem({ ...ok, instanceIds: [] }), 'instances');
  assert.equal(issueProblem({ ...ok, ratePerMinute: 0 }), 'rate');
  assert.equal(issueProblem({ ...ok, ratePerMinute: 601 }), 'rate');
  assert.equal(issueProblem({ ...ok, ratePerMinute: null }), 'rate');
});

test('client snippets carry the endpoint and the bearer token verbatim', () => {
  const endpoint = 'https://gw.example.com/edge/api/mcp';
  const config = JSON.parse(clientConfig(endpoint, 'tle_x_y'));
  assert.deepEqual(config, { mcpServers: { 'thinglinks-edge': { type: 'http', url: endpoint, headers: { Authorization: 'Bearer tle_x_y' } } } });
  assert.equal(claudeCodeCommand(endpoint, 'tle_x_y'),
    `claude mcp add --transport http thinglinks-edge ${endpoint} --header "Authorization: Bearer tle_x_y"`);
});
