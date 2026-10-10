import type { SystemSettings } from '../../../api/types.ts';

export const securityFields = {
  sessionIdleMin: '会话空闲上限', loginMaxFailures: '登录失败锁定次数', loginLockMin: '锁定时长',
  require2fa: '强制全员两步验证', updateCheckEnabled: '升级检查',
} as const;
type Key = keyof typeof securityFields;
export type SecurityForm = Pick<SystemSettings, Key>;
const keys = Object.keys(securityFields) as Key[];
function fields(settings: SystemSettings): SecurityForm {
  return Object.fromEntries(keys.map(key => [key, settings[key]])) as SecurityForm;
}

/** Retain the loaded revision until a user explicitly reconciles a newer server snapshot. */
export class SecurityDraft {
  baseline: SystemSettings | null = null;
  latest: SystemSettings | null = null;
  form: SecurityForm = { sessionIdleMin: 480, loginMaxFailures: 5, loginLockMin: 5, require2fa: false, updateCheckEnabled: true };
  get dirty(): boolean { return this.baseline !== null && keys.some(key => this.form[key] !== this.baseline![key]); }
  get hasConflict(): boolean { return this.baseline !== null && this.latest !== null && this.baseline.revision !== this.latest.revision; }
  get conflicts() {
    return keys.filter(key => this.baseline && this.latest && this.baseline[key] !== this.latest[key])
      .map(key => ({ key, label: securityFields[key], before: this.baseline![key], latest: this.latest![key], draft: this.form[key] }));
  }
  receive(settings: SystemSettings): void {
    const dirty = this.dirty;
    this.latest = { ...settings };
    if (!dirty) this.discard();
  }
  discard(): void {
    if (!this.latest) return;
    this.baseline = { ...this.latest }; this.form = fields(this.latest);
  }
  rebase(): void {
    if (!this.baseline || !this.latest) return;
    const changed = Object.fromEntries(keys.filter(key => this.form[key] !== this.baseline![key]).map(key => [key, this.form[key]]));
    this.baseline = { ...this.latest }; this.form = { ...fields(this.latest), ...changed };
  }
}
