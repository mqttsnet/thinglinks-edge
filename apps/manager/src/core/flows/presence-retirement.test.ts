import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deployedObserverFilter } from './presence-retirement.ts';
import { presenceFlow, presenceObserverDevice } from './templates/presence-flow.ts';
import { appendFlows } from './merge.ts';
import { renderBuiltinTemplate } from './templates/catalog.ts';
import type { FlowNode } from './types.ts';

const observer = (nodeId: string, id: string): FlowNode => ({
  ...presenceFlow({ nodeId, serviceCode: 'telemetry', protocol: 'bacnet', sourceIds: ['client'], failureWindowMs: 10000 })
    .find(node => node.id === 'presence')!, id,
});

test('generated presence functions name the device they observe; other functions do not', () => {
  assert.equal(presenceObserverDevice(observer('ahu-1', 'p')), 'ahu-1');
  const recipe = renderBuiltinTemplate('builtin:udp', { nodeId: 'meter', serviceCode: 'telemetry', port: 16001 })!;
  const copied = appendFlows([], recipe.flows, id => `x-${id}`);
  assert.deepEqual(copied.flatMap(node => presenceObserverDevice(node) ?? []), ['meter'], 'exactly one collector per rendered template');
  for (const node of [
    { id: 'f', type: 'function', func: 'const config={"nodeId":"spoof"};\nreturn msg;' },
    { id: 'f', type: 'function', func: 'const config={broken;\n/api/edge/observers/' },
    { id: 'f', type: 'change', func: observer('x', 'f')['func'] },
    { id: 'f', type: 'function' },
  ] as FlowNode[]) assert.equal(presenceObserverDevice(node), undefined);
});

test('deploy filter retires removed, reassigned and lapsed absent collectors but never a deployed one', () => {
  const before: FlowNode[] = [{ id: 'kept', type: 'tab' }, observer('ahu-1', 'removed'), observer('ahu-1', 'moved'), observer('ahu-1', 'same')];
  const after: FlowNode[] = [{ id: 'kept', type: 'tab' }, observer('ahu-2', 'moved'), observer('ahu-1', 'same'), observer('ahu-3', 'added')];
  const retire = deployedObserverFilter(before, after);
  const live = (observerId: string, nodeId = 'ahu-1') => retire({ nodeId, observerId, live: true });
  assert.equal(live('removed'), true, 'removed by this deploy');
  assert.equal(live('moved'), true, 'node now observes another device');
  assert.equal(live('moved', 'ahu-2'), false);
  assert.equal(live('same'), false);
  assert.equal(live('added', 'ahu-3'), false, 'a new collector may register before retirement runs');
  assert.equal(live('kept'), false, 'a deployed non-presence node id is not judged');
  assert.equal(live('runtime-only'), false, 'a live id unknown to both graphs may be a runtime copy');
  assert.equal(retire({ nodeId: 'ahu-1', observerId: 'runtime-only', live: false }), true, 'a lapsed absent collector is stale');
  assert.equal(retire({ nodeId: 'ahu-1', observerId: 'same', live: false }), false, 'a deployed collector may renew later');
  const unknownBefore = deployedObserverFilter(null, after);
  assert.equal(unknownBefore({ nodeId: 'ahu-1', observerId: 'removed', live: true }), false, 'without the previous graph only lapsed ids retire');
  assert.equal(unknownBefore({ nodeId: 'ahu-1', observerId: 'moved', live: true }), true);
});
