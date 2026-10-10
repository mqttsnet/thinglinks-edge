<script setup lang="ts">
import SecuritySettingsPanel from './settings/SecuritySettingsPanel.vue';
</script>

<template>
  <div class="page">
    <div class="bar"><h2>系统设置</h2><p class="sub">管理登录安全与两步验证</p></div>
    <SecuritySettingsPanel />
  </div>
</template>

<style scoped>
.page { display:flex; flex-direction:column; gap:18px; }
.bar h2 { margin:0; font-size:23px; font-weight:650; color:var(--primary); }
.sub { margin:4px 0 0; color:var(--muted); font-size:13px; }
</style>
