import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../db.ts';
import { PlatformTenantStore } from './platform-tenant.ts';

function legacy(clientId?: string) {
  const db = new Database(':memory:');
  migrate(db, 25);
  if (clientId !== undefined) db.prepare(`INSERT INTO cloud_config
    (id,enabled,broker_url,client_id,device_identification)
    VALUES (1,0,'mqtt://fixture.invalid',?,'gateway')`).run(clientId);
  return db;
}

test('v26 preserves a disabled legacy tenant exactly and never rebinds after clearing Cloud', () => {
  const db = legacy('registered-client@9007199254740993');
  try {
    assert.equal(migrate(db), 31);
    const tenant = new PlatformTenantStore(db);
    assert.deepEqual(tenant.settings(), { tenantId: '9007199254740993', bound: true, source: 'legacy' });
    db.prepare('DELETE FROM cloud_config').run();
    assert.equal(migrate(db), 31);
    assert.throws(() => tenant.bind('2', 'admin'), /固定绑定/);
    assert.equal(tenant.requireTenantId(), '9007199254740993');
  } finally { db.close(); }
});

test('1.0.1 (v5) upgrade: local instances alone stay bindable; an audited Cloud save stays quarantined', () => {
  for (const cloudAudit of [false, true]) {
    const db = new Database(':memory:');
    try {
      migrate(db, 5);
      db.exec(`INSERT INTO instance (id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret)
          VALUES ('line-a','Line A','test-image',128,0.5,'/red','test-only');
        INSERT INTO field_device (instance_id,node_id,name) VALUES ('line-a','plc-1','PLC 1');
        INSERT INTO field_tag (instance_id,node_id,tag_id) VALUES ('line-a','plc-1','temperature');`);
      // The cloud_config row is gone either way; a pre-v26 save or clear left only this audit record.
      if (cloudAudit) db.exec("INSERT INTO audit (actor,action,target,result) VALUES ('admin','cloud-config','cleared','ok')");
      migrate(db);
      const tenant = new PlatformTenantStore(db);
      tenant.checkSpoolOwnership(12);
      if (cloudAudit) {
        assert.equal(tenant.settings().source, 'unresolved');
        assert.throws(() => tenant.bind('2', 'admin'), /无法确认/);
      } else {
        assert.equal(tenant.settings().source, 'unconfigured');
        tenant.bind('2', 'admin');
        assert.deepEqual(tenant.settings(), { tenantId: '2', bound: true, source: 'manual' });
        assert.throws(() => tenant.bind('3', 'admin'), /固定绑定/);
      }
    } finally { db.close(); }
  }
});

test('v26 new deployment is unbound; unresolvable legacy identity cannot inherit a new tenant', () => {
  for (const clientId of [undefined, 'no-suffix', 'client@not-a-number', 'client@9223372036854775808']) {
    const db = legacy(clientId);
    try {
      migrate(db);
      const tenant = new PlatformTenantStore(db);
      assert.deepEqual(tenant.settings(), { tenantId: null, bound: false, source: clientId === undefined ? 'unconfigured' : 'unresolved' });
      if (clientId !== undefined) {
        db.prepare('DELETE FROM cloud_config').run();
        assert.throws(() => tenant.bind('1', 'admin'), /无法确认/);
      }
    } finally { db.close(); }
  }
});
