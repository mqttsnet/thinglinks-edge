/**
 * 已发布的迁移只增不改（released-migrations.txt）。
 *
 * 库里只存一个整数版本号：已发布的迁移被原地改掉（包括 db.ts 引入的各领域 schema 常量），
 * 跑过旧语句的现场库与代码就此分叉，运行期没有任何办法察觉。这里按 sha256 锁住每条已发布语句。
 * 规则与 scripts/release/migrations.mjs 相同；那份脚本另有 --all / --record，供发版使用。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { MIGRATIONS, SCHEMA_VERSION } from './db.ts';

const LINE = /^v(\d+)\s+([0-9a-f]{64})\s+(\S+)\s+\S/;

function released() {
  const text = readFileSync(new URL('./released-migrations.txt', import.meta.url), 'utf8');
  return text.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#')).map((line) => {
    const match = LINE.exec(line);
    assert.ok(match, `released-migrations.txt: unreadable line "${line}"`);
    return { version: Number(match[1]), sha256: match[2]!, release: match[3]! };
  });
}

const sha256 = (sql: string) => createHash('sha256').update(sql, 'utf8').digest('hex');

test('released migrations are listed oldest first, from v1, with no gaps', () => {
  const entries = released();
  assert.ok(entries.length > 0, 'released-migrations.txt lists what published images ship');
  assert.deepEqual(entries.map((entry) => entry.version), entries.map((_, index) => index + 1));
});

test('a released migration never disappears; unreleased ones only follow the last released one', () => {
  const entries = released();
  assert.equal(SCHEMA_VERSION, MIGRATIONS.length);
  for (const { version, release } of entries) {
    assert.ok(version <= MIGRATIONS.length, `v${version} shipped in ${release}: never delete or renumber a released migration`);
  }
});

test('a released migration never changes: its SQL still hashes to the recorded digest', () => {
  for (const { version, sha256: recorded, release } of released()) {
    const sql = MIGRATIONS[version - 1];
    assert.ok(sql !== undefined, `v${version} is missing`);
    assert.equal(sha256(sql), recorded, `v${version} shipped in ${release} and databases have run it: change the schema `
      + 'with a new migration instead. If db.ts did not change, a schema constant it imports did; restore that.');
  }
});
