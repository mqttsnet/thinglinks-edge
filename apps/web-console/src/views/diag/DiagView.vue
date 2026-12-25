<script setup lang="ts">
/**
 * 远程诊断（T4.5）。
 *
 * 两件事，顺序是有意的：**先探测、再导包**。
 * 现场排障九成先问「连不连得上」，那一步秒级出结果、能边改配置边看；
 * 导整包是把现场状态寄回来给别人看的，属于第二步。
 *
 * 这里没有「受控终端」。需求里写过，但实现它要在受限 docker 代理上重新放开
 * `exec` —— 那正是整个隔离模型的支点，不能为了方便打开。替代方案就是下面
 * 这组固定的、每次进审计的诊断动作。
 */
import { ref, computed, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import {
  NButton, NCard, NInput, NInputNumber, NSelect, NSpin, NAlert, NTag, useMessage,
} from 'naive-ui';
import { api, ApiError } from '../../api/client';
import type { DiagProbeResponse, DiagnosisFinding, DiagnosisReport, DiagnosisScope, EndpointProbe } from '../../api/types';
import FieldHelp from '../../components/FieldHelp.vue';
import { formatTime, locale, t, serverText } from '../../i18n/index.ts';
import I18nText from '../../i18n/I18nText.ts';

const message = useMessage();
const route = useRoute();

/** 一行一个目标。用多行文本而不是标签输入：现场常常是从配置里整段粘过来的 */
const targetsText = ref('');
const timeoutMs = ref(5000);
const probing = ref(false);
const result = ref<DiagProbeResponse | null>(null);
const probeError = ref('');
/**
 * 「没目标可探」不是错误。
 *
 * 页面一打开就自动探一次云 broker，这台还没配云时没有目标。
 * 这种情况走中性空状态，把「该做什么」说出来。
 */
const nothingToProbe = ref(false);

const targets = computed(() =>
  targetsText.value.split('\n').map((s) => s.trim()).filter(Boolean));

/** 后端上限 8 个，这里提前提示，不等提交才报错 */
const tooMany = computed(() => targets.value.length > 8);

const localTime = (iso?: string) => formatTime(iso);

function humanUptime(sec: number): string {
  if (sec < 60) return t('diag.clock.seconds', { n: Math.round(sec) });
  if (sec < 3600) return t('diag.clock.minutes', { n: Math.round(sec / 60) });
  if (sec < 86400) return t('diag.clock.hours', { n: (sec / 3600).toFixed(1) });
  return t('diag.clock.days', { n: (sec / 86400).toFixed(1) });
}

/** 一条探测的总体结论：解析失败 / 连不通 / 通 */
function verdict(p: EndpointProbe): { text: string; type: 'success' | 'error' | 'warning' } {
  if (p.tcp?.ok) return { text: t('diag.probe.reachable'), type: 'success' };
  if (p.dns && !p.dns.ok) return { text: t('diag.probe.dnsFailed'), type: 'error' };
  return { text: t('diag.probe.unreachable'), type: 'error' };
}

async function runProbe() {
  probing.value = true;
  probeError.value = '';
  nothingToProbe.value = false;
  try {
    const response = await api.diagProbe(targets.value, timeoutMs.value);
    nothingToProbe.value = response.probes.length === 0;
    result.value = nothingToProbe.value ? null : response;
  } catch (e) {
    result.value = null;
    probeError.value = e instanceof ApiError ? e.message : t('diag.probe.failed');
  } finally {
    probing.value = false;
  }
}

// ── 自动诊断（C3）────────────────────────────────────────

const instanceOptions = ref<Array<{ label: string; value: string }>>([]);
/** 从「现场设备」点进来时只看那台实例 */
const diagnoseInstance = ref<string | null>(typeof route.query['instance'] === 'string' ? route.query['instance'] : null);
const diagnosing = ref(false);
const report = ref<DiagnosisReport | null>(null);
const diagnoseError = ref('');

async function runDiagnosis() {
  diagnosing.value = true;
  diagnoseError.value = '';
  try {
    report.value = await api.diagnose(locale.value, diagnoseInstance.value ?? undefined);
  } catch (e) {
    report.value = null;
    diagnoseError.value = e instanceof ApiError ? e.message : t('diag.auto.failed');
  } finally {
    diagnosing.value = false;
  }
}

function scopeText(scope: DiagnosisScope): string {
  if (scope.kind === 'manager') return t('diag.auto.scopeManager');
  if (scope.kind === 'instance') return t('diag.auto.scopeInstance', { id: scope.instanceId });
  return t('diag.auto.scopeDevice', { node: scope.nodeId, id: scope.instanceId });
}

const severityType = (f: DiagnosisFinding) => (f.severity === 'critical' ? 'error' : f.severity === 'warning' ? 'warning' : 'info');

// ── 诊断包 ──────────────────────────────────────────────

const exporting = ref(false);
const logTail = ref(500);

async function exportBundle() {
  exporting.value = true;
  try {
    const { blob, filename } = await api.diagBundle(targets.value, logTail.value);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    message.success(t('diag.bundle.exported', { filename }));
  } catch (e) {
    // 自检拒绝时后端会给出 hint，那句才是能照做的部分，别截断
    message.error(e instanceof ApiError ? e.message : t('diag.bundle.failed'), { duration: 8000 });
  } finally {
    exporting.value = false;
  }
}

// 打开就先探一次云 broker —— 不填任何东西也该有结果，那是最常问的一件事；诊断同理，先给结论
onMounted(() => {
  void runProbe();
  void runDiagnosis();
  api.instances().then(({ instances }) => {
    instanceOptions.value = instances.map((i) => ({ label: i.name ? `${i.name} (${i.id})` : i.id, value: i.id }));
  }).catch(() => { instanceOptions.value = []; });
});
</script>

<template>
  <div class="page">
    <div class="bar">
      <div>
        <h2>{{ t('diag.title') }}</h2>
      </div>
    </div>

    <!-- 零、自动诊断 -->
    <NCard class="card" :bordered="false">
      <div class="head">
        <h3>
          {{ t('diag.auto.title') }}
          <FieldHelp>
            <p><I18nText k="diag.auto.helpWhat"><template #rules><b>{{ t('diag.auto.helpWhatBold') }}</b></template></I18nText></p>
            <p class="fh-warn"><I18nText k="diag.auto.helpLimit"><template #notModel><b>{{ t('diag.auto.helpLimitBold') }}</b></template></I18nText></p>
            <p>{{ t('diag.auto.helpReadOnly') }}</p>
          </FieldHelp>
        </h3>
        <div class="tools">
          <NSelect v-model:value="diagnoseInstance" size="small" clearable style="width: 220px"
                   :options="instanceOptions" :placeholder="t('diag.auto.allInstances')" />
          <NButton type="primary" size="small" :loading="diagnosing" @click="runDiagnosis">{{ t('diag.auto.run') }}</NButton>
        </div>
      </div>

      <NAlert v-if="diagnoseError" type="error" :bordered="false">{{ diagnoseError }}</NAlert>
      <NSpin :show="diagnosing">
        <template v-if="report">
          <p class="hint">{{ t('diag.auto.summary', { rules: report.checked.rules, instances: report.checked.instances, time: formatTime(report.generatedAt) }) }}</p>
          <NAlert v-if="report.findings.length === 0" type="success" :bordered="false" style="margin-top:10px">
            {{ t('diag.auto.clean') }} {{ t('diag.auto.cleanHint') }}
          </NAlert>
          <template v-else>
            <p class="lead">{{ t('diag.auto.found', { count: report.findings.length }) }}</p>
            <div class="findings">
              <div v-for="(f, index) in report.findings" :key="`${f.ruleId}-${index}`" class="finding" :class="f.severity">
                <div class="ph">
                  <NTag size="small" :bordered="false" :type="severityType(f)">{{ t(`diag.auto.severity.${f.severity}`) }}</NTag>
                  <span class="ftitle">{{ serverText(f.title) }}</span>
                  <span class="muted scope">{{ scopeText(f.scope) }} · {{ t(`diag.auto.confidence.${f.confidence}`) }}</span>
                </div>
                <p class="para"><span class="lb2">{{ t('diag.auto.cause') }}</span> {{ serverText(f.cause) }}</p>
                <div v-if="f.evidence.length" class="para">
                  <span class="lb2">{{ t('diag.auto.evidence') }}</span>
                  <ul>
                    <li v-for="(e, i) in f.evidence" :key="i">{{ serverText(e.text) }}<pre v-if="e.excerpt" class="excerpt mono">{{ e.excerpt }}</pre></li>
                  </ul>
                </div>
                <div class="para">
                  <span class="lb2">{{ t('diag.auto.steps') }}</span>
                  <ol><li v-for="(step, i) in f.steps" :key="i">{{ serverText(step) }}</li></ol>
                </div>
                <p v-if="f.effects.length" class="hint">
                  {{ t('diag.auto.effects') }}
                  <span v-for="(e, i) in f.effects" :key="i">{{ i ? t('common.listSeparator') : '' }}{{ t('diag.auto.effectItem', { title: serverText(e.title), scope: scopeText(e.scope) }) }}</span>
                </p>
                <p v-if="f.docs" class="hint mono">{{ t('diag.auto.docs', { path: f.docs }) }}</p>
              </div>
            </div>
          </template>
          <NAlert v-if="report.gaps.length" type="info" :bordered="false" style="margin-top:12px">
            {{ t('diag.auto.gaps') }}
            <ul class="gaps"><li v-for="g in report.gaps" :key="g.item">{{ serverText(g.reason) }}</li></ul>
          </NAlert>
        </template>
        <p v-else-if="diagnosing" class="hint pad">{{ t('diag.auto.running') }}</p>
      </NSpin>
    </NCard>

    <!-- 一、连通性 -->
    <NCard class="card" :bordered="false">
      <div class="head">
        <h3>
          {{ t('diag.probe.title') }}
          <FieldHelp>
            <p><I18nText k="diag.probe.helpQuestions"><template #questions><b>{{ t('diag.probe.helpQuestionsBold') }}</b></template></I18nText></p>
            <p><I18nText k="diag.probe.helpNoCommand"><template #noCommand><b>{{ t('diag.probe.helpNoCommandBold') }}</b></template></I18nText></p>
            <p>{{ t('diag.probe.helpAudited') }}</p>
          </FieldHelp>
        </h3>
        <NButton type="primary" size="small" :loading="probing"
                 :disabled="tooMany" @click="runProbe">{{ t('diag.probe.start') }}</NButton>
      </div>

      <div class="form">
        <div class="fl">
          <span class="lb">
            {{ t('diag.probe.targets') }}
            <FieldHelp>
              <p><I18nText k="diag.probe.targetsHelpBlank"><template #blank><b>{{ t('diag.probe.targetsHelpBlankBold') }}</b></template></I18nText></p>
              <p><I18nText k="diag.probe.targetsHelpFormat">
                <template #hostPort><code>host:port</code></template>
                <template #mqtts><code>mqtts://broker.example.com</code></template>
                <template #https><code>https://x.com</code></template>
              </I18nText></p>
              <p><I18nText k="diag.probe.targetsHelpIpv6"><template #ipv6><code>[2001:db8::1]:1883</code></template></I18nText></p>
              <p class="fh-warn">{{ t('diag.probe.targetsHelpLimit') }}</p>
            </FieldHelp>
          </span>
          <NInput
            v-model:value="targetsText" type="textarea" class="mono"
            :autosize="{ minRows: 3, maxRows: 8 }"
            :placeholder="t('diag.probe.targetsPlaceholder')" />
          <span class="hint">
            {{ targets.length === 0 ? t('diag.probe.targetsDefault') : t('diag.probe.targetsCount', { count: targets.length }) }}
          </span>
        </div>

        <div class="fs">
          <span class="lb">
            {{ t('diag.probe.timeout') }}
            <FieldHelp>
              <p>{{ t('diag.probe.timeoutHelpWait') }}</p>
              <p>{{ t('diag.probe.timeoutHelpLimit') }}</p>
            </FieldHelp>
          </span>
          <NInputNumber v-model:value="timeoutMs" :min="500" :max="15000" :step="500"
                        style="width: 100%" />
        </div>
      </div>

      <NAlert v-if="tooMany" type="warning" :bordered="false" style="margin-top:12px">
        {{ t('diag.probe.tooMany') }}
      </NAlert>
      <NAlert v-if="probeError" type="error" :bordered="false" style="margin-top:12px">
        {{ probeError }}
      </NAlert>
      <NAlert v-else-if="nothingToProbe" type="info" :bordered="false" style="margin-top:12px">
        <I18nText k="diag.probe.nothingToProbe"><template #hostPort><code class="mono">host:port</code></template></I18nText>
      </NAlert>

      <NSpin :show="probing">
        <div v-if="result?.probes.length" class="results">
          <div v-for="p in result.probes" :key="p.target" class="probe">
            <div class="ph">
              <span class="tgt mono">{{ p.target }}</span>
              <NTag size="small" :bordered="false" :type="verdict(p).type">{{ verdict(p).text }}</NTag>
            </div>
            <div class="kv">
              <div>
                <span class="lb2">{{ t('diag.probe.dns') }}</span>
                <span v-if="!p.dns" class="muted">—</span>
                <span v-else-if="p.dns.ok" class="mono">
                  {{ p.dns.addresses.join(t('common.listSeparator')) || t('diag.probe.noAddress') }}
                  <span class="muted">· {{ p.dns.elapsedMs }}ms</span>
                </span>
                <span v-else class="bad">{{ serverText(p.dns.error) || t('diag.probe.resolveFailed') }}</span>
              </div>
              <div>
                <span class="lb2">
                  {{ t('diag.probe.tcp') }}
                  <FieldHelp>
                    <p><I18nText k="diag.probe.tcpHelpHandshake"><template #handshake><b>{{ t('diag.probe.tcpHelpHandshakeBold') }}</b></template></I18nText></p>
                    <p class="fh-warn"><I18nText k="diag.probe.tcpHelpFalsePositive"><template #notUsable><b>{{ t('diag.probe.tcpHelpFalsePositiveBold') }}</b></template></I18nText></p>
                  </FieldHelp>
                </span>
                <span v-if="!p.tcp" class="muted">{{ t('diag.probe.notConnected') }}</span>
                <span v-else-if="p.tcp.ok" class="mono">
                  {{ p.tcp.host }}:{{ p.tcp.port }}
                  <span class="muted">· {{ p.tcp.elapsedMs }}ms</span>
                  <span v-if="p.tcp.remoteAddress" class="muted">· {{ t('diag.probe.remoteAddress', { address: p.tcp.remoteAddress }) }}</span>
                </span>
                <span v-else class="bad">{{ serverText(p.tcp.error) || t('diag.probe.connectFailed') }}</span>
              </div>
            </div>
            <p class="summary">{{ serverText(p.summary) }}</p>
          </div>

          <NAlert type="info" :bordered="false" style="margin-top:4px">{{ serverText(result.note) }}</NAlert>
        </div>
        <p v-else-if="!probing && !probeError && !nothingToProbe" class="hint pad">{{ t('diag.probe.noResult') }}</p>
      </NSpin>
    </NCard>

    <!-- 二、本机时钟 -->
    <NCard v-if="result" class="card" :bordered="false">
      <h3>
        {{ t('diag.clock.title') }}
        <FieldHelp>
          <p><I18nText k="diag.clock.helpNoError"><template #noError><b>{{ t('diag.clock.helpNoErrorBold') }}</b></template></I18nText></p>
          <p><I18nText k="diag.clock.helpNtp">
            <template #ntp><code>NTP_SERVER</code></template>
            <template #noPretend><b>{{ t('diag.clock.helpNtpBold') }}</b></template>
          </I18nText></p>
        </FieldHelp>
      </h3>
      <div class="kv wide">
        <div><span class="lb2">{{ t('diag.clock.localTime') }}</span><span class="mono">{{ localTime(result.clock.localTime) }}</span></div>
        <div><span class="lb2">{{ t('diag.clock.timezone') }}</span><span class="mono">{{ result.clock.timezone }}</span></div>
        <div>
          <span class="lb2">
            {{ t('diag.clock.uptime') }}
            <FieldHelp>
              <p>{{ t('diag.clock.uptimeHelpWhat') }}</p>
              <p><I18nText k="diag.clock.uptimeHelpRestart"><template #restarted><b>{{ t('diag.clock.uptimeHelpRestartBold') }}</b></template></I18nText></p>
            </FieldHelp>
          </span>
          <span class="num">{{ humanUptime(result.clock.uptimeSec) }}</span>
        </div>
        <div v-if="result.clock.offsetMs !== undefined">
          <span class="lb2">
            {{ t('diag.clock.offset') }}
            <FieldHelp>
              <p><I18nText k="diag.clock.offsetHelpSign"><template #slower><b>{{ t('diag.clock.offsetHelpSignBold') }}</b></template></I18nText></p>
              <p>{{ t('diag.clock.offsetHelpAct') }}</p>
            </FieldHelp>
          </span>
          <span class="num" :class="{ bad: Math.abs(result.clock.offsetMs) > 5000 }">
            {{ result.clock.offsetMs }} ms
            <span v-if="result.clock.roundtripMs" class="muted">· {{ t('diag.clock.roundtrip', { ms: result.clock.roundtripMs }) }}</span>
          </span>
        </div>
        <div v-if="result.clock.server">
          <span class="lb2">{{ t('diag.clock.server') }}</span><span class="mono">{{ result.clock.server }}</span>
        </div>
      </div>
      <p class="hint" style="margin-top:10px">{{ serverText(result.clock.note) }}</p>
    </NCard>

    <!-- 三、诊断包 -->
    <NCard class="card" :bordered="false">
      <div class="head">
        <h3>
          {{ t('diag.bundle.title') }}
          <FieldHelp>
            <p>{{ t('diag.bundle.helpContents') }}</p>
            <p><I18nText k="diag.bundle.helpRedact">
              <template #selfCheck><b>{{ t('diag.bundle.helpRedactSelfCheck') }}</b></template>
              <template #reject><b>{{ t('diag.bundle.helpRedactReject') }}</b></template>
            </I18nText></p>
            <p class="fh-warn">{{ t('diag.bundle.helpSensitive') }}</p>
          </FieldHelp>
        </h3>
        <NButton type="primary" size="small" :loading="exporting" @click="exportBundle">
          {{ t('diag.bundle.export') }}
        </NButton>
      </div>

      <div class="fs">
        <span class="lb">
          {{ t('diag.bundle.logTail') }}
          <FieldHelp>
            <p>{{ t('diag.bundle.logTailHelpSize') }}</p>
            <p>{{ t('diag.bundle.logTailHelpSlow') }}</p>
          </FieldHelp>
        </span>
        <NInputNumber v-model:value="logTail" :min="0" :max="5000" :step="100" style="width: 200px" />
      </div>

      <p class="hint" style="margin-top:10px">
        {{ t('diag.bundle.targetsIncluded') }}
      </p>
    </NCard>
  </div>
</template>

<style scoped>
.page { display: flex; flex-direction: column; gap: 18px; }
.bar { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
h2 { margin: 0 0 4px; font-size: var(--fs-xl); }
h3 { margin: 0; font-size: var(--fs-md); }
.card { border-radius: var(--r); box-shadow: var(--shadow); margin-bottom: 16px; }
.head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
.tools { display: flex; align-items: center; gap: 8px; }
.lead { margin: 12px 0 8px; font-size: var(--fs-sm); color: var(--text-2); }
.findings { display: flex; flex-direction: column; gap: 12px; }
.finding { padding: 12px 14px; border: 1px solid var(--border); border-left-width: 3px; border-radius: var(--rs); }
.finding.critical { border-left-color: var(--error); }
.finding.warning { border-left-color: var(--warning); }
.ftitle { font-weight: 600; font-size: var(--fs-sm); color: var(--text); }
.scope { font-size: var(--fs-xs); margin-left: auto; }
.para { margin: 6px 0 0; font-size: var(--fs-sm); color: var(--text-2); line-height: 1.7; }
.para ul, .para ol, .gaps { margin: 4px 0 0; padding-left: 20px; }
.excerpt { margin: 4px 0 0; padding: 6px 8px; background: var(--grey100); border-radius: 4px; font-size: var(--fs-xs); white-space: pre-wrap; word-break: break-all; }

.form { display: flex; gap: 16px; align-items: flex-start; flex-wrap: wrap; }
.fl { flex: 1; min-width: 280px; display: flex; flex-direction: column; gap: 5px; }
.fs { display: flex; flex-direction: column; gap: 5px; min-width: 160px; }
.lb { font-size: var(--fs-xs); color: var(--text-2); }
.lb2 { font-size: var(--fs-xs); color: var(--muted); }

.results { display: flex; flex-direction: column; gap: 12px; margin-top: 16px; }
.probe { padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--rs); }
.ph { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
.tgt { font-size: var(--fs-sm); color: var(--text); font-weight: 600; }

.kv { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 10px 20px; }
.kv.wide { grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); }
.kv > div { display: flex; flex-direction: column; gap: 3px; }
.summary { margin: 10px 0 0; font-size: var(--fs-sm); color: var(--text-2); line-height: 1.7; }

.bad { color: var(--error); }
.muted { color: var(--muted); }
.hint { font-size: var(--fs-xs); color: var(--muted); line-height: 1.7; margin: 0; }
.hint.pad { padding: 24px 0; text-align: center; }
/* 限定在正文内：scoped 样式会跟着插槽内容跑进 FieldHelp 的传送门（12 号文 5.1） */
.hint code, .summary code, .n-alert code { background: var(--grey100); padding: 1px 5px; border-radius: 4px; }
</style>
