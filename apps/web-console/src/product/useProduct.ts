import { computed, readonly, ref, watchEffect } from 'vue';
import { api, basePath } from '../api/client';
import type { ProductMetadata } from './types';
import { t } from '../i18n/index.ts';

// Empty loading state intentionally contains no duplicate product defaults.
const metadata = ref<ProductMetadata | null>(null);
const error = ref('');
let inflight: Promise<void> | undefined;

// 标签页标题跟随语言：产品信息到达前用通用名称，到达后带上产品名
if (typeof document !== 'undefined') {
  watchEffect(() => {
    document.title = metadata.value ? t('common.consoleTitle', { name: metadata.value.name }) : t('common.console');
  });
}

export async function loadProduct(): Promise<void> {
  if (metadata.value) return;
  if (!inflight) inflight = api.product().then(({ product }) => {
    metadata.value = product;
    error.value = '';
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (icon && product.logoUrl) icon.href = assetUrl(product.logoUrl);
  }).catch(() => { error.value = t('common.productUnavailable'); }).finally(() => { inflight = undefined; });
  await inflight;
}

function assetUrl(url: string): string {
  return /^https?:\/\//i.test(url) ? url : `${basePath}/${url}`;
}

export function useProduct() {
  return { product: readonly(metadata), error: readonly(error), loadProduct,
    logoUrl: computed(() => metadata.value?.logoUrl ? assetUrl(metadata.value.logoUrl) : '') };
}
