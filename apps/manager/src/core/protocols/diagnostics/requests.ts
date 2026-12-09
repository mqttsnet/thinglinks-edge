import type { InstalledModule, SingleFlowConfig } from '../../flows/admin-client.ts';
import type { FlowNode } from '../../flows/types.ts';
import { modbusReadDurationMs } from '../../flows/templates/modbus-read-plan.ts';
import { validateConnection } from './validation.ts';
import { buildModbusDiagnosticFlow } from './modbus-flow.ts';
import { validateSampleConnection, validateSampleResult } from './sample-validation.ts';
import { buildSampleDiagnosticFlow, sampleReadDurationMs } from './sample-flow.ts';
import { buildPointsDiagnosticFlow, pointsReadDurationMs, pointsTaskDurationMs, validatePointsConnection, validatePointsResult } from './points-flow.ts';
import { parseS7Rejection, pointSummary, s7RejectedPoints } from './point-status.ts';
import { buildTemplateDiagnosticFlow, templateDiagnosticResult, templateReadDurationMs, templateTrialRequirements, validateTemplateConnection } from './template-flow.ts';
import { DiagnosticError, diagnosticFailure, type AnyDiagnosticResult, type DiagnosticConnection, type DiagnosticProtocol, type ModbusDiagnosticConnection, type ModbusPointsDiagnosticConnection, type OpcuaDiagnosticConnection, type S7DiagnosticConnection, type TemplateDiagnosticConnection } from './types.ts';

export function diagnosticReadDurationMs(protocol: DiagnosticProtocol, connection: DiagnosticConnection): number {
  if (protocol === 'modbus-tcp') { const c = connection as ModbusDiagnosticConnection; return modbusReadDurationMs(c.quantity, c.clientTimeout); }
  if (protocol === 'modbus-points') return pointsReadDurationMs(connection as ModbusPointsDiagnosticConnection);
  if (protocol === 'template') return templateReadDurationMs(connection as TemplateDiagnosticConnection);
  return sampleReadDurationMs(protocol, connection as S7DiagnosticConnection | OpcuaDiagnosticConnection);
}
export function prepareDiagnostic(protocol: DiagnosticProtocol, input: unknown, taskId: string, readerId: string, now: number) {
  const connection = protocol === 'modbus-tcp' ? validateConnection(input) : protocol === 'modbus-points' ? validatePointsConnection(input)
    : protocol === 'template' ? validateTemplateConnection(input) : validateSampleConnection(protocol, input);
  const readDuration = diagnosticReadDurationMs(protocol, connection);
  let duration: number;
  if (protocol === 'modbus-tcp') duration = Math.max(10000, (connection as ModbusDiagnosticConnection).reconnectTimeout + 2000) + readDuration + 3000;
  else if (protocol === 'modbus-points') duration = pointsTaskDurationMs(connection as ModbusPointsDiagnosticConnection);
  else duration = 13000 + readDuration;
  if (duration > 370000) throw new DiagnosticError('READ_BUDGET_EXCEEDED', '本次样本试读预算超过 370 秒，请减少样本或缩短请求超时。');
  const deadline = now + duration;
  const built: { flow: SingleFlowConfig & { id: string }; nodeIds: string[]; fingerprint: string; preflight?: (existing: FlowNode[]) => void } =
    protocol === 'modbus-tcp' ? buildModbusDiagnosticFlow({ taskId, readerId, expiresAt: deadline, ...connection as ModbusDiagnosticConnection })
      : protocol === 'modbus-points' ? buildPointsDiagnosticFlow({ taskId, readerId, expiresAt: deadline, connection: connection as ModbusPointsDiagnosticConnection })
        : protocol === 'template' ? buildTemplateDiagnosticFlow({ taskId, readerId, expiresAt: deadline, connection: connection as TemplateDiagnosticConnection })
          : buildSampleDiagnosticFlow({ taskId, readerId, expiresAt: deadline, protocol, connection: connection as S7DiagnosticConnection | OpcuaDiagnosticConnection });
  return { connection, deadline, built };
}
export function assertDiagnosticModules(modules: InstalledModule[], protocol: DiagnosticProtocol, connection: DiagnosticConnection): void {
  // Templates need only the components their copied nodes come from; most run on core nodes.
  const requirements = protocol === 'template' ? templateTrialRequirements(connection as TemplateDiagnosticConnection)
    : [protocol === 's7' ? { module: 'node-red-contrib-s7', version: '3.1.3', types: ['s7 endpoint', 's7 in', 's7 control'] }
      : protocol === 'opcua' ? (connection as OpcuaDiagnosticConnection).driver === 'tier0'
        ? { module: '@tier0/opcua-client', version: '0.6.0', types: ['tier0-opcua-connection', 'tier0-opcua-read'] }
        : { module: 'node-red-contrib-opcua', version: '0.2.355', types: ['OpcUa-Endpoint', 'OpcUa-Client'] }
        : { module: 'node-red-contrib-modbus', version: '5.60.2', types: ['modbus-client', 'modbus-flex-getter'] }];
  const fail = () => { throw new DiagnosticError('COMPONENT_UNAVAILABLE', diagnosticFailure('COMPONENT_UNAVAILABLE').message, 409); };
  for (const requirement of requirements) {
    const module = modules.find(item => item.module === requirement.module);
    if (!module || module.version !== requirement.version || module.health !== 'healthy' || module.enabled === false || module.errors.length || module.observedVersions.length !== 1 || module.observedVersions[0] !== requirement.version) return fail();
    for (const type of requirement.types) {
      const sets = modules.flatMap(item => item.nodeSets).filter(set => set.types.includes(type));
      if (sets.length !== 1 || sets[0]!.module !== module.module || sets[0]!.version !== requirement.version || !sets[0]!.enabled || sets[0]!.enabledKnown === false || sets[0]!.err) fail();
    }
  }
}
export function diagnosticResult(protocol: DiagnosticProtocol, connection: DiagnosticConnection, body: Record<string, unknown>): AnyDiagnosticResult {
  const durationMs = body.durationMs as number;
  if (protocol === 'modbus-tcp') {
    if (!Array.isArray(body.registers) || body.registers.length !== (connection as ModbusDiagnosticConnection).quantity || body.registers.some(v => !Number.isInteger(v) || v < 0 || v > 65535)) throw new DiagnosticError('INVALID_CALLBACK', '寄存器数据与本次读取范围不一致。');
    const registers = body.registers as number[];
    return { registers, hex: registers.map(v => v.toString(16).padStart(4, '0').toUpperCase()).join(' '), durationMs };
  }
  if (protocol === 'modbus-points') {
    const result = validatePointsResult(connection as ModbusPointsDiagnosticConnection, body.blocks, body.failures);
    return { ...result, durationMs, summary: pointSummary(result.points) };
  }
  if (protocol === 'template') return templateDiagnosticResult(connection as TemplateDiagnosticConnection, body);
  const sample = connection as S7DiagnosticConnection | OpcuaDiagnosticConnection;
  let points;
  if (body.rejected !== undefined) {
    if (protocol !== 's7' || body.points !== undefined) throw new DiagnosticError('INVALID_CALLBACK', '试读回报格式无效。');
    points = s7RejectedPoints(sample.points, parseS7Rejection(body.rejected));
  } else points = validateSampleResult(protocol, sample, body.points);
  return { points, durationMs, summary: pointSummary(points) };
}
