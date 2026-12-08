/**
 * 源语言词典（简体中文）。新增文案先加在对应模块文件里；
 * 英文词典按同样的结构校验，缺键或多键都会让类型检查失败。
 */
import shell from './shell.ts';
import dashboard from './dashboard.ts';
import health from './health.ts';
import instances from './instances.ts';
import templates from './templates.ts';
import protocols from './protocols.ts';
import field from './field.ts';
import cloud from './cloud.ts';
import users from './users.ts';
import settings from './settings.ts';
import audit from './audit.ts';
import nodes from './nodes.ts';
import diag from './diag.ts';
import backup from './backup.ts';
import about from './about.ts';
import agents from './agents.ts';
import alarms from './alarms.ts';

const zhCN = { ...shell, dashboard, health, instances, templates, protocols, field, cloud, users, settings, audit, nodes, diag, backup, about, agents, alarms };

export default zhCN;
export type Messages = typeof zhCN;
