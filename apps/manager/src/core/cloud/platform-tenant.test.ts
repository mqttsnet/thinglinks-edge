import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrate } from '../db.ts';
import { deriveKey } from '../auth/crypto.ts';
import { CloudConfigRepo } from './config-repo.ts';
import { PLATFORM_TENANT_SCHEMA } from './platform-tenant-schema.ts';
import { PlatformTenantError, PlatformTenantStore } from './platform-tenant.ts';

const KEY = deriveKey('test-master', 'salt');

function migrateLegacy(clientId?: string, seed?: (db: Database.Database) => void) {
  const db = new Database(':memory:');
  migrate(db, 25);
  if (clientId !== undefined) {
    db.prepare(`INSERT INTO cloud_config (
      id, enabled, broker_url, client_id, device_identification, username,
      password_enc, cipher_flag, sign_key_enc, encrypt_key_enc, encrypt_vector_enc,
      protocol_version, qos, updated_at, updated_by
    ) VALUES (1, 1, 'mqtt://test-only.invalid:1883', ?, 'gateway', 'gateway', '', 0, '', '', '', 'v1', 1, datetime('now'), 'legacy-user')`).run(clientId);
  }
  seed?.(db);
  db.exec(PLATFORM_TENANT_SCHEMA);
  return db;
}

test('new deployments retain unconfigured tenant state without assuming tenant 1', () => {
  const db = migrateLegacy();
  assert.deepEqual(new PlatformTenantStore(db).settings(), { tenantId: null, bound: false, source: 'unconfigured' });
  db.close();
});

test('legacy migration preserves exact registered client and large tenant ID', () => {
  for (const tenantId of ['1', '9007199254740993', '9223372036854775807']) {
    const clientId = `factory-client@${tenantId}`;
    const db = migrateLegacy(clientId);
    const repo = new CloudConfigRepo(db, KEY);
    assert.deepEqual(repo.tenantSettings(), { tenantId, bound: true, source: 'legacy' });
    assert.equal(repo.get()?.clientId, clientId);
    assert.equal(repo.getRedacted()?.tenantId, tenantId);
    db.close();
  }
});

test('ambiguous legacy tenant remains quarantined after Cloud connection is cleared', () => {
  for (const clientId of ['client', 'client@tenant', 'client@0', 'client@01', 'client@-1', '@1', 'client@@1', 'client@9223372036854775808', 'client @1', 'client@1 ', 'client\u00a0@1', 'client@1\0hidden']) {
    const db = migrateLegacy(clientId);
    const repo = new CloudConfigRepo(db, KEY);
    assert.deepEqual(repo.tenantSettings(), { tenantId: null, bound: false, source: 'unresolved' }, clientId);
    assert.throws(() => repo.get(), PlatformTenantError);
    assert.throws(() => repo.getRedacted(), PlatformTenantError);
    assert.throws(() => repo.getCloudTenantHeaders(), PlatformTenantError);
    repo.clear();
    assert.throws(() => repo.save({
      tenantId: '1', enabled: true, brokerUrl: 'mqtt://test-only.invalid:1883', clientId: 'client@1',
      deviceIdentification: 'gateway', username: 'gateway', cipherFlag: 0, signKey: 'test-only-sign-key',
    }, 'admin'), (error: unknown) => error instanceof PlatformTenantError && error.code === 'unresolved');
    assert.equal(repo.get(), undefined);
    assert.equal(repo.tenantSettings().source, 'unresolved');
    db.close();
  }
});

test('persisted Cloud client mismatch fails closed even on a read path', () => {
  const db = migrateLegacy('client@1');
  const repo = new CloudConfigRepo(db, KEY);
  db.prepare('UPDATE cloud_config SET client_id = ?').run('client@2');
  assert.throws(() => repo.get(), (error: unknown) => error instanceof PlatformTenantError && error.code === 'mismatch');
  assert.throws(() => repo.getRedacted(), PlatformTenantError);
  db.close();
});

const RETAINED_INSTANCE = `INSERT INTO instance (id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret)
  VALUES ('retained','Retained instance','test-image',128,0.5,'/red','test-only')`;

test('cleared legacy connection cannot let a new tenant inherit retained deployment state', () => {
  // Each Cloud-specific trace also sits beside a local instance: local state must not dilute the evidence.
  const seeds = [
    "INSERT INTO cloud_command_gateway(gateway_id) VALUES ('retained-gateway')",
    "INSERT INTO cloud_presence(gateway_id,instance_id,device_id) VALUES ('retained-gateway','retained','device')",
    "INSERT INTO system_alert_event(id,incident_id,kind,source,phase,message,occurred_at,delivery) VALUES ('pending','incident','cloud','gateway','triggered','pending event',1,'pending')",
    "INSERT INTO system_alert_event(id,incident_id,kind,source,phase,message,occurred_at,delivery) VALUES ('published','incident','cloud','gateway','triggered','published event',1,'published')",
    "INSERT INTO audit(actor,action,result) VALUES ('admin','cloud-config','ok')",
    "INSERT INTO system_alert_config(id,revision,config_json) VALUES (1,1,'{\"cloud\":{\"enabled\":true}}')",
    "INSERT INTO cloud_outage(started_at) VALUES ('2026-01-01')",
  ];
  for (const seed of seeds) {
    const tables = ['instance', 'cloud_command_gateway', 'cloud_presence', 'system_alert_event', 'audit', 'system_alert_config', 'cloud_outage'];
    let before: unknown[] = [];
    const db = migrateLegacy('old-client@1', old => {
      old.exec(RETAINED_INSTANCE);
      old.exec(seed);
      old.exec('DELETE FROM cloud_config');
      before = tables.map(table => old.prepare(`SELECT * FROM ${table}`).all());
    });
    try {
      const repo = new CloudConfigRepo(db, KEY);
      assert.deepEqual(repo.tenantSettings(), { tenantId: null, bound: false, source: 'unresolved' }, seed);
      repo.clear();
      repo.checkSpoolOwnership(12);
      assert.throws(() => new PlatformTenantStore(db).bind('2', 'admin'), /无法确认/);
      assert.equal(repo.tenantSettings().source, 'unresolved');
      assert.deepEqual(tables.map(table => db.prepare(`SELECT * FROM ${table}`).all()), before, 'retained state must not be deleted or rewritten');
    } finally { db.close(); }
  }
});

test('local instances, field data and command declarations alone do not imply Cloud ownership', () => {
  // Instances register field data and declare commands through local Manager routes whether or not Cloud exists.
  const seeds = [
    '',
    "INSERT INTO field_device (instance_id,node_id,name) VALUES ('retained','plc','PLC')",
    "INSERT INTO field_tag (instance_id,node_id,tag_id) VALUES ('retained','plc','temperature')",
    "INSERT INTO field_value_history (instance_id,node_id,tag_id,at,value) VALUES ('retained','plc','temperature','2026-01-01T00:00:00Z','21.5')",
    "INSERT INTO cloud_command_binding (instance_id,consumer_id,node_id,service_code,commands_json,last_seen) VALUES ('retained','consumer','plc','svc','[]',1)",
  ];
  const tables = ['instance', 'field_device', 'field_tag', 'field_value_history', 'cloud_command_binding'];
  for (const seed of seeds) {
    let before: unknown[] = [];
    const db = migrateLegacy(undefined, old => {
      old.exec(RETAINED_INSTANCE);
      old.exec(seed);
      before = tables.map(table => old.prepare(`SELECT * FROM ${table}`).all());
    });
    try {
      const repo = new CloudConfigRepo(db, KEY);
      assert.deepEqual(repo.tenantSettings(), { tenantId: null, bound: false, source: 'unconfigured' }, seed);
      // Before v26, ingest spooled every batch while Cloud was unconfigured; that backlog belongs to this deployment.
      repo.checkSpoolOwnership(12);
      assert.equal(repo.tenantSettings().source, 'unconfigured', seed);
      new PlatformTenantStore(db).bind('2', 'admin');
      assert.deepEqual(repo.tenantSettings(), { tenantId: '2', bound: true, source: 'manual' }, seed);
      assert.throws(() => new PlatformTenantStore(db).bind('3', 'admin'), /固定绑定/);
      assert.deepEqual(tables.map(table => db.prepare(`SELECT * FROM ${table}`).all()), before, 'retained state must not be deleted or rewritten');
    } finally { db.close(); }
  }
});

test('local-only alerts and failed Cloud validation do not imply legacy Cloud ownership', () => {
  const db = migrateLegacy(undefined, old => old.exec(`
    INSERT INTO audit(actor,action,result) VALUES ('admin','cloud-config','fail');
    INSERT INTO system_alert_event(id,incident_id,kind,source,phase,message,occurred_at,delivery)
      VALUES ('local','incident','cloud','gateway','triggered','local event',1,'local');
  `));
  try {
    assert.equal(new CloudConfigRepo(db, KEY).tenantSettings().source, 'unconfigured');
  } finally { db.close(); }
});

test('first legacy spool check reserves unknown ownership and preserves pending records', () => {
  const db = migrateLegacy();
  try {
    const repo = new CloudConfigRepo(db, KEY);
    repo.checkSpoolOwnership(12);
    assert.deepEqual(repo.tenantSettings(), { tenantId: null, bound: false, source: 'unresolved' });
    repo.checkSpoolOwnership(0);
    assert.equal(repo.tenantSettings().source, 'unresolved');
    assert.throws(() => new PlatformTenantStore(db).bind('2', 'admin'), /无法确认/);
    assert.equal((db.prepare('SELECT checked FROM platform_tenant_bootstrap WHERE id=1').get() as { checked: number }).checked, 1);
  } finally { db.close(); }
});

test('a fresh checked installation may collect offline data before its first tenant binding', () => {
  const db = migrateLegacy();
  try {
    const first = new CloudConfigRepo(db, KEY);
    first.checkSpoolOwnership(0);
    const nextStartup = new CloudConfigRepo(db, KEY);
    nextStartup.checkSpoolOwnership(12);
    assert.equal(nextStartup.tenantSettings().source, 'unconfigured');
    new PlatformTenantStore(db).bind('2', 'admin');
    assert.equal(nextStartup.tenantSettings().tenantId, '2');
  } finally { db.close(); }
});

test('initial spool ownership check preserves a known legacy tenant', () => {
  const db = migrateLegacy('gateway@9007199254740993');
  try {
    const repo = new CloudConfigRepo(db, KEY);
    repo.checkSpoolOwnership(12);
    assert.deepEqual(repo.tenantSettings(), { tenantId: '9007199254740993', bound: true, source: 'legacy' });
  } finally { db.close(); }
});

test('invalid pending counts cannot consume the one-time ownership check', () => {
  const db = migrateLegacy();
  try {
    const repo = new CloudConfigRepo(db, KEY);
    for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => repo.checkSpoolOwnership(invalid), PlatformTenantError);
    }
    repo.checkSpoolOwnership(1);
    assert.equal(repo.tenantSettings().source, 'unresolved');
  } finally { db.close(); }
});

test('ownership reservation and completed-check marker roll back together on database failure', () => {
  const db = migrateLegacy();
  try {
    db.exec("CREATE TRIGGER reject_tenant_check BEFORE UPDATE ON platform_tenant_bootstrap BEGIN SELECT RAISE(ABORT, 'fixture check failure'); END;");
    const repo = new CloudConfigRepo(db, KEY);
    assert.throws(() => repo.checkSpoolOwnership(12), /fixture check failure/);
    assert.equal(repo.tenantSettings().source, 'unconfigured');
    assert.equal((db.prepare('SELECT checked FROM platform_tenant_bootstrap WHERE id=1').get() as { checked: number }).checked, 0);
    db.exec('DROP TRIGGER reject_tenant_check');
    repo.checkSpoolOwnership(12);
    assert.equal(repo.tenantSettings().source, 'unresolved');
  } finally { db.close(); }
});
