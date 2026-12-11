/**
 * Edge MCP 提示词模板与参数补全。
 *
 * 模板只是写好的「排查步骤」：客户端把它当作一条用户消息发给模型，模型再按步骤调用只读工具。
 * 所以模板里**只提这个令牌调得动的工具** —— 提到调不了的工具，模型会去调、被拒、再绕圈子。
 *
 * 参数里的实例和设备照工具的规矩判权：越权按 ToolAccessError 处理并写审计，
 * 不存在的设备按参数错误处理；补全只给令牌范围内的实例和设备。
 */
import { FieldRegistry } from '../edge/registry.ts';
import { ToolAccessError, ToolInputError, type McpToolDeps } from './mcp-tools.ts';
import type { AgentAccess, AgentScope } from './tokens.ts';

export const PROMPT_LANGUAGES = ['zh-CN', 'en-US'] as const;
type Language = typeof PROMPT_LANGUAGES[number];

interface PromptArgument { name: string; description: string; required?: boolean }

export interface PromptDefinition {
  name: string;
  title: string;
  description: string;
  scope: AgentScope | 'any';
  arguments: PromptArgument[];
  render: (args: Record<string, string>, access: AgentAccess, deps: McpToolDeps) => { text: string; instanceId?: string };
}

const COMPLETION_MAX = 100;

const LANGUAGE_ARG: PromptArgument = { name: 'language', description: '回答语言：zh-CN（默认）或 en-US' };
const INSTANCE_ARG = (required: boolean, what: string): PromptArgument => ({ name: 'instanceId', description: what, required });

function languageOf(args: Record<string, string>): Language {
  // 有的客户端会把没填的可选参数发成空串，按没填处理
  const value = args['language'] || 'zh-CN';
  if (!(PROMPT_LANGUAGES as readonly string[]).includes(value)) throw new ToolInputError(`language 须为 ${PROMPT_LANGUAGES.join(' / ')}`);
  return value as Language;
}

function inScope(access: AgentAccess, instanceId: string): void {
  if (!access.instances.has(instanceId)) throw new ToolAccessError(instanceId);
}

/** 编号步骤：跳过令牌调不了的那几步，编号仍然连续 */
function steps(lines: Array<string | false>): string {
  return lines.filter((line): line is string => typeof line === 'string').map((line, i) => `${i + 1}. ${line}`).join('\n');
}

const has = (access: AgentAccess, scope: AgentScope) => access.scopes.has(scope);

const SITE_BRIEFING: PromptDefinition = {
  name: 'site_briefing',
  title: '现场状态简报',
  description: '按令牌能读到的范围，汇总实例、设备、点位质量和告警，先给结论再列异常。',
  scope: 'any',
  arguments: [LANGUAGE_ARG],
  render(args, access) {
    const field = has(access, 'field:read'); const health = has(access, 'health:read'); const alerts = has(access, 'alerts:read');
    if (languageOf(args) === 'en-US') {
      return { text: [
        'Using the read-only data from this ThingLinks Edge gateway, give me a status briefing of the site.',
        steps([
          'Call get_site_overview for the overall picture.',
          field && 'If any device is offline or any point is not good, use list_devices and find_points (quality "bad" or "unknown") to name them.',
          health && 'For any instance that is not healthy, call get_instance_health to find out why.',
          alerts && 'Call list_alerts for alarms that have not recovered; use list_alarm_rules to see the rule conditions behind them.',
        ]),
        'Start with a one-line verdict (normal / needs attention / act now), then list the problems by instance, device, point and alarm, each with the instance, device, point and the values behind it. Write "normal" for parts without problems.',
        'Do not guess data you could not read; say when data is missing or outside this token. Everything comes from the edge cache, so remind me to confirm on site before acting.',
      ].join('\n\n') };
    }
    return { text: [
      '请根据这台 ThingLinks Edge 网关的只读数据，给我一份现场状态简报。',
      steps([
        '调用 get_site_overview 了解全局情况。',
        field && '有离线设备或质量不好的点位时，用 list_devices 和 find_points（quality 设为 bad 或 unknown）找出具体是哪些。',
        health && '有实例的健康结论不是 healthy 时，用 get_instance_health 查原因。',
        alerts && '用 list_alerts 查看仍未恢复的告警，用 list_alarm_rules 查看对应规则的条件。',
      ]),
      '输出：先用一句话给结论（正常 / 需要关注 / 需要立即处理），再按实例、设备、点位、告警分条列出异常，每条写明实例、设备、点位和数值依据；没有异常的部分写“正常”。',
      '不要猜测没有读到的数据，数据缺失或超出令牌范围时直接说明。所有数据来自边缘缓存，提醒我在采取行动前到现场核对。',
    ].join('\n\n') };
  },
};

const DIAGNOSE_DEVICE: PromptDefinition = {
  name: 'diagnose_device',
  title: '排查现场设备',
  description: '排查一台现场设备：在线状态、点位质量、最近 24 小时走势，给出可能原因和现场检查项。',
  scope: 'field:read',
  arguments: [INSTANCE_ARG(true, '设备所在的实例 ID'), { name: 'nodeId', description: '设备编码（nodeId）', required: true }, LANGUAGE_ARG],
  render(args, access, deps) {
    const instanceId = args['instanceId'];
    const nodeId = args['nodeId'];
    if (!instanceId) throw new ToolInputError('缺少参数 instanceId');
    if (!nodeId) throw new ToolInputError('缺少参数 nodeId');
    const language = languageOf(args);
    inScope(access, instanceId);
    const registry = new FieldRegistry(deps.db);
    const device = registry.devices(instanceId).find((d) => d.nodeId === nodeId);
    if (!device && registry.tags(instanceId, nodeId).length === 0) throw new ToolInputError(`实例 ${instanceId} 下没有设备 ${nodeId}`);
    const label = device?.name ? `${nodeId} (${device.name})` : nodeId;
    const health = has(access, 'health:read'); const alerts = has(access, 'alerts:read');
    if (language === 'en-US') {
      return { instanceId, text: [
        `Diagnose field device ${label} on instance ${instanceId}.`,
        steps([
          `Call list_devices with instanceId "${instanceId}" to check whether it is online and when it last reported.`,
          `Call list_points for instance "${instanceId}" and node "${nodeId}"; pick out points whose quality is not good or that have not updated for a long time.`,
          'For the abnormal or key points, call summarize_history (last 24 hours by default) for min, max, average and gaps; use query_history for the raw samples when needed. Decide whether it is a jump, a drift or an intermittent signal.',
          health && `Call get_instance_health for instance "${instanceId}" to rule out a problem with the collecting instance itself.`,
          health && `Call diagnose with instanceId "${instanceId}" and language "en-US": it matches known problems (instance killed for memory, missing node types, device timeouts and so on) and gives the likely root cause with fix steps. Treat its first finding as the leading hypothesis and check it against the data.`,
          alerts && 'Call list_alerts and list_alarm_rules to see alarms and rules on this device.',
        ]),
        'Answer with: symptoms; evidence (points, times and values); the most likely causes, most likely first; and what to check on site (wiring, communication settings, device power and so on). Base it only on the data you read and say what you could not read.',
      ].join('\n\n') };
    }
    return { instanceId, text: [
      `请排查实例 ${instanceId} 上的现场设备 ${label}。`,
      steps([
        `用 list_devices（instanceId 为 ${instanceId}）确认它是否在线、最后一次上报是什么时候。`,
        `用 list_points（实例 ${instanceId}、设备 ${nodeId}）读出全部点位，找出质量不是 good 或很久没有更新的点位。`,
        '对异常或关键点位调用 summarize_history（默认最近 24 小时）看最小、最大、平均和空档，必要时用 query_history 看逐条样本，判断是突变、漂移还是时有时无。',
        health && `用 get_instance_health 查看实例 ${instanceId} 的状态，排除采集实例本身的问题。`,
        health && `用 diagnose（instanceId 为 ${instanceId}）对照已知问题（实例被内存杀掉、缺节点类型、设备超时等）给出可能的根因和处理步骤；把它的第一条结论当作首要假设，再用数据核对。`,
        alerts && '用 list_alerts 和 list_alarm_rules 查看这台设备相关的告警和规则。',
      ]),
      '输出：现象；证据（具体点位、时间和数值）；最可能的原因（按可能性排序）；建议到现场检查的项目（接线、通信参数、设备供电等）。只依据读到的数据，读不到的部分明确说明。',
    ].join('\n\n') };
  },
};

const REVIEW_ALARMS: PromptDefinition = {
  name: 'review_alarms',
  title: '梳理告警',
  description: '逐条梳理仍未恢复的告警：对照规则条件和点位走势，判断是真实越限、阈值过紧还是数据缺失，并给出处理优先级。',
  scope: 'alerts:read',
  arguments: [INSTANCE_ARG(false, '只看这个实例；不填看令牌范围内的全部实例'), LANGUAGE_ARG],
  render(args, access) {
    const instanceId = args['instanceId'] || undefined;
    const language = languageOf(args);
    if (instanceId !== undefined) inScope(access, instanceId);
    const field = has(access, 'field:read');
    if (language === 'en-US') {
      const where = instanceId ? ` on instance ${instanceId}` : '';
      return { ...(instanceId ? { instanceId } : {}), text: [
        `Help me review the alarms${where}.`,
        steps([
          'Call list_alerts for the point alarms and operations alerts that have not recovered, and the recent alarm records.',
          `For each active point alarm, call list_alarm_rules${instanceId ? ` with instanceId "${instanceId}"` : ''} for its condition (threshold, deadband, delays).`,
          field && 'For anomaly-detection alarms (kind anomaly), call get_point_baseline on the point to see the learned normal range and whether learning is complete.',
          field && 'Call summarize_history on the alarmed points for the last 24 hours to tell a real excursion from a threshold set too tight or from missing data.',
          'Look for alarms that keep triggering and recovering (chattering) and say whether the deadband or delay should change.',
        ]),
        'Answer with a table sorted by severity (alarm, instance / device / point, started, acknowledged, assessment, suggestion), then the one to three things to handle first. Acknowledging or suppressing alarms is done by authorised staff in the console; you only advise.',
      ].join('\n\n') };
    }
    const where = instanceId ? `实例 ${instanceId} 上` : '';
    return { ...(instanceId ? { instanceId } : {}), text: [
      `请帮我梳理${where}的告警。`,
      steps([
        '用 list_alerts 列出仍未恢复的点位告警和运维告警，以及最近的告警记录。',
        `对每条活动的点位告警，用 list_alarm_rules${instanceId ? `（instanceId 为 ${instanceId}）` : ''}找到对应规则的条件（阈值、回差、延时）。`,
        field && '异常检测告警（kind 为 anomaly）用 get_point_baseline 查看该点位学到的正常范围、是否已学满。',
        field && '对告警点位调用 summarize_history 看最近 24 小时的走势，判断是真实越限、阈值设置过紧，还是数据缺失。',
        '留意反复触发又恢复的告警（抖动），说明是否需要调整回差或延时。',
      ]),
      '输出：按严重程度排序的表格（告警、实例 / 设备 / 点位、开始时间、是否已确认、判断、建议），最后给出需要优先处理的 1–3 件事。告警的确认和抑制由有权限的人员在控制台操作，你只提供建议。',
    ].join('\n\n') };
  },
};

export const PROMPTS: PromptDefinition[] = [SITE_BRIEFING, DIAGNOSE_DEVICE, REVIEW_ALARMS];

export function promptAllowed(prompt: PromptDefinition, access: AgentAccess): boolean {
  return prompt.scope === 'any' || access.scopes.has(prompt.scope);
}

/**
 * 补全提示词参数：实例 ID、设备编码（要先填实例、且令牌有 field:read）、语言。
 * 按前缀匹配、不区分大小写；最多 100 个，规范的上限。
 */
export function completePromptArgument(
  prompt: PromptDefinition, argument: string, value: string, context: Record<string, string>, access: AgentAccess, deps: McpToolDeps,
): { values: string[]; total: number; hasMore: boolean } {
  let candidates: string[] = [];
  if (!prompt.arguments.some((a) => a.name === argument)) candidates = [];
  else if (argument === 'instanceId') candidates = [...access.instances].sort();
  else if (argument === 'language') candidates = [...PROMPT_LANGUAGES];
  else if (argument === 'nodeId') {
    const instanceId = context['instanceId'];
    if (instanceId && access.instances.has(instanceId) && access.scopes.has('field:read')) {
      const registry = new FieldRegistry(deps.db);
      candidates = [...new Set([...registry.devices(instanceId).map((d) => d.nodeId), ...registry.tags(instanceId).map((t) => t.nodeId)])].sort();
    }
  }
  const prefix = value.toLowerCase();
  const matched = candidates.filter((c) => c.toLowerCase().startsWith(prefix));
  return { values: matched.slice(0, COMPLETION_MAX), total: matched.length, hasMore: matched.length > COMPLETION_MAX };
}
