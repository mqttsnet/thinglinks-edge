import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diagnose, text, type Finding, type Rule } from './engine.ts';

type Facts = { fire: string[] };
const finding = (ruleId: string, over: Partial<Finding> = {}): Finding => ({
  ruleId, category: 'instance', severity: 'warning', confidence: 'medium', scope: { kind: 'instance', instanceId: 'a' },
  title: text(`${ruleId} 标题`, `${ruleId} title`), cause: text('根因', 'cause'), evidence: [], steps: [text('步骤', 'step')], ...over,
});
const rule = (id: string, make: () => Finding[], explains: string[] = []): Rule<Facts> => ({
  id, explains, evaluate: (f) => (f.fire.includes(id) ? make() : []),
});

test('findings are ranked by severity, then confidence, then library order', () => {
  const rules = [
    rule('info-high', () => [finding('info-high', { severity: 'info', confidence: 'high' })]),
    rule('warn-low', () => [finding('warn-low', { confidence: 'low' })]),
    rule('warn-high', () => [finding('warn-high', { confidence: 'high' })]),
    rule('crit', () => [finding('crit', { severity: 'critical', confidence: 'low' })]),
    rule('warn-high-2', () => [finding('warn-high-2', { confidence: 'high' })]),
  ];
  const report = diagnose(rules, { fire: rules.map((r) => r.id) }, { locale: 'zh-CN', now: 0 });
  assert.deepEqual(report.findings.map((f) => f.ruleId), ['crit', 'warn-high', 'warn-high-2', 'warn-low', 'info-high']);
  assert.equal(report.findings[0]!.title, 'crit 标题');
  assert.equal(report.checked.rules, 5);
});

test('a root cause absorbs the symptoms it explains in the same scope, or anywhere when it is manager-wide', () => {
  const rules = [
    rule('restart-loop', () => [finding('restart-loop', { severity: 'critical', confidence: 'high' }), finding('restart-loop', { scope: { kind: 'instance', instanceId: 'b' } })]),
    rule('oom', () => [finding('oom', { confidence: 'high' })], ['restart-loop']),
    rule('disk-full', () => [finding('disk-full', { scope: { kind: 'manager' } })], ['spool-write']),
    rule('spool-write', () => [finding('spool-write', { scope: { kind: 'manager' }, severity: 'critical' })]),
  ];
  const report = diagnose(rules, { fire: ['restart-loop', 'oom', 'disk-full', 'spool-write'] }, { locale: 'en-US', now: 0 });
  assert.deepEqual(report.findings.map((f) => `${f.ruleId}@${f.scope.kind === 'instance' ? f.scope.instanceId : 'manager'}`),
    ['oom@a', 'disk-full@manager', 'restart-loop@b'], '被解释的症状不再单独排第一');
  assert.deepEqual(report.findings[0]!.effects.map((e) => e.ruleId), ['restart-loop']);
  assert.equal(report.findings[0]!.effects[0]!.title, 'restart-loop title');
  // 根因继承它解释掉的最严重的症状级别：否则「磁盘满」排在「写盘失败」后面
  assert.equal(report.findings[0]!.severity, 'critical');
  assert.equal(report.findings[1]!.severity, 'critical');
});

test('a rule that throws is reported as a gap instead of hiding the other findings', () => {
  const rules: Rule<Facts>[] = [
    { id: 'broken', evaluate: () => { throw new Error('boom'); } },
    rule('ok', () => [finding('ok')]),
  ];
  const report = diagnose(rules, { fire: ['ok'] }, { locale: 'zh-CN', now: 0, gaps: [{ item: 'clock', reason: text('未配置时钟源', 'No clock source configured') }] });
  assert.deepEqual(report.findings.map((f) => f.ruleId), ['ok']);
  assert.deepEqual(report.gaps, [
    { item: 'clock', reason: '未配置时钟源' },
    { item: 'rule:broken', reason: '规则求值出错：boom' },
  ]);
});

test('log excerpts are dropped when the caller may not see logs', () => {
  const rules = [rule('x', () => [finding('x', { evidence: [{ text: text('日志里有 OOM', 'OOM in log'), excerpt: 'FATAL ERROR: heap out of memory' }] })])];
  const withLogs = diagnose(rules, { fire: ['x'] }, { locale: 'zh-CN', now: 0 });
  const without = diagnose(rules, { fire: ['x'] }, { locale: 'zh-CN', now: 0, excerpts: false });
  assert.equal(withLogs.findings[0]!.evidence[0]!.excerpt, 'FATAL ERROR: heap out of memory');
  assert.deepEqual(without.findings[0]!.evidence[0], { text: '日志里有 OOM' });
});

test('explanations chain through absorbed symptoms, and a tagged explanation only absorbs symptoms carrying that tag', () => {
  const rules = [
    rule('down', () => [finding('down', { severity: 'critical' })]),
    rule('restart-loop', () => [finding('restart-loop')], ['down']),
    rule('oom', () => [finding('oom', { confidence: 'high' })], ['restart-loop']),
    rule('disk-full', () => [finding('disk-full', { scope: { kind: 'manager' }, severity: 'info' })], ['spool-write#enospc', 'crash#enospc']),
    rule('spool-write', () => [finding('spool-write', { scope: { kind: 'manager' }, tags: ['enospc'] })]),
    rule('crash', () => [finding('crash', { scope: { kind: 'instance', instanceId: 'z' } })]),
  ];
  const report = diagnose(rules, { fire: rules.map((r) => r.id) }, { locale: 'zh-CN', now: 0 });
  assert.deepEqual(report.findings.map((f) => f.ruleId), ['oom', 'disk-full', 'crash']);
  assert.deepEqual(report.findings[0]!.effects.map((e) => e.ruleId), ['restart-loop', 'down'], '间接引起的也挂在根因下');
  assert.equal(report.findings[0]!.severity, 'critical');
  assert.deepEqual(report.findings[1]!.effects.map((e) => e.ruleId), ['spool-write'], '没有 ENOSPC 迹象的崩溃不归到磁盘头上');
});
