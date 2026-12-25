# 界面语言与时区

管理台支持简体中文和英文，时间可以按浏览器、网关或指定时区显示。本文先说怎么用，再说开发者怎么加文案、加语言。

## 使用

- **切换入口**：登录页底部可以切语言；登录后点右上角账号菜单 →「语言与时区」。改动立即生效，弹窗里能预览当前时间的显示效果。
- **偏好存在哪**：存在当前浏览器（`localStorage` 的 `tle.locale`、`tle.timeZone`），不跟账号走，也不影响别人。同一个人在现场平板和办公室电脑上可以各用各的时区。
- **默认语言**：第一次打开时按浏览器语言列表依次匹配，中文用简体中文、英文用英文，都匹配不上时用简体中文。
- **时区三种选法**：
  - 跟随浏览器（默认）；
  - 跟随网关：使用 Manager 容器的时区（Compose 的 `TZ`，默认 `Asia/Shanghai`），远程查看现场时，页面时间能和现场日志、设备时钟对上；
  - 指定时区：从 IANA 时区列表里搜索选择。
- **时间格式**：一律 24 小时制，按所选语言排列年月日。数据库里不带时区的时间按 UTC 解析后再换算。

只改显示，不改网关、容器和设备的时钟。

### 当前边界

- 后端返回的模板说明、诊断结论和错误提示会按界面语言显示；没有译文的新提示显示中文原文。
- 自己填写的内容（实例名称、设备名称、自建模板、自定义的产品信息）保持原样。
- 部署后写进流程的节点名称和节点状态是中文：流程由所有使用者共用，不随某个浏览器的语言变化。
- 审计筛选里的日期选择器按浏览器时区选取时间范围。

## 开发：添加和修改文案

文案在 `apps/web-console/src/i18n/locales/`，每种语言一个目录，每个页面一个文件：

```text
locales/
  zh-CN/            源语言
    index.ts        组合各模块，导出 Messages 类型
    shell.ts        外壳、导航、登录、偏好与全局通用词（common.*）
    instances.ts    实例页
    ...
  en-US/            与 zh-CN 结构完全一致
```

英文文件的类型是 `SameShape<typeof zh>`：缺键、多键都会让 `pnpm typecheck` 失败，所以先改中文，再补英文。

### 在组件里使用

```ts
import { t, formatTime, formatNumber } from '../../i18n/index.ts';
```

- 模板里直接 `{{ t('instances.create') }}`、`:placeholder="t('...')"`。
- 带变量用占位：词典写 `'已删除 {count} 条'`，调用 `t('audit.removed', { count })`。整句放进词典，不要把几段译文拼成一句，英文语序常常不同。
- 句子里有加粗、代码、链接时用 `I18nText`，占位由同名插槽填充：

  ```vue
  <I18nText k="login.setupDeadline">
    <template #minutes><b>{{ left }}</b></template>
  </I18nText>
  ```

- 时间用 `formatTime(value, style)`，数字用 `formatNumber(value)`，不要自己拼 `getHours()` 或调 `toLocaleString()`。

### 切换语言后要跟着变

`t()` 读取的是响应式状态，只有在渲染或 `computed` 里调用才会跟着语言切换：

- 模板、`computed`、事件处理函数里调用：没问题。
- `<script setup>` 顶层 `const label = t('...')`、模块顶层的常量数组和映射表：只在加载时取一次，切换后不变。改成 `computed(() => ...)`，或改成函数，或只存键、在使用处翻译。
- 键名需要动态拼接时，用 `Record<string, Key>` 映射表给出完整键名，让类型检查能查到每个键。

### 不翻译的内容

代码注释、日志、发给后端的取值（枚举值、协议名、审计动作码）、测试数据、品牌和协议名（ThingLinks、Node-RED、MQTT、Modbus、OPC UA、S7）。

### 后端返回的文字

后端只返回中文，由控制台翻译。译文在 `locales/en-US/server/`，键是中文原文，运行时填入的值写成 `{0}`、`{1}`，填入的值本身是中文时也会继续翻译：

```ts
'{0}应为 {1}–{2} 的整数': '{0} must be an integer from {1} to {2}',
```

- 接口报错由 `api/client.ts` 统一翻译。页面直接显示后端字段时用 `serverText(value)`；用户自己填写的内容不要传进去。
- 模板参数用 `template-model.ts` 的 `localizedFields()`、`templateName()`、`templateDescription()`。
- 新增或修改后端提示后要同步译文，漏掉时 `server-text.coverage.test.ts` 会列出缺少的原文和所在文件。只写日志、不在页面显示的文件加到该测试的 `NOT_SHOWN`。
- 译文只在英文界面按需加载，不增加中文界面的下载量。

### 添加一种语言

1. 在 `core.ts` 的 `Locale` 和 `LOCALES` 里加上语言代码和显示名，并在 `detectLocale` 里加匹配规则。
2. 复制 `locales/en-US/` 为新目录并翻译，类型检查会提示缺了哪些键。
3. 在 `i18n/index.ts` 的词典表里登记，在 `loadServerTexts()` 里加载后端文字的译文，并在 `App.vue` 给 naive-ui 选对应的 `locale` / `dateLocale`。

## 术语表

译文保持一致，新增术语先加到这里。英文界面用句首大写（sentence case），按钮以动词开头，不用 “Please”。

| 中文 | English | 说明 |
| --- | --- | --- |
| 实例 | Instance | Node-RED 实例 |
| 编辑器 | Editor | Node-RED 编辑器 |
| 流程 / 流程模板 | Flow / Flow template | |
| 部署 | Deploy | |
| 节点 / 节点管理 | Node / Node management | Node-RED 节点包 |
| 白名单 / 批准清单 | Allowlist | |
| 离线包 / 离线安装 | Offline package / Offline install | |
| 离线包库 / 本地库 | Offline package library / Local library | |
| 已装台账 | Installed inventory | 实例上已安装的节点 |
| 下发到实例 | Apply to instances | |
| 镜像 / 容器 | Image / Container | |
| 网关 | Gateway | 整台边缘设备 |
| 现场设备 | Field device | |
| 已纳管 / 未纳管 | Managed / Unmanaged | |
| 探测 | Scan | 扫描实例上的设备 |
| 点位 / 点表 | Point / Point table | |
| 采集 | Acquisition | 采集周期：polling interval |
| 试读 | Trial read | |
| 寄存器 / 从站地址 | Register / Unit ID | Modbus |
| 云平台 / 云连接 | Cloud platform / Cloud connection | |
| 租户 | Tenant | |
| 上报 | Upload | 设备数据送往云端 |
| 命令 / 回执 | Command / Receipt | 云端下发及其结果 |
| 断网缓存 | Offline buffer | |
| 补传 | Resend | 恢复联网后补发缓存数据 |
| 物模型 | Thing model | |
| 运维告警 | Operations alert | |
| 审计日志 | Audit log | |
| 健康监测 / 探针 | Health / Probe | |
| 备份 / 恢复 | Backup / Restore | |
| 远程诊断 / 诊断包 | Remote diagnostics / Diagnostic bundle | |
| 管理员 / 运维 / 只读 | Administrator / Operator / Viewer | 角色 |
| 无 / 查看 / 操作 | None / View / Operate | 单台实例的授权档位 |
| 操作人 | User | 审计记录里的执行者，避免和 Operator 角色混淆 |
| 口令 | Password | |
| 两步验证 / 验证器 / 恢复码 | Two-step verification / Authenticator app / Recovery code | |
| 会话 | Session | |
| 证书 | Certificate | |
| 数据策略 / 保留 | Data policy / Retention | |
