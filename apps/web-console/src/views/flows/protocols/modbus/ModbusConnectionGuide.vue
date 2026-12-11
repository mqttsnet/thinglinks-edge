<script setup lang="ts">
import {computed} from 'vue';
import {NAlert,NTag,NSpace} from 'naive-ui';
import {MODBUS_READ_BATCH_SIZE} from './read-limits';
import {reviewModbusConnection} from './connection-review';
import {t} from '../../../../i18n/index.ts';
const props=defineProps<{values:Record<string,unknown>}>();
const review=computed(()=>reviewModbusConnection(props.values));
</script>

<template>
  <section class="modbus-guide" :aria-label="t('protocols.modbus.guide.label')">
    <NSpace :size="8">
      <NTag size="small" :bordered="false">{{ t('protocols.modbus.guide.acquisitionOnly') }}</NTag>
      <span>{{ review.endpoint || t('protocols.modbus.guide.hostRequired') }}</span>
      <span v-if="review.range">{{ t('protocols.modbus.guide.range', { fc: review.range.functionCode, start: review.range.start, end: review.range.end, quantity: review.range.quantity }) }}</span>
    </NSpace>
    <p>{{ t('protocols.modbus.guide.portHint') }}</p>
    <p v-if="review.batchCount > 1">{{ t('protocols.modbus.guide.batches', { batches: review.batchCount, size: MODBUS_READ_BATCH_SIZE }) }}</p>
    <p v-if="review.range?.reference">{{ t('protocols.modbus.guide.reference', { reference: review.range.reference }) }}</p>
    <NAlert v-for="notice in review.notices" :key="notice.code" type="warning" :bordered="false" class="notice">{{ notice.message }}</NAlert>
  </section>
</template>

<style scoped>
.modbus-guide { padding: 12px; border: 1px solid var(--border); border-radius: var(--rs); margin: 12px 0; overflow-wrap: anywhere; }
p { font-size: var(--fs-xs); color: var(--text-2); margin: 8px 0 0; }
.notice { margin-top: 8px; }
</style>
