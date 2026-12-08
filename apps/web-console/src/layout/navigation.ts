/*
 * 侧栏导航与顶栏位置。
 *
 * 导航按语义分组：「运行」是看现场此刻怎么样，「对接」是配上下游怎么连。
 * 云对接放进「运行」会让人以为它也是个监控页，实际上它主要是改配置的地方。
 */
import type { Key } from '../i18n/index.ts';

/**
 * `title`/`label` 存的是文案键，显示时再按当前语言翻译。
 * `need` 省略即所有登录者可见；写了就要该动作才显示。
 */
export interface NavItem { name: string; title: Key; icon: string; need?: string }
export interface NavGroup { label: Key; items: NavItem[]; need?: string }
export interface Crumb { title: Key; name?: string }

export const NAV_GROUPS: NavGroup[] = [
  {
    label: 'nav.groups.run',
    items: [
      { name: 'dashboard', title: 'nav.dashboard', icon: 'M3 3h5v6H3ZM11 3h6v4h-6ZM3 12h5v5H3ZM11 10h6v7h-6Z' },
      { name: 'instances', title: 'nav.instances', icon: 'M3 5.2C3 4 5 3 8.5 3S14 4 14 5.2 12 7.4 8.5 7.4 3 6.4 3 5.2ZM3 5.2v9.6c0 1.2 2 2.2 5.5 2.2s5.5-1 5.5-2.2V5.2M3 10c0 1.2 2 2.2 5.5 2.2S14 11.2 14 10' },
      { name: 'health', title: 'nav.health', icon: 'M2 9h3l2-5 3 10 2-5h3' },
      // 放在实例旁边而不是「系统」组：套模板是产线上的日常动作，
      // 不是运维配置 —— 现场找它的时候是在找「怎么把这条线的流程复制到那条」
      { name: 'templates', title: 'nav.templates', need: 'template:view',
        icon: 'M4 3h7l3 3v11H4ZM11 3v3h3M6.5 9.5h5M6.5 12.5h5' },
      // field:view 目前三种角色都有，写出来是为了跟后端的判权一一对上：
      // 哪天收紧了角色表，这里不用改也会自己收起来
      { name: 'field', title: 'nav.field', need: 'field:view',
        icon: 'M7 3h6v3h3v8H4V6h3ZM7 6h6M2 8h2M2 12h2M16 8h2M16 12h2M8 9v2M12 9v2' },
      // 点位告警看的是现场此刻有没有异常，和现场数据放在一起；判权与现场数据相同（按实例授权过滤）
      { name: 'alarms', title: 'nav.alarms', need: 'field:view',
        icon: 'M5 8a5 5 0 0 1 10 0c0 4 1.5 5.5 1.5 5.5h-13S5 12 5 8ZM8.3 16.5a1.8 1.8 0 0 0 3.4 0' },
    ],
  },
  {
    label: 'nav.groups.connect',
    items: [
      { name: 'cloud', title: 'nav.cloud', icon: 'M6 15.5a3.5 3.5 0 0 1 .3-6.99A5 5 0 0 1 15.6 8.2 3.4 3.4 0 0 1 15 15.5Z' },
      // 放「对接」而不是「系统」：AI 助手和云平台一样是下游的消费方，这一页配的是它怎么连进来。
      // 只有管理员（agent:manage）看得到：签发令牌等于把现场数据交给一台外部程序
      { name: 'agents', title: 'nav.agents', need: 'agent:manage',
        icon: 'M5 6.5h8a2 2 0 0 1 2 2V13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8.5a2 2 0 0 1 2-2ZM9 6.5V4M9 4h.01M7 10h.01M11 10h.01M7.5 12.5h3M1.5 10v2M16.5 10v2' },
    ],
  },
  {
    label: 'nav.groups.system',
    // 只有管得了用户的人才看得到这一项。不是安全措施（后端自己判），
    // 而是不要把点进去必然 403 的入口摆在别人面前
    // 逐项判权限而不是整组判：运维能跑备份但管不了用户，
    // 整组挂 need 会把「备份」也一起藏掉
    items: [
      { name: 'users', title: 'nav.users', need: 'user:manage', icon: 'M2.6 16.5a5 5 0 0 1 9.8 0M7.5 8.6a2.9 2.9 0 1 0 0-5.8 2.9 2.9 0 0 0 0 5.8Zm6.2 0a2.4 2.4 0 1 0 0-4.8M14 11.4a4.4 4.4 0 0 1 3.4 5.1' },
      { name: 'audit', title: 'nav.audit', need: 'system:manage', icon: 'M4 2.5h8l3 3V17H4ZM12 2.5V6h3M7 9h5M7 12h5M7 15h3' },
      // 放在「系统」而不是「运行」：这一页的主体是「允许装什么」，
      // 和用户与权限一样是治理动作，不是产线上的日常操作。
      // 用 node:view（三种角色都有）—— 排障时要能查这台装了什么
      { name: 'nodes', title: 'nav.nodes', need: 'node:view',
        icon: 'M9 2.5 15.5 6v7L9 16.5 2.5 13V6ZM9 2.5V9m0 0 6.5-3M9 9l-6.5-3M9 9v7.5' },
      // 运维也有 diag:run —— 现场第一响应人就是他们，不能只给管理员
      { name: 'diag', title: 'nav.diag', need: 'diag:run', icon: 'M2 10h3l2.5-6 3.5 12 2.5-6h3' },
      { name: 'backup', title: 'nav.backup', need: 'backup:run', icon: 'M3 5.5C3 4.4 5.5 3.5 9 3.5s6 .9 6 2v7c0 1.1-2.5 2-6 2s-6-.9-6-2ZM3 9c0 1.1 2.5 2 6 2s6-.9 6-2' },
      // 不挂 need：每个人都要能进去管自己的两步验证。
      // 页内的「安全策略」那一块对没有 system:manage 的人是只读
      { name: 'settings', title: 'nav.settings', icon: 'M9 11.6a2.6 2.6 0 1 0 0-5.2 2.6 2.6 0 0 0 0 5.2Zm6.4-1.3a6.4 6.4 0 0 0-.1-1.1l1.5-1.2-1.5-2.6-1.8.7a6.4 6.4 0 0 0-1.9-1.1L11.3 3H8.3l-.3 1.9a6.4 6.4 0 0 0-1.9 1.1l-1.8-.7-1.5 2.6 1.5 1.2a6.4 6.4 0 0 0 0 2.2l-1.5 1.2 1.5 2.6 1.8-.7a6.4 6.4 0 0 0 1.9 1.1l.3 1.9h3l.3-1.9a6.4 6.4 0 0 0 1.9-1.1l1.8.7 1.5-2.6-1.5-1.2c.06-.36.1-.73.1-1.1Z' },
    ],
  },
];

/** 不在侧栏里、但有自己位置的页面：挂在哪一项下面 */
const NESTED: Record<string, { parent: string; title: Key }> = {
  logs: { parent: 'instances', title: 'nav.logs' },
};
const STANDALONE: Record<string, Key> = { about: 'nav.about' };

/**
 * 顶栏显示的位置。只做定位用，不是第二个标题：
 * 侧栏收起或窄屏时，用户仍能知道自己在哪个分组下。
 */
export function breadcrumbFor(groups: NavGroup[], routeName: string | undefined): Crumb[] {
  if (!routeName) return [];
  const standalone = STANDALONE[routeName];
  if (standalone) return [{ title: standalone }];
  const nested = NESTED[routeName];
  const target = nested ? nested.parent : routeName;
  for (const g of groups) {
    const item = g.items.find((i) => i.name === target);
    if (!item) continue;
    return nested
      ? [{ title: g.label }, { title: item.title, name: item.name }, { title: nested.title }]
      : [{ title: g.label }, { title: item.title }];
  }
  return [];
}
