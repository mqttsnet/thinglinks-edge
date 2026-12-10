/**
 * 运维诊断引擎（C3）：事实快照 → 规则 → 排好序的结论。
 *
 * 规则只读事实、不做 I/O，所以能用固定快照做评测；引擎只负责三件事：
 * 逐条求值（单条出错记为缺口，不拖垮整份报告）、根因吸收它能解释的症状、排序与本地化。
 *
 * 「解释」的含义：同一范围内（或根因是整台 Manager 级别时任意范围），根因命中就把症状挂到它下面，
 * 不再单独占一条 —— 现场先看到的应该是「为什么」，而不是一串同源的「什么」。
 */
export type Locale = 'zh-CN' | 'en-US';
export interface Text { zh: string; en: string }
export const text = (zh: string, en: string): Text => ({ zh, en });

export type Severity = 'critical' | 'warning' | 'info';
export type Confidence = 'high' | 'medium' | 'low';
export type Category = 'instance' | 'nodes' | 'network' | 'cloud' | 'storage' | 'field' | 'host';
export type Scope =
  | { kind: 'manager' }
  | { kind: 'instance'; instanceId: string }
  | { kind: 'device'; instanceId: string; nodeId: string };

export interface Evidence {
  text: Text;
  /** 脱敏后的日志或错误原文摘录；没有日志权限的调用方（MCP）拿不到 */
  excerpt?: string;
}

export interface Finding {
  ruleId: string;
  category: Category;
  severity: Severity;
  confidence: Confidence;
  scope: Scope;
  title: Text;
  cause: Text;
  evidence: Evidence[];
  steps: Text[];
  /** 仓库内文档路径，如 docs/guides/diagnosis.md */
  docs?: string;
  /** 给「解释」关系用的细分标记，如 enospc：根因可以只解释带某个标记的症状 */
  tags?: string[];
}

export interface Rule<F> {
  id: string;
  /** 本规则是根因时，能解释掉的症状规则；`规则#标记` 只解释带该标记的症状 */
  explains?: string[];
  evaluate(facts: F): Finding[];
}

export interface Gap { item: string; reason: Text }

export interface RenderedEvidence { text: string; excerpt?: string }
export interface RenderedEffect { ruleId: string; scope: Scope; title: string }
export interface RenderedFinding {
  ruleId: string;
  category: Category;
  severity: Severity;
  confidence: Confidence;
  scope: Scope;
  title: string;
  cause: string;
  evidence: RenderedEvidence[];
  steps: string[];
  docs?: string;
  effects: RenderedEffect[];
}

export interface DiagnosisReport {
  generatedAt: string;
  locale: Locale;
  findings: RenderedFinding[];
  /** 没能检查的项：测不到不等于正常 */
  gaps: Array<{ item: string; reason: string }>;
  checked: { rules: number; instances: number };
}

export interface DiagnoseOptions {
  locale: Locale;
  now: number;
  /** 采集阶段就缺的事实 */
  gaps?: Gap[];
  /** false：去掉日志摘录（MCP 不给日志原文） */
  excerpts?: boolean;
  /** 参与诊断的实例数，只用于报告 */
  instances?: number;
}

const SEVERITY: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
const CONFIDENCE: Record<Confidence, number> = { high: 0, medium: 1, low: 2 };

const sameScope = (a: Scope, b: Scope) => a.kind === b.kind
  && (a.kind === 'manager' || (a.instanceId === (b as { instanceId: string }).instanceId
    && (a.kind !== 'device' || a.nodeId === (b as { nodeId: string }).nodeId)));
/** 根因覆盖得到症状：同一范围；Manager 级根因覆盖一切；实例级根因覆盖本实例下的设备 */
const covers = (cause: Scope, symptom: Scope) => cause.kind === 'manager' || sameScope(cause, symptom)
  || (cause.kind === 'instance' && symptom.kind === 'device' && symptom.instanceId === cause.instanceId);

export function diagnose<F>(rules: readonly Rule<F>[], facts: F, options: DiagnoseOptions): DiagnosisReport {
  const pick = (t: Text) => (options.locale === 'en-US' ? t.en : t.zh);
  const gaps = [...(options.gaps ?? [])];
  const found: Array<{ finding: Finding; order: number; effects: Finding[]; absorbed: boolean }> = [];
  rules.forEach((rule, order) => {
    try {
      for (const finding of rule.evaluate(facts)) found.push({ finding, order, effects: [], absorbed: false });
    } catch (error) {
      gaps.push({ item: `rule:${rule.id}`, reason: text(`规则求值出错：${(error as Error).message}`, `Rule failed: ${(error as Error).message}`) });
    }
  });
  const explainsOf = new Map(rules.map((r) => [r.id, r.explains ?? []]));
  const explains = (cause: Finding, symptom: Finding) => covers(cause.scope, symptom.scope)
    && (explainsOf.get(cause.ruleId) ?? []).some((entry) => {
      const [ruleId, tag] = entry.split('#');
      return ruleId === symptom.ruleId && (tag === undefined || (symptom.tags ?? []).includes(tag));
    });
  for (const symptom of found) {
    symptom.absorbed = found.some((cause) => cause !== symptom && explains(cause.finding, symptom.finding));
  }
  const top = found.filter((f) => !f.absorbed);
  /* 根因下挂上它直接或经由其它被吸收的症状间接引起的结论；先到先得，同一症状只挂一处 */
  const claimed = new Set<(typeof found)[number]>();
  const rank = (a: (typeof found)[number], b: (typeof found)[number]) => SEVERITY[a.finding.severity] - SEVERITY[b.finding.severity]
    || CONFIDENCE[a.finding.confidence] - CONFIDENCE[b.finding.confidence] || a.order - b.order;
  for (const root of [...top].sort(rank)) {
    const queue = [root];
    while (queue.length > 0) {
      const cause = queue.shift()!;
      for (const symptom of found) {
        if (!symptom.absorbed || claimed.has(symptom) || !explains(cause.finding, symptom.finding)) continue;
        claimed.add(symptom);
        root.effects.push(symptom.finding);
        queue.push(symptom);
      }
    }
  }
  const effective = (entry: (typeof found)[number]): Severity => entry.effects.reduce<Severity>(
    (worst, e) => (SEVERITY[e.severity] < SEVERITY[worst] ? e.severity : worst), entry.finding.severity);
  const ranked = top.map((f) => ({ ...f, severity: effective(f) }));
  ranked.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]
    || CONFIDENCE[a.finding.confidence] - CONFIDENCE[b.finding.confidence]
    || a.order - b.order);
  const keep = options.excerpts !== false;
  return {
    generatedAt: new Date(options.now).toISOString(),
    locale: options.locale,
    findings: ranked.map(({ finding, severity, effects }) => ({
      ruleId: finding.ruleId, category: finding.category, severity, confidence: finding.confidence, scope: finding.scope,
      title: pick(finding.title), cause: pick(finding.cause),
      evidence: finding.evidence.map((e) => ({ text: pick(e.text), ...(keep && e.excerpt !== undefined ? { excerpt: e.excerpt } : {}) })),
      steps: finding.steps.map(pick),
      ...(finding.docs ? { docs: finding.docs } : {}),
      effects: effects.map((e) => ({ ruleId: e.ruleId, scope: e.scope, title: pick(e.title) })),
    })),
    gaps: gaps.map((g) => ({ item: g.item, reason: pick(g.reason) })),
    checked: { rules: rules.length, instances: options.instances ?? 0 },
  };
}
