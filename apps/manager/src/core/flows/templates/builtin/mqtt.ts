import { TemplateError } from '../../types.ts';
import type { TemplateRecipe } from '../types.ts';
import {
  identityFields,
  hostField,
  portField,
  payloadFormat,
  pointTable,
  scalarTypes,
  binaryTypes,
  requirements,
  notes,
  integer,
  host,
  pipeline,
  pointsOf,
  silenceTimeoutField,
  functionNode,
  listenTrialMs,
  listenSeconds,
} from './common.ts';

const MAX_TOPIC_LENGTH = 256;

/**
 * MQTT 3.1.1 §4.7 subscription filter: `+` and `#` occupy a whole level and `#` is last.
 * `$` topics (broker statistics, `$share` shared subscriptions) are not device data and are refused.
 */
export function subscriptionTopic(value: unknown): string {
  const topic = String(value ?? '');
  const control = [...topic].some(char => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
  if (!topic || topic.length > MAX_TOPIC_LENGTH || control) {
    throw new TemplateError(`订阅主题不能为空，最长 ${MAX_TOPIC_LENGTH} 个字符，且不能含控制字符`);
  }
  if (topic.startsWith('$')) throw new TemplateError('订阅主题不能以 $ 开头：系统主题和共享订阅不是设备数据');
  const levels = topic.split('/');
  for (const [index, level] of levels.entries()) {
    if (level.includes('#') && (level !== '#' || index !== levels.length - 1)) throw new TemplateError('订阅主题中 # 只能单独作为最后一级');
    if (level.includes('+') && level !== '+') throw new TemplateError('订阅主题中 + 必须单独占一级');
  }
  return topic;
}

/** Optional; blank lets Node-RED generate one. Restricted to characters every common broker accepts. */
export function mqttClientId(value: unknown): string {
  const id = String(value ?? '');
  if (id && !/^[A-Za-z0-9_.:-]{1,64}$/.test(id)) throw new TemplateError('客户端 ID 最长 64 个字符，只能用字母、数字和 _ . : -');
  return id;
}

/** On subscribe the broker replays the last retained message with retain=1; live messages arrive with retain=0. */
const DROP_RETAINED = 'if(msg.retain===true)return null;\nreturn msg;';

export const mqttRecipe: TemplateRecipe = {
  id: 'builtin:mqtt',
  name: 'MQTT 设备数据接入上云',
  description: '订阅设备发布到 MQTT Broker 的数据，按 JSON 字段或二进制偏移解析点位后上报。',
  category: 'network',
  protocols: ['mqtt'],
  revision: '1.0.0',
  previewParameters: { host: '192.0.2.1', topic: 'factory/line1/device01/telemetry' },
  controlSupported: false,
  requirements: requirements('mqtt'),
  parameters: [
    ...identityFields,
    {
      ...hostField,
      label: 'Broker 地址',
      required: true,
      description: '设备发布数据所用 MQTT Broker 的 IP 或主机名，不带 mqtt:// 前缀。实例须能访问该地址；127.0.0.1 指实例自身。',
    },
    { ...portField(1883), description: 'Broker 的 MQTT 端口，明文通常为 1883。Edge 主动连接 Broker，不需要实例入站端口映射。' },
    {
      key: 'topic',
      label: '订阅主题',
      type: 'text',
      required: true,
      default: '',
      max: MAX_TOPIC_LENGTH,
      description: '填写这台设备发布数据的主题，如 factory/line1/meter01/telemetry。可用 + 匹配一级、# 匹配其后所有层级，但匹配到的消息都按同一台设备解析。',
    },
    {
      key: 'qos',
      label: '订阅 QoS',
      type: 'select',
      default: '1',
      options: [
        { label: 'QoS 0（至多一次）', value: '0' },
        { label: 'QoS 1（至少一次，可能重复）', value: '1' },
        { label: 'QoS 2（恰好一次）', value: '2' },
      ],
      description: '实际送达等级取设备发布 QoS 与订阅 QoS 中较小的一个。',
    },
    {
      key: 'acceptRetained',
      label: '接收订阅时补发的保留消息',
      type: 'boolean',
      default: false,
      group: 'advanced',
      description: '保留消息可能是很久以前的值，而上报时间按 Edge 接收时间记录。默认丢弃，只处理订阅后设备实时发布的数据。',
    },
    {
      key: 'clientId', label: '客户端 ID', type: 'text', default: '', max: 64, group: 'advanced',
      description: '留空自动生成。Broker 按客户端 ID 授权时填写；同一 ID 同时只能有一个连接，不能与其他实例或设备重复。',
    },
    {
      key: 'keepalive', label: '心跳间隔（秒）', type: 'number', default: 60, min: 5, max: 3600, group: 'advanced',
      description: '超过约 1.5 倍心跳间隔没有往来时，Broker 和 Edge 都会断开并重连。',
    },
    {
      ...payloadFormat,
      description: '每条 MQTT 消息须是一条完整的 JSON 对象或二进制报文。JSON 点位源字段支持 a.b；二进制点位填写从 0 开始的字节偏移。',
    },
    silenceTimeoutField,
    pointTable({ types: [...scalarTypes, ...binaryTypes] }),
  ],
  notes: [
    ...notes,
    '使用 MQTT 3.1.1、明文连接、clean session。Broker 需要用户名密码或 TLS 时，部署后在 Node-RED 编辑器中打开该 Broker 配置节点填写；凭据保存在实例加密凭据中，不进入模板参数。',
    '与 Broker 连接成功不代表设备在线：收到并解析出有效数据才判在线。设备固定周期发布时，在高级设置填写静默时限，才会按长时间无数据判离线。',
    '每个模板对应一台逻辑设备。用通配符订阅多台设备的主题时，它们的数据会混为同一设备；多设备接入请为每台设备分别部署，或先增加身份解析。',
    '只订阅不发布；不发送遗嘱、上线或下线消息。',
  ],
  // The copy connects with a generated client id: reusing the configured one would push the deployed
  // connection (or the device) off the broker. Credentials stay in the deployed flow, so the trial has none.
  trial: {
    mode: 'listen', entry: 'input', nodes: ['broker', 'input', 'fresh'], overrides: { broker: { clientid: '' } },
    silent: p => `已连上 Broker，但 ${listenSeconds(p)} 秒内主题 ${String(p.topic)} 没有收到${p.acceptRetained === true ? '' : '实时'}消息；请确认设备正在发布，主题与设备一致`,
    unlinked: p => ({ code: 'CONNECT_FAILED', detail: `${listenSeconds(p)} 秒内未连上 Broker ${String(p.host)}:${String(p.port)}；请检查地址、端口和网络。试读不带用户名密码、不用 TLS，并使用自动生成的客户端 ID，Broker 要求认证或按客户端 ID 授权时无法试读` }),
    budgetMs: listenTrialMs,
  },
  build(p) {
    const broker = host(p.host),
      port = integer(p.port, '端口'),
      topic = subscriptionTopic(p.topic),
      clientId = mqttClientId(p.clientId),
      keepalive = integer(p.keepalive, '心跳间隔'),
      qos = String(p.qos);
    if (!['0', '1', '2'].includes(qos)) throw new TemplateError('订阅 QoS 只能是 0、1 或 2');
    const acceptRetained = p.acceptRetained === true;
    const flows = pipeline(
      p,
      'MQTT 设备接入',
      'mqtt',
      `mqtt://${broker}:${port}/${topic}`,
      [
        {
          id: 'broker', z: 'tab', type: 'mqtt-broker', name: `设备 Broker ${broker}:${port}`,
          broker, port: String(port), tls: '', clientid: clientId, autoConnect: true, usetls: false,
          protocolVersion: 4, keepalive: String(keepalive), cleansession: true, autoUnsubscribe: true,
          birthTopic: '', birthQos: '0', birthRetain: 'false', birthPayload: '', birthMsg: {},
          closeTopic: '', closeQos: '0', closeRetain: 'false', closePayload: '', closeMsg: {},
          willTopic: '', willQos: '0', willRetain: 'false', willPayload: '', willMsg: {},
          userProps: '', sessionExpiry: '',
        },
        {
          id: 'input', z: 'tab', type: 'mqtt in', name: '设备 MQTT 数据', topic, qos, datatype: 'buffer',
          broker: 'broker', nl: false, rap: false, rh: 0, inputs: 0, x: 160, y: 160,
          wires: [[acceptRetained ? 'decode' : 'fresh']],
        },
        ...(acceptRetained ? [] : [{ ...functionNode('fresh', '丢弃补发的保留消息', DROP_RETAINED, [['decode']]), x: 340, y: 160 }]),
      ],
      String(p.format),
      pointsOf(p),
      { protocol: 'push', sourceIds: [], failureWindowMs: 1000, silenceTimeoutMs: Number(p.silenceTimeout ?? 0) * 1000 },
    );
    return flows;
  },
};
