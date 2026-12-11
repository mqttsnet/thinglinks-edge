import { host } from '../../flows/templates/builtin/common.ts';
import { modbusFraming, modbusTcpType } from '../../flows/templates/modbus-framing.ts';
import { buildModbusPointPlan, type ModbusPointPlan } from '../../flows/templates/modbus-point-plan.ts';
import { modbusPointReadDurationMs, modbusPointRoundProgram } from '../../flows/templates/modbus-point-acquisition.ts';
import { decodeModbusPointGroup } from '../../flows/templates/modbus-point-transform.ts';
import { DiagnosticError, type DiagnosticPointError, type ModbusPointsDiagnosticConnection, type ModbusPointsDiagnosticResult, type ModbusPointsDiagnosticBlock, type ModbusPointsDiagnosticFailure } from './types.ts';
import { modbusExceptionError } from './point-status.ts';
import { buildModbusDiagnosticFlow, modbusDiagnosticFingerprint } from './modbus-flow.ts';
import { diagnosticControllerInitial, diagnosticControllerProgram } from './controller.ts';

function int(value: unknown, min: number, max: number, fallback: number): number {
  const n = value === undefined ? fallback : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min || n > max) throw new Error('试读数值参数无效');
  return n;
}
export function validatePointsConnection(input: unknown): ModbusPointsDiagnosticConnection {
  try {
    const keys = ['host', 'port', 'framing', 'unitId', 'interval', 'clientTimeout', 'reconnectTimeout', 'serviceCode', 'points', 'groupKey'];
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
    const framing = modbusFraming(body.framing);
    if (framing !== 'tcp') connection.framing = framing;
    const plan = diagnosticPointsPlan(connection);
    modbusTcpType(framing, [connection.unitId, ...plan.groups.map(group => group.unitId)]);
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
const invalidBlocks = () => new DiagnosticError('INVALID_CALLBACK', '点表块响应身份或数据无效');
/**
 * 设备对某个块回了异常码时，该组只报告这一条失败（之前读到的块随整组丢弃，与持续采集「整组成功才上报」一致），
 * 块内点位判为 bad，同组其他点位 unread；其他组照常解码。
 */
function parseFailures(groups: ModbusPointPlan['groups'], input: unknown) {
  const failed = new Map<number, { block: ModbusPointPlan['groups'][number]['blocks'][number]; error: DiagnosticPointError; failure: ModbusPointsDiagnosticFailure }>();
  if (input === undefined) return failed;
  if (!Array.isArray(input) || input.length < 1 || input.length > groups.length) throw invalidBlocks();
  let last = -1;
  for (const row of input) {
    if (!row || typeof row !== 'object' || Object.keys(row).some(key => !['groupIndex', 'unitId', 'functionCode', 'address', 'quantity', 'exception'].includes(key))) throw invalidBlocks();
    const position = groups.findIndex(group => group.index === row.groupIndex);
    const group = groups[position];
    // 按分组顺序、每组最多一条
    if (!group || position <= last || row.unitId !== group.unitId || row.functionCode !== String(group.fc)) throw invalidBlocks();
    const block = group.blocks.find(item => item.address === row.address && item.quantity === row.quantity);
    if (!block) throw invalidBlocks();
    last = position;
    failed.set(group.index, { block, error: modbusExceptionError(row.exception), failure: { unitId: group.unitId, functionCode: String(group.fc), address: block.address, quantity: block.quantity, exception: row.exception } });
  }
  return failed;
}
export function validatePointsResult(connection: ModbusPointsDiagnosticConnection, input: unknown, failureInput?: unknown): Omit<ModbusPointsDiagnosticResult, 'durationMs'> {
  const plan = diagnosticPointsPlan(connection), groups = selected(plan, connection.groupKey);
  const failed = parseFailures(groups, failureInput);
  const readGroups = groups.filter(group => !failed.has(group.index));
  const expected = readGroups.flatMap(group => group.blocks.map(block => ({ group, block })));
  if (!Array.isArray(input) || input.length !== expected.length) throw new DiagnosticError('INVALID_CALLBACK', '点表块响应不完整');
  const blocks: ModbusPointsDiagnosticBlock[] = input.map((row, index) => {
    const { group, block } = expected[index]!;
    if (!row || typeof row !== 'object' || Object.keys(row).some(key => !['unitId', 'functionCode', 'address', 'values'].includes(key))
      || row.unitId !== group.unitId || row.functionCode !== String(group.fc) || row.address !== block.address
      || !Array.isArray(row.values) || row.values.length !== block.quantity
      || row.values.some((value: unknown) => group.fc <= 2 ? ![true, false, 0, 1].includes(value as boolean) : !Number.isInteger(value) || Number(value) < 0 || Number(value) > 65535)) throw invalidBlocks();
    return { unitId: row.unitId, functionCode: row.functionCode, address: row.address, values: row.values.map((value: number | boolean) => group.fc <= 2 ? Boolean(value) : value) };
  });
  let offset = 0;
  const points: ModbusPointsDiagnosticResult['points'] = [];
  try {
    for (const group of readGroups) {
      const decoded = decodeModbusPointGroup(plan, group.index, blocks.slice(offset, offset + group.blocks.length).map(block => block.values));
      offset += group.blocks.length;
      for (const item of decoded.readings) {
        const point = plan.points[item.pointIndex]!;
        points.push({ source: point.source, dataType: point.dataType, raw: item.rawValue, value: item.value, quality: 'good', unitId: group.unitId, functionCode: String(group.fc), pointIndex: item.pointIndex });
      }
    }
  } catch { throw new DiagnosticError('INVALID_CALLBACK', '点表响应无法解码为有限且完整的样本'); }
  for (const group of groups) {
    const failure = failed.get(group.index);
    if (!failure) continue;
    for (const block of group.blocks) {
      for (const pointIndex of block.pointIndexes) {
        const point = plan.points[pointIndex]!;
        const identity = { source: point.source, dataType: point.dataType, unitId: group.unitId, functionCode: String(group.fc), pointIndex };
        points.push(block === failure.block ? { ...identity, quality: 'bad', error: failure.error } : { ...identity, quality: 'unread' });
      }
    }
  }
  points.sort((a, b) => a.pointIndex! - b.pointIndex!);
  return failed.size ? { blocks, points, failures: [...failed.values()].map(item => item.failure) } : { blocks, points };
}
export function buildPointsDiagnosticFlow(input: { taskId: string; readerId: string; expiresAt: number; connection: ModbusPointsDiagnosticConnection }) {
  pointsTaskDurationMs(input.connection);
  const c = input.connection, plan = diagnosticPointsPlan(c), groups = selected(plan, c.groupKey);
  const built = buildModbusDiagnosticFlow({ taskId: input.taskId, readerId: input.readerId, expiresAt: input.expiresAt, host: c.host, port: c.port, ...(c.framing ? { framing: c.framing } : {}), unitId: c.unitId, registerType: 'HoldingRegister', address: 0, quantity: 1, clientTimeout: c.clientTimeout, reconnectTimeout: c.reconnectTimeout });
  const advance = `const startGroup=()=>{
 const result=advanceModbusPointRound(null,{kind:'start',nonce:state.leaseToken,groupIndex:pointGroups[state.groupPosition].index,deadline:state.leaseDeadline},now);
 state.round=result.state;return result;
};
const nextGroup=()=>{
 state.groupPosition++;
 if(state.groupPosition===pointGroups.length)return report(state.failures.length?{blocks:state.blocks,failures:state.failures}:{blocks:state.blocks});
 return handle(startGroup());
};
const handle=result=>{
 if(result.failure)return report({errorCode:result.failure});
 if(result.complete){
  const group=pointGroups[state.groupPosition];
  state.blocks.push(...result.complete.blocks.map((values,index)=>({unitId:group.unitId,functionCode:String(group.fc),address:group.blocks[index].address,values})));
  return nextGroup();
 }
 if(result.request)return [null,{...result.request,_tleDiagnostic:readMarker()},null];return null;
};
const advance=(event,exception)=>{
 const at=state.round?{groupIndex:state.round.groupIndex,index:state.round.index}:null;
 const result=advanceModbusPointRound(state.round,event,now);state.round=result.state;
 // 设备异常是正常应答：记在出错的块上，跳过本组余下的块，继续读下一组
 if(result.failure==='READ_FAILED'&&exception&&at){
  const group=pointGroups.find(item=>item.index===at.groupIndex),block=group.blocks[at.index];
  state.failures.push({groupIndex:group.index,unitId:group.unitId,functionCode:String(group.fc),address:block.address,quantity:block.quantity,exception});
  return nextGroup();
 }
 return handle(result);
};`;
  // The helper closes over state/report defined by the shell; it executes only after initialization.
  const controller = built.flow.nodes.find(node => node.type === 'function')!;
  controller.func = diagnosticControllerProgram({ config: { taskId: input.taskId, readerId: input.readerId, expiresAt: input.expiresAt }, readDurationMs: pointsReadDurationMs(c), readyInitially: false,
    prelude: modbusPointRoundProgram(groups, c.clientTimeout),
    onStatus: "if(msg.status.source?.id===config.readerId)state.ready=msg.status.text==='active'&&msg.status.fill==='green'&&msg.status.shape==='dot';",
    start: `${advance}\nstate.groupPosition=0;state.blocks=[];state.failures=[];return handle(startGroup());`,
    read: `${advance}\nif(!matched||marker.kind!=='read'||marker.leaseToken!==state.leaseToken)return null;
const exception=msg.error?/Modbus exception (\\d{1,3})/.exec(String(msg.error.message||'')):null;
return advance({kind:'reply',message:msg},exception?Number(exception[1]):0);`,
    // 设备异常同时经 catch 节点和失败应答到达；catch 这条忽略，由应答按块记录
    onError: "if(/Modbus exception \\d{1,3}/.test(String(msg.error.message||'')))return null;",
    tick: `${advance}\nreturn advance({kind:'tick'});` });
  controller.initialize = diagnosticControllerInitial(false);
  built.flow.label = 'Modbus 点表临时单次试读';
  return { ...built, fingerprint: modbusDiagnosticFingerprint(built.flow) };
}
