<script setup lang="ts">
/** 把正在配置的设备登记到平台，成为这台网关的子设备。登记过的只核对，不会重复创建。 */
import { computed, ref, watch } from 'vue';
import { NAlert, NButton } from 'naive-ui';
import { api, ApiError } from '../../../api/client';
import type { CloudDeviceRegistration } from '../../../api/types';
import { t } from '../../../i18n/index.ts';

const props = defineProps<{ instanceId: string; values: Record<string, unknown>; protocol: string; disabled: boolean }>();
const text = (key: string) => (typeof props.values[key] === 'string' ? props.values[key].trim() : '');
const nodeId = computed(() => text('nodeId'));
const product = computed(() => text('productIdentification'));
const ready = computed(() => Boolean(props.instanceId && nodeId.value && product.value));
const busy = ref(false), error = ref('');
const result = ref<CloudDeviceRegistration | null>(null);
let generation = 0;
watch([nodeId, product, () => props.instanceId], () => { generation += 1; result.value = null; error.value = ''; busy.value = false; });

async function register() {
  const ticket = ++generation;
  busy.value = true; error.value = ''; result.value = null;
  try {
    const response = await api.registerCloudDevice({
      instanceId: props.instanceId, nodeId: nodeId.value, name: text('deviceName'), productIdentification: product.value, model: props.protocol,
    });
    if (ticket === generation) result.value = response;
  } catch (e) {
    if (ticket === generation) error.value = e instanceof ApiError ? e.message : t('templates.register.failed');
  } finally {
    if (ticket === generation) busy.value = false;
  }
}
</script>

<template>
  <div class="register">
    <NButton size="small" :loading="busy" :disabled="disabled || !ready" @click="register">{{ t('templates.register.action') }}</NButton>
    <span class="hint">{{ t(ready ? 'templates.register.hint' : 'templates.register.needFields') }}</span>
    <NAlert v-if="error" type="error" :bordered="false" class="wide">{{ error }}</NAlert>
    <NAlert v-if="result" :type="result.productMatched ? 'success' : 'warning'" :bordered="false" class="wide">
      {{ t(result.state === 'created' ? 'templates.register.created' : 'templates.register.exists', { device: nodeId }) }}
      <p v-if="!result.productMatched">{{ t('templates.register.productMismatch', { actual: result.productIdentification, expected: product }) }}</p>
    </NAlert>
  </div>
</template>

<style scoped>
.register { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin: 0 0 16px; }
.hint { color: var(--text-2); font-size: var(--fs-xs); }
.wide { flex-basis: 100%; }
</style>
