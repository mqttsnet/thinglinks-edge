export interface CountSegment { label: string; value: number; color: string }
export interface RingArc extends CountSegment { fraction: number; offset: number }

/** Null is unknown, a valid all-zero set is empty; neither is a completed ring. */
export function ringModel(values: CountSegment[] | null | undefined): {
  state: 'unknown' | 'empty' | 'ready'; total: number | null; arcs: RingArc[];
} {
  if (!values || values.some((item) => !Number.isFinite(item.value) || item.value < 0)) return { state: 'unknown', total: null, arcs: [] };
  const total = values.reduce((sum, item) => sum + item.value, 0);
  if (!Number.isFinite(total)) return { state: 'unknown', total: null, arcs: [] };
  if (total === 0) return { state: 'empty', total, arcs: [] };
  let offset = 0;
  const arcs = values.filter((item) => item.value > 0).map((item) => {
    const fraction = item.value / total;
    const arc = { ...item, fraction, offset };
    offset += fraction;
    return arc;
  });
  return { state: 'ready', total, arcs };
}

export interface RadarPoint { x: number; y: number; value: number; clipped: boolean }
/** Draw a fixed 0..100 scale, preserve real values and do not close a partial polygon. */
export function radarModel(values: ReadonlyArray<number | null | undefined>) {
  const points: Array<RadarPoint | null> = Array.from({ length: 4 }, (_, index) => {
    const value = values[index];
    if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return null;
    const angle = (index * Math.PI / 2) - Math.PI / 2;
    const radius = Math.min(value, 100) * 0.84;
    return { x: 160 + Math.cos(angle) * radius, y: 120 + Math.sin(angle) * radius, value, clipped: value > 100 };
  });
  const polygon = points.every((point): point is RadarPoint => point !== null)
    ? points.map((point) => `${point.x},${point.y}`).join(' ') : null;
  return { points, polygon, clipped: points.some((point) => point?.clipped) };
}
