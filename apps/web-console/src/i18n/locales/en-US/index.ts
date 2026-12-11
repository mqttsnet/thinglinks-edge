import type { SameShape } from '../../core.ts';
import type { Messages } from '../zh-CN/index.ts';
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

/** Same shape as the Chinese source: a missing or extra key fails the type check. */
const enUS: SameShape<Messages> = { ...shell, dashboard, health, instances, templates, protocols, field, cloud, users, settings, audit, nodes, diag, backup, about, agents, alarms };

export default enUS;
