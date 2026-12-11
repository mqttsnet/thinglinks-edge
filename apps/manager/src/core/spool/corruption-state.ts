import type Database from 'better-sqlite3';
import type { SegmentCorruptionInfo } from './segment-log.ts';

export interface SpoolCorruption extends SegmentCorruptionInfo { detectedAt: string }

/** Every known damaged segment survives restart; UI exposes the earliest blocker. */
export class CorruptionState {
  readonly #records = new Map<number, SpoolCorruption>();
  readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS corruption (
      segment INTEGER PRIMARY KEY, offset INTEGER NOT NULL,
      reason TEXT NOT NULL, segment_bytes INTEGER NOT NULL, detected_at TEXT NOT NULL)`);
    const rows = db.prepare('SELECT segment, offset, reason, segment_bytes AS segmentBytes, detected_at AS detectedAt FROM corruption').all() as SpoolCorruption[];
    for (const row of rows) this.#records.set(row.segment, row);
  }
  get current(): SpoolCorruption | null {
    const first = [...this.#records.values()].sort((a, b) => a.segment - b.segment)[0];
    return first ? { ...first } : null;
  }
  record(info: SegmentCorruptionInfo): void {
    const previous = this.#records.get(info.segment);
    const earlier = !previous || info.offset < previous.offset;
    const next: SpoolCorruption = {
      segment: info.segment,
      offset: earlier ? info.offset : previous.offset,
      reason: earlier ? info.reason : previous.reason,
      segmentBytes: Math.max(previous?.segmentBytes ?? 0, info.segmentBytes),
      detectedAt: previous?.detectedAt ?? new Date().toISOString(),
    };
    if (previous && JSON.stringify(previous) === JSON.stringify(next)) return;
    // Keep the protection in memory even if the index itself cannot be written.
    this.#records.set(next.segment, next);
    this.db.prepare(`INSERT INTO corruption(segment,offset,reason,segment_bytes,detected_at)
      VALUES(?,?,?,?,?) ON CONFLICT(segment) DO UPDATE SET offset=excluded.offset,
      reason=excluded.reason, segment_bytes=excluded.segment_bytes,
      detected_at=excluded.detected_at`).run(next.segment, next.offset, next.reason, next.segmentBytes, next.detectedAt);
  }
  clear(segment: number): void {
    this.db.prepare('DELETE FROM corruption WHERE segment=?').run(segment);
    this.#records.delete(segment);
  }
}

export function corruptionMessage(info: SpoolCorruption): string {
  return `缓存损坏：分段 ${String(info.segment).padStart(8, '0')}.seg，偏移 ${info.offset}（${info.reason}）。`
    + '原文件已保留，补传不会越过损坏位置；请停止 Manager 后核验并恢复原文件，不能删段或截断绕过。';
}
