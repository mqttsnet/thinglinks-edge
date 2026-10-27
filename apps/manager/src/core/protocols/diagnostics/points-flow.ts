import { host } from '../../flows/templates/builtin/common.ts';
import { buildModbusPointPlan, type ModbusPointPlan } from '../../flows/templates/modbus-point-plan.ts';
import { modbusPointReadDurationMs, modbusPointRoundProgram } from '../../flows/templates/modbus-point-acquisition.ts';
import { decodeModbusPointGroup } from '../../flows/templates/modbus-point-transform.ts';
import { DiagnosticError, type ModbusPointsDiagnosticConnection, type ModbusPointsDiagnosticResult, type ModbusPointsDiagnosticBlock } from './types.ts';
import { buildModbusDiagnosticFlow, modbusDiagnosticFingerprint } from './modbus-flow.ts';
import { diagnosticControllerInitial, diagnosticControllerProgram } from './controller.ts';

function int(value: unknown, min: number, max: number, fallback: number): number {
  const n = value === undefined ? fallback : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min || n > max) throw new Error('试读数值参数无效');
  return n;
}
export function validatePointsConnection(input: unknown): ModbusPointsDiagnosticConnection {
  try {
    const keys = ['host', 'port', 'unitId', 'interval', 'clientTimeout', 'reconnectTimeout', 'serviceCode', 'points', 'groupKey'];
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key))) throw new Error('试读连接参数无效');
    const body = input as Record<string, unknown>;
    if (!Array.isArray(body.points) || body.points.length < 1 || body.points.length > 300) throw new Error('点表须包含 1–300 个点位');
    const pointKeys = ['source', 'property', 'serviceCode', 'dataType', 'scale', 'offset', 'functionCode', 'unitId', 'pollInterval'];
    const points = body.points.map((point, index) => {
      if (!point || typeof point !== 'object' || Array.isArray(point) || Object.keys(point).some(key => !pointKeys.includes(key))) throw new Error('点表格式无效');
      // Trial reads precede Cloud mapping. Keep only acquisition fields and local deterministic identities.
      const { property: _property, serviceCode: _service, ...read } = point;
      return { ...read, property: `sample_${index}`, serviceCode: 'diagnostic', scale: read.scale === undefined ? 1 : read.scale, offset: read.offset === undefined ? 0 : read.offset };
    });
    const connection: ModbusPointsDiagnosticConnection = { host: host(body.host), port: int(body.port, 1, 65535, 502), unitId: int(body.unitId, 0, 255, 1),
      interval: body.interval === undefined ? 5 : body.interval as number, clientTimeout: int(body.clientTimeout, 100, 60000, 2000), reconnectTimeout: int(body.reconnectTimeout, 100, 60000, 5000), points };
    if (body.groupKey !== undefined) {
      if (typeof body.groupKey !== 'string' || body.groupKey.length > 100) throw new Error('试读分组无效');
      connection.groupKey = body.groupKey;
    }
    const plan = diagnosticPointsPlan(connection);
    if (connection.groupKey !== undefined && !plan.groups.some(group => group.id === connection.groupKey)) throw new Error('试读分组不存在');
    return connection;
  } catch (error) { throw new DiagnosticError('INVALID_CONNECTION', error instanceof Error ? error.message : '点表试读参数无效'); }
}
export function diagnosticPointsPlan(connection: ModbusPointsDiagnosticConnection): ModbusPointPlan {
  return buildModbusPointPlan(connection.points, { unitId: connection.unitId, interval: connection.interval, serviceCode: 'diagnostic' });
}
function selected(plan: ModbusPointPlan, groupKey?: string) { return plan.groups.filter(group => groupKey === undefined || group.id === groupKey); }
export function pointsReadDurationMs(connection: ModbusPointsDiagnosticConnection): number {
  return selected(diagnosticPointsPlan(connection), connection.groupKey).reduce((total, group) => total + modbusPointReadDurationMs(group, connection.clientTimeout), 0);
}
export function pointsTaskDurationMs(connection: ModbusPointsDiagnosticConnection): number {
  const duration = Math.max(10000, connection.reconnectTimeout + 2000) + pointsReadDurationMs(connection) + 3000;
  if (duration > 370000) throw new DiagnosticError('READ_BUDGET_EXCEEDED', '完整点表试读预算超过 370 秒，请选择一个分组试读或缩短请求超时，不会只读取部分点位。');
  return duration;
}
export function validatePointsResult(connection: ModbusPointsDiagnosticConnection, input: unknown): Omit<ModbusPointsDiagnosticResult, 'durationMs'> {
  const plan = diagnosticPointsPlan(connection), groups = selected(plan, connection.groupKey);
  const expected = groups.flatMap(group => group.blocks.map(block => ({ group, block })));
  if (!Array.isArray(input) || input.length !== expected.length) throw new DiagnosticError('INVALID_CALLBACK', '点表块响应不完整');
  const blocks: ModbusPointsDiagnosticBlock[] = input.map((row, index) => {
    const { group, block } = expected[index]!;
    if (!row || typeof row !== 'object' || Object.keys(row).some(key => !['unitId', 'functionCode', 'address', 'values'].includes(key))
      || row.unitId !== group.unitId || row.functionCode !== String(group.fc) || row.address !== block.address
      || !Array.isArray(row.values) || row.values.length !== block.quantity
      || row.values.some((value: unknown) => group.fc <= 2 ? ![true, false, 0, 1].includes(value as boolean) : !Number.isInteger(value) || Number(value) < 0 || Number(value) > 65535)) throw new DiagnosticError('INVALID_CALLBACK', '点表块响应身份或数据无效');
    return { unitId: row.unitId, functionCode: row.functionCode, address: row.address, values: row.values.map((value: number | boolean) => group.fc <= 2 ? Boolean(value) : value) };
  });
  let offset = 0;
  const points: ModbusPointsDiagnosticResult['points'] = [];
  try {
    for (const group of groups) {
      const decoded = decodeModbusPointGroup(plan, group.index, blocks.slice(offset, offset + group.blocks.length).map(block => block.values));
      offset += group.blocks.length;
      for (const item of decoded.readings) {
        const point = plan.points[item.pointIndex]!;
        points.push({ source: point.source, dataType: point.dataType, raw: item.rawValue, value: item.value, quality: 'good', unitId: group.unitId, functionCode: String(group.fc), pointIndex: item.pointIndex });
      }
    }
  } catch { throw new DiagnosticError('INVALID_CALLBACK', '点表响应无法解码为有限且完整的样本'); }
  points.sort((a, b) => a.pointIndex! - b.pointIndex!);
  return { blocks, points };
}
export function buildPointsDiagnosticFlow(input: { taskId: string; readerId: string; expiresAt: number; connection: ModbusPointsDiagnosticConnection }) {
  pointsTaskDurationMs(input.connection);
  const c = input.connection, plan = diagnosticPointsPlan(c), groups = selected(plan, c.groupKey);
  const built = buildModbusDiagnosticFlow({ taskId: input.taskId, readerId: input.readerId, expiresAt: input.expiresAt, host: c.host, port: c.port, unitId: c.unitId, registerType: 'HoldingRegister', address: 0, quantity: 1, clientTimeout: c.clientTimeout, reconnectTimeout: c.reconnectTimeout });
  const advance = `const advance=event=>{
 let result=advanceModbusPointRound(state.round,event,now);state.round=result.state;
 if(result.failure)return report({errorCode:result.failure});
 if(result.complete){
  const group=pointGroups[state.groupPosition];
  state.blocks.push(...result.complete.blocks.map((values,index)=>({unitId:group.unitId,functionCode:String(group.fc),address:group.blocks[index].address,values})));
  state.groupPosition++;
  if(state.groupPosition===pointGroups.length)return report({blocks:state.blocks});
  result=advanceModbusPointRound(null,{kind:'start',nonce:state.leaseToken,groupIndex:pointGroups[state.groupPosition].index,deadline:state.leaseDeadline},now);state.round=result.state;
  if(result.failure)return report({errorCode:result.failure});
 }
 if(result.request)return [null,{...result.request,_tleDiagnostic:readMarker()},null];return null;
};`;
  // The helper closes over state/report defined by the shell; it executes only after initialization.
  const controller = built.flow.nodes.find(node => node.type === 'function')!;
  controller.func = diagnosticControllerProgram({ config: { taskId: input.taskId, readerId: input.readerId, expiresAt: input.expiresAt }, readDurationMs: pointsReadDurationMs(c), readyInitially: false,
    prelude: modbusPointRoundProgram(groups, c.clientTimeout),
    onStatus: "if(msg.status.source?.id===config.readerId)state.ready=msg.status.text==='active'&&msg.status.fill==='green'&&msg.status.shape==='dot';",
    start: `${advance}\nstate.groupPosition=0;state.blocks=[];return advance({kind:'start',nonce:state.leaseToken,groupIndex:pointGroups[0].index,deadline:state.leaseDeadline});`,
    read: `${advance}\nif(!matched||marker.kind!=='read'||marker.leaseToken!==state.leaseToken)return null;return advance({kind:'reply',message:msg});`,
    tick: `${advance}\nreturn advance({kind:'tick'});` });
  controller.initialize = diagnosticControllerInitial(false);
  built.flow.label = 'Modbus 点表临时单次试读';
  return { ...built, fingerprint: modbusDiagnosticFingerprint(built.flow) };
}
