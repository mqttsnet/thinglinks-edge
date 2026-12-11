import { recordAudit, type Db } from '../../db.ts';
import { DataPolicyError, parseDataPolicy, type DataPolicyConfig, type SavedDataPolicy } from './types.ts';

/** Persistence and optimistic revision checks; no filesystem or collection side effects. */
export class DataPolicyRepo {
  #db: Db;
  constructor(db: Db) { this.#db = db; }

  read(): SavedDataPolicy | undefined {
    const row = this.#db.prepare('SELECT revision, config_json, updated_at, updated_by FROM system_data_policy WHERE id = 1')
      .get() as { revision: number; config_json: string; updated_at: string; updated_by: string } | undefined;
    if (!row) return undefined;
    return { revision: row.revision, config: parseDataPolicy(JSON.parse(row.config_json)),
      updatedAt: row.updated_at, updatedBy: row.updated_by };
  }

  save(config: DataPolicyConfig, expectedRevision: number, actor: string, before: DataPolicyConfig): SavedDataPolicy {
    return this.#db.transaction(() => {
      const previous = this.read();
      if ((previous?.revision ?? 0) !== expectedRevision) {
        throw new DataPolicyError('数据策略已被其他管理员修改，请刷新后重新确认', 'revision_conflict', 409);
      }
      const next = { revision: expectedRevision + 1, config,
        updatedAt: new Date().toISOString(), updatedBy: actor };
      this.#db.prepare(`INSERT INTO system_data_policy (id, revision, config_json, updated_at, updated_by)
        VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET revision = excluded.revision,
        config_json = excluded.config_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
        .run(next.revision, JSON.stringify(config), next.updatedAt, actor);
      recordAudit(this.#db, { actor, action: 'data-policy-save', target: 'system', result: 'ok',
        detail: JSON.stringify({ revision: next.revision, before: previous?.config ?? before, after: config }) });
      return next;
    }).immediate();
  }
}
