/**
 * 一次诊断：采集事实 → 规则求值 → 报告。HTTP 与 MCP 共用，口径一致。
 */
import { diagnose, text, type DiagnosisReport, type Locale } from './engine.ts';
import { collectFacts, type DiagnosisFacts, type FactSource } from './facts.ts';
import { RULES } from './rules.ts';

export interface RunOptions {
  locale: Locale;
  instanceId?: string;
  visible: (instanceId: string) => boolean;
  /** 是否带日志与错误原文摘录 */
  excerpts: boolean;
  /**
   * 是否检查 Manager 级事实（代理、磁盘、时钟、云链路、断网缓存）。
   * 不检查时这些事实按「未采集」处理，实例级症状照常给出，而不是被一个看不见的根因吸收掉。
   */
  manager: boolean;
}

function withoutManager(facts: DiagnosisFacts): DiagnosisFacts {
  return {
    ...facts,
    proxy: { configured: false, missingNoProxy: [] },
    host: null, clock: null, cloud: null, spool: null,
    activeAlerts: facts.activeAlerts.filter((key) => key.startsWith('instance:')),
  };
}

export async function runDiagnosis(source: FactSource, options: RunOptions): Promise<DiagnosisReport> {
  const { facts, gaps } = await collectFacts(source, {
    visible: options.visible, ...(options.instanceId !== undefined ? { instanceId: options.instanceId } : {}),
  });
  const scoped = options.manager ? facts : withoutManager(facts);
  const managerGaps = options.manager ? gaps : [
    ...gaps.filter((g) => /^(health|logs|devices):/.test(g.item) || g.item === 'instances'),
    { item: 'manager', reason: text('没有检查 Manager 级项目（代理、磁盘、时钟、云链路、断网缓存）：需要告警读取范围', 'Manager-wide items (proxy, disk, clock, cloud link, offline buffer) were not checked: the alerts scope is required') },
  ];
  return diagnose(RULES, scoped, {
    locale: options.locale, now: facts.now, gaps: managerGaps, excerpts: options.excerpts, instances: facts.instances.length,
  });
}
