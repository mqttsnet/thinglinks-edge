export interface CountSegment { label: string; value: number; color: string }
export interface ShareSlice extends CountSegment { fraction: number; offset: number }

/** Null is unknown, a valid all-zero set is empty; neither is drawn as a completed bar. */
export function shareModel(values: CountSegment[] | null | undefined): {
  state: 'unknown' | 'empty' | 'ready'; total: number | null; slices: ShareSlice[];
} {
  if (!values || values.some((item) => !Number.isFinite(item.value) || item.value < 0)) return { state: 'unknown', total: null, slices: [] };
  const total = values.reduce((sum, item) => sum + item.value, 0);
  if (!Number.isFinite(total)) return { state: 'unknown', total: null, slices: [] };
  if (total === 0) return { state: 'empty', total, slices: [] };
  let offset = 0;
  const slices = values.filter((item) => item.value > 0).map((item) => {
    const fraction = item.value / total;
    const slice = { ...item, fraction, offset };
    offset += fraction;
    return slice;
  });
  return { state: 'ready', total, slices };
}

export type MeterLevel = 'normal' | 'warn' | 'high';
export interface Meter { value: number; fill: number; level: MeterLevel; clipped: boolean }

/** A percentage bar on a fixed 0..100 scale: keep the real reading, cap only the drawing, never invent a zero. */
export function meterModel(value: number | null | undefined): Meter | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return null;
  const level: MeterLevel = value >= 95 ? 'high' : value >= 80 ? 'warn' : 'normal';
  return { value, fill: Math.min(value, 100), level, clipped: value > 100 };
}
