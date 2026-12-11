<script setup lang="ts">
import { NConfigProvider, NMessageProvider, NDialogProvider, darkTheme, zhCN, dateZhCN, enUS, dateEnUS } from 'naive-ui';
import { computed, onMounted, ref } from 'vue';
import { useSessionActivity } from './composables/useSessionActivity';
import { locale } from './i18n/index.ts';

useSessionActivity();

const prefersDark = ref(false);
onMounted(() => {
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  prefersDark.value = mq.matches;
  mq.addEventListener('change', (e) => { prefersDark.value = e.matches; });
});

// naive-ui 的主题与 tokens.css 的深浅色保持同步
const theme = computed(() => (prefersDark.value ? darkTheme : null));

// naive-ui 的颜色、字号与圆角跟 tokens.css 保持一致
const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
const PALETTE = {
  light: {
    primaryColor: '#1e4db7', primaryColorHover: '#2f5fc9', primaryColorPressed: '#17409e', primaryColorSuppl: '#2f5fc9',
    successColor: '#00a870', warningColor: '#e8900c', errorColor: '#e5484d', infoColor: '#3b82f6',
    textColorBase: '#1d2129', textColor1: '#1d2129', textColor2: '#4e5969', textColor3: '#86909c',
    borderColor: '#e5e6eb', dividerColor: '#e5e6eb', bodyColor: '#f5f6f8', cardColor: '#ffffff',
  },
  dark: {
    primaryColor: '#5183dd', primaryColorHover: '#6b97e6', primaryColorPressed: '#4673c7', primaryColorSuppl: '#6b97e6',
    successColor: '#2fbf8a', warningColor: '#f0a53a', errorColor: '#f26b6f', infoColor: '#6aa1f8',
    textColorBase: '#e6e8eb', textColor1: '#e6e8eb', textColor2: '#a9aeb8', textColor3: '#7d8390',
    borderColor: '#2e323b', dividerColor: '#2e323b', bodyColor: '#16181d', cardColor: '#1d2027',
    modalColor: '#1d2027', popoverColor: '#252932',
  },
};
const themeOverrides = computed(() => ({
  common: {
    ...(prefersDark.value ? PALETTE.dark : PALETTE.light),
    fontFamily: FONT,
    fontSize: '14px', fontSizeMini: '12px', fontSizeTiny: '12px', fontSizeSmall: '13px',
    fontSizeMedium: '14px', fontSizeLarge: '16px', fontSizeHuge: '16px',
    borderRadius: '6px', borderRadiusSmall: '4px',
  },
  Card: { borderRadius: '8px', titleFontSizeMedium: '16px', titleFontWeight: '600' },
  Button: { fontWeight: '500' },
  Tag: { borderRadius: '4px' },
  Empty: {
    iconSizeMedium: '40px', fontSizeMedium: '14px',
    textColor: prefersDark.value ? '#a9aeb8' : '#4e5969',
    iconColor: prefersDark.value ? '#4b505b' : '#c9cdd4',
  },
}));
// naive-ui 组件内置文案（分页、日期选择、空状态）跟随界面语言
const uiLocale = computed(() => (locale.value === 'en-US' ? enUS : zhCN));
const uiDateLocale = computed(() => (locale.value === 'en-US' ? dateEnUS : dateZhCN));
</script>

<template>
  <NConfigProvider :theme="theme" :theme-overrides="themeOverrides" :locale="uiLocale" :date-locale="uiDateLocale">
    <NMessageProvider>
      <NDialogProvider>
        <RouterView />
      </NDialogProvider>
    </NMessageProvider>
  </NConfigProvider>
</template>
