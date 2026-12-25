import { createApp } from 'vue';
import './styles/tokens.css';
import App from './App.vue';
import { router } from './router';
import { loadServerTexts } from './i18n/index.ts';

// 英文界面先取到后端文字的译文再显示，避免先闪一下中文
void loadServerTexts().then(() => { createApp(App).use(router).mount('#app'); });
