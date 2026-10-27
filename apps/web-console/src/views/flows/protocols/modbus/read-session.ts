import type { ModbusReadConnection, ProtocolReadTask } from '../../../../api/types.ts';
import { createReadSession, type ReadPort, type ReadState } from '../shared/sample-session.ts';
export { diagnosticRunning } from '../shared/sample-session.ts';
export type ModbusReadPort = ReadPort<ProtocolReadTask, ModbusReadConnection>;
export type ModbusReadState = ReadState<ProtocolReadTask>;
export function createModbusReadSession(port: ModbusReadPort, changed: (state: ModbusReadState) => void = () => {}) {
  return createReadSession(port, changed, task => ['modbus-tcp', 'modbus-points', 's7', 'opcua'].includes(task.protocol));
}
