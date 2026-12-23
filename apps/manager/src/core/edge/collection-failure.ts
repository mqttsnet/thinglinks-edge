/**
 * 采集失败原因的归类。
 *
 * 流程上报的是协议节点的错误原文，各协议、各组件写法都不一样。控制台要显示的是
 * 「现场该去查什么」，所以在这里归成有限的几类；原文一并给出，供排查时核对。
 *
 * 顺序即优先级：先认设备明确回应的错误，再认连接层的错误 —— 一条原文常同时带
 * 「PLC_CONNECT_FAILED」和「ECONNREFUSED」，越具体的越靠前。
 */
const PATTERNS = [
  { kind: 's7-access', pattern: /Accessing the object not allowed/ },
  { kind: 'opcua-cert', pattern: /BadCertificate|BadSecurity/ },
  { kind: 'auth', pattern: /BadUserAccessDenied|BadIdentityToken|\(HTTP 40[13]\)|authenticationFailure|authorizationError/i },
  { kind: 'modbus-address', pattern: /Modbus exception [123]\b/ },
  { kind: 'address', pattern: /Invalid address|Object does not exist|BadNodeIdUnknown|NoSuchObject|NoSuchInstance|\(HTTP 404\)/ },
  { kind: 'refused', pattern: /ECONNREFUSED/ },
  { kind: 'unreachable', pattern: /EHOSTUNREACH|ENETUNREACH|EHOSTDOWN/ },
  { kind: 'dns', pattern: /ENOTFOUND|EAI_AGAIN/ },
  // Modbus 组件断开后不给出连接错误，只说客户端没有就绪
  { kind: 'disconnected', pattern: /inactive client|not ready for input|Port Not Open|FSM Not Ready|ECONNRESET|ECONNABORTED|EPIPE|_CONNECT_FAILED:|OPCUA_RECONNECTING|BadConnectionClosed|BadConnectionRejected|BadServerNotConnected|BadSessionClosed|BadSecureChannelClosed|is (?:reconnecting|connecting)\b/ },
  { kind: 'timeout', pattern: /ETIMEDOUT|ESOCKETTIMEDOUT|Timed out|timed out|_TIMEOUT\b|RequestTimedOutError|Timeout|no response from server/ },
  // 设备应答了，但答的是错误；状态机的 *_ERROR、PLC 结束代码、Modbus 其余异常码、HTTP 其余状态码
  { kind: 'device-error', pattern: /Modbus exception \d+|PLC_END_CODE:|\b[A-Z0-9]+_ERROR:|\(HTTP [1345]\d\d\)|RequestFailedError|Bad[A-Z]\w+/ },
  { kind: 'response', pattern: /_RESPONSE\b|分帧失败|数据包无效/ },
  { kind: 'decode', pattern: /解析失败|未配置的变量|数据质量/ },
] as const;

export type CollectionFailureKind = (typeof PATTERNS)[number]['kind'] | 'other';

export function collectionFailureKind(message: string): CollectionFailureKind {
  return PATTERNS.find((p) => p.pattern.test(message))?.kind ?? 'other';
}
