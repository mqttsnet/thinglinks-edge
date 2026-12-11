import type { ModbusPointPlan } from '../../../../api/types.ts';
import { t } from '../../../../i18n/index.ts';
export interface SamplePlanState { plan: ModbusPointPlan | null; pending: boolean; error: string }
/** A context reset owns both the request epoch and its visible pending state. */
export function createSamplePlan(load: (instanceId: string, request: Record<string, unknown>) => Promise<ModbusPointPlan>, changed: (state: SamplePlanState) => void = () => {}) {
  let epoch = 0, state: SamplePlanState = { plan: null, pending: false, error: '' };
  function update(patch: Partial<SamplePlanState>) { state = { ...state, ...patch }; changed(state); }
  function reset() { epoch++; update({ plan: null, pending: false, error: '' }); }
  async function request(instanceId: string, input: Record<string, unknown>): Promise<ModbusPointPlan | null> {
    if (state.pending) return null;
    const ticket = ++epoch; update({ plan: null, pending: true, error: '' });
    try {
      const plan = await load(instanceId, input);
      if (ticket !== epoch) return null;
      update({ plan }); return plan;
    } catch (error) {
      if (ticket === epoch) update({ error: error instanceof Error ? error.message : t('protocols.sample.planFailed') });
      return null;
    } finally { if (ticket === epoch) update({ pending: false }); }
  }
  return { get state() { return state; }, reset, load: request };
}
