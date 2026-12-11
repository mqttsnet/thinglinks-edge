<script setup lang="ts">
/**
 * 语言与时区。改动即时生效，页面上的时间和文案马上跟着变，看得见效果再关。
 * 偏好存在这台浏览器里，不影响别人，也不改网关和设备的时钟。
 */
import { computed } from 'vue';
import { NButton, NForm, NFormItem, NModal, NRadioButton, NRadioGroup, NSelect, type SelectOption } from 'naive-ui';
import {
  LOCALES, availableTimeZones, browserTimeZone, formatTime, gatewayTimeZone, locale, setLocale,
  setTimeZonePreference, t, timeZonePref, type Locale,
} from '../i18n/index.ts';

const show = defineModel<boolean>('show', { required: true });

const zoneOptions = computed<SelectOption[]>(() => [
  { label: t('prefs.tzBrowser', { zone: browserTimeZone }), value: 'browser' },
  {
    label: gatewayTimeZone.value ? t('prefs.tzGateway', { zone: gatewayTimeZone.value }) : t('prefs.tzGatewayUnknown'),
    value: 'gateway',
  },
  { type: 'group', label: t('prefs.tzCustom'), key: 'custom',
    children: availableTimeZones().map((zone) => ({ label: zone, value: zone })) },
]);
const preview = computed(() => t('prefs.preview', { time: formatTime(new Date()) }));
</script>

<template>
  <NModal v-model:show="show" preset="card" :title="t('prefs.title')" style="max-width: 480px">
    <NForm label-placement="top">
      <NFormItem :label="t('prefs.language')">
        <NRadioGroup :value="locale" @update:value="(value: Locale) => setLocale(value)">
          <NRadioButton v-for="item in LOCALES" :key="item.value" :value="item.value">{{ item.label }}</NRadioButton>
        </NRadioGroup>
      </NFormItem>
      <NFormItem :label="t('prefs.timeZone')">
        <NSelect :value="timeZonePref" :options="zoneOptions" filterable :placeholder="t('prefs.tzSearch')"
                 @update:value="(value: string) => setTimeZonePreference(value)" />
      </NFormItem>
    </NForm>
    <p class="hint">{{ t('prefs.tzHint') }}</p>
    <p class="preview">{{ preview }}</p>
    <p v-if="locale !== 'zh-CN'" class="hint">{{ t('prefs.partial') }}</p>
    <template #footer>
      <div class="foot"><NButton type="primary" @click="show = false">{{ t('common.done') }}</NButton></div>
    </template>
  </NModal>
</template>

<style scoped>
.hint { margin: 0 0 8px; color: var(--text-2); font-size: var(--fs-xs); line-height: 1.6; }
.preview { margin: 0 0 8px; font-size: var(--fs-sm); font-variant-numeric: tabular-nums; }
.foot { display: flex; justify-content: flex-end; }
</style>
