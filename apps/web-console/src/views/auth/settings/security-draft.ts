import type { SystemSettings } from '../../../api/types.ts';
import type { Key as MessageKey } from '../../../i18n/index.ts';

/** 字段名的词典键；在渲染处用 t() 翻译，切换语言时跟着变 */
export const securityFields = {
  sessionIdleMin: 'settings.security.fields.sessionIdleMin',
  loginMaxFailures: 'settings.security.fields.loginMaxFailures',
  loginLockMin: 'settings.security.fields.loginLockMin',
  require2fa: 'settings.security.fields.require2fa',
  updateCheckEnabled: 'settings.security.fields.updateCheckEnabled',
} as const satisfies Record<string, MessageKey>;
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
      .map(key => ({ key, labelKey: securityFields[key], before: this.baseline![key], latest: this.latest![key], draft: this.form[key] }));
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
